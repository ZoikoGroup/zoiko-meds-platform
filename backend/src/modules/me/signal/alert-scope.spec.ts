import { AvailabilityConfidence, SignalNotificationType } from '@prisma/client';
import { PatientSignalService } from './patient-signal.service';

/**
 * Alerts are about the same pharmacies as the saved-medicine cards.
 *
 * ZoikoSignal counted two medicines as low and alerted for one. The cards were
 * banded on pharmacies within the patient's radius and the alerts on the whole
 * network, so a medicine in stock only far away read as unavailable on its card
 * and raised nothing.
 */

const USER = 'user_1';
const HERE = { lat: 17.4933, lng: 78.3343 };
const near = { id: 'near', name: 'Near Pharmacy', latitude: 17.5, longitude: 78.34 };
const far = { id: 'far', name: 'Far Pharmacy', latitude: 14.68, longitude: 77.6 };

const HOUR = 60 * 60_000;
const signal = (pharmacy: object, confidence: AvailabilityConfidence, ageMs = 5 * HOUR) => ({
  confidence,
  freshnessMinutes: null,
  computedAt: new Date(Date.now() - ageMs),
  pharmacy,
});

function build(
  signals: object[],
  opts: { origin?: object | null | Error; notifiedStatus?: string | null; shortage?: boolean } = {},
) {
  const { origin = HERE, notifiedStatus = 'available', shortage = false } = opts;
  const prisma = {
    savedMedicine: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 's1',
          medicineId: 'm1',
          notifiedStatus,
          alertsEnabled: true,
          priority: 'MEDIUM',
          medicine: { canonicalName: 'Dolo 650', genericName: 'Paracetamol', availabilitySignals: signals },
        },
      ]),
      update: jest.fn(),
    },
    signalNotification: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn(({ where }) =>
        // The shortage lookup is the one keyed by a list.
        Promise.resolve(where.dedupeKey?.in && shortage ? { id: 'n1' } : null),
      ),
      deleteMany: jest.fn(),
      upsert: jest.fn(),
    },
    notification: { findMany: jest.fn().mockResolvedValue([]) },
    signalNotificationPreference: { upsert: jest.fn().mockResolvedValue({}) },
  };
  const resolveOrigin =
    origin instanceof Error ? jest.fn().mockRejectedValue(origin) : jest.fn().mockResolvedValue(origin);
  const service = new PatientSignalService(prisma as never, { resolveOrigin } as never);
  return { service, prisma };
}

const written = (prisma: { signalNotification: { upsert: jest.Mock } }) =>
  prisma.signalNotification.upsert.mock.calls[0]?.[0].create;
const { HIGH, MODERATE, LOW } = AvailabilityConfidence;
const query = { ...HERE, maxDistance: 15 };

describe('what an alert says', () => {
  it('says out of stock, not running low, when the pharmacy marked it so', async () => {
    const { service, prisma } = build([signal(near, LOW)]);
    await service.listActiveAlerts(USER, query);

    expect(written(prisma)).toMatchObject({
      type: SignalNotificationType.RUNNING_LOW,
      title: 'Dolo 650 is out of stock',
    });
    expect(written(prisma).description).toContain('within 15 km');
  });

  it('says limited when the pharmacy marked it limited', async () => {
    const { service, prisma } = build([signal(near, MODERATE)]);
    await service.listActiveAlerts(USER, query);

    expect(written(prisma).type).toBe(SignalNotificationType.LIMITED);
  });

  it('gives an out-of-stock card no estimate', async () => {
    const { service, prisma } = build([signal(near, LOW)]);
    Object.assign(prisma, { medicineEntity: { findMany: jest.fn().mockResolvedValue([]) } });
    const [card] = await service.savedStatus(USER, query);

    expect(card.estDuration).toBeNull();
    expect(card.nearest?.name).toBe('Near Pharmacy');
  });
});

describe('which pharmacies an alert is about', () => {
  it.each([
    ['alerts', (s: PatientSignalService) => s.listActiveAlerts(USER, query)],
    ['notifications', (s: PatientSignalService) => s.listNotifications(USER, query)],
    ['digest', (s: PatientSignalService) => s.digest(USER, query)],
  ])('%s: out of stock here is alerted even when a distant pharmacy has it', async (_name, read) => {
    const { service, prisma } = build([signal(near, LOW), signal(far, HIGH)]);
    await read(service);

    expect(written(prisma)?.title).toBe('Dolo 650 is out of stock');
  });

  it('does not call a medicine out of stock when no pharmacy here carries it', async () => {
    const { service, prisma } = build([signal(far, HIGH)]);
    await service.listActiveAlerts(USER, query);

    expect(written(prisma)?.title).toBe('Dolo 650 is currently unavailable');
  });

  it('records the network-wide status, so another location is not a change in stock', async () => {
    const { service, prisma } = build([signal(near, LOW), signal(far, HIGH)]);
    await service.listActiveAlerts(USER, query);

    expect(prisma.savedMedicine.update).not.toHaveBeenCalled();
  });

  it('announces back in stock when a pharmacy here restocks after a shortage alert', async () => {
    const { service, prisma } = build([signal(near, HIGH, 60_000), signal(far, HIGH)], { shortage: true });
    await service.listActiveAlerts(USER, query);

    expect(written(prisma)).toMatchObject({ type: SignalNotificationType.BACK_IN_STOCK });
    expect(written(prisma).description).toContain('Near Pharmacy');
  });

  it('withdraws a shortage alert that is no longer true, even unread', async () => {
    const { service, prisma } = build([signal(near, HIGH)]);
    await service.listActiveAlerts(USER, query);

    expect(prisma.signalNotification.deleteMany).toHaveBeenCalledWith({
      where: { userId: USER, dedupeKey: { in: ['med:m1:running-low', 'med:m1:limited'] } },
    });
  });

  it('leaves notifications as they are when the location cannot be looked up', async () => {
    const { service, prisma } = build([signal(near, LOW)], { origin: new Error('timeout') });
    await expect(service.listActiveAlerts(USER, { city: 'Hyderabad' })).resolves.toEqual([]);

    expect(prisma.signalNotification.upsert).not.toHaveBeenCalled();
    expect(prisma.signalNotification.deleteMany).not.toHaveBeenCalled();
  });
});
