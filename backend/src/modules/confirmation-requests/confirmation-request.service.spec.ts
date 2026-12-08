/* eslint-disable @typescript-eslint/no-explicit-any */
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  ConfirmationRequestStatus,
  Prisma,
  SignalNotificationType,
  UserRole,
  VerificationStatus,
} from '@prisma/client';
import { CommercialFeature } from '../commercial/entitlement.service';
import { ConfirmationRequestService } from './confirmation-request.service';

const PATIENT = { id: 'pat', email: 'p@example.com', fullName: 'John Doe', role: UserRole.PUBLIC, pharmacyId: null };
const STAFF = { id: 'staff', email: 's@example.com', fullName: 'Lena', role: UserRole.PHARMACY_STAFF, pharmacyId: 'ph' };

function row(over: Record<string, unknown> = {}) {
  return {
    id: 'r1',
    pharmacyId: 'ph',
    patientId: 'pat',
    medicineId: 'med1',
    medicineName: 'Dolo 650',
    strength: '650 mg',
    dosageForm: 'Tablet',
    quantity: 10,
    patientNote: null,
    status: ConfirmationRequestStatus.PENDING,
    pendingKey: 'pat:ph:m:med1',
    responseNote: null,
    respondedAt: null,
    respondedById: null,
    createdAt: new Date('2026-12-08T09:00:00Z'),
    updatedAt: new Date('2026-12-08T09:00:00Z'),
    pharmacy: { id: 'ph', name: 'Apollo Pharmacy' },
    patient: { fullName: 'John Doe' },
    ...over,
  };
}

/**
 * Prisma mock that fails loudly on any table the service has no business
 * touching — so "never writes availability or stock" is checked, not assumed.
 */
function setup() {
  const db = {
    pharmacy: { findFirst: jest.fn().mockResolvedValue({ id: 'ph' }) },
    medicineEntity: {
      findFirst: jest.fn().mockResolvedValue({ id: 'med1', canonicalName: 'Dolo 650', strength: '650 mg', dosageForm: 'Tablet' }),
    },
    confirmationRequest: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(row()),
      findUniqueOrThrow: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation(async ({ data }: any) => row({ ...data, id: 'new' })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    signalNotification: { upsert: jest.fn().mockResolvedValue({}) },
  };
  const touched = new Set<string>();
  const prisma: any = new Proxy(
    { ...db, $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)) },
    {
      get(target: any, prop: string | symbol) {
        if (typeof prop === 'symbol') return target[prop];
        touched.add(prop);
        if (!(prop in target)) throw new Error(`unexpected prisma.${prop}`);
        return target[prop];
      },
    },
  );
  const entitlements = {
    resolveForPharmacy: jest
      .fn()
      .mockResolvedValue({ eligible: true, features: [CommercialFeature.CONFIRMATION_REQUEST_ROUTING] }),
  };
  const signals = { recordConfirmation: jest.fn().mockResolvedValue(undefined) };
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const service = new ConfirmationRequestService(prisma, entitlements as any, signals as any, audit as any);
  return { service, db, prisma, entitlements, signals, audit, touched };
}

async function rejection(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    return err as any;
  }
  throw new Error('expected a rejection');
}

describe('ConfirmationRequestService', () => {
  describe('a patient sending a request', () => {
    it('is refused for anyone but a patient', async () => {
      const t = setup();
      expect(await rejection(t.service.create(STAFF, 'ph', { medicineName: 'Dolo' }))).toBeInstanceOf(ForbiddenException);
      expect(t.db.pharmacy.findFirst).not.toHaveBeenCalled();
    });

    it('only reaches pharmacies patients can see', async () => {
      const t = setup();
      t.db.pharmacy.findFirst.mockResolvedValue(null);
      expect(await rejection(t.service.create(PATIENT, 'ph', { medicineName: 'Dolo' }))).toBeInstanceOf(NotFoundException);
      const where = t.db.pharmacy.findFirst.mock.calls[0][0].where;
      expect(where).toMatchObject({ id: 'ph', verificationStatus: VerificationStatus.VERIFIED, isParticipating: true });
    });

    it('is refused when the pharmacy is not eligible to receive requests', async () => {
      const t = setup();
      t.entitlements.resolveForPharmacy.mockResolvedValue({ eligible: false, features: [] });
      const err = await rejection(t.service.create(PATIENT, 'ph', { medicineName: 'Dolo' }));
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse().code).toBe('PHARMACY_NOT_ACCEPTING_REQUESTS');
      expect(t.db.confirmationRequest.create).not.toHaveBeenCalled();
    });

    it('rejects a MediBase id that does not exist', async () => {
      const t = setup();
      t.db.medicineEntity.findFirst.mockResolvedValue(null);
      expect(await rejection(t.service.create(PATIENT, 'ph', { medicineId: 'nope' }))).toBeInstanceOf(NotFoundException);
    });

    it('saves a new PENDING request, naming a MediBase medicine by its catalogue name', async () => {
      const t = setup();
      const out = await t.service.create(PATIENT, 'ph', { medicineId: 'med1', quantity: 10, note: 'Need today' });
      expect(out.created).toBe(true);
      expect(t.db.confirmationRequest.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            pharmacyId: 'ph',
            patientId: 'pat',
            medicineId: 'med1',
            medicineName: 'Dolo 650',
            strength: '650 mg',
            quantity: 10,
            patientNote: 'Need today',
            pendingKey: 'pat:ph:m:med1',
          }),
        }),
      );
      expect(out.request.status).toBe(ConfirmationRequestStatus.PENDING);
    });

    it('returns the open request instead of making a second one', async () => {
      const t = setup();
      t.db.confirmationRequest.findUnique.mockResolvedValue(row());
      const out = await t.service.create(PATIENT, 'ph', { medicineId: 'med1' });
      expect(out).toMatchObject({ created: false, request: { id: 'r1' } });
      expect(t.db.confirmationRequest.create).not.toHaveBeenCalled();
    });

    it('settles a double-tap race on the unique key: one request, both taps get it', async () => {
      const t = setup();
      t.db.confirmationRequest.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(row());
      t.db.confirmationRequest.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }),
      );
      const out = await t.service.create(PATIENT, 'ph', { medicineId: 'med1' });
      expect(out).toMatchObject({ created: false, request: { id: 'r1' } });
    });

    it('caps how many unanswered requests one patient can have', async () => {
      const t = setup();
      t.db.confirmationRequest.count.mockResolvedValue(20);
      const err = await rejection(t.service.create(PATIENT, 'ph', { medicineName: 'Dolo' }));
      expect(err.getResponse().code).toBe('TOO_MANY_OPEN_REQUESTS');
    });
  });

  describe('lists', () => {
    it("shows a patient only their own requests", async () => {
      const t = setup();
      await t.service.listMine(PATIENT, { status: ConfirmationRequestStatus.CONFIRMED });
      expect(t.db.confirmationRequest.findMany.mock.calls[0][0].where).toEqual({
        patientId: 'pat',
        status: ConfirmationRequestStatus.CONFIRMED,
      });
    });

    it("shows a pharmacy only requests sent to it, and needs a linked pharmacy", async () => {
      const t = setup();
      await t.service.listForPharmacy(STAFF, {});
      expect(t.db.confirmationRequest.findMany.mock.calls[0][0].where).toEqual({ pharmacyId: 'ph' });
      expect(await rejection(t.service.listForPharmacy({ ...STAFF, pharmacyId: null }, {}))).toBeInstanceOf(
        ForbiddenException,
      );
    });
  });

  describe('a pharmacy answering', () => {
    it('confirms, notifies the patient in the same transaction, and touches no availability or stock', async () => {
      const t = setup();
      t.db.confirmationRequest.findUniqueOrThrow.mockResolvedValue(
        row({ status: ConfirmationRequestStatus.CONFIRMED, respondedAt: new Date(), pendingKey: null }),
      );
      const out = await t.service.respond(STAFF, 'r1', { status: ConfirmationRequestStatus.CONFIRMED, note: 'At the counter' });

      expect(out.status).toBe(ConfirmationRequestStatus.CONFIRMED);
      expect(t.prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(t.db.confirmationRequest.updateMany).toHaveBeenCalledWith({
        where: { id: 'r1', pharmacyId: 'ph', status: ConfirmationRequestStatus.PENDING },
        data: expect.objectContaining({
          status: ConfirmationRequestStatus.CONFIRMED,
          responseNote: 'At the counter',
          respondedById: 'staff',
          pendingKey: null,
        }),
      });
      const upsert = t.db.signalNotification.upsert.mock.calls[0][0];
      expect(upsert.where).toEqual({ userId_dedupeKey: { userId: 'pat', dedupeKey: 'confirmation:r1' } });
      expect(upsert.create).toMatchObject({
        type: SignalNotificationType.CONFIRMATION_UPDATE,
        title: 'Apollo Pharmacy confirmed Dolo 650 is available',
        actionKind: 'confirmation-request',
        actionQuery: 'r1',
      });
      expect(t.signals.recordConfirmation).toHaveBeenCalledWith('med1', 'ph');
      expect(t.audit.write).toHaveBeenCalledWith('staff', 'confirmation_request.confirmed', 'ConfirmationRequest', 'r1', expect.anything());
      for (const table of ['availabilitySignal', 'inventorySignal', 'stockBatch', 'stockMovement']) {
        expect(t.touched.has(table)).toBe(false);
      }
    });

    it('marks unavailable without recording a stock confirmation', async () => {
      const t = setup();
      t.db.confirmationRequest.findUniqueOrThrow.mockResolvedValue(
        row({ status: ConfirmationRequestStatus.UNAVAILABLE, respondedAt: new Date(), pendingKey: null }),
      );
      await t.service.respond(STAFF, 'r1', { status: ConfirmationRequestStatus.UNAVAILABLE });
      expect(t.db.signalNotification.upsert.mock.calls[0][0].create.title).toBe(
        "Apollo Pharmacy doesn't have Dolo 650 right now",
      );
      expect(t.signals.recordConfirmation).not.toHaveBeenCalled();
    });

    it("treats another pharmacy's request as missing", async () => {
      const t = setup();
      t.db.confirmationRequest.findFirst.mockResolvedValue(null);
      expect(
        await rejection(t.service.respond(STAFF, 'r1', { status: ConfirmationRequestStatus.CONFIRMED })),
      ).toBeInstanceOf(NotFoundException);
      expect(t.db.confirmationRequest.findFirst.mock.calls[0][0].where).toEqual({ id: 'r1', pharmacyId: 'ph' });
    });

    it('returns the same answer again unchanged, without a second notification', async () => {
      const t = setup();
      t.db.confirmationRequest.findFirst.mockResolvedValue(
        row({ status: ConfirmationRequestStatus.CONFIRMED, respondedAt: new Date(), pendingKey: null }),
      );
      const out = await t.service.respond(STAFF, 'r1', { status: ConfirmationRequestStatus.CONFIRMED });
      expect(out.status).toBe(ConfirmationRequestStatus.CONFIRMED);
      expect(t.prisma.$transaction).not.toHaveBeenCalled();
      expect(t.db.signalNotification.upsert).not.toHaveBeenCalled();
    });

    it('refuses to change an answer once given', async () => {
      const t = setup();
      t.db.confirmationRequest.findFirst.mockResolvedValue(
        row({ status: ConfirmationRequestStatus.CONFIRMED, respondedAt: new Date(), pendingKey: null }),
      );
      const err = await rejection(t.service.respond(STAFF, 'r1', { status: ConfirmationRequestStatus.UNAVAILABLE }));
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ code: 'ALREADY_ANSWERED', currentStatus: 'CONFIRMED' });
    });

    it('loses a simultaneous answer cleanly: no notification from the loser', async () => {
      const t = setup();
      t.db.confirmationRequest.updateMany.mockResolvedValue({ count: 0 });
      t.db.confirmationRequest.findUniqueOrThrow.mockResolvedValue(
        row({ status: ConfirmationRequestStatus.UNAVAILABLE, respondedAt: new Date(), pendingKey: null }),
      );
      const err = await rejection(t.service.respond(STAFF, 'r1', { status: ConfirmationRequestStatus.CONFIRMED }));
      expect(err.getResponse().code).toBe('ALREADY_ANSWERED');
      expect(t.db.signalNotification.upsert).not.toHaveBeenCalled();
      expect(t.signals.recordConfirmation).not.toHaveBeenCalled();
    });

    it('still answers when the audit log write fails', async () => {
      const t = setup();
      t.audit.write.mockRejectedValue(new Error('audit down'));
      t.db.confirmationRequest.findUniqueOrThrow.mockResolvedValue(
        row({ status: ConfirmationRequestStatus.CONFIRMED, respondedAt: new Date(), pendingKey: null }),
      );
      await expect(
        t.service.respond(STAFF, 'r1', { status: ConfirmationRequestStatus.CONFIRMED }),
      ).resolves.toMatchObject({ status: 'CONFIRMED' });
    });
  });
});
