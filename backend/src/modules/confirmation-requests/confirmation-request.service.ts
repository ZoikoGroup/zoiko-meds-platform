import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  ConfirmationRequestStatus,
  Prisma,
  SignalNotificationType,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { AuditWriter } from '../admin/audit.writer';
import { publicPharmacyWhere } from '../availability/availability.visibility';
import { CommercialFeature, EntitlementService } from '../commercial/entitlement.service';
import { SignalIngestService } from '../signal/signal-ingest.service';
import {
  CreateConfirmationRequestDto,
  ListConfirmationRequestsQueryDto,
  RespondConfirmationRequestDto,
} from './dto/confirmation-request.dto';
import {
  LIST_LIMIT,
  MAX_OPEN_REQUESTS_PER_PATIENT,
  NOTIFICATION_KEY_PREFIX,
  PATIENT_INCLUDE,
  PHARMACY_INCLUDE,
  PatientRequestView,
  PharmacyRequestView,
  medicineLabel,
  notificationFor,
  pendingKeyFor,
  statusLabel,
  toPatientView,
  toPharmacyView,
} from './confirmation-request.rules';

/**
 * Prisma's defaults (2 s to get a connection, 5 s to finish) refuse a
 * legitimate answer when the pool is busy; the work itself is two small writes.
 */
const TX_LIMITS = { maxWait: 10_000, timeout: 20_000 };

/** Same sentence the rest of the pharmacy portal uses; the app already maps it. */
const NOT_LINKED =
  'Your account is not linked to a pharmacy. Ask a platform administrator to associate your account with a pharmacy.';

/**
 * Patient → pharmacy confirmation requests.
 *
 * A patient asks one patient-visible pharmacy whether it has a medicine; the
 * pharmacy answers Confirmed or Unavailable; the patient sees the answer on the
 * request and as a notification. Deliberately narrow:
 *
 * - Nothing here writes AvailabilitySignal, InventorySignal or stock. One
 *   patient's answer is not a public availability change, and a confirmation is
 *   not a reservation (master build reference: "without creating reservations").
 * - Routing is a Network Core feature, free for every verified participating
 *   pharmacy — eligibility, not payment, decides who can receive requests.
 * - Confirmation events are never billable (commercial doctrine).
 */
@Injectable()
export class ConfirmationRequestService {
  private readonly logger = new Logger(ConfirmationRequestService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementService,
    private readonly signals: SignalIngestService,
    private readonly audit: AuditWriter,
  ) {}

  // --- Patient --------------------------------------------------------------

  /**
   * Send a request, or return the one already open for the same pharmacy and
   * medicine (`created: false`) — a second tap never makes a second request.
   */
  async create(
    user: AuthenticatedUser,
    pharmacyId: string,
    dto: CreateConfirmationRequestDto,
  ): Promise<{ created: boolean; request: PatientRequestView }> {
    if (user.role !== UserRole.PUBLIC) {
      throw new ForbiddenException('Only patient accounts can send confirmation requests.');
    }

    // The pharmacy must be one this patient can find: the same rule as the
    // public pharmacy page, so an unlisted pharmacy reads as "not found".
    const pharmacy = await this.prisma.pharmacy.findFirst({
      where: { id: pharmacyId, ...publicPharmacyWhere() },
      select: { id: true },
    });
    if (!pharmacy) throw new NotFoundException('Pharmacy not found');

    const entitlement = await this.entitlements.resolveForPharmacy(pharmacy.id);
    if (
      !entitlement.eligible ||
      !entitlement.features.includes(CommercialFeature.CONFIRMATION_REQUEST_ROUTING)
    ) {
      throw new ConflictException({
        code: 'PHARMACY_NOT_ACCEPTING_REQUESTS',
        message: 'This pharmacy is not accepting confirmation requests right now.',
      });
    }

    let medicine: { id: string; canonicalName: string; strength: string | null; dosageForm: string | null } | null =
      null;
    if (dto.medicineId) {
      medicine = await this.prisma.medicineEntity.findFirst({
        where: { id: dto.medicineId, isSuppressed: false },
        select: { id: true, canonicalName: true, strength: true, dosageForm: true },
      });
      if (!medicine) throw new NotFoundException('That medicine was not found in MediBase.');
    }

    // The DTO guarantees a name whenever there is no MediBase id.
    const medicineName = medicine?.canonicalName ?? (dto.medicineName as string);
    const strength = dto.strength ?? medicine?.strength ?? null;
    const dosageForm = dto.dosageForm ?? medicine?.dosageForm ?? null;
    const pendingKey = pendingKeyFor(user.id, pharmacy.id, {
      medicineId: medicine?.id ?? null,
      medicineName,
      strength,
    });

    const existing = await this.findOpen(pendingKey);
    if (existing) return { created: false, request: existing };

    const open = await this.prisma.confirmationRequest.count({
      where: { patientId: user.id, status: ConfirmationRequestStatus.PENDING },
    });
    if (open >= MAX_OPEN_REQUESTS_PER_PATIENT) {
      throw new ConflictException({
        code: 'TOO_MANY_OPEN_REQUESTS',
        message: `You already have ${open} requests waiting for an answer. Wait for a reply before sending more.`,
      });
    }

    try {
      const row = await this.prisma.confirmationRequest.create({
        data: {
          pharmacyId: pharmacy.id,
          patientId: user.id,
          medicineId: medicine?.id ?? null,
          medicineName,
          strength,
          dosageForm,
          quantity: dto.quantity ?? null,
          patientNote: dto.note ?? null,
          pendingKey,
        },
        include: PATIENT_INCLUDE,
      });
      return { created: true, request: toPatientView(row) };
    } catch (err) {
      // Two taps raced past findOpen: the unique key let exactly one in.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.findOpen(pendingKey);
        if (winner) return { created: false, request: winner };
      }
      throw err;
    }
  }

  /** The patient's own requests, newest first. */
  async listMine(
    user: AuthenticatedUser,
    query: ListConfirmationRequestsQueryDto,
  ): Promise<PatientRequestView[]> {
    const rows = await this.prisma.confirmationRequest.findMany({
      where: { patientId: user.id, ...(query.status ? { status: query.status } : {}) },
      include: PATIENT_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: LIST_LIMIT,
    });
    return rows.map(toPatientView);
  }

  // --- Pharmacy -------------------------------------------------------------

  /** Requests sent to the caller's pharmacy, newest first. */
  async listForPharmacy(
    user: AuthenticatedUser,
    query: ListConfirmationRequestsQueryDto,
  ): Promise<PharmacyRequestView[]> {
    const pharmacyId = this.pharmacyIdOf(user);
    const rows = await this.prisma.confirmationRequest.findMany({
      where: { pharmacyId, ...(query.status ? { status: query.status } : {}) },
      include: PHARMACY_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: LIST_LIMIT,
    });
    return rows.map(toPharmacyView);
  }

  /**
   * Answer a request once. Repeating the same answer returns the request
   * unchanged (a double tap is harmless); a different answer after the first is
   * refused with 409 ALREADY_ANSWERED. The status change and the patient's
   * notification commit together.
   */
  async respond(
    user: AuthenticatedUser,
    id: string,
    dto: RespondConfirmationRequestDto,
  ): Promise<PharmacyRequestView> {
    const pharmacyId = this.pharmacyIdOf(user);
    const current = await this.prisma.confirmationRequest.findFirst({
      where: { id, pharmacyId },
      include: { ...PHARMACY_INCLUDE, pharmacy: { select: { name: true } } },
    });
    // Another pharmacy's request reads exactly like a missing one.
    if (!current) throw new NotFoundException('Confirmation request not found');
    if (current.status !== ConfirmationRequestStatus.PENDING) {
      return this.alreadyAnswered(current, dto.status);
    }

    const responseNote = dto.note ?? null;
    const now = new Date();
    const copy = notificationFor(dto.status, {
      pharmacyName: current.pharmacy.name,
      medicine: medicineLabel(current.medicineName, current.strength),
      responseNote,
    });

    const won = await this.prisma.$transaction(async (tx) => {
      // Conditional on PENDING: of two simultaneous answers, exactly one lands.
      const { count } = await tx.confirmationRequest.updateMany({
        where: { id, pharmacyId, status: ConfirmationRequestStatus.PENDING },
        data: {
          status: dto.status,
          responseNote,
          respondedAt: now,
          respondedById: user.id,
          pendingKey: null,
        },
      });
      if (count === 0) return false;

      const dedupeKey = `${NOTIFICATION_KEY_PREFIX}${id}`;
      await tx.signalNotification.upsert({
        where: { userId_dedupeKey: { userId: current.patientId, dedupeKey } },
        create: {
          userId: current.patientId,
          dedupeKey,
          type: SignalNotificationType.CONFIRMATION_UPDATE,
          medicineId: current.medicineId,
          medicineName: medicineLabel(current.medicineName, current.strength),
          title: copy.title,
          description: copy.description,
          actionLabel: 'View request',
          actionKind: 'confirmation-request',
          actionQuery: id,
          occurredAt: now,
        },
        update: { title: copy.title, description: copy.description, read: false, occurredAt: now },
      });
      return true;
    }, TX_LIMITS);

    const row = await this.prisma.confirmationRequest.findUniqueOrThrow({
      where: { id },
      include: PHARMACY_INCLUDE,
    });
    if (!won) return this.alreadyAnswered(row, dto.status);

    // Best-effort follow-ups: neither may fail or slow the answer itself.
    this.audit
      .write(
        user.id,
        dto.status === ConfirmationRequestStatus.CONFIRMED
          ? 'confirmation_request.confirmed'
          : 'confirmation_request.marked_unavailable',
        'ConfirmationRequest',
        id,
        { pharmacyId, status: dto.status },
      )
      .catch((err: unknown) =>
        this.logger.warn(`Audit write failed for confirmation request ${id}: ${String(err)}`),
      );
    if (dto.status === ConfirmationRequestStatus.CONFIRMED && row.medicineId) {
      // Anonymised, aggregated ZoikoSignal event — not a public availability write.
      void this.signals.recordConfirmation(row.medicineId, pharmacyId);
    }

    return toPharmacyView(row);
  }

  // --- Internals ------------------------------------------------------------

  private async findOpen(pendingKey: string): Promise<PatientRequestView | null> {
    const row = await this.prisma.confirmationRequest.findUnique({
      where: { pendingKey },
      include: PATIENT_INCLUDE,
    });
    return row ? toPatientView(row) : null;
  }

  private alreadyAnswered(
    row: Parameters<typeof toPharmacyView>[0],
    requested: ConfirmationRequestStatus,
  ): PharmacyRequestView {
    if (row.status === requested) return toPharmacyView(row);
    throw new ConflictException({
      code: 'ALREADY_ANSWERED',
      currentStatus: row.status,
      message: `This request was already marked ${statusLabel(row.status)}.`,
    });
  }

  /** JwtStrategy re-reads the user on every request, so this is current. */
  private pharmacyIdOf(user: AuthenticatedUser): string {
    if (!user.pharmacyId) throw new ForbiddenException(NOT_LINKED);
    return user.pharmacyId;
  }
}
