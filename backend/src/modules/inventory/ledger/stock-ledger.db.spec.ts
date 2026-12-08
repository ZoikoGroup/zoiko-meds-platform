import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { daysFromToday } from '../__fixtures__/fake-prisma';
import { PurchaseInvoiceService } from '../invoices/purchase-invoice.service';
import { AvailabilitySyncService } from './availability-sync.service';
import { InsufficientStockException, StockLedgerService } from './stock-ledger.service';
import { StockLocks } from './stock-locks';

/**
 * The ledger against a real PostgreSQL: row locks, the advisory lock, the
 * CHECK constraints, the unique-index idempotency race and the raw-SQL enum
 * cast — everything the in-memory fake can only model.
 *
 * Opt-in, because it needs a migrated database it may write to:
 *
 *   INVENTORY_DB_TEST_URL=postgresql://…/scratch_db npx jest stock-ledger.db
 *
 * Point it at a disposable database, never a shared one. It creates its own
 * pharmacy and medicines under random ids and deletes them afterwards.
 */
const URL = process.env.INVENTORY_DB_TEST_URL;
const describeDb = URL ? describe : describe.skip;

describeDb('StockLedgerService on PostgreSQL', () => {
  jest.setTimeout(120_000);

  const run = randomUUID().slice(0, 8);
  const PH = `ph_dbspec_${run}`;
  const MED = `med_dbspec_${run}`;
  const MED2 = `med2_dbspec_${run}`;
  const ACTOR = { id: `actor_${run}`, role: 'PHARMACY_ADMIN' };
  let prisma: PrismaClient;
  let ledger: StockLedgerService;
  let invoices: PurchaseInvoiceService;
  const locks = new StockLocks();

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: URL } } });
    await prisma.$connect();
    const sync = new AvailabilitySyncService(
      { inventoryBecameAvailable: jest.fn(), inventoryBecameUnavailable: jest.fn() } as any,
      { linkPendingSaves: jest.fn().mockResolvedValue(0) } as any,
    );
    const audit = { write: jest.fn().mockResolvedValue(undefined) };
    ledger = new StockLedgerService(prisma as any, locks, sync, audit as any, { evaluatePharmacy: jest.fn() } as any);
    invoices = new PurchaseInvoiceService(prisma as any, { isConfigured: () => false } as any, {} as any, ledger, locks, sync);
    await prisma.pharmacy.create({ data: { id: PH, name: `DB spec pharmacy ${run}` } });
    await prisma.medicineEntity.createMany({
      data: [
        { id: MED, canonicalName: `Dbspecol ${run}`, strength: '500 mg' },
        { id: MED2, canonicalName: `Dbspecin ${run}`, strength: '10 mg' },
      ],
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    const where = { pharmacyId: PH };
    await prisma.stockAllocation.deleteMany({ where: { deduction: where } });
    await prisma.stockReversal.deleteMany({ where: { deduction: where } });
    await prisma.stockDeduction.deleteMany({ where });
    await prisma.stockMovement.deleteMany({ where });
    await prisma.purchaseInvoiceLine.deleteMany({ where: { invoice: where } });
    await prisma.purchaseInvoice.deleteMany({ where });
    await prisma.stockBatch.deleteMany({ where });
    await prisma.supplier.deleteMany({ where });
    await prisma.inventorySignal.deleteMany({ where });
    await prisma.availabilitySignal.deleteMany({ where });
    await prisma.pharmacy.deleteMany({ where: { id: PH } });
    await prisma.medicineEntity.deleteMany({ where: { id: { in: [MED, MED2] } } });
    await prisma.$disconnect();
  });

  const receive = (batchNumber: string, quantity: number, expiry: number, medicineId = MED) =>
    ledger.receiveManual(PH, { medicineId, batchNumber, quantity, expiryDate: daysFromToday(expiry) }, 'DB spec', ACTOR);
  const onHand = async (medicineId = MED) =>
    (await prisma.stockBatch.aggregate({ where: { pharmacyId: PH, medicineId }, _sum: { quantity: true } }))._sum.quantity ?? 0;

  it('reads batch status through the raw lock query as the enum value', async () => {
    await receive('ENUM1', 5, 200, MED2);
    await prisma.stockBatch.updateMany({ where: { pharmacyId: PH, batchNumber: 'ENUM1' }, data: { status: 'QUARANTINED' } });
    const rows = await prisma.$transaction((tx) => locks.lockMedicineBatches(tx, PH, MED2));
    expect(rows.map((r) => r.status)).toEqual(['QUARANTINED']);
    await expect(
      ledger.deduct(PH, { idempotencyKey: `enum-${run}`, referenceType: 'SALE', lines: [{ medicineId: MED2, quantity: 1 }] }, ACTOR),
    ).rejects.toThrow(InsufficientStockException);
  });

  it('serialises concurrent deductions with row locks: no oversell, no negative stock, FEFO kept', async () => {
    await receive('SOON', 16, 30);
    await receive('LATE', 24, 300);

    const outcomes = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        ledger
          .deduct(PH, { idempotencyKey: `conc-${run}-${i}`, referenceType: 'SALE', lines: [{ medicineId: MED, quantity: 3 }] }, ACTOR)
          .then(() => 'ok')
          .catch((e) => (e instanceof InsufficientStockException ? 'short' : `error: ${e.message}`)),
      ),
    );

    expect(outcomes.filter((o) => o.startsWith('error'))).toEqual([]);
    expect(outcomes.filter((o) => o === 'ok')).toHaveLength(13); // 13 × 3 = 39 of 40
    expect(await onHand()).toBe(1);
    const soon = await prisma.stockBatch.findFirstOrThrow({ where: { pharmacyId: PH, batchNumber: 'SOON' } });
    expect(soon.quantity).toBe(0); // the soonest expiry was emptied first
    const moved = await prisma.stockMovement.aggregate({ where: { pharmacyId: PH, medicineId: MED, type: 'DEDUCTION' }, _sum: { quantityDelta: true } });
    expect(moved._sum.quantityDelta).toBe(-39);
  });

  it('collapses a raced idempotency key into one deduction (unique index)', async () => {
    await receive('IDEM', 10, 200, MED2);
    const req = { idempotencyKey: `race-${run}`, referenceType: 'SALE' as const, lines: [{ medicineId: MED2, quantity: 4 }] };
    const results = await Promise.all(Array.from({ length: 5 }, () => ledger.deduct(PH, req, ACTOR)));
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect(await prisma.stockDeduction.count({ where: { pharmacyId: PH, idempotencyKey: req.idempotencyKey } })).toBe(1);
    expect((await prisma.stockBatch.findFirstOrThrow({ where: { pharmacyId: PH, batchNumber: 'IDEM' } })).quantity).toBe(6);
  });

  it('restores a cancelled sale once, even when two cancellations race', async () => {
    const sale = await ledger.deduct(PH, { idempotencyKey: `cancel-src-${run}`, referenceType: 'SALE', lines: [{ medicineId: MED2, quantity: 2 }] }, ACTOR);
    const before = await onHand(MED2);
    const outcomes = await Promise.all(
      ['a', 'b'].map((k) =>
        ledger
          .reverse(PH, sale.id, { idempotencyKey: `cancel-${run}-${k}`, kind: 'CANCELLATION' }, ACTOR)
          .then(() => 'ok')
          .catch((e) => e.getStatus?.() ?? e.message),
      ),
    );
    expect(outcomes.sort()).toEqual([409, 'ok']);
    expect(await onHand(MED2)).toBe(before + 2);
  });

  it('serialises concurrent receipts of the same new batch with the advisory lock', async () => {
    await Promise.all(Array.from({ length: 6 }, () => receive('RCPT', 5, 250)));
    const rows = await prisma.stockBatch.findMany({ where: { pharmacyId: PH, batchNumber: 'RCPT' } });
    expect(rows).toHaveLength(1);
    expect(rows[0].quantity).toBe(30);
  });

  it('approves an invoice exactly once under concurrent approvals', async () => {
    const supplier = await prisma.supplier.create({ data: { pharmacyId: PH, name: `DB Supplier ${run}`, normalizedName: `db supplier ${run}` } });
    const invoice = await prisma.purchaseInvoice.create({
      data: {
        pharmacyId: PH,
        source: 'MANUAL',
        status: 'PENDING_REVIEW',
        supplierId: supplier.id,
        supplierName: supplier.name,
        invoiceNumber: `DB-${run}`,
        normalizedInvoiceNumber: `DB${run}`.toUpperCase(),
        lines: {
          create: [{ lineNo: 1, medicineId: MED, matchStatus: 'CONFIRMED', batchNumber: 'INV1', expiryDate: daysFromToday(400), quantity: 7 }],
        },
      },
    });
    const outcomes = await Promise.all(
      [1, 2, 3].map(() => invoices.approve(PH, invoice.id, {}, ACTOR).then(() => 'ok').catch((e) => e.getStatus?.() ?? e.message)),
    );
    expect(outcomes.sort()).toEqual([409, 409, 'ok']);
    expect((await prisma.stockBatch.findFirstOrThrow({ where: { pharmacyId: PH, batchNumber: 'INV1' } })).quantity).toBe(7);
    expect(await prisma.stockMovement.count({ where: { pharmacyId: PH, referenceId: invoice.id } })).toBe(1);
  });

  it('is backed by CHECK constraints even if application code were bypassed', async () => {
    const batch = await prisma.stockBatch.findFirstOrThrow({ where: { pharmacyId: PH, batchNumber: 'LATE' } });
    await expect(prisma.stockBatch.update({ where: { id: batch.id }, data: { quantity: -1 } })).rejects.toThrow(/StockBatch_quantity_nonnegative/);
    await expect(
      prisma.inventoryAlertSetting.create({ data: { pharmacyId: PH, lowStockThreshold: -5 } }),
    ).rejects.toThrow(/InventoryAlertSetting_threshold_nonnegative/);
  });

  it('publishes the derived availability band to the existing signal table', async () => {
    const signal = await prisma.availabilitySignal.findUniqueOrThrow({ where: { medicineId_pharmacyId: { medicineId: MED, pharmacyId: PH } } });
    // 1 + 30 + 7 sellable units > default threshold 10 → available
    expect(signal.confidence).toBe('HIGH');
    const latest = await prisma.inventorySignal.findFirstOrThrow({ where: { pharmacyId: PH, medicineId: MED }, orderBy: { reportedAt: 'desc' } });
    expect(latest.quantityOnHand).toBe(38);
  });
});
