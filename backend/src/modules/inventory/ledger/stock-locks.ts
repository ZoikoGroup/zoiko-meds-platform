import { Injectable } from '@nestjs/common';
import { Prisma, StockBatchStatus } from '@prisma/client';

/** A transaction client, as handed to `prisma.$transaction(async (tx) => …)`. */
export type Tx = Prisma.TransactionClient;

/** A batch row as read under a row lock. */
export interface LockedBatch {
  id: string;
  medicineId: string;
  quantity: number;
  expiryDate: Date;
  status: StockBatchStatus;
  createdAt: Date;
  purchasePrice: Prisma.Decimal | null;
}

/**
 * Every raw-SQL lock the stock ledger takes, in one place.
 *
 * Why locks and not just conditional updates: a deduction must decide which
 * batches to draw from (FEFO) and then draw from exactly those. Without a lock,
 * two concurrent sales could both plan against the same 5 units of the
 * soonest-expiring batch. `SELECT … FOR UPDATE` makes the second wait until the
 * first commits and then plan against what is actually left.
 *
 * Batches are always locked in FEFO order (expiry, receipt time, id), and
 * medicines in id order by the ledger, so two transactions touching the same
 * rows acquire them in the same sequence and cannot deadlock each other.
 *
 * Kept behind this class so the ledger's logic can be unit-tested with an
 * in-memory stand-in, while the SQL itself is exercised against Postgres by
 * stock-ledger.db.spec.ts.
 */
@Injectable()
export class StockLocks {
  /**
   * Serialise stock *receipts* for one pharmacy (invoice approval, manual
   * receipt). Transaction-scoped: released automatically on commit/rollback.
   * Deductions do not take it — they lock only the batch rows they touch, so a
   * long invoice approval never stalls the counter.
   */
  async lockPharmacyReceipts(tx: Tx, pharmacyId: string): Promise<void> {
    const key = `inventory-receipt:${pharmacyId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  }

  /** Lock every batch of one medicine at one pharmacy, in FEFO order. */
  async lockMedicineBatches(tx: Tx, pharmacyId: string, medicineId: string): Promise<LockedBatch[]> {
    return tx.$queryRaw<LockedBatch[]>`
      SELECT "id", "medicineId", "quantity", "expiryDate", "status"::text AS "status", "createdAt", "purchasePrice"
      FROM "StockBatch"
      WHERE "pharmacyId" = ${pharmacyId} AND "medicineId" = ${medicineId}
      ORDER BY "expiryDate" ASC, "createdAt" ASC, "id" ASC
      FOR UPDATE`;
  }

  /** Lock one batch, only if it belongs to this pharmacy. */
  async lockBatch(tx: Tx, pharmacyId: string, batchId: string): Promise<LockedBatch | null> {
    const rows = await tx.$queryRaw<LockedBatch[]>`
      SELECT "id", "medicineId", "quantity", "expiryDate", "status"::text AS "status", "createdAt", "purchasePrice"
      FROM "StockBatch"
      WHERE "id" = ${batchId} AND "pharmacyId" = ${pharmacyId}
      FOR UPDATE`;
    return rows[0] ?? null;
  }

  /** Lock one deduction so concurrent reversals of it run one at a time. */
  async lockDeduction(tx: Tx, pharmacyId: string, deductionId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "StockDeduction"
      WHERE "id" = ${deductionId} AND "pharmacyId" = ${pharmacyId}
      FOR UPDATE`;
    return rows.length > 0;
  }

  /** Lock several batches of one pharmacy in a deterministic order. */
  async lockBatches(tx: Tx, pharmacyId: string, batchIds: string[]): Promise<LockedBatch[]> {
    if (batchIds.length === 0) return [];
    return tx.$queryRaw<LockedBatch[]>`
      SELECT "id", "medicineId", "quantity", "expiryDate", "status"::text AS "status", "createdAt", "purchasePrice"
      FROM "StockBatch"
      WHERE "pharmacyId" = ${pharmacyId} AND "id" IN (${Prisma.join(batchIds)})
      ORDER BY "id" ASC
      FOR UPDATE`;
  }
}
