import { BadRequestException, NotFoundException } from '@nestjs/common';
import { FakeDb, daysFromToday } from '../__fixtures__/fake-prisma';
import { DEFAULT_ALERT_SETTINGS, InventoryAlertService } from './inventory-alert.service';
import { InventoryAlertScheduler } from './inventory-alert.scheduler';

const PH = 'ph_apollo';
const OTHER = 'ph_other';
const MANAGER = { id: 'user_manager', role: 'PHARMACY_ADMIN' };
const DOLO = { canonicalName: 'Dolo', strength: '650 mg' };

let n = 0;
function batch(medicineId: string, quantity: number, expiryInDays: number, over: Record<string, unknown> = {}) {
  return {
    id: `b${++n}`,
    pharmacyId: PH,
    medicineId,
    batchNumber: `BN${n}`,
    quantity,
    receivedQuantity: quantity,
    expiryDate: daysFromToday(expiryInDays),
    status: 'ACTIVE',
    createdAt: new Date(0),
    medicine: DOLO,
    ...over,
  };
}

function setup() {
  const db = new FakeDb();
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const service = new InventoryAlertService(db.client(), audit as any);
  db.tables.medicineEntity.push({ id: 'med_dolo', ...DOLO }, { id: 'med_azee', canonicalName: 'Azee', strength: '500 mg' });
  db.tables.user.push(
    { id: 'u_manager', pharmacyId: PH, role: 'PHARMACY_ADMIN', isActive: true },
    { id: 'u_staff', pharmacyId: PH, role: 'PHARMACY_STAFF', isActive: true },
    { id: 'u_left', pharmacyId: PH, role: 'PHARMACY_STAFF', isActive: false },
    { id: 'u_patient', pharmacyId: null, role: 'PUBLIC', isActive: true },
    { id: 'u_other', pharmacyId: OTHER, role: 'PHARMACY_ADMIN', isActive: true },
  );
  const put = (...rows: Array<ReturnType<typeof batch>>) => {
    for (const { medicine: _m, ...row } of rows) db.tables.stockBatch.push(row);
  };
  return { db, service, audit, put };
}

const keys = (conds: Array<{ dedupeKey: string }>) => conds.map((c) => c.dedupeKey.replace(/:b\d+/, ':<batch>')).sort();

describe('alert conditions', () => {
  const S = DEFAULT_ALERT_SETTINGS;
  const now = new Date();

  it('puts each batch in the tightest expiry window only: 30, 60 or 90 days', () => {
    const conds = InventoryAlertService.conditionsFor(
      [batch('m1', 50, 20), batch('m2', 50, 45), batch('m3', 50, 80), batch('m4', 50, 200)],
      S,
      now,
    );
    expect(conds.map((c) => [c.type, c.windowDays])).toEqual([
      ['EXPIRING_SOON', 30],
      ['EXPIRING_SOON', 60],
      ['EXPIRING_SOON', 90],
    ]);
  });

  it('flags expired stock as EXPIRED (not expiring), and counts it out of the sellable total', () => {
    const conds = InventoryAlertService.conditionsFor([batch('m1', 500, -1)], S, now);
    expect(keys(conds)).toEqual(['expired:<batch>', 'oos:m1']);
  });

  it('raises low stock at or below the threshold, out of stock at zero — never both', () => {
    expect(keys(InventoryAlertService.conditionsFor([batch('m1', 10, 300)], S, now))).toEqual(['low:m1']);
    expect(keys(InventoryAlertService.conditionsFor([batch('m1', 11, 300)], S, now))).toEqual([]);
    expect(keys(InventoryAlertService.conditionsFor([batch('m1', 0, 300)], S, now))).toEqual(['oos:m1']);
  });

  it('does not count quarantined or recalled stock as sellable', () => {
    const conds = InventoryAlertService.conditionsFor([batch('m1', 100, 300, { status: 'QUARANTINED' }), batch('m1', 4, 300)], S, now);
    expect(keys(conds)).toEqual(['low:m1']);
  });

  it('stays quiet about depleted batches', () => {
    const conds = InventoryAlertService.conditionsFor([batch('m1', 0, 10), batch('m1', 0, -5), batch('m1', 50, 300)], S, now);
    expect(conds).toEqual([]);
  });

  it('honours the pharmacy\'s settings', () => {
    const b = [batch('m1', 3, 20), batch('m2', 0, 300), batch('m3', 40, -2)];
    const off = { ...S, lowStockEnabled: false, outOfStockEnabled: false, expiryEnabled: false, expiredEnabled: false };
    expect(InventoryAlertService.conditionsFor(b, off, now)).toEqual([]);
    const custom = InventoryAlertService.conditionsFor([batch('m1', 50, 10)], { ...S, expiryWindowsDays: [7, 14] }, now);
    expect(custom.map((c) => c.windowDays)).toEqual([14]);
    expect(keys(InventoryAlertService.conditionsFor([batch('m1', 25, 300)], { ...S, lowStockThreshold: 30 }, now))).toEqual(['low:m1']);
  });
});

describe('alert evaluation — scheduled, deduplicated', () => {
  it('opens each alert once and notifies the pharmacy\'s active portal users once, however often it runs', async () => {
    const { db, service, put } = setup();
    put(batch('med_dolo', 5, 20));

    const first = await service.evaluatePharmacy(PH);
    const second = await service.evaluatePharmacy(PH);
    await service.evaluatePharmacy(PH);

    expect(first).toEqual({ opened: 2, reopened: 0, resolved: 0, notified: 2 }); // low + expiring-30
    expect(second).toEqual({ opened: 0, reopened: 0, resolved: 0, notified: 0 });
    expect(db.tables.inventoryAlert.map((a) => a.type).sort()).toEqual(['EXPIRING_SOON', 'LOW_STOCK']);
    // 2 alerts × 2 active portal users; never the departed user, a patient, or another pharmacy.
    expect(db.tables.signalNotification).toHaveLength(4);
    expect(new Set(db.tables.signalNotification.map((x) => x.userId))).toEqual(new Set(['u_manager', 'u_staff']));
    expect(db.tables.signalNotification.every((x) => x.dedupeKey.startsWith('inventory:alert:'))).toBe(true);
  });

  it('resolves an alert when the condition clears and notifies again only if it recurs', async () => {
    const { db, service, put } = setup();
    put(batch('med_dolo', 5, 300));
    await service.evaluatePharmacy(PH);
    const alert = db.tables.inventoryAlert[0];
    expect(alert.state).toBe('OPEN');

    db.tables.stockBatch[0].quantity = 500; // restocked
    expect(await service.evaluatePharmacy(PH)).toEqual(expect.objectContaining({ resolved: 1 }));
    expect(db.tables.inventoryAlert[0].state).toBe('RESOLVED');

    db.tables.stockBatch[0].quantity = 3; // low again later: a new episode
    expect(await service.evaluatePharmacy(PH, new Date(Date.now() + 1000))).toEqual(
      expect.objectContaining({ reopened: 1, notified: 1 }),
    );
    expect(db.tables.inventoryAlert).toHaveLength(1); // same row, reopened
    expect(db.tables.signalNotification).toHaveLength(4); // 2 users × 2 episodes
  });

  it('keeps an acknowledged alert quiet until it clears', async () => {
    const { db, service, put } = setup();
    put(batch('med_dolo', 0, 300));
    await service.evaluatePharmacy(PH);
    const alert = db.tables.inventoryAlert[0];
    await service.acknowledge(PH, alert.id, MANAGER);
    await service.evaluatePharmacy(PH);
    expect(db.tables.inventoryAlert[0].state).toBe('ACKNOWLEDGED');
    expect(db.tables.signalNotification).toHaveLength(2);
    expect((await service.list(PH)).map((a) => [a.type, a.state, a.severity])).toEqual([['OUT_OF_STOCK', 'ACKNOWLEDGED', 'critical']]);
  });

  it('escalates from the 60-day to the 30-day window as one new alert', async () => {
    const { db, service, put } = setup();
    put(batch('med_dolo', 50, 45));
    await service.evaluatePharmacy(PH);
    db.tables.stockBatch[0].expiryDate = daysFromToday(25);
    await service.evaluatePharmacy(PH);
    expect(db.tables.inventoryAlert.map((a) => [a.windowDays, a.state])).toEqual([
      [60, 'RESOLVED'],
      [30, 'OPEN'],
    ]);
  });

  it('keeps pharmacies apart', async () => {
    const { db, service, put } = setup();
    put(batch('med_dolo', 0, 300, { pharmacyId: OTHER }));
    const totals = await service.evaluateAll();
    expect(totals.pharmacies).toBe(1);
    expect(db.tables.inventoryAlert[0].pharmacyId).toBe(OTHER);
    expect(db.tables.signalNotification.map((x) => x.userId)).toEqual(['u_other']);
    expect(await service.list(PH)).toEqual([]);
    await expect(service.acknowledge(PH, db.tables.inventoryAlert[0].id, MANAGER)).rejects.toThrow(NotFoundException);
  });

  it('never throws out of a scheduled run', async () => {
    const { service } = setup();
    jest.spyOn((service as any).prisma.stockBatch, 'findMany').mockRejectedValueOnce(new Error('db down'));
    await expect(service.evaluatePharmacy(PH)).resolves.toEqual({ opened: 0, reopened: 0, resolved: 0, notified: 0 });
  });
});

describe('alert settings', () => {
  it('stores per-pharmacy settings, validates them, and re-evaluates immediately', async () => {
    const { db, service, audit, put } = setup();
    put(batch('med_dolo', 25, 300));
    await service.evaluatePharmacy(PH);
    expect(db.tables.inventoryAlert).toHaveLength(0);

    await expect(service.updateSettings(PH, { lowStockThreshold: -1 }, MANAGER)).rejects.toThrow(BadRequestException);
    await expect(service.updateSettings(PH, { expiryWindowsDays: [] }, MANAGER)).rejects.toThrow(BadRequestException);
    await expect(service.updateSettings(PH, { expiryWindowsDays: [30, 400] }, MANAGER)).rejects.toThrow(BadRequestException);

    const saved = await service.updateSettings(PH, { lowStockThreshold: 30, expiryWindowsDays: [90, 30, 30] }, MANAGER);
    expect(saved).toEqual(expect.objectContaining({ lowStockThreshold: 30, expiryWindowsDays: [30, 90] }));
    expect(db.tables.inventoryAlert.map((a) => a.type)).toEqual(['LOW_STOCK']);
    expect(audit.write).toHaveBeenCalledWith(MANAGER.id, 'inventory.alerts.settings', 'Inventory', PH, expect.anything(), undefined);
    expect(await service.getSettings(OTHER)).toEqual(DEFAULT_ALERT_SETTINGS);
  });
});

describe('alert scheduler', () => {
  it('does not start timers under test, and runs expiry before alerts on each tick', async () => {
    const calls: string[] = [];
    const ledger = { expireDueBatches: jest.fn(async () => (calls.push('expire'), 2)) };
    const alerts = { evaluateAll: jest.fn(async () => (calls.push('alerts'), { pharmacies: 1, opened: 1, reopened: 0, resolved: 0, notified: 2 })) };
    const scheduler = new InventoryAlertScheduler(ledger as any, alerts as any);
    scheduler.onModuleInit();
    expect((scheduler as any).timer).toBeNull();
    expect(await scheduler.tick()).toEqual(expect.objectContaining({ expired: 2, opened: 1 }));
    expect(calls).toEqual(['expire', 'alerts']);
  });

  it('skips a tick while the previous one is still running', async () => {
    let release!: () => void;
    const ledger = { expireDueBatches: jest.fn(() => new Promise<number>((r) => (release = () => r(0)))) };
    const alerts = { evaluateAll: jest.fn(async () => ({ pharmacies: 0, opened: 0, reopened: 0, resolved: 0, notified: 0 })) };
    const scheduler = new InventoryAlertScheduler(ledger as any, alerts as any);
    const first = scheduler.tick();
    expect(await scheduler.tick()).toBeNull();
    release();
    await first;
    expect(ledger.expireDueBatches).toHaveBeenCalledTimes(1);
  });
});
