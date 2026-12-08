/* eslint-disable @typescript-eslint/no-explicit-any */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import {
  AvailabilityConfidence,
  CommercialClassification,
  PrismaClient,
  SignalEventType,
  UserRole,
  VerificationStatus,
} from '@prisma/client';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditWriter } from '../admin/audit.writer';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { EntitlementService } from '../commercial/entitlement.service';
import { PatientSignalController } from '../me/signal/patient-signal.controller';
import { PatientSignalService } from '../me/signal/patient-signal.service';
import { NearbyPharmacyService } from '../nearby/nearby-pharmacy.service';
import { SignalIngestService } from '../signal/signal-ingest.service';
import { ConfirmationRequestController } from './confirmation-request.controller';
import { ConfirmationRequestService } from './confirmation-request.service';

/**
 * The patient → pharmacy flow end to end, over HTTP, against real PostgreSQL:
 * real routes, JWT guard, role guard, ValidationPipe (main.ts options), error
 * filter, unique key and CHECK constraints — and the patient's real
 * notification feed (GET /me/signal/notifications), as the app reads it.
 *
 * Opt-in, because it needs a database with every migration applied:
 *
 *   CONFIRMATION_DB_TEST_URL=postgresql://…/scratch_db npx jest confirmation-request.e2e.db
 *
 * Seeds its own rows under a unique run id and deletes them afterwards.
 */
const URL = process.env.CONFIRMATION_DB_TEST_URL;
const maybe = URL ? describe : describe.skip;
const SECRET = 'confirmation-e2e-secret';

maybe('confirmation requests — patient to pharmacy, end to end', () => {
  const run = Date.now().toString(36);
  let prisma: PrismaClient;
  let app: INestApplication;
  let base: string;
  const users: Array<{ key: string; id: string; email: string; role: UserRole }> = [];

  const ids: Record<string, string> = {};
  const token: Record<string, string> = {};

  async function call(method: string, path: string, who?: string, body?: unknown) {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(who ? { Authorization: `Bearer ${token[who]}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
    let v = await read();
    for (let i = 0; i < 40 && !ok(v); i++) {
      await new Promise((r) => setTimeout(r, 100));
      v = await read();
    }
    return v;
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: URL } } });
    await prisma.$connect();

    const medicine = await prisma.medicineEntity.create({
      data: { canonicalName: `Dolo 650 E2E ${run}`, strength: '650 mg', dosageForm: 'Tablet' },
    });
    ids.medicine = medicine.id;

    // PILOT_NON_BILLABLE: patient-visible and commercially authorised without a
    // subscription, so the fixture needs no billing rows.
    const visible = {
      verificationStatus: VerificationStatus.VERIFIED,
      isParticipating: true,
      commercialClassification: CommercialClassification.PILOT_NON_BILLABLE,
    };
    ids.phA = (await prisma.pharmacy.create({ data: { name: `Apollo E2E ${run}`, ...visible } })).id;
    ids.phB = (await prisma.pharmacy.create({ data: { name: `MedPlus E2E ${run}`, ...visible } })).id;
    ids.phHidden = (
      await prisma.pharmacy.create({
        data: { name: `Unverified E2E ${run}`, ...visible, verificationStatus: VerificationStatus.UNVERIFIED },
      })
    ).id;

    const seed: Array<[string, string, UserRole, string | null]> = [
      ['patient', 'E2E Patient', UserRole.PUBLIC, null],
      ['patient2', 'Other Patient', UserRole.PUBLIC, null],
      ['staffA', 'Staff A', UserRole.PHARMACY_STAFF, ids.phA],
      ['managerA', 'Manager A', UserRole.PHARMACY_ADMIN, ids.phA],
      ['managerB', 'Manager B', UserRole.PHARMACY_ADMIN, ids.phB],
      ['managerHidden', 'Manager H', UserRole.PHARMACY_ADMIN, ids.phHidden],
    ];
    for (const [key, fullName, role, pharmacyId] of seed) {
      const u = await prisma.user.create({
        data: { email: `${key}.${run}@e2e.zoikomeds.test`, fullName, role, pharmacyId },
      });
      ids[key] = u.id;
      users.push({ key, id: u.id, email: u.email, role });
    }

    // A public availability signal that answering must leave exactly as it is.
    await prisma.availabilitySignal.create({
      data: { medicineId: ids.medicine, pharmacyId: ids.phA, confidence: AvailabilityConfidence.LOW },
    });

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET: SECRET })] }),
        PassportModule,
      ],
      controllers: [ConfirmationRequestController, PatientSignalController],
      providers: [
        ConfirmationRequestService,
        EntitlementService,
        SignalIngestService,
        AuditWriter,
        PatientSignalService,
        JwtStrategy,
        { provide: NearbyPharmacyService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    // Sign with the secret the strategy actually verifies with: @prisma/client
    // loads backend/.env, and a process env JWT_SECRET outranks `load` above.
    const jwt = new JwtService({ secret: moduleRef.get(ConfigService).getOrThrow<string>('JWT_SECRET') });
    for (const u of users) token[u.key] = jwt.sign({ sub: u.id, email: u.email, role: u.role });

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    const userIds = Object.entries(ids)
      .filter(([k]) => k.startsWith('patient') || k.startsWith('staff') || k.startsWith('manager'))
      .map(([, v]) => v);
    const pharmacyIds = [ids.phA, ids.phB, ids.phHidden].filter(Boolean);
    const requests = await prisma.confirmationRequest.findMany({
      where: { pharmacyId: { in: pharmacyIds } },
      select: { id: true },
    });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: requests.map((r) => r.id) } } });
    await prisma.signalEvent.deleteMany({ where: { pharmacyId: { in: pharmacyIds } } });
    await prisma.signalNotification.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.confirmationRequest.deleteMany({ where: { pharmacyId: { in: pharmacyIds } } });
    await prisma.availabilitySignal.deleteMany({ where: { pharmacyId: { in: pharmacyIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.pharmacy.deleteMany({ where: { id: { in: pharmacyIds } } });
    if (ids.medicine) await prisma.medicineEntity.deleteMany({ where: { id: ids.medicine } });
    await app?.close();
    await prisma.$disconnect();
  });

  it('serves all four routes, and every one requires sign-in (401, not 404)', async () => {
    expect((await call('POST', `/pharmacies/${ids.phA}/confirmation-requests`, undefined, {})).status).toBe(401);
    expect((await call('GET', '/pharmacies/confirmation-requests/mine')).status).toBe(401);
    expect((await call('GET', '/pharmacies/me/confirmation-requests')).status).toBe(401);
    expect((await call('PATCH', '/pharmacies/me/confirmation-requests/x', undefined, {})).status).toBe(401);
  });

  it('lets a patient submit a request, and a second tap returns the same one', async () => {
    const first = await call('POST', `/pharmacies/${ids.phA}/confirmation-requests`, 'patient', {
      medicineId: ids.medicine,
      quantity: 2,
      note: 'Need it today',
    });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      status: 'PENDING',
      medicineId: ids.medicine,
      medicineName: `Dolo 650 E2E ${run}`,
      strength: '650 mg',
      quantity: 2,
      patientNote: 'Need it today',
      responseNote: null,
      respondedAt: null,
      pharmacy: { id: ids.phA, name: `Apollo E2E ${run}` },
    });
    expect(first.body).not.toHaveProperty('pendingKey');
    ids.req1 = first.body.id;

    const again = await call('POST', `/pharmacies/${ids.phA}/confirmation-requests`, 'patient', {
      medicineId: ids.medicine,
    });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(ids.req1);

    const typed = await call('POST', `/pharmacies/${ids.phA}/confirmation-requests`, 'patient', {
      medicineName: 'Crocin Advance',
      strength: '500 mg',
    });
    expect(typed.status).toBe(201);
    ids.req2 = typed.body.id;
  });

  it('enforces roles, visibility and validation', async () => {
    const body = { medicineName: 'Crocin' };
    expect((await call('POST', `/pharmacies/${ids.phA}/confirmation-requests`, 'staffA', body)).status).toBe(403);
    expect((await call('GET', '/pharmacies/me/confirmation-requests', 'patient')).status).toBe(403);
    expect((await call('GET', '/pharmacies/confirmation-requests/mine', 'staffA')).status).toBe(403);
    expect((await call('POST', `/pharmacies/${ids.phHidden}/confirmation-requests`, 'patient', body)).status).toBe(404);
    expect((await call('POST', '/pharmacies/does-not-exist/confirmation-requests', 'patient', body)).status).toBe(404);

    const empty = await call('POST', `/pharmacies/${ids.phA}/confirmation-requests`, 'patient', {});
    expect(empty.status).toBe(400);
    expect(JSON.stringify(empty.body.message)).toContain('Choose a medicine or type its name.');
    const extra = await call('POST', `/pharmacies/${ids.phA}/confirmation-requests`, 'patient', { ...body, status: 'CONFIRMED' });
    expect(extra.status).toBe(400);
  });

  it("shows the pharmacy its pending requests — and only its own", async () => {
    const list = await call('GET', '/pharmacies/me/confirmation-requests', 'staffA');
    expect(list.status).toBe(200);
    expect(list.body.map((r: any) => r.id).sort()).toEqual([ids.req1, ids.req2].sort());
    expect(list.body.every((r: any) => r.status === 'PENDING')).toBe(true);
    expect(list.body[0].patient).toEqual({ name: 'E2E Patient' });
    expect(JSON.stringify(list.body)).not.toContain('@e2e.zoikomeds.test');

    const pending = await call('GET', '/pharmacies/me/confirmation-requests?status=pending', 'staffA');
    expect(pending.body).toHaveLength(2);
    const confirmed = await call('GET', '/pharmacies/me/confirmation-requests?status=CONFIRMED', 'staffA');
    expect(confirmed.body).toEqual([]);

    expect((await call('GET', '/pharmacies/me/confirmation-requests', 'managerB')).body).toEqual([]);
    expect((await call('GET', '/pharmacies/confirmation-requests/mine', 'patient2')).body).toEqual([]);
  });

  it('lets the pharmacy confirm; the patient sees the status and a notification; public availability is untouched', async () => {
    const before = await prisma.availabilitySignal.findUniqueOrThrow({
      where: { medicineId_pharmacyId: { medicineId: ids.medicine, pharmacyId: ids.phA } },
    });

    expect(
      (await call('PATCH', `/pharmacies/me/confirmation-requests/${ids.req1}`, 'managerB', { status: 'CONFIRMED' })).status,
    ).toBe(404);

    const answer = await call('PATCH', `/pharmacies/me/confirmation-requests/${ids.req1}`, 'staffA', {
      status: 'confirmed',
      note: 'Ready at the counter',
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ id: ids.req1, status: 'CONFIRMED', responseNote: 'Ready at the counter' });

    const mine = await call('GET', '/pharmacies/confirmation-requests/mine', 'patient');
    const req1 = mine.body.find((r: any) => r.id === ids.req1);
    expect(req1).toMatchObject({ status: 'CONFIRMED', responseNote: 'Ready at the counter' });
    expect(req1.respondedAt).toEqual(expect.any(String));

    const feed = await call('GET', '/me/signal/notifications', 'patient');
    expect(feed.status).toBe(200);
    const note = feed.body.find((n: any) => n.type === 'confirmation');
    expect(note).toMatchObject({
      title: `Apollo E2E ${run} confirmed Dolo 650 E2E ${run} is available`,
      read: false,
      action: { label: 'View request', kind: 'confirmation-request', query: ids.req1 },
    });
    expect(note.description).toContain('Ready at the counter');
    expect(note.description).toContain('not a reservation');

    const after = await prisma.availabilitySignal.findUniqueOrThrow({
      where: { medicineId_pharmacyId: { medicineId: ids.medicine, pharmacyId: ids.phA } },
    });
    expect(after).toEqual(before);

    // Aggregated, anonymised ZoikoSignal event; audit trail of who answered.
    const events = await eventually(
      () => prisma.signalEvent.count({ where: { pharmacyId: ids.phA, type: SignalEventType.CONFIRMATION } }),
      (n) => n > 0,
    );
    expect(events).toBe(1);
    const audit = await eventually(
      () => prisma.auditLog.findMany({ where: { entityId: ids.req1 } }),
      (rows) => rows.length > 0,
    );
    expect(audit[0]).toMatchObject({ action: 'confirmation_request.confirmed', actorId: ids.staffA });
  });

  it('accepts the same answer twice, refuses a different one, and never notifies twice', async () => {
    const repeat = await call('PATCH', `/pharmacies/me/confirmation-requests/${ids.req1}`, 'managerA', { status: 'CONFIRMED' });
    expect(repeat.status).toBe(200);
    const change = await call('PATCH', `/pharmacies/me/confirmation-requests/${ids.req1}`, 'managerA', { status: 'UNAVAILABLE' });
    expect(change.status).toBe(409);
    expect(change.body).toMatchObject({ code: 'ALREADY_ANSWERED', currentStatus: 'CONFIRMED' });
    expect(
      await prisma.signalNotification.count({ where: { userId: ids.patient, dedupeKey: `confirmation:${ids.req1}` } }),
    ).toBe(1);
    const bad = await call('PATCH', `/pharmacies/me/confirmation-requests/${ids.req2}`, 'staffA', { status: 'PENDING' });
    expect(bad.status).toBe(400);
  });

  it('lets the pharmacy mark a request unavailable, and the patient sees that too', async () => {
    const answer = await call('PATCH', `/pharmacies/me/confirmation-requests/${ids.req2}`, 'staffA', { status: 'UNAVAILABLE' });
    expect(answer.status).toBe(200);
    const mine = await call('GET', '/pharmacies/confirmation-requests/mine?status=unavailable', 'patient');
    expect(mine.body.map((r: any) => r.id)).toEqual([ids.req2]);
    const feed = await call('GET', '/me/signal/notifications', 'patient');
    expect(feed.body.map((n: any) => n.title)).toContain(`Apollo E2E ${run} doesn't have Crocin Advance 500 mg right now`);
    // Unavailable is not a stock confirmation.
    expect(await prisma.signalEvent.count({ where: { pharmacyId: ids.phA, type: SignalEventType.CONFIRMATION } })).toBe(1);
  });

  it('lets the patient ask again once a request has been answered', async () => {
    const again = await call('POST', `/pharmacies/${ids.phA}/confirmation-requests`, 'patient', { medicineId: ids.medicine });
    expect(again.status).toBe(201);
    expect(again.body.id).not.toBe(ids.req1);
    ids.req3 = again.body.id;
  });

  it('settles two simultaneous answers: exactly one lands, one notification', async () => {
    const [a, b] = await Promise.all([
      call('PATCH', `/pharmacies/me/confirmation-requests/${ids.req3}`, 'staffA', { status: 'CONFIRMED' }),
      call('PATCH', `/pharmacies/me/confirmation-requests/${ids.req3}`, 'managerA', { status: 'UNAVAILABLE' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? 'CONFIRMED' : 'UNAVAILABLE';
    const row = await prisma.confirmationRequest.findUniqueOrThrow({ where: { id: ids.req3 } });
    expect(row.status).toBe(winner);
    expect(
      await prisma.signalNotification.count({ where: { userId: ids.patient, dedupeKey: `confirmation:${ids.req3}` } }),
    ).toBe(1);
  });

  it('settles a double-tap race on submit: one request, both taps get it', async () => {
    const body = { medicineName: `Race Medicine ${run}` };
    const [a, b] = await Promise.all([
      call('POST', `/pharmacies/${ids.phB}/confirmation-requests`, 'patient', body),
      call('POST', `/pharmacies/${ids.phB}/confirmation-requests`, 'patient', body),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    expect(await prisma.confirmationRequest.count({ where: { pharmacyId: ids.phB, patientId: ids.patient } })).toBe(1);
  });

  it('is backed by CHECK constraints even if application code were bypassed', async () => {
    const pending = await prisma.confirmationRequest.create({
      data: { pharmacyId: ids.phB, patientId: ids.patient2, medicineName: 'Constraint check', pendingKey: `ck-${run}` },
    });
    // Answered without an answer time.
    await expect(
      prisma.confirmationRequest.update({ where: { id: pending.id }, data: { status: 'CONFIRMED', pendingKey: null } }),
    ).rejects.toThrow();
    // Answered but still holding the open-request key.
    await expect(
      prisma.confirmationRequest.update({ where: { id: pending.id }, data: { status: 'CONFIRMED', respondedAt: new Date() } }),
    ).rejects.toThrow();
    await expect(
      prisma.confirmationRequest.create({
        data: { pharmacyId: ids.phB, patientId: ids.patient2, medicineName: '   ', quantity: 0 },
      }),
    ).rejects.toThrow();
  });
});
