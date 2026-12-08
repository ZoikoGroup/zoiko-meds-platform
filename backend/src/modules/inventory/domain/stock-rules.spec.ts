import { Prisma } from '@prisma/client';
import {
  BatchLike,
  batchStockStatus,
  daysUntil,
  deriveAvailabilityStatus,
  expiryWindowFor,
  isExpired,
  isSellable,
  planFefoAllocation,
  sellableQuantity,
  utcToday,
  weightedAverageCost,
} from './stock-rules';

const TODAY = new Date(Date.UTC(2026, 11, 8)); // 2026-12-08
const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const batch = (id: string, quantity: number, expiry: string, over: Partial<BatchLike> = {}): BatchLike => ({
  id,
  quantity,
  expiryDate: d(expiry),
  status: 'ACTIVE',
  createdAt: d('2026-01-01'),
  ...over,
});

describe('stock rules — expiry', () => {
  it('treats the expiry date as the last sellable day', () => {
    expect(isExpired(d('2026-12-08'), TODAY)).toBe(false);
    expect(isExpired(d('2026-12-07'), TODAY)).toBe(true);
    expect(daysUntil(d('2026-12-18'), TODAY)).toBe(10);
  });

  it('ignores the time of day when deciding today', () => {
    expect(utcToday(new Date('2026-12-08T23:59:59.999Z')).toISOString()).toBe('2026-12-08T00:00:00.000Z');
  });

  it('never sells an expired batch even before the scheduled job marks it EXPIRED', () => {
    // Stored status still ACTIVE: the date alone must take it off sale.
    expect(isSellable(batch('b1', 50, '2026-12-01'), TODAY)).toBe(false);
  });

  it('does not sell quarantined, recalled, expired-status or empty batches', () => {
    expect(isSellable(batch('q', 5, '2027-06-30', { status: 'QUARANTINED' }), TODAY)).toBe(false);
    expect(isSellable(batch('r', 5, '2027-06-30', { status: 'RECALLED' }), TODAY)).toBe(false);
    expect(isSellable(batch('e', 5, '2027-06-30', { status: 'EXPIRED' }), TODAY)).toBe(false);
    expect(isSellable(batch('z', 0, '2027-06-30'), TODAY)).toBe(false);
    expect(isSellable(batch('ok', 5, '2027-06-30'), TODAY)).toBe(true);
  });
});

describe('stock rules — FEFO allocation', () => {
  const batches = [
    batch('late', 100, '2028-01-31'),
    batch('soon', 10, '2027-01-31'),
    batch('expired', 500, '2026-11-30'),
    batch('mid', 20, '2027-06-30'),
  ];

  it('holds multiple batches of the same medicine and draws the soonest expiry first', () => {
    expect(planFefoAllocation(batches, 25, TODAY)).toEqual({
      allocations: [
        { batchId: 'soon', quantity: 10 },
        { batchId: 'mid', quantity: 15 },
      ],
      shortfall: 0,
    });
  });

  it('never allocates from an expired batch, however much it holds', () => {
    const plan = planFefoAllocation(batches, 130, TODAY);
    expect(plan.allocations.map((a) => a.batchId)).toEqual(['soon', 'mid', 'late']);
    expect(plan.allocations.find((a) => a.batchId === 'expired')).toBeUndefined();
  });

  it('reports a shortfall instead of a partial plan when stock is insufficient', () => {
    expect(planFefoAllocation(batches, 131, TODAY)).toEqual({ allocations: [], shortfall: 1 });
    expect(planFefoAllocation([batch('x', 9, '2025-01-01')], 1, TODAY)).toEqual({ allocations: [], shortfall: 1 });
  });

  it('breaks expiry ties by receipt time then id, so the plan is deterministic', () => {
    const tied = [
      batch('b', 5, '2027-03-31', { createdAt: d('2026-02-01') }),
      batch('a', 5, '2027-03-31', { createdAt: d('2026-02-01') }),
      batch('older', 5, '2027-03-31', { createdAt: d('2026-01-01') }),
    ];
    expect(planFefoAllocation(tied, 12, TODAY).allocations.map((a) => a.batchId)).toEqual(['older', 'a', 'b']);
  });

  it('rejects non-positive or fractional requests', () => {
    expect(() => planFefoAllocation(batches, 0, TODAY)).toThrow(RangeError);
    expect(() => planFefoAllocation(batches, -3, TODAY)).toThrow(RangeError);
    expect(() => planFefoAllocation(batches, 1.5, TODAY)).toThrow(RangeError);
  });

  it('counts only sellable units', () => {
    expect(sellableQuantity(batches, TODAY)).toBe(130);
  });
});

describe('stock rules — availability derived from quantity', () => {
  it('maps quantity to the three statuses patients already see', () => {
    expect(deriveAvailabilityStatus(0, 10)).toBe('out-of-stock');
    expect(deriveAvailabilityStatus(1, 10)).toBe('limited');
    expect(deriveAvailabilityStatus(10, 10)).toBe('limited');
    expect(deriveAvailabilityStatus(11, 10)).toBe('available');
    expect(deriveAvailabilityStatus(1, 0)).toBe('available');
  });
});

describe('stock rules — expiry windows', () => {
  it('places a batch in the tightest configured window only', () => {
    expect(expiryWindowFor(d('2026-12-28'), TODAY)).toBe(30);
    expect(expiryWindowFor(d('2027-01-27'), TODAY)).toBe(60);
    expect(expiryWindowFor(d('2027-02-28'), TODAY)).toBe(90);
    expect(expiryWindowFor(d('2027-06-30'), TODAY)).toBeNull();
    expect(expiryWindowFor(d('2026-12-01'), TODAY)).toBeNull(); // expired: not "expiring"
  });

  it('honours custom windows', () => {
    expect(expiryWindowFor(d('2026-12-20'), TODAY, [14, 45])).toBe(14);
    expect(expiryWindowFor(d('2027-01-10'), TODAY, [45, 14])).toBe(45);
  });

  it('labels each batch for display', () => {
    expect(batchStockStatus(batch('a', 5, '2026-12-01'), TODAY)).toBe('expired');
    expect(batchStockStatus(batch('b', 0, '2027-12-01'), TODAY)).toBe('depleted');
    expect(batchStockStatus(batch('c', 5, '2027-01-01'), TODAY)).toBe('expiring');
    expect(batchStockStatus(batch('d', 5, '2027-12-01'), TODAY)).toBe('available');
    expect(batchStockStatus(batch('e', 5, '2027-12-01', { status: 'RECALLED' }), TODAY)).toBe('recalled');
  });
});

describe('stock rules — weighted average cost', () => {
  const D = (v: number) => new Prisma.Decimal(v);
  it('averages by quantity', () => {
    expect(weightedAverageCost(10, D(10), 30, D(14))?.toFixed(4)).toBe('13.0000');
  });
  it('keeps the existing cost when a receipt has no price', () => {
    expect(weightedAverageCost(10, D(10), 30, null)?.toFixed(2)).toBe('10.00');
  });
  it('takes the receipt cost when nothing was on hand or priced', () => {
    expect(weightedAverageCost(0, D(10), 5, D(12))?.toFixed(2)).toBe('12.00');
    expect(weightedAverageCost(10, null, 5, D(12))?.toFixed(2)).toBe('12.00');
  });
});
