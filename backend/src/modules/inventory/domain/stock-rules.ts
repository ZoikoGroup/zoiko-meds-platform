import { AvailabilityConfidence, Prisma, StockBatchStatus } from '@prisma/client';

/**
 * Pure stock rules: what is sellable, what FEFO takes, what a quantity means for
 * the patient-facing availability signal, and when a batch is "expiring".
 *
 * No I/O here on purpose. Every decision that moves stock or changes what
 * patients are told is a function of its inputs, so it can be tested
 * exhaustively without a database and reused by the ledger, the alert job and
 * the dashboard without three slightly different copies drifting apart.
 */

/** The fields a rule needs from a batch row. */
export interface BatchLike {
  id: string;
  quantity: number;
  expiryDate: Date;
  /** A StockBatchStatus value (raw SQL returns it as text). */
  status: StockBatchStatus | string;
  createdAt?: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Today's date as a UTC date-only value (midnight UTC).
 *
 * Expiry dates are stored as Postgres DATE, which Prisma returns as midnight
 * UTC. Comparing against `new Date()` would make a batch expire part-way through
 * its last day depending on the server's clock; comparing date-only values
 * makes "expires 2027-06-30" mean sellable through the whole of that day.
 */
export function utcToday(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** Whole days from `today` until `expiry`. Negative once expired. */
export function daysUntil(expiry: Date, today: Date): number {
  return Math.round((utcToday(expiry).getTime() - utcToday(today).getTime()) / DAY_MS);
}

/** A batch is expired from the day after its expiry date. */
export function isExpired(expiry: Date, today: Date): boolean {
  return daysUntil(expiry, today) < 0;
}

/**
 * May this batch be sold or used to fulfil an order right now?
 *
 * The date is checked as well as the stored status. The expiry job flips
 * ACTIVE → EXPIRED on a schedule, and between its runs a batch whose date has
 * passed must already be off sale — the stored status is a convenience for
 * display, never the safety check.
 */
export function isSellable(batch: BatchLike, today: Date): boolean {
  return (
    batch.status === StockBatchStatus.ACTIVE &&
    batch.quantity > 0 &&
    !isExpired(batch.expiryDate, today)
  );
}

/** Total units that may be sold now. */
export function sellableQuantity(batches: BatchLike[], today: Date): number {
  return batches.reduce((sum, b) => (isSellable(b, today) ? sum + b.quantity : sum), 0);
}

export interface FefoAllocation {
  batchId: string;
  quantity: number;
}

export interface FefoPlan {
  allocations: FefoAllocation[];
  /** Units that could not be allocated. Zero when the request is satisfiable. */
  shortfall: number;
}

/**
 * First-Expiry-First-Out allocation.
 *
 * Takes from the sellable batch that expires soonest, then the next. Ties on
 * expiry fall back to the older receipt, then the id, so the plan is fully
 * deterministic — two runs over the same rows always draw from the same batches,
 * which is also what keeps concurrent deductions locking rows in one order.
 *
 * Never allocates from an expired, quarantined, recalled or empty batch. A
 * request that cannot be met in full reports a shortfall rather than a partial
 * plan the caller might apply by mistake.
 */
export function planFefoAllocation(
  batches: BatchLike[],
  requested: number,
  today: Date,
): FefoPlan {
  if (!Number.isInteger(requested) || requested <= 0) {
    throw new RangeError('Requested quantity must be a positive whole number.');
  }

  const ordered = batches
    .filter((b) => isSellable(b, today))
    .sort(compareFefo);

  const allocations: FefoAllocation[] = [];
  let remaining = requested;
  for (const batch of ordered) {
    if (remaining === 0) break;
    const take = Math.min(batch.quantity, remaining);
    allocations.push({ batchId: batch.id, quantity: take });
    remaining -= take;
  }

  return remaining > 0 ? { allocations: [], shortfall: remaining } : { allocations, shortfall: 0 };
}

/** FEFO ordering: soonest expiry, then oldest receipt, then id. */
export function compareFefo(a: BatchLike, b: BatchLike): number {
  const byExpiry = a.expiryDate.getTime() - b.expiryDate.getTime();
  if (byExpiry !== 0) return byExpiry;
  const byAge = (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0);
  if (byAge !== 0) return byAge;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The three statuses the existing portal and patient surfaces understand. */
export type AvailabilityStatus = 'available' | 'limited' | 'out-of-stock';

/**
 * What a sellable quantity means for patients.
 *
 * Zero is out of stock. At or below the pharmacy's low-stock threshold is
 * "limited" — the same word the manual status picker uses, so a batch-tracked
 * medicine and a manually maintained one read identically in search.
 */
export function deriveAvailabilityStatus(
  sellable: number,
  lowStockThreshold: number,
): AvailabilityStatus {
  if (sellable <= 0) return 'out-of-stock';
  if (sellable <= Math.max(0, lowStockThreshold)) return 'limited';
  return 'available';
}

/**
 * Status → AvailabilitySignal confidence.
 *
 * Deliberately identical to STATUS_TO_CONFIDENCE in pharmacy.service.ts: the
 * signal a batch-tracked medicine publishes must be indistinguishable from one
 * a pharmacist set by hand. availability-consistency.spec.ts pins the two
 * together through the existing getInventory reader.
 */
export const STATUS_TO_CONFIDENCE: Record<AvailabilityStatus, AvailabilityConfidence> = {
  available: AvailabilityConfidence.HIGH,
  limited: AvailabilityConfidence.MODERATE,
  'out-of-stock': AvailabilityConfidence.LOW,
};

/** Default expiry alert windows, in days. */
export const DEFAULT_EXPIRY_WINDOWS = [30, 60, 90] as const;

/**
 * The tightest configured window a batch falls inside, or null.
 *
 * A batch 20 days from expiry is in the 30-day window only — not also the 60
 * and 90 — so it raises one alert, and moving from 60 to 30 days is a single
 * escalation rather than a third concurrent alert. Already-expired batches
 * return null: that is the EXPIRED alert's job.
 */
export function expiryWindowFor(
  expiry: Date,
  today: Date,
  windows: readonly number[] = DEFAULT_EXPIRY_WINDOWS,
): number | null {
  const days = daysUntil(expiry, today);
  if (days < 0) return null;
  const sorted = [...new Set(windows)].filter((w) => w > 0).sort((a, b) => a - b);
  for (const w of sorted) {
    if (days <= w) return w;
  }
  return null;
}

export type BatchStockStatus =
  | 'available'
  | 'expiring'
  | 'depleted'
  | 'expired'
  | 'quarantined'
  | 'recalled';

/** A single label for one batch, for tables and filters. */
export function batchStockStatus(
  batch: BatchLike,
  today: Date,
  windows: readonly number[] = DEFAULT_EXPIRY_WINDOWS,
): BatchStockStatus {
  if (batch.status === StockBatchStatus.RECALLED) return 'recalled';
  if (batch.status === StockBatchStatus.QUARANTINED) return 'quarantined';
  if (batch.status === StockBatchStatus.EXPIRED || isExpired(batch.expiryDate, today)) {
    return 'expired';
  }
  if (batch.quantity <= 0) return 'depleted';
  if (expiryWindowFor(batch.expiryDate, today, windows) !== null) return 'expiring';
  return 'available';
}

/**
 * Weighted-average unit cost after receiving more into a batch.
 *
 * Used for valuation: the batch is worth what was paid for what is in it. A
 * receipt with no price leaves the average as it was (or null if there never
 * was one) rather than diluting it with zeros.
 */
export function weightedAverageCost(
  onHand: number,
  currentCost: Prisma.Decimal | null,
  received: number,
  receivedCost: Prisma.Decimal | null,
): Prisma.Decimal | null {
  if (receivedCost === null) return currentCost;
  if (currentCost === null || onHand <= 0) return receivedCost;
  const total = currentCost.mul(onHand).add(receivedCost.mul(received));
  return total.div(onHand + received).toDecimalPlaces(4);
}
