import { AvailabilityConfidence } from '@prisma/client';
import { PharmacyService } from '../../pharmacy/pharmacy.service';
import { FakeDb, FakeLocks, daysFromToday } from '../__fixtures__/fake-prisma';
import { AvailabilitySyncService } from './availability-sync.service';
import { StockLedgerService } from './stock-ledger.service';

/**
 * Batch stock must reach patients through the availability contract that
 * already exists — the same AvailabilitySignal rows, read by the same
 * PharmacyService.getInventory the portal and patient search use — and must
 * read exactly like a status a pharmacist set by hand.
 */
const PH = 'ph_apollo';
const ACTOR = { id: 'user_staff', role: 'PHARMACY_STAFF' };

function setup() {
  const db = new FakeDb();
  const prisma = db.client();
  const sync = new AvailabilitySyncService(
    { inventoryBecameAvailable: jest.fn(), inventoryBecameUnavailable: jest.fn() } as any,
    { linkPendingSaves: jest.fn().mockResolvedValue(0) } as any,
  );
  const ledger = new StockLedgerService(prisma, new FakeLocks(db), sync, { write: jest.fn() } as any, { evaluatePharmacy: jest.fn() } as any);
  // The existing reader, unchanged. Only its Prisma dependency is used by getInventory.
  const pharmacy = new PharmacyService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
  db.tables.medicineEntity.push(
    { id: 'med_dolo', canonicalName: 'Dolo', genericName: 'Paracetamol', brandNames: ['Dolo'], strength: '650 mg', dosageForm: 'Tablet', isSuppressed: false },
    { id: 'med_azee', canonicalName: 'Azee', genericName: 'Azithromycin', brandNames: [], strength: '500 mg', dosageForm: 'Tablet', isSuppressed: false },
    { id: 'med_manual', canonicalName: 'Crocin', genericName: 'Paracetamol', brandNames: [], strength: '500 mg', dosageForm: 'Tablet', isSuppressed: false },
  );
  const receive = (medicineId: string, batchNumber: string, quantity: number, expiry = 300) =>
    ledger.receiveManual(PH, { medicineId, batchNumber, quantity, expiryDate: daysFromToday(expiry) }, 'Opening stock', ACTOR);
  const statusOf = async (medicineId: string) => (await pharmacy.getInventory(PH)).find((r) => r.medicineId === medicineId)?.status;
  return { db, ledger, pharmacy, receive, statusOf };
}

describe('availability consistency — batch stock through the existing inventory API', () => {
  it('reads back as the same three statuses the portal status picker writes', async () => {
    const { ledger, receive, statusOf } = setup();
    await receive('med_dolo', 'A', 25);
    expect(await statusOf('med_dolo')).toBe('available');
    await ledger.deduct(PH, { idempotencyKey: 'k1', referenceType: 'SALE', lines: [{ medicineId: 'med_dolo', quantity: 20 }] }, ACTOR);
    expect(await statusOf('med_dolo')).toBe('limited');
    await ledger.deduct(PH, { idempotencyKey: 'k2', referenceType: 'SALE', lines: [{ medicineId: 'med_dolo', quantity: 5 }] }, ACTOR);
    expect(await statusOf('med_dolo')).toBe('out-of-stock');
  });

  it('lists a batch-tracked medicine alongside manually maintained ones, in the same shape', async () => {
    const { db, receive, pharmacy } = setup();
    db.tables.availabilitySignal.push({ id: 'sig_manual', medicineId: 'med_manual', pharmacyId: PH, confidence: 'MODERATE', computedAt: new Date(), requiresConfirmation: false, freshnessMinutes: null });
    await receive('med_azee', 'Z', 50);
    const rows = await pharmacy.getInventory(PH);
    const azee = rows.find((r) => r.medicineId === 'med_azee')!;
    const manual = rows.find((r) => r.medicineId === 'med_manual')!;
    expect(Object.keys(azee).sort()).toEqual(Object.keys(manual).sort());
    expect(azee).toEqual(expect.objectContaining({ name: 'Azee', status: 'available', confidence: 'high', strength: '500 mg' }));
    expect(manual).toEqual(expect.objectContaining({ status: 'limited', confidence: 'moderate' }));
    expect(JSON.stringify(rows)).not.toMatch(/quantity/i); // no counts on the availability contract
  });

  it('never publishes a band the patient surfaces filter or misread', async () => {
    const { db, ledger, receive } = setup();
    await receive('med_dolo', 'A', 5);
    await receive('med_azee', 'Z', 500);
    await ledger.deduct(PH, { idempotencyKey: 'k3', referenceType: 'SALE', lines: [{ medicineId: 'med_dolo', quantity: 5 }] }, ACTOR);
    const bands = db.tables.availabilitySignal.map((s) => s.confidence);
    const published: string[] = [AvailabilityConfidence.HIGH, AvailabilityConfidence.MODERATE, AvailabilityConfidence.LOW];
    expect(bands.every((b) => published.includes(b))).toBe(true);
  });

  it('takes expired stock off what patients are told, even before the expiry job runs', async () => {
    const { db, receive, statusOf, ledger } = setup();
    await receive('med_dolo', 'A', 50);
    db.tables.stockBatch[0].expiryDate = daysFromToday(-1); // date passed, status still ACTIVE
    await receive('med_dolo', 'B', 3); // any movement re-derives
    expect(await statusOf('med_dolo')).toBe('limited'); // 3 sellable, not 53
    await ledger.expireDueBatches();
    expect(db.tables.stockBatch[0].status).toBe('EXPIRED');
    expect(await statusOf('med_dolo')).toBe('limited');
  });
});
