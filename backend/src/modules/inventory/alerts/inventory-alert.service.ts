import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  InventoryAlertState,
  InventoryAlertType,
  Prisma,
  SignalNotificationType,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditWriter } from '../../admin/audit.writer';
import { PHARMACY_INVENTORY_KEY_PREFIX } from '../../pharmacy/notifications/pharmacy-notification.service';
import {
  DEFAULT_EXPIRY_WINDOWS,
  daysUntil,
  expiryWindowFor,
  isExpired,
  sellableQuantity,
  utcToday,
} from '../domain/stock-rules';
import { DEFAULT_LOW_STOCK_THRESHOLD } from '../ledger/availability-sync.service';
import { ActorContext } from '../ledger/stock-ledger.service';

export interface AlertSettings {
  lowStockThreshold: number;
  lowStockEnabled: boolean;
  outOfStockEnabled: boolean;
  expiryEnabled: boolean;
  expiryWindowsDays: number[];
  expiredEnabled: boolean;
}

export const DEFAULT_ALERT_SETTINGS: AlertSettings = {
  lowStockThreshold: DEFAULT_LOW_STOCK_THRESHOLD,
  lowStockEnabled: true,
  outOfStockEnabled: true,
  expiryEnabled: true,
  expiryWindowsDays: [...DEFAULT_EXPIRY_WINDOWS],
  expiredEnabled: true,
};

/** One condition that currently holds. */
export interface AlertCondition {
  dedupeKey: string;
  type: InventoryAlertType;
  windowDays: number | null;
  medicineId: string | null;
  batchId: string | null;
  title: string;
  message: string;
}

interface BatchForAlerts {
  id: string;
  medicineId: string;
  batchNumber: string;
  quantity: number;
  expiryDate: Date;
  status: string;
  medicine: { canonicalName: string; strength: string | null };
}

const PORTAL_ROLES: UserRole[] = [UserRole.PHARMACY_ADMIN, UserRole.PHARMACY_STAFF];
const ACTIVE_STATES: InventoryAlertState[] = [InventoryAlertState.OPEN, InventoryAlertState.ACKNOWLEDGED];

/**
 * Smart stock alerts, computed server-side on a schedule.
 *
 * Each run derives the set of conditions that hold *now* from batch stock and
 * reconciles it with stored alerts by `dedupeKey`:
 *
 *   new condition            → create OPEN, notify once
 *   condition still holding  → touch lastDetectedAt, no notification
 *   resolved condition       → RESOLVED
 *   resolved one that recurs → reopened as a new episode, notified once
 *
 * The portal notification key includes the episode's start time, so a run
 * repeated a thousand times produces one notification per episode — never a
 * duplicate — and an alert a pharmacist acknowledged stays quiet until the
 * condition clears.
 */
@Injectable()
export class InventoryAlertService {
  private readonly logger = new Logger(InventoryAlertService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditWriter,
  ) {}

  async getSettings(pharmacyId: string): Promise<AlertSettings> {
    const row = await this.prisma.inventoryAlertSetting.findUnique({ where: { pharmacyId } });
    if (!row) return { ...DEFAULT_ALERT_SETTINGS, expiryWindowsDays: [...DEFAULT_ALERT_SETTINGS.expiryWindowsDays] };
    return {
      lowStockThreshold: row.lowStockThreshold,
      lowStockEnabled: row.lowStockEnabled,
      outOfStockEnabled: row.outOfStockEnabled,
      expiryEnabled: row.expiryEnabled,
      expiryWindowsDays: row.expiryWindowsDays,
      expiredEnabled: row.expiredEnabled,
    };
  }

  async updateSettings(pharmacyId: string, patch: Partial<AlertSettings>, actor: ActorContext) {
    const data: Prisma.InventoryAlertSettingUncheckedCreateInput = {
      pharmacyId,
      ...(await this.getSettings(pharmacyId)),
      updatedById: actor.id,
    };
    if (patch.lowStockThreshold !== undefined) {
      if (!Number.isInteger(patch.lowStockThreshold) || patch.lowStockThreshold < 0 || patch.lowStockThreshold > 100000) {
        throw new BadRequestException('Low-stock threshold must be a whole number between 0 and 100000.');
      }
      data.lowStockThreshold = patch.lowStockThreshold;
    }
    for (const key of ['lowStockEnabled', 'outOfStockEnabled', 'expiryEnabled', 'expiredEnabled'] as const) {
      if (patch[key] !== undefined) data[key] = !!patch[key];
    }
    if (patch.expiryWindowsDays !== undefined) {
      const windows = [...new Set(patch.expiryWindowsDays)].sort((a, b) => a - b);
      if (!windows.length || windows.length > 6 || windows.some((w) => !Number.isInteger(w) || w < 1 || w > 365)) {
        throw new BadRequestException('Expiry windows must be 1–6 whole numbers of days between 1 and 365.');
      }
      data.expiryWindowsDays = windows;
    }
    const { pharmacyId: _p, ...update } = data;
    await this.prisma.inventoryAlertSetting.upsert({ where: { pharmacyId }, create: data, update });
    await this.audit.write(actor.id, 'inventory.alerts.settings', 'Inventory', pharmacyId, { pharmacyId, ...patch } as Prisma.InputJsonValue, actor.ipAddress);
    // A changed threshold changes what is "low" right now.
    await this.evaluatePharmacy(pharmacyId);
    return this.getSettings(pharmacyId);
  }

  async list(pharmacyId: string, opts: { state?: 'active' | InventoryAlertState; take?: number } = {}) {
    const state =
      opts.state === 'active' || !opts.state ? { in: ACTIVE_STATES } : (opts.state as InventoryAlertState);
    const rows = await this.prisma.inventoryAlert.findMany({
      where: { pharmacyId, state },
      orderBy: [{ state: 'asc' }, { lastDetectedAt: 'desc' }],
      take: Math.min(Math.max(opts.take ?? 200, 1), 500),
    });
    return rows.map((a) => ({
      id: a.id,
      type: a.type,
      windowDays: a.windowDays,
      medicineId: a.medicineId,
      batchId: a.batchId,
      title: a.title,
      message: a.message,
      state: a.state,
      severity: severityOf(a.type, a.windowDays),
      firstDetectedAt: a.firstDetectedAt,
      lastDetectedAt: a.lastDetectedAt,
      acknowledgedAt: a.acknowledgedAt,
      resolvedAt: a.resolvedAt,
    }));
  }

  async acknowledge(pharmacyId: string, id: string, actor: ActorContext) {
    const { count } = await this.prisma.inventoryAlert.updateMany({
      where: { id, pharmacyId, state: InventoryAlertState.OPEN },
      data: { state: InventoryAlertState.ACKNOWLEDGED, acknowledgedById: actor.id, acknowledgedAt: new Date() },
    });
    if (count === 0) {
      const exists = await this.prisma.inventoryAlert.findFirst({ where: { id, pharmacyId }, select: { id: true } });
      if (!exists) throw new NotFoundException('Alert not found.');
    }
    return { id, acknowledged: true };
  }

  /** Conditions that hold now. Pure; exported for tests. */
  static conditionsFor(batches: BatchForAlerts[], settings: AlertSettings, now: Date): AlertCondition[] {
    const today = utcToday(now);
    const out: AlertCondition[] = [];
    const byMedicine = new Map<string, BatchForAlerts[]>();
    for (const b of batches) byMedicine.set(b.medicineId, [...(byMedicine.get(b.medicineId) ?? []), b]);

    for (const [medicineId, list] of byMedicine) {
      const label = labelOf(list[0].medicine);
      const sellable = sellableQuantity(list, today);
      if (sellable === 0 && settings.outOfStockEnabled) {
        out.push({
          dedupeKey: `oos:${medicineId}`,
          type: InventoryAlertType.OUT_OF_STOCK,
          windowDays: null,
          medicineId,
          batchId: null,
          title: `${label} is out of stock`,
          message: 'No sellable units remain (expired and on-hold batches are excluded). Patients now see it as out of stock at your pharmacy.',
        });
      } else if (sellable > 0 && sellable <= settings.lowStockThreshold && settings.lowStockEnabled) {
        out.push({
          dedupeKey: `low:${medicineId}`,
          type: InventoryAlertType.LOW_STOCK,
          windowDays: null,
          medicineId,
          batchId: null,
          title: `${label} is running low`,
          message: `${sellable} sellable unit${sellable === 1 ? '' : 's'} left — at or below your threshold of ${settings.lowStockThreshold}.`,
        });
      }
    }

    for (const b of batches) {
      if (b.quantity <= 0) continue;
      const label = labelOf(b.medicine);
      if (isExpired(b.expiryDate, today)) {
        if (settings.expiredEnabled) {
          out.push({
            dedupeKey: `expired:${b.id}`,
            type: InventoryAlertType.EXPIRED,
            windowDays: null,
            medicineId: b.medicineId,
            batchId: b.id,
            title: `Batch ${b.batchNumber} of ${label} has expired`,
            message: `${b.quantity} unit${b.quantity === 1 ? '' : 's'} expired on ${b.expiryDate.toISOString().slice(0, 10)}. They are excluded from sale — write them off or return them to the supplier.`,
          });
        }
        continue;
      }
      if (!settings.expiryEnabled) continue;
      const window = expiryWindowFor(b.expiryDate, today, settings.expiryWindowsDays);
      if (window !== null) {
        const days = daysUntil(b.expiryDate, today);
        out.push({
          dedupeKey: `expiring:${b.id}:${window}`,
          type: InventoryAlertType.EXPIRING_SOON,
          windowDays: window,
          medicineId: b.medicineId,
          batchId: b.id,
          title: `Batch ${b.batchNumber} of ${label} expires within ${window} days`,
          message: `${b.quantity} unit${b.quantity === 1 ? '' : 's'} expire on ${b.expiryDate.toISOString().slice(0, 10)} (${days} day${days === 1 ? '' : 's'} left). FEFO will sell these first.`,
        });
      }
    }
    return out;
  }

  /** Reconcile one pharmacy's alerts with its stock. Never throws. */
  async evaluatePharmacy(pharmacyId: string, now: Date = new Date()) {
    const result = { opened: 0, reopened: 0, resolved: 0, notified: 0 };
    try {
      const [settings, batches, active] = await Promise.all([
        this.getSettings(pharmacyId),
        this.prisma.stockBatch.findMany({
          where: { pharmacyId },
          select: {
            id: true,
            medicineId: true,
            batchNumber: true,
            quantity: true,
            expiryDate: true,
            status: true,
            medicine: { select: { canonicalName: true, strength: true } },
          },
        }),
        this.prisma.inventoryAlert.findMany({ where: { pharmacyId, state: { in: ACTIVE_STATES } } }),
      ]);

      const conditions = InventoryAlertService.conditionsFor(batches, settings, now);
      const keys = new Set(conditions.map((c) => c.dedupeKey));
      const existing = conditions.length
        ? await this.prisma.inventoryAlert.findMany({
            where: { pharmacyId, dedupeKey: { in: [...keys] } },
          })
        : [];
      const byKey = new Map(existing.map((a) => [a.dedupeKey, a]));

      for (const c of conditions) {
        const prior = byKey.get(c.dedupeKey);
        if (!prior) {
          const created = await this.createAlert(pharmacyId, c, now);
          if (created) {
            result.opened++;
            if (await this.notify(pharmacyId, created.id, c, now)) result.notified++;
          }
        } else if (prior.state === InventoryAlertState.RESOLVED) {
          await this.prisma.inventoryAlert.update({
            where: { id: prior.id },
            data: {
              state: InventoryAlertState.OPEN,
              title: c.title,
              message: c.message,
              firstDetectedAt: now,
              lastDetectedAt: now,
              resolvedAt: null,
              acknowledgedAt: null,
              acknowledgedById: null,
            },
          });
          result.reopened++;
          if (await this.notify(pharmacyId, prior.id, c, now)) result.notified++;
        } else {
          await this.prisma.inventoryAlert.update({
            where: { id: prior.id },
            data: { title: c.title, message: c.message, lastDetectedAt: now },
          });
        }
      }

      const stale = active.filter((a) => !keys.has(a.dedupeKey)).map((a) => a.id);
      if (stale.length) {
        const { count } = await this.prisma.inventoryAlert.updateMany({
          where: { id: { in: stale }, state: { in: ACTIVE_STATES } },
          data: { state: InventoryAlertState.RESOLVED, resolvedAt: now },
        });
        result.resolved = count;
      }
    } catch (err) {
      this.logger.error(`Alert evaluation failed for ${pharmacyId}: ${(err as Error)?.message}`);
    }
    return result;
  }

  /** Every pharmacy that holds batches. */
  async evaluateAll(now: Date = new Date()) {
    const pharmacies = await this.prisma.stockBatch.findMany({ distinct: ['pharmacyId'], select: { pharmacyId: true } });
    const totals = { pharmacies: pharmacies.length, opened: 0, reopened: 0, resolved: 0, notified: 0 };
    for (const { pharmacyId } of pharmacies) {
      const r = await this.evaluatePharmacy(pharmacyId, now);
      totals.opened += r.opened;
      totals.reopened += r.reopened;
      totals.resolved += r.resolved;
      totals.notified += r.notified;
    }
    return totals;
  }

  /** Create, tolerating a concurrent run that created the same key first. */
  private async createAlert(pharmacyId: string, c: AlertCondition, now: Date) {
    try {
      return await this.prisma.inventoryAlert.create({
        data: {
          pharmacyId,
          type: c.type,
          windowDays: c.windowDays,
          medicineId: c.medicineId,
          batchId: c.batchId,
          dedupeKey: c.dedupeKey,
          title: c.title,
          message: c.message,
          firstDetectedAt: now,
          lastDetectedAt: now,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return null;
      throw err;
    }
  }

  /**
   * Raise the alert in the pharmacy portal's notification list (Inventory tab).
   * The key carries the episode start, so this is idempotent per episode; the
   * account's "inventory alerts" preference is applied where notifications are
   * read, as it is for every other inventory notification.
   */
  private async notify(pharmacyId: string, alertId: string, c: AlertCondition, episodeStart: Date): Promise<boolean> {
    try {
      const recipients = await this.prisma.user.findMany({
        where: { pharmacyId, role: { in: PORTAL_ROLES }, isActive: true },
        select: { id: true },
      });
      if (!recipients.length) return false;
      const dedupeKey = `${PHARMACY_INVENTORY_KEY_PREFIX}alert:${alertId}:${episodeStart.getTime()}`;
      const medicine = c.medicineId
        ? await this.prisma.medicineEntity.findUnique({ where: { id: c.medicineId }, select: { canonicalName: true } })
        : null;
      for (const r of recipients) {
        await this.prisma.signalNotification.upsert({
          where: { userId_dedupeKey: { userId: r.id, dedupeKey } },
          create: {
            userId: r.id,
            dedupeKey,
            type: c.type === InventoryAlertType.LOW_STOCK ? SignalNotificationType.LIMITED : SignalNotificationType.RUNNING_LOW,
            medicineId: c.medicineId,
            medicineName: medicine?.canonicalName ?? 'Inventory',
            title: c.title,
            description: c.message,
            actionLabel: 'View stock',
            actionKind: 'inventory',
            actionQuery: medicine?.canonicalName ?? null,
          },
          update: {},
        });
      }
      await this.prisma.inventoryAlert.update({ where: { id: alertId }, data: { notifiedAt: new Date() } });
      return true;
    } catch (err) {
      this.logger.error(`Alert notification failed for ${pharmacyId}: ${(err as Error)?.message}`);
      return false;
    }
  }
}

function labelOf(m: { canonicalName: string; strength: string | null }) {
  return m.strength ? `${m.canonicalName} ${m.strength}` : m.canonicalName;
}

function severityOf(type: InventoryAlertType, windowDays: number | null): 'critical' | 'warning' | 'serious' {
  if (type === InventoryAlertType.OUT_OF_STOCK || type === InventoryAlertType.EXPIRED) return 'critical';
  if (type === InventoryAlertType.EXPIRING_SOON && (windowDays ?? 999) <= 30) return 'critical';
  if (type === InventoryAlertType.LOW_STOCK) return 'warning';
  return 'serious';
}
