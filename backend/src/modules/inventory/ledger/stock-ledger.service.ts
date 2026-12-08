import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  StockBatchStatus,
  StockDeductionStatus,
  StockMovementType,
} from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditWriter } from '../../admin/audit.writer';
import {
  PROMOTION_REASONS,
  promoteClaimedByReporting,
} from '../../pharmacy/classification-promotion';
import { grantInitialEvaluation } from '../../commercial/initial-evaluation';
import { normalizeBatchNumber } from '../domain/invoice-rules';
import {
  compareFefo,
  isExpired,
  planFefoAllocation,
  utcToday,
  weightedAverageCost,
} from '../domain/stock-rules';
import { InventoryAlertService } from '../alerts/inventory-alert.service';
import { AvailabilitySyncService, AvailabilityTransition } from './availability-sync.service';
import { LockedBatch, StockLocks, Tx } from './stock-locks';

/** Who is acting, for the ledger, the audit log and access decisions. */
/**
 * Interactive-transaction limits for stock movements. Prisma's defaults (2 s to
 * obtain a connection, 5 s to finish) refuse legitimate sales during a burst,
 * when they queue on a busy pool or behind another sale's row locks. A refused
 * call is safe to retry (idempotency key), but should not happen under ordinary
 * load. Invoice approval sets its own, longer limits.
 */
const LEDGER_TX = { maxWait: 10_000, timeout: 20_000 };

export interface ActorContext {
  id: string | null;
  email?: string | null;
  role?: string | null;
  ipAddress?: string;
}

/** One quantity received into one batch. */
export interface ReceiveLine {
  medicineId: string;
  batchNumber: string;
  expiryDate: Date;
  manufacturingDate?: Date | null;
  manufacturer?: string | null;
  /** Units entering stock, free goods included. */
  quantity: number;
  purchasePrice?: Prisma.Decimal | null;
  sellingPrice?: Prisma.Decimal | null;
  supplierId?: string | null;
}

export interface ReceiptReference {
  type: 'PURCHASE_INVOICE' | 'MANUAL';
  id: string | null;
  reason: string;
}

export interface DeductionRequest {
  idempotencyKey: string;
  referenceType: 'SALE' | 'FULFILMENT' | 'POS' | 'MANUAL';
  referenceId?: string | null;
  reason?: string | null;
  lines: Array<{ medicineId: string; quantity: number }>;
}

export interface ReversalRequest {
  idempotencyKey: string;
  kind: 'CANCELLATION' | 'RETURN';
  reason?: string | null;
  /** Required for RETURN. Omitted on CANCELLATION means "everything left". */
  lines?: Array<{ medicineId: string; quantity: number }>;
}

/** Thrown inside a transaction when FEFO cannot cover a line; rolls everything back. */
export class InsufficientStockException extends ConflictException {
  constructor(
    readonly medicineId: string,
    readonly requested: number,
    readonly available: number,
    medicineName?: string,
  ) {
    super({
      message:
        available > 0
          ? `Only ${available} sellable unit${available === 1 ? '' : 's'} of ${medicineName ?? 'this medicine'} in stock; ${requested} requested. Nothing was deducted.`
          : `No sellable stock of ${medicineName ?? 'this medicine'} (expired and on-hold batches are excluded). Nothing was deducted.`,
      code: 'INSUFFICIENT_STOCK',
      medicineId,
      requested,
      available,
    });
  }
}

/**
 * The stock ledger: the only code that changes a batch quantity.
 *
 * Every change runs in one database transaction that (1) locks the rows it
 * will change, (2) changes them with a guarded update, (3) writes one
 * immutable StockMovement per batch touched, with a reason and a reference,
 * and (4) recomputes the patient-facing availability signal — so stock, the
 * ledger and what patients see commit or roll back together.
 *
 * Negative stock is prevented three times over: FEFO planning never takes
 * more than a locked batch holds, the update itself is conditional on
 * `quantity >= n`, and the column has a CHECK constraint.
 *
 * Deductions and reversals are idempotent on a caller-supplied key. A retried
 * request returns the original result; the same key with a different payload
 * is refused rather than silently answered with the earlier one.
 */
@Injectable()
export class StockLedgerService {
  private readonly logger = new Logger(StockLedgerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly locks: StockLocks,
    private readonly sync: AvailabilitySyncService,
    private readonly audit: AuditWriter,
    private readonly alerts: InventoryAlertService,
  ) {}

  // -------------------------------------------------------------------------
  // Receipts
  // -------------------------------------------------------------------------

  /**
   * Receive stock into a batch, inside the caller's transaction.
   *
   * The caller must already hold `lockPharmacyReceipts` for this pharmacy, which
   * is what makes "find the batch or create it" race-free. An existing batch is
   * additionally row-locked so a concurrent sale cannot read a stale quantity.
   */
  async receiveInTx(
    tx: Tx,
    pharmacyId: string,
    line: ReceiveLine,
    ref: ReceiptReference,
    actor: ActorContext,
    now: Date = new Date(),
  ): Promise<{ batchId: string; medicineId: string; balanceAfter: number; created: boolean }> {
    const batchNumber = normalizeBatchNumber(line.batchNumber);
    if (!batchNumber) throw new BadRequestException('Batch number is required.');
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
      throw new BadRequestException('Received quantity must be a positive whole number.');
    }
    if (isExpired(line.expiryDate, utcToday(now))) {
      throw new BadRequestException(`Batch ${batchNumber} has already expired and cannot be received into stock.`);
    }

    const existing = await tx.stockBatch.findUnique({
      where: {
        pharmacyId_medicineId_batchNumber: { pharmacyId, medicineId: line.medicineId, batchNumber },
      },
    });

    let batchId: string;
    let balanceAfter: number;
    let created = false;

    if (existing) {
      const locked = await this.locks.lockBatch(tx, pharmacyId, existing.id);
      if (!locked) throw new NotFoundException('Batch not found.');
      if (utcToday(locked.expiryDate).getTime() !== utcToday(line.expiryDate).getTime()) {
        throw new ConflictException(
          `Batch ${batchNumber} is already recorded with expiry ${locked.expiryDate.toISOString().slice(0, 10)}, ` +
            `not ${line.expiryDate.toISOString().slice(0, 10)}. Check the batch number and expiry against the pack.`,
        );
      }
      if (locked.status === StockBatchStatus.RECALLED) {
        throw new ConflictException(`Batch ${batchNumber} is marked as recalled and cannot receive more stock.`);
      }
      const purchasePrice = weightedAverageCost(
        locked.quantity,
        locked.purchasePrice === null ? null : new Prisma.Decimal(locked.purchasePrice),
        line.quantity,
        line.purchasePrice ?? null,
      );
      const updated = await tx.stockBatch.update({
        where: { id: existing.id },
        data: {
          quantity: { increment: line.quantity },
          receivedQuantity: { increment: line.quantity },
          purchasePrice,
          ...(line.sellingPrice ? { sellingPrice: line.sellingPrice } : {}),
          ...(line.supplierId ? { supplierId: line.supplierId } : {}),
          ...(line.manufacturer && !existing.manufacturer ? { manufacturer: line.manufacturer } : {}),
          ...(line.manufacturingDate && !existing.manufacturingDate
            ? { manufacturingDate: line.manufacturingDate }
            : {}),
        },
        select: { id: true, quantity: true },
      });
      batchId = updated.id;
      balanceAfter = updated.quantity;
    } else {
      const createdRow = await tx.stockBatch.create({
        data: {
          pharmacyId,
          medicineId: line.medicineId,
          batchNumber,
          expiryDate: line.expiryDate,
          manufacturingDate: line.manufacturingDate ?? null,
          manufacturer: line.manufacturer ?? null,
          quantity: line.quantity,
          receivedQuantity: line.quantity,
          purchasePrice: line.purchasePrice ?? null,
          sellingPrice: line.sellingPrice ?? null,
          supplierId: line.supplierId ?? null,
          createdById: actor.id,
        },
        select: { id: true, quantity: true },
      });
      batchId = createdRow.id;
      balanceAfter = createdRow.quantity;
      created = true;
    }

    await tx.stockMovement.create({
      data: {
        pharmacyId,
        medicineId: line.medicineId,
        batchId,
        type: StockMovementType.RECEIPT,
        quantityDelta: line.quantity,
        balanceAfter,
        reason: ref.reason,
        referenceType: ref.type,
        referenceId: ref.id,
        unitCost: line.purchasePrice ?? null,
        actorId: actor.id,
        createdAt: now,
      },
    });

    return { batchId, medicineId: line.medicineId, balanceAfter, created };
  }

  /** "Add Stock": a manual receipt outside any invoice. */
  async receiveManual(pharmacyId: string, line: ReceiveLine, reason: string, actor: ActorContext) {
    await this.assertMedicine(line.medicineId);
    if (line.supplierId) await this.assertSupplier(pharmacyId, line.supplierId);

    const { result, transitions } = await this.prisma.$transaction(async (tx) => {
      await this.locks.lockPharmacyReceipts(tx, pharmacyId);
      const result = await this.receiveInTx(
        tx,
        pharmacyId,
        line,
        { type: 'MANUAL', id: null, reason: reason?.trim() || 'Manual stock receipt' },
        actor,
      );
      const transitions = await this.sync.syncInTx(tx, pharmacyId, [line.medicineId]);
      return { result, transitions };
    }, LEDGER_TX);

    await this.afterCommit(pharmacyId, transitions, actor, {
      action: 'inventory.stock.receive',
      entityId: result.batchId,
      metadata: {
        medicineId: line.medicineId,
        batchNumber: normalizeBatchNumber(line.batchNumber),
        quantity: line.quantity,
        reason,
      },
      promote: true,
    });
    return result;
  }

  // -------------------------------------------------------------------------
  // Deductions (confirmed sales / fulfilment)
  // -------------------------------------------------------------------------

  async deduct(pharmacyId: string, req: DeductionRequest, actor: ActorContext) {
    const key = (req.idempotencyKey ?? '').trim();
    if (!key) throw new BadRequestException('An idempotency key is required.');
    const lines = mergeLines(req.lines);
    if (lines.length === 0) throw new BadRequestException('At least one line is required.');

    const requestHash = hashRequest({
      referenceType: req.referenceType,
      referenceId: req.referenceId ?? null,
      lines,
    });

    const prior = await this.findDeduction(pharmacyId, { idempotencyKey: key });
    if (prior) return this.replay(prior, requestHash);

    const today = utcToday();
    let outcome: { deductionId: string; transitions: AvailabilityTransition[] };
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        const deduction = await tx.stockDeduction.create({
          data: {
            pharmacyId,
            idempotencyKey: key,
            requestHash,
            referenceType: req.referenceType,
            referenceId: req.referenceId ?? null,
            reason: req.reason?.trim() || defaultReason(req.referenceType),
            actorId: actor.id,
          },
        });

        for (const line of lines) {
          const locked = await this.locks.lockMedicineBatches(tx, pharmacyId, line.medicineId);
          const plan = planFefoAllocation(locked, line.quantity, today);
          if (plan.shortfall > 0) {
            const available = line.quantity - plan.shortfall;
            const medicine = await tx.medicineEntity.findUnique({
              where: { id: line.medicineId },
              select: { canonicalName: true, strength: true },
            });
            throw new InsufficientStockException(
              line.medicineId,
              line.quantity,
              available,
              medicine ? [medicine.canonicalName, medicine.strength].filter(Boolean).join(' ') : undefined,
            );
          }
          const byId = new Map(locked.map((b) => [b.id, b]));
          for (const allocation of plan.allocations) {
            const batch = byId.get(allocation.batchId) as LockedBatch;
            const { count } = await tx.stockBatch.updateMany({
              where: { id: batch.id, pharmacyId, quantity: { gte: allocation.quantity } },
              data: { quantity: { decrement: allocation.quantity } },
            });
            if (count !== 1) {
              throw new ConflictException('Stock changed while this deduction was being recorded. Try again.');
            }
            await tx.stockAllocation.create({
              data: {
                deductionId: deduction.id,
                batchId: batch.id,
                medicineId: line.medicineId,
                quantity: allocation.quantity,
              },
            });
            await tx.stockMovement.create({
              data: {
                pharmacyId,
                medicineId: line.medicineId,
                batchId: batch.id,
                type: StockMovementType.DEDUCTION,
                quantityDelta: -allocation.quantity,
                balanceAfter: batch.quantity - allocation.quantity,
                reason: deduction.reason,
                referenceType: 'STOCK_DEDUCTION',
                referenceId: deduction.id,
                unitCost: batch.purchasePrice ?? null,
                actorId: actor.id,
              },
            });
          }
        }

        const transitions = await this.sync.syncInTx(tx, pharmacyId, lines.map((l) => l.medicineId));
        return { deductionId: deduction.id, transitions };
      }, LEDGER_TX);
    } catch (err) {
      // A concurrent request with the same key won the unique index. Its
      // result is this request's result.
      if (isUniqueViolation(err)) {
        const winner = await this.findDeduction(pharmacyId, { idempotencyKey: key });
        if (winner) return this.replay(winner, requestHash);
      }
      throw err;
    }

    await this.afterCommit(pharmacyId, outcome.transitions, actor, {
      action: 'inventory.stock.deduct',
      entityId: outcome.deductionId,
      metadata: { referenceType: req.referenceType, referenceId: req.referenceId ?? null, lines },
    });

    const created = await this.findDeduction(pharmacyId, { id: outcome.deductionId });
    return { ...this.present(created!), replayed: false };
  }

  /** Restore stock for a cancelled order or a customer return. */
  async reverse(pharmacyId: string, deductionId: string, req: ReversalRequest, actor: ActorContext) {
    const key = (req.idempotencyKey ?? '').trim();
    if (!key) throw new BadRequestException('An idempotency key is required.');
    if (req.kind === 'RETURN' && !(req.lines?.length)) {
      throw new BadRequestException('A return must say which medicines and how many units came back.');
    }

    const deduction = await this.findDeduction(pharmacyId, { id: deductionId });
    if (!deduction) throw new NotFoundException('Deduction not found.');
    if (deduction.reversals.some((r) => r.idempotencyKey === key)) {
      return { ...this.present(deduction), replayed: true };
    }

    let outcome: { transitions: AvailabilityTransition[]; restored: number };
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        // Serialise reversals of the same deduction so two returns cannot both
        // restore the same units.
        await this.locks.lockDeduction(tx, pharmacyId, deductionId);
        const allocations = await tx.stockAllocation.findMany({
          where: { deductionId },
          include: { batch: { select: { expiryDate: true, createdAt: true } } },
        });

        const restorePlan = planRestore(allocations, req);
        const total = restorePlan.reduce((s, r) => s + r.quantity, 0);
        if (total === 0) {
          throw new ConflictException('Everything on this deduction has already been restored.');
        }

        const reversal = await tx.stockReversal.create({
          data: {
            deductionId,
            idempotencyKey: key,
            kind: req.kind,
            reason: req.reason?.trim() || (req.kind === 'RETURN' ? 'Customer return' : 'Order cancelled'),
            quantity: total,
            actorId: actor.id,
          },
        });

        const batchIds = [...new Set(restorePlan.map((r) => r.batchId))];
        const locked = await this.locks.lockBatches(tx, pharmacyId, batchIds);
        const balances = new Map(locked.map((b) => [b.id, b.quantity]));

        for (const r of restorePlan) {
          await tx.stockBatch.update({
            where: { id: r.batchId },
            data: { quantity: { increment: r.quantity } },
          });
          await tx.stockAllocation.update({
            where: { id: r.allocationId },
            data: { reversedQuantity: { increment: r.quantity } },
          });
          const balanceAfter = (balances.get(r.batchId) ?? 0) + r.quantity;
          balances.set(r.batchId, balanceAfter);
          await tx.stockMovement.create({
            data: {
              pharmacyId,
              medicineId: r.medicineId,
              batchId: r.batchId,
              type: StockMovementType.REVERSAL,
              quantityDelta: r.quantity,
              balanceAfter,
              reason: reversal.reason,
              referenceType: 'STOCK_REVERSAL',
              referenceId: reversal.id,
              actorId: actor.id,
            },
          });
        }

        const after = await tx.stockAllocation.findMany({
          where: { deductionId },
          select: { quantity: true, reversedQuantity: true },
        });
        const fully = after.every((a) => a.reversedQuantity >= a.quantity);
        await tx.stockDeduction.update({
          where: { id: deductionId },
          data: {
            status: fully ? StockDeductionStatus.REVERSED : StockDeductionStatus.PARTIALLY_REVERSED,
          },
        });

        const transitions = await this.sync.syncInTx(
          tx,
          pharmacyId,
          restorePlan.map((r) => r.medicineId),
        );
        return { transitions, restored: total };
      }, LEDGER_TX);
    } catch (err) {
      if (isUniqueViolation(err)) {
        const again = await this.findDeduction(pharmacyId, { id: deductionId });
        if (again) return { ...this.present(again), replayed: true };
      }
      throw err;
    }

    await this.afterCommit(pharmacyId, outcome.transitions, actor, {
      action: req.kind === 'RETURN' ? 'inventory.stock.return' : 'inventory.stock.cancel',
      entityId: deductionId,
      metadata: { restored: outcome.restored, lines: req.lines ?? null },
    });

    const fresh = await this.findDeduction(pharmacyId, { id: deductionId });
    return { ...this.present(fresh!), replayed: false };
  }

  // -------------------------------------------------------------------------
  // Corrections
  // -------------------------------------------------------------------------

  /** Correct a batch count after a physical stock check. Signed delta. */
  async adjust(pharmacyId: string, batchId: string, delta: number, reason: string, actor: ActorContext) {
    if (!Number.isInteger(delta) || delta === 0) {
      throw new BadRequestException('Adjustment must be a non-zero whole number.');
    }
    if (!reason?.trim()) throw new BadRequestException('A reason is required for a stock adjustment.');

    const { transitions, balanceAfter, medicineId } = await this.prisma.$transaction(async (tx) => {
      const batch = await this.locks.lockBatch(tx, pharmacyId, batchId);
      if (!batch) throw new NotFoundException('Batch not found.');
      const next = batch.quantity + delta;
      if (next < 0) {
        throw new ConflictException(
          `This batch holds ${batch.quantity} unit${batch.quantity === 1 ? '' : 's'}; removing ${-delta} would make stock negative.`,
        );
      }
      await tx.stockBatch.update({
        where: { id: batchId },
        data: {
          quantity: { increment: delta },
          ...(delta > 0 ? { receivedQuantity: { increment: delta } } : {}),
        },
      });
      await tx.stockMovement.create({
        data: {
          pharmacyId,
          medicineId: batch.medicineId,
          batchId,
          type: StockMovementType.ADJUSTMENT,
          quantityDelta: delta,
          balanceAfter: next,
          reason: reason.trim(),
          referenceType: 'MANUAL',
          actorId: actor.id,
        },
      });
      const transitions = await this.sync.syncInTx(tx, pharmacyId, [batch.medicineId]);
      return { transitions, balanceAfter: next, medicineId: batch.medicineId };
    }, LEDGER_TX);

    await this.afterCommit(pharmacyId, transitions, actor, {
      action: 'inventory.stock.adjust',
      entityId: batchId,
      metadata: { medicineId, delta, balanceAfter, reason },
    });
    return { batchId, balanceAfter };
  }

  /** Remove the remaining quantity of an expired or recalled batch from stock. */
  async writeOff(pharmacyId: string, batchId: string, reason: string, actor: ActorContext) {
    const { transitions, removed, medicineId } = await this.prisma.$transaction(async (tx) => {
      const batch = await this.locks.lockBatch(tx, pharmacyId, batchId);
      if (!batch) throw new NotFoundException('Batch not found.');
      const writable =
        batch.status === StockBatchStatus.EXPIRED ||
        batch.status === StockBatchStatus.RECALLED ||
        isExpired(batch.expiryDate, utcToday());
      if (!writable) {
        throw new ConflictException('Only expired or recalled batches can be written off. Use an adjustment for other corrections.');
      }
      if (batch.quantity === 0) throw new ConflictException('This batch has no stock left to write off.');
      await tx.stockBatch.update({
        where: { id: batchId },
        data: {
          quantity: 0,
          ...(batch.status === StockBatchStatus.ACTIVE ? { status: StockBatchStatus.EXPIRED } : {}),
        },
      });
      await tx.stockMovement.create({
        data: {
          pharmacyId,
          medicineId: batch.medicineId,
          batchId,
          type: StockMovementType.EXPIRY_WRITE_OFF,
          quantityDelta: -batch.quantity,
          balanceAfter: 0,
          reason: reason?.trim() || 'Expired stock written off',
          referenceType: 'MANUAL',
          unitCost: batch.purchasePrice ?? null,
          actorId: actor.id,
        },
      });
      const transitions = await this.sync.syncInTx(tx, pharmacyId, [batch.medicineId]);
      return { transitions, removed: batch.quantity, medicineId: batch.medicineId };
    }, LEDGER_TX);

    await this.afterCommit(pharmacyId, transitions, actor, {
      action: 'inventory.stock.write_off',
      entityId: batchId,
      metadata: { medicineId, removed, reason },
    });
    return { batchId, removed };
  }

  /** Put a batch on hold, recall it, or release it back to sale. */
  async setBatchStatus(
    pharmacyId: string,
    batchId: string,
    status: 'ACTIVE' | 'QUARANTINED' | 'RECALLED',
    reason: string,
    actor: ActorContext,
  ) {
    const { transitions, previous, medicineId } = await this.prisma.$transaction(async (tx) => {
      const batch = await this.locks.lockBatch(tx, pharmacyId, batchId);
      if (!batch) throw new NotFoundException('Batch not found.');
      if (status === 'ACTIVE' && isExpired(batch.expiryDate, utcToday())) {
        throw new ConflictException('An expired batch cannot be released back to sale.');
      }
      await tx.stockBatch.update({ where: { id: batchId }, data: { status } });
      const transitions = await this.sync.syncInTx(tx, pharmacyId, [batch.medicineId]);
      return { transitions, previous: batch.status, medicineId: batch.medicineId };
    }, LEDGER_TX);

    await this.afterCommit(pharmacyId, transitions, actor, {
      action: 'inventory.batch.status',
      entityId: batchId,
      metadata: { medicineId, previous, status, reason },
    });
    return { batchId, status };
  }

  /**
   * Mark every ACTIVE batch whose expiry date has passed as EXPIRED, and
   * re-derive availability for the medicines affected. Run by the scheduled
   * alert job. Returns the number of batches expired.
   */
  async expireDueBatches(now: Date = new Date()): Promise<number> {
    const today = utcToday(now);
    const due = await this.prisma.stockBatch.findMany({
      where: { status: StockBatchStatus.ACTIVE, expiryDate: { lt: today } },
      select: { id: true, pharmacyId: true, medicineId: true },
      take: 5000,
    });
    if (due.length === 0) return 0;

    const byPharmacy = new Map<string, typeof due>();
    for (const b of due) byPharmacy.set(b.pharmacyId, [...(byPharmacy.get(b.pharmacyId) ?? []), b]);

    let expired = 0;
    for (const [pharmacyId, batches] of byPharmacy) {
      try {
        const transitions = await this.prisma.$transaction(async (tx) => {
          const { count } = await tx.stockBatch.updateMany({
            where: { id: { in: batches.map((b) => b.id) }, status: StockBatchStatus.ACTIVE },
            data: { status: StockBatchStatus.EXPIRED },
          });
          expired += count;
          return this.sync.syncInTx(tx, pharmacyId, batches.map((b) => b.medicineId), now);
        }, LEDGER_TX);
        await this.sync.publish(transitions);
        await this.audit.write(null, 'inventory.batch.expired', 'Inventory', null, {
          pharmacyId,
          batchIds: batches.map((b) => b.id),
        });
      } catch (err) {
        this.logger.error(`Expiring batches failed for ${pharmacyId}: ${(err as Error)?.message}`);
      }
    }
    return expired;
  }

  // -------------------------------------------------------------------------
  // Reads & helpers
  // -------------------------------------------------------------------------

  async getDeduction(pharmacyId: string, id: string) {
    const deduction = await this.findDeduction(pharmacyId, { id });
    if (!deduction) throw new NotFoundException('Deduction not found.');
    return this.present(deduction);
  }

  async listDeductions(pharmacyId: string, take = 50) {
    const rows = await this.prisma.stockDeduction.findMany({
      where: { pharmacyId },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(take, 1), 200),
      include: DEDUCTION_INCLUDE,
    });
    return rows.map((r) => this.present(r));
  }

  private findDeduction(
    pharmacyId: string,
    where: { id: string } | { idempotencyKey: string },
  ) {
    return 'id' in where
      ? this.prisma.stockDeduction.findFirst({ where: { id: where.id, pharmacyId }, include: DEDUCTION_INCLUDE })
      : this.prisma.stockDeduction.findUnique({
          where: { pharmacyId_idempotencyKey: { pharmacyId, idempotencyKey: where.idempotencyKey } },
          include: DEDUCTION_INCLUDE,
        });
  }

  private replay(existing: DeductionWithRelations, requestHash: string) {
    if (existing.requestHash !== requestHash) {
      throw new ConflictException({
        message: 'This idempotency key was already used for a different deduction. Use a new key for a new sale.',
        code: 'IDEMPOTENCY_KEY_REUSED',
        deductionId: existing.id,
      });
    }
    return { ...this.present(existing), replayed: true };
  }

  private present(d: DeductionWithRelations) {
    return {
      id: d.id,
      idempotencyKey: d.idempotencyKey,
      referenceType: d.referenceType,
      referenceId: d.referenceId,
      reason: d.reason,
      status: d.status,
      createdAt: d.createdAt,
      allocations: d.allocations.map((a) => ({
        id: a.id,
        medicineId: a.medicineId,
        medicineName: a.batch.medicine.canonicalName,
        strength: a.batch.medicine.strength,
        batchId: a.batchId,
        batchNumber: a.batch.batchNumber,
        expiryDate: a.batch.expiryDate,
        quantity: a.quantity,
        reversedQuantity: a.reversedQuantity,
      })),
      reversals: d.reversals.map((r) => ({
        id: r.id,
        kind: r.kind,
        reason: r.reason,
        quantity: r.quantity,
        createdAt: r.createdAt,
      })),
    };
  }

  private async assertMedicine(medicineId: string) {
    const medicine = await this.prisma.medicineEntity.findFirst({
      where: { id: medicineId, isSuppressed: false },
      select: { id: true },
    });
    if (!medicine) {
      throw new NotFoundException('That medicine is not in the MediBase catalogue. Choose a catalogue medicine.');
    }
  }

  async assertSupplier(pharmacyId: string, supplierId: string) {
    const supplier = await this.prisma.supplier.findFirst({
      where: { id: supplierId, pharmacyId },
      select: { id: true },
    });
    if (!supplier) throw new NotFoundException('Supplier not found.');
  }

  /**
   * Post-commit work shared by every ledger write: availability side effects,
   * the audit trail, and (for receipts) the directory-promotion rule the
   * existing inventory paths already apply. None of it may throw.
   */
  async afterCommit(
    pharmacyId: string,
    transitions: AvailabilityTransition[],
    actor: ActorContext,
    entry: { action: string; entityId: string | null; metadata: Record<string, unknown>; promote?: boolean },
  ) {
    await this.sync.publish(transitions);
    // Alerts follow stock immediately rather than waiting for the next
    // scheduled pass. Not awaited: evaluatePharmacy never throws, and the
    // caller's response should not wait on it.
    void this.alerts.evaluatePharmacy(pharmacyId);
    try {
      await this.audit.write(
        actor.id,
        entry.action,
        'Inventory',
        entry.entityId,
        {
          pharmacyId,
          userRole: actor.role ?? null,
          ...entry.metadata,
          availability: transitions.map((t) => ({
            medicineId: t.medicine.id,
            from: t.previousStatus,
            to: t.status,
          })),
        } as Prisma.InputJsonValue,
        actor.ipAddress,
      );
    } catch (err) {
      this.logger.error(`Audit write failed for ${entry.action}: ${(err as Error)?.message}`);
    }
    if (entry.promote) {
      try {
        const promoted = await promoteClaimedByReporting(this.prisma, this.audit, pharmacyId, {
          actorId: actor.id,
          ipAddress: actor.ipAddress,
          reason: PROMOTION_REASONS.REPORTED,
        });
        if (promoted) {
          await grantInitialEvaluation(this.prisma, this.audit, pharmacyId, {
            trigger: 'network-join',
            actorId: actor.id,
            ipAddress: actor.ipAddress,
          });
        }
      } catch (err) {
        this.logger.error(`Promotion check failed for ${pharmacyId}: ${(err as Error)?.message}`);
      }
    }
  }
}

const DEDUCTION_INCLUDE = {
  allocations: {
    orderBy: { id: 'asc' as const },
    include: {
      batch: {
        select: {
          batchNumber: true,
          expiryDate: true,
          medicine: { select: { canonicalName: true, strength: true } },
        },
      },
    },
  },
  reversals: { orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.StockDeductionInclude;

type DeductionWithRelations = Prisma.StockDeductionGetPayload<{ include: typeof DEDUCTION_INCLUDE }>;

/** Sum quantities per medicine and order by id — the lock order. */
export function mergeLines(lines: Array<{ medicineId: string; quantity: number }> = []) {
  const totals = new Map<string, number>();
  for (const l of lines) {
    if (!l?.medicineId) throw new BadRequestException('Every line needs a medicineId.');
    if (!Number.isInteger(l.quantity) || l.quantity <= 0) {
      throw new BadRequestException('Every line needs a positive whole-number quantity.');
    }
    totals.set(l.medicineId, (totals.get(l.medicineId) ?? 0) + l.quantity);
  }
  return [...totals.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([medicineId, quantity]) => ({ medicineId, quantity }));
}

function hashRequest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function defaultReason(type: DeductionRequest['referenceType']): string {
  return {
    SALE: 'Confirmed sale',
    FULFILMENT: 'Order fulfilled',
    POS: 'Point-of-sale transaction',
    MANUAL: 'Manual dispense',
  }[type];
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

interface AllocationForRestore {
  id: string;
  batchId: string;
  medicineId: string;
  quantity: number;
  reversedQuantity: number;
  batch: { expiryDate: Date; createdAt: Date };
}

/**
 * Which allocations a reversal restores into, and how much.
 *
 * A cancellation restores everything not yet restored. A return restores the
 * requested units per medicine and refuses more than remain, starting from the
 * longest-dated batch it was drawn from — returned units go back where they
 * will stay sellable longest. Exported for tests.
 */
export function planRestore(allocations: AllocationForRestore[], req: ReversalRequest) {
  const remaining = (a: AllocationForRestore) => a.quantity - a.reversedQuantity;
  const plan: Array<{ allocationId: string; batchId: string; medicineId: string; quantity: number }> = [];

  if (req.kind === 'CANCELLATION' && !req.lines?.length) {
    for (const a of allocations) {
      if (remaining(a) > 0) {
        plan.push({ allocationId: a.id, batchId: a.batchId, medicineId: a.medicineId, quantity: remaining(a) });
      }
    }
    return plan;
  }

  for (const line of mergeLines(req.lines)) {
    const candidates = allocations
      .filter((a) => a.medicineId === line.medicineId && remaining(a) > 0)
      .sort((x, y) =>
        compareFefo(
          { id: y.batchId, quantity: 0, status: 'ACTIVE', expiryDate: y.batch.expiryDate, createdAt: y.batch.createdAt },
          { id: x.batchId, quantity: 0, status: 'ACTIVE', expiryDate: x.batch.expiryDate, createdAt: x.batch.createdAt },
        ),
      );
    const available = candidates.reduce((s, a) => s + remaining(a), 0);
    if (line.quantity > available) {
      throw new ConflictException(
        available === 0
          ? 'Nothing of that medicine on this deduction is left to restore.'
          : `Only ${available} unit${available === 1 ? '' : 's'} of that medicine can still be restored on this deduction.`,
      );
    }
    let left = line.quantity;
    for (const a of candidates) {
      if (left === 0) break;
      const take = Math.min(remaining(a), left);
      plan.push({ allocationId: a.id, batchId: a.batchId, medicineId: a.medicineId, quantity: take });
      left -= take;
    }
  }
  return plan;
}
