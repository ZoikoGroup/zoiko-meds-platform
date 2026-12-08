import { Injectable, Logger } from '@nestjs/common';
import { AvailabilityConfidence, UploadMethod } from '@prisma/client';
import { PharmacyNotificationService } from '../../pharmacy/notifications/pharmacy-notification.service';
import { SavedMedicineLinkService } from '../../saved-link/saved-medicine-link.service';
import {
  AvailabilityStatus,
  STATUS_TO_CONFIDENCE,
  deriveAvailabilityStatus,
  sellableQuantity,
  utcToday,
} from '../domain/stock-rules';
import { Tx } from './stock-locks';

/** Default low-stock threshold when a pharmacy has saved no alert settings. */
export const DEFAULT_LOW_STOCK_THRESHOLD = 10;

const CONFIDENCE_TO_STATUS: Record<AvailabilityConfidence, AvailabilityStatus> = {
  HIGH: 'available',
  MODERATE: 'limited',
  LOW: 'out-of-stock',
  UNKNOWN: 'out-of-stock',
  SUPPRESSED: 'out-of-stock',
};

/** What changed for one medicine, published after the transaction commits. */
export interface AvailabilityTransition {
  pharmacyId: string;
  medicine: { id: string; canonicalName: string; strength: string | null };
  previousStatus: AvailabilityStatus | null;
  status: AvailabilityStatus;
  sellable: number;
}

/**
 * Keeps the existing, patient-facing AvailabilitySignal in step with batch stock.
 *
 * This is the backward-compatibility seam. Patient search, /availability, the
 * pharmacy availability page and every report read AvailabilitySignal and
 * nothing else; none of them knows batches exist. For a medicine that has
 * batches at a pharmacy, the signal is *derived* here from sellable quantity —
 * so expired or quarantined stock stops being advertised the moment it stops
 * being sellable. A medicine with no batches is never touched, and keeps the
 * status its pharmacist set by hand, exactly as before.
 *
 * Exact quantities go into InventorySignal.quantityOnHand, the confidential
 * intake table that was designed for them and that no public route reads.
 */
@Injectable()
export class AvailabilitySyncService {
  private readonly logger = new Logger(AvailabilitySyncService.name);

  constructor(
    private readonly portalNotifications: PharmacyNotificationService,
    private readonly savedLink: SavedMedicineLinkService,
  ) {}

  async lowStockThreshold(tx: Tx, pharmacyId: string): Promise<number> {
    const settings = await tx.inventoryAlertSetting.findUnique({
      where: { pharmacyId },
      select: { lowStockThreshold: true },
    });
    return settings?.lowStockThreshold ?? DEFAULT_LOW_STOCK_THRESHOLD;
  }

  /**
   * Recompute the signal for each medicine, inside the caller's transaction, so
   * stock and what patients are told commit (or roll back) together.
   */
  async syncInTx(
    tx: Tx,
    pharmacyId: string,
    medicineIds: Iterable<string>,
    now: Date = new Date(),
  ): Promise<AvailabilityTransition[]> {
    const ids = [...new Set(medicineIds)].sort();
    if (ids.length === 0) return [];

    const threshold = await this.lowStockThreshold(tx, pharmacyId);
    const today = utcToday(now);
    const transitions: AvailabilityTransition[] = [];

    for (const medicineId of ids) {
      const batches = await tx.stockBatch.findMany({
        where: { pharmacyId, medicineId },
        select: { id: true, quantity: true, expiryDate: true, status: true },
      });
      // Not batch-tracked here: leave the manually maintained signal alone.
      if (batches.length === 0) continue;

      const sellable = sellableQuantity(batches, today);
      const status = deriveAvailabilityStatus(sellable, threshold);
      const confidence = STATUS_TO_CONFIDENCE[status];

      const prior = await tx.availabilitySignal.findUnique({
        where: { medicineId_pharmacyId: { medicineId, pharmacyId } },
        select: { confidence: true },
      });

      await tx.availabilitySignal.upsert({
        where: { medicineId_pharmacyId: { medicineId, pharmacyId } },
        update: { confidence, computedAt: now },
        create: { medicineId, pharmacyId, confidence, computedAt: now },
      });

      await tx.inventorySignal.create({
        data: {
          pharmacyId,
          medicineId,
          uploadMethod: UploadMethod.MANUAL,
          quantityOnHand: sellable,
          reportedInStock: sellable > 0,
          reportedAt: now,
        },
      });

      const medicine = await tx.medicineEntity.findUnique({
        where: { id: medicineId },
        select: { id: true, canonicalName: true, strength: true },
      });

      transitions.push({
        pharmacyId,
        medicine: medicine ?? { id: medicineId, canonicalName: 'Medicine', strength: null },
        previousStatus: prior ? CONFIDENCE_TO_STATUS[prior.confidence] : null,
        status,
        sellable,
      });
    }
    return transitions;
  }

  /**
   * Side effects of a committed change, with the same semantics the manual
   * inventory path already has: the portal's Inventory tab hears about real
   * transitions only, and patients waiting on a medicine are linked/alerted
   * when it becomes obtainable. Never throws — a failed notification must not
   * look like a failed stock movement that in fact committed.
   */
  async publish(transitions: AvailabilityTransition[]): Promise<void> {
    for (const t of transitions) {
      if (t.previousStatus === t.status) continue;
      const at = Date.now();
      try {
        if (t.status === 'available') {
          await this.portalNotifications.inventoryBecameAvailable(t.pharmacyId, t.medicine, at);
        } else if (t.previousStatus !== null) {
          await this.portalNotifications.inventoryBecameUnavailable(t.pharmacyId, t.medicine, t.status, at);
        }
        const nowObtainable = t.status !== 'out-of-stock';
        const wasObtainable = t.previousStatus !== null && t.previousStatus !== 'out-of-stock';
        if (nowObtainable && !wasObtainable) {
          await this.savedLink.linkPendingSaves(t.medicine);
        }
      } catch (err) {
        this.logger.error(
          `Availability side effects failed for ${t.medicine.id} at ${t.pharmacyId}: ${(err as Error)?.message}`,
        );
      }
    }
  }
}
