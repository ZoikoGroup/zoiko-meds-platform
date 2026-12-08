import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { FakeDb, FakeLocks, daysFromToday } from '../__fixtures__/fake-prisma';
import { AvailabilitySyncService } from './availability-sync.service';
import { InsufficientStockException, StockLedgerService, planRestore } from './stock-ledger.service';

const PH = 'ph_apollo';
const OTHER = 'ph_other';
const ACTOR = { id: 'user_pharmacist', role: 'PHARMACY_STAFF' };

function setup() {
  const db = new FakeDb();
  const prisma = db.client();
  const notifications = { inventoryBecameAvailable: jest.fn(), inventoryBecameUnavailable: jest.fn() };
  const savedLink = { linkPendingSaves: jest.fn().mockResolvedValue(0) };
  const sync = new AvailabilitySyncService(notifications as any, savedLink as any);
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const alerts = { evaluatePharmacy: jest.fn().mockResolvedValue({}) };
  const ledger = new StockLedgerService(prisma, new FakeLocks(db), sync, audit as any, alerts as any);

  db.tables.medicineEntity.push(
    { id: 'med_dolo', canonicalName: 'Dolo', strength: '650 mg', isSuppressed: false },
    { id: 'med_azee', canonicalName: 'Azee', strength: '500 mg', isSuppressed: false },
    { id: 'med_manual', canonicalName: 'Crocin', strength: '500 mg', isSuppressed: false },
  );
  return { db, prisma, ledger, notifications, savedLink, audit, alerts };
}

async function receive(
  ledger: StockLedgerService,
  medicineId: string,
  batchNumber: string,
  quantity: number,
  expiryInDays: number,
  pharmacyId = PH,
  price?: number,
) {
  return ledger.receiveManual(
    pharmacyId,
    {
      medicineId,
      batchNumber,
      quantity,
      expiryDate: daysFromToday(expiryInDays),
      purchasePrice: price === undefined ? null : new Prisma.Decimal(price),
    },
    'Opening stock',
    { id: 'user_manager', role: 'PHARMACY_ADMIN' },
  );
}

const qty = (db: FakeDb, batchNumber: string, pharmacyId = PH) =>
  db.tables.stockBatch.find((b) => b.batchNumber === batchNumber && b.pharmacyId === pharmacyId)?.quantity;

describe('StockLedgerService — batches and receipts', () => {
  it('keeps multiple batches of the same medicine as separate rows', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'A1', 10, 30);
    await receive(ledger, 'med_dolo', 'b2', 40, 400);
    expect(db.tables.stockBatch.filter((b) => b.medicineId === 'med_dolo').map((b) => [b.batchNumber, b.quantity])).toEqual([
      ['A1', 10],
      ['B2', 40], // batch numbers are stored normalised
    ]);
    expect(db.tables.stockMovement.map((m) => [m.type, m.quantityDelta, m.balanceAfter])).toEqual([
      ['RECEIPT', 10, 10],
      ['RECEIPT', 40, 40],
    ]);
  });

  it('adds a repeat receipt of the same batch into it, averaging the cost', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'A1', 10, 300, PH, 10);
    await receive(ledger, 'med_dolo', 'a1', 30, 300, PH, 14);
    const row = db.tables.stockBatch.find((b) => b.batchNumber === 'A1')!;
    expect(row.quantity).toBe(40);
    expect(row.receivedQuantity).toBe(40);
    expect(row.purchasePrice.toFixed(4)).toBe('13.0000');
  });

  it('refuses a repeat receipt whose expiry contradicts the recorded batch', async () => {
    const { ledger } = setup();
    await receive(ledger, 'med_dolo', 'A1', 10, 300);
    await expect(receive(ledger, 'med_dolo', 'A1', 5, 200)).rejects.toThrow(ConflictException);
  });

  it('refuses to receive an already-expired batch', async () => {
    const { ledger, db } = setup();
    await expect(receive(ledger, 'med_dolo', 'OLD', 10, -1)).rejects.toThrow(/already expired/);
    expect(db.tables.stockBatch).toHaveLength(0);
    expect(db.tables.stockMovement).toHaveLength(0);
  });
});

describe('StockLedgerService — FEFO deduction', () => {
  it('deducts from the soonest-expiring sellable batch first, across batches', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'LATE', 100, 500);
    await receive(ledger, 'med_dolo', 'SOON', 5, 20);
    await receive(ledger, 'med_dolo', 'MID', 10, 100);

    const result = await ledger.deduct(
      PH,
      { idempotencyKey: 'sale-0001', referenceType: 'SALE', lines: [{ medicineId: 'med_dolo', quantity: 12 }] },
      ACTOR,
    );

    expect(result.allocations.map((a) => [a.batchNumber, a.quantity])).toEqual([
      ['SOON', 5], // expires in 20 days: drawn first
      ['MID', 7], // then the 100-day batch; LATE untouched
    ]);
    expect(qty(db, 'SOON')).toBe(0);
    expect(qty(db, 'MID')).toBe(3);
    expect(qty(db, 'LATE')).toBe(100);
    const out = db.tables.stockMovement.filter((m) => m.type === 'DEDUCTION');
    expect(out.map((m) => [m.quantityDelta, m.referenceType, m.referenceId])).toEqual([
      [-5, 'STOCK_DEDUCTION', result.id],
      [-7, 'STOCK_DEDUCTION', result.id],
    ]);
    expect(out.every((m) => m.reason === 'Confirmed sale')).toBe(true);
  });

  it('rejects expired batches: an expired batch is never drawn from, even when it is the only stock', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'GOOD', 3, 30);
    // An expired batch already on the shelf (received before it expired).
    db.tables.stockBatch.push({
      id: 'b_expired', pharmacyId: PH, medicineId: 'med_dolo', batchNumber: 'EXP', quantity: 500,
      receivedQuantity: 500, expiryDate: daysFromToday(-2), status: 'ACTIVE', createdAt: new Date(0),
      purchasePrice: null, sellingPrice: null,
    });

    await expect(
      ledger.deduct(PH, { idempotencyKey: 'sale-0002', referenceType: 'SALE', lines: [{ medicineId: 'med_dolo', quantity: 4 }] }, ACTOR),
    ).rejects.toThrow(InsufficientStockException);
    expect(qty(db, 'EXP')).toBe(500);
    expect(qty(db, 'GOOD')).toBe(3);
  });

  it('prevents negative stock and deducts nothing when any line cannot be met (all-or-nothing)', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'D1', 10, 100);
    await receive(ledger, 'med_azee', 'Z1', 2, 100);

    const err = await ledger
      .deduct(
        PH,
        {
          idempotencyKey: 'sale-0003',
          referenceType: 'SALE',
          lines: [
            { medicineId: 'med_dolo', quantity: 5 },
            { medicineId: 'med_azee', quantity: 3 },
          ],
        },
        ACTOR,
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(InsufficientStockException);
    expect(err.getResponse()).toEqual(expect.objectContaining({ code: 'INSUFFICIENT_STOCK', medicineId: 'med_azee', requested: 3, available: 2 }));
    expect(qty(db, 'D1')).toBe(10); // the satisfiable line was rolled back too
    expect(db.tables.stockDeduction).toHaveLength(0);
    expect(db.tables.stockMovement.filter((m) => m.type === 'DEDUCTION')).toHaveLength(0);
  });

  it('is idempotent: retrying with the same key returns the original deduction and deducts once', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'D1', 10, 100);
    const req = { idempotencyKey: 'pos-77', referenceType: 'POS' as const, lines: [{ medicineId: 'med_dolo', quantity: 4 }] };

    const first = await ledger.deduct(PH, req, ACTOR);
    const second = await ledger.deduct(PH, req, ACTOR);

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.id).toBe(first.id);
    expect(qty(db, 'D1')).toBe(6);
    expect(db.tables.stockDeduction).toHaveLength(1);
  });

  it('refuses to reuse an idempotency key for a different request', async () => {
    const { ledger } = setup();
    await receive(ledger, 'med_dolo', 'D1', 10, 100);
    await ledger.deduct(PH, { idempotencyKey: 'pos-78', referenceType: 'POS', lines: [{ medicineId: 'med_dolo', quantity: 1 }] }, ACTOR);
    await expect(
      ledger.deduct(PH, { idempotencyKey: 'pos-78', referenceType: 'POS', lines: [{ medicineId: 'med_dolo', quantity: 2 }] }, ACTOR),
    ).rejects.toThrow(/already used for a different deduction/);
  });

  it('handles concurrent deductions without overselling or going negative', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'C1', 8, 50);
    await receive(ledger, 'med_dolo', 'C2', 12, 200);

    const attempts = Array.from({ length: 10 }, (_, i) =>
      ledger
        .deduct(PH, { idempotencyKey: `conc-${i}`, referenceType: 'SALE', lines: [{ medicineId: 'med_dolo', quantity: 3 }] }, ACTOR)
        .then(() => 'ok')
        .catch((e) => (e instanceof InsufficientStockException ? 'short' : `error:${e.message}`)),
    );
    const outcomes = await Promise.all(attempts);

    expect(outcomes.filter((o) => o === 'ok')).toHaveLength(6); // 6 × 3 = 18 of 20
    expect(outcomes.filter((o) => o === 'short')).toHaveLength(4);
    expect(qty(db, 'C1')! + qty(db, 'C2')!).toBe(2);
    expect(db.tables.stockBatch.every((b) => b.quantity >= 0)).toBe(true);
    const deducted = db.tables.stockMovement.filter((m) => m.type === 'DEDUCTION').reduce((s, m) => s - m.quantityDelta, 0);
    expect(deducted).toBe(18);
  });

  it('collapses concurrent retries of the same key into one deduction', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'D1', 10, 100);
    const req = { idempotencyKey: 'dup-race', referenceType: 'SALE' as const, lines: [{ medicineId: 'med_dolo', quantity: 2 }] };
    const results = await Promise.all([ledger.deduct(PH, req, ACTOR), ledger.deduct(PH, req, ACTOR), ledger.deduct(PH, req, ACTOR)]);
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect(qty(db, 'D1')).toBe(8);
  });
});

describe('StockLedgerService — cancellations and returns', () => {
  async function sold() {
    const ctx = setup();
    await receive(ctx.ledger, 'med_dolo', 'SOON', 5, 20);
    await receive(ctx.ledger, 'med_dolo', 'LATE', 20, 300);
    const sale = await ctx.ledger.deduct(
      PH,
      { idempotencyKey: 'order-9001', referenceType: 'FULFILMENT', referenceId: 'ORD-9001', lines: [{ medicineId: 'med_dolo', quantity: 8 }] },
      ACTOR,
    );
    return { ...ctx, sale };
  }

  it('restores every unit to the batches it came from on cancellation', async () => {
    const { db, ledger, sale } = await sold();
    expect([qty(db, 'SOON'), qty(db, 'LATE')]).toEqual([0, 17]);

    const result = await ledger.reverse(PH, sale.id, { idempotencyKey: 'cancel-9001', kind: 'CANCELLATION' }, ACTOR);

    expect(result.status).toBe('REVERSED');
    expect([qty(db, 'SOON'), qty(db, 'LATE')]).toEqual([5, 20]);
    const back = db.tables.stockMovement.filter((m) => m.type === 'REVERSAL');
    expect(back.map((m) => m.quantityDelta).sort()).toEqual([3, 5]);
    expect(back.every((m) => m.reason === 'Order cancelled' && m.referenceType === 'STOCK_REVERSAL')).toBe(true);
  });

  it('restores a partial return to the longest-dated batch first and marks it partially reversed', async () => {
    const { db, ledger, sale } = await sold();
    const result = await ledger.reverse(
      PH,
      sale.id,
      { idempotencyKey: 'return-1', kind: 'RETURN', reason: 'Unopened strip returned', lines: [{ medicineId: 'med_dolo', quantity: 4 }] },
      ACTOR,
    );
    expect(result.status).toBe('PARTIALLY_REVERSED');
    expect([qty(db, 'SOON'), qty(db, 'LATE')]).toEqual([1, 20]);
  });

  it('refuses to restore more than was deducted, across several returns', async () => {
    const { ledger, sale } = await sold();
    await ledger.reverse(PH, sale.id, { idempotencyKey: 'return-a', kind: 'RETURN', lines: [{ medicineId: 'med_dolo', quantity: 6 }] }, ACTOR);
    await expect(
      ledger.reverse(PH, sale.id, { idempotencyKey: 'return-b', kind: 'RETURN', lines: [{ medicineId: 'med_dolo', quantity: 3 }] }, ACTOR),
    ).rejects.toThrow(/Only 2 units/);
  });

  it('treats a repeated reversal key as a no-op', async () => {
    const { db, ledger, sale } = await sold();
    await ledger.reverse(PH, sale.id, { idempotencyKey: 'cancel-x', kind: 'CANCELLATION' }, ACTOR);
    const again = await ledger.reverse(PH, sale.id, { idempotencyKey: 'cancel-x', kind: 'CANCELLATION' }, ACTOR);
    expect(again.replayed).toBe(true);
    expect([qty(db, 'SOON'), qty(db, 'LATE')]).toEqual([5, 20]);
  });

  it('requires lines for a return', async () => {
    const { ledger, sale } = await sold();
    await expect(ledger.reverse(PH, sale.id, { idempotencyKey: 'ret-nolines', kind: 'RETURN' }, ACTOR)).rejects.toThrow(/which medicines/);
  });

  it('planRestore never exceeds what remains on each allocation', () => {
    const allocations = [
      { id: 'a1', batchId: 'b1', medicineId: 'm', quantity: 5, reversedQuantity: 5, batch: { expiryDate: daysFromToday(10), createdAt: new Date(0) } },
      { id: 'a2', batchId: 'b2', medicineId: 'm', quantity: 5, reversedQuantity: 1, batch: { expiryDate: daysFromToday(90), createdAt: new Date(0) } },
    ];
    expect(planRestore(allocations, { idempotencyKey: 'k', kind: 'CANCELLATION' })).toEqual([
      { allocationId: 'a2', batchId: 'b2', medicineId: 'm', quantity: 4 },
    ]);
  });
});

describe('StockLedgerService — pharmacy isolation', () => {
  it('never draws on another pharmacy\'s batches', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'THEIRS', 100, 100, OTHER);
    await expect(
      ledger.deduct(PH, { idempotencyKey: 'iso-1', referenceType: 'SALE', lines: [{ medicineId: 'med_dolo', quantity: 1 }] }, ACTOR),
    ).rejects.toThrow(InsufficientStockException);
    expect(qty(db, 'THEIRS', OTHER)).toBe(100);
  });

  it('cannot adjust, write off, re-status or reverse another pharmacy\'s records', async () => {
    const { ledger, db } = setup();
    await receive(ledger, 'med_dolo', 'THEIRS', 10, 100, OTHER);
    const theirBatch = db.tables.stockBatch[0].id;
    const sale = await ledger.deduct(OTHER, { idempotencyKey: 'other-1', referenceType: 'SALE', lines: [{ medicineId: 'med_dolo', quantity: 1 }] }, ACTOR);

    await expect(ledger.adjust(PH, theirBatch, -1, 'count', ACTOR)).rejects.toThrow(NotFoundException);
    await expect(ledger.writeOff(PH, theirBatch, 'x', ACTOR)).rejects.toThrow(NotFoundException);
    await expect(ledger.setBatchStatus(PH, theirBatch, 'RECALLED', 'x', ACTOR)).rejects.toThrow(NotFoundException);
    await expect(ledger.reverse(PH, sale.id, { idempotencyKey: 'steal-1', kind: 'CANCELLATION' }, ACTOR)).rejects.toThrow(NotFoundException);
    await expect(ledger.getDeduction(PH, sale.id)).rejects.toThrow(NotFoundException);
    expect(qty(db, 'THEIRS', OTHER)).toBe(9);
  });
});

describe('StockLedgerService — corrections', () => {
  it('adjusts with a reason and refuses to go below zero', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'A1', 5, 100);
    const id = db.tables.stockBatch[0].id;
    await expect(ledger.adjust(PH, id, -6, 'Damaged', ACTOR)).rejects.toThrow(/negative/);
    await ledger.adjust(PH, id, -2, 'Damaged in storage', ACTOR);
    expect(qty(db, 'A1')).toBe(3);
    expect(db.tables.stockMovement.at(-1)).toEqual(expect.objectContaining({ type: 'ADJUSTMENT', quantityDelta: -2, balanceAfter: 3, reason: 'Damaged in storage' }));
  });

  it('writes off only expired or recalled batches', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'A1', 5, 100);
    const id = db.tables.stockBatch[0].id;
    await expect(ledger.writeOff(PH, id, 'x', ACTOR)).rejects.toThrow(/Only expired or recalled/);
    db.tables.stockBatch[0].expiryDate = daysFromToday(-1);
    await ledger.writeOff(PH, id, 'Expired', ACTOR);
    expect(db.tables.stockBatch[0]).toEqual(expect.objectContaining({ quantity: 0, status: 'EXPIRED' }));
    expect(db.tables.stockMovement.at(-1)).toEqual(expect.objectContaining({ type: 'EXPIRY_WRITE_OFF', quantityDelta: -5 }));
  });

  it('expires due batches on schedule and re-derives availability', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'A1', 50, 100);
    db.tables.stockBatch[0].expiryDate = daysFromToday(-1);
    expect(await ledger.expireDueBatches()).toBe(1);
    expect(db.tables.stockBatch[0].status).toBe('EXPIRED');
    expect(db.tables.availabilitySignal[0].confidence).toBe('LOW');
  });
});

describe('Availability sync — existing availability contract', () => {
  it('derives the patient-facing signal from sellable batch quantity, with the threshold', async () => {
    const { db, ledger, notifications, savedLink } = setup();
    await receive(ledger, 'med_dolo', 'A1', 50, 100);
    const signal = () => db.tables.availabilitySignal.find((s) => s.medicineId === 'med_dolo' && s.pharmacyId === PH)!;
    expect(signal().confidence).toBe('HIGH');
    expect(notifications.inventoryBecameAvailable).toHaveBeenCalledTimes(1);
    expect(savedLink.linkPendingSaves).toHaveBeenCalledWith(expect.objectContaining({ id: 'med_dolo' }));

    await ledger.deduct(PH, { idempotencyKey: 'sync-1', referenceType: 'SALE', lines: [{ medicineId: 'med_dolo', quantity: 42 }] }, ACTOR);
    expect(signal().confidence).toBe('MODERATE'); // 8 left ≤ default threshold 10 → limited

    await ledger.deduct(PH, { idempotencyKey: 'sync-2', referenceType: 'SALE', lines: [{ medicineId: 'med_dolo', quantity: 8 }] }, ACTOR);
    expect(signal().confidence).toBe('LOW'); // out of stock
    expect(notifications.inventoryBecameUnavailable).toHaveBeenCalledTimes(2);

    // The confidential intake table carries the exact quantity; public signals never do.
    expect(db.tables.inventorySignal.at(-1)).toEqual(expect.objectContaining({ quantityOnHand: 0, reportedInStock: false }));
    expect(Object.keys(signal())).not.toContain('quantityOnHand');
  });

  it('leaves medicines without batches exactly as their pharmacist set them', async () => {
    const { db, ledger } = setup();
    db.tables.availabilitySignal.push({ id: 'sig_manual', medicineId: 'med_manual', pharmacyId: PH, confidence: 'MODERATE', computedAt: new Date(0) });
    await receive(ledger, 'med_dolo', 'A1', 50, 100);
    await ledger.deduct(PH, { idempotencyKey: 'sync-3', referenceType: 'SALE', lines: [{ medicineId: 'med_dolo', quantity: 1 }] }, ACTOR);
    expect(db.tables.availabilitySignal.find((s) => s.id === 'sig_manual')).toEqual(
      expect.objectContaining({ confidence: 'MODERATE', computedAt: new Date(0) }),
    );
  });

  it('stops advertising a quarantined batch and restores it on release', async () => {
    const { db, ledger } = setup();
    await receive(ledger, 'med_dolo', 'A1', 50, 100);
    const id = db.tables.stockBatch[0].id;
    await ledger.setBatchStatus(PH, id, 'QUARANTINED', 'Temperature excursion', ACTOR);
    expect(db.tables.availabilitySignal[0].confidence).toBe('LOW');
    await ledger.setBatchStatus(PH, id, 'ACTIVE', 'Cleared by QA', ACTOR);
    expect(db.tables.availabilitySignal[0].confidence).toBe('HIGH');
  });
});
