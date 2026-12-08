import { Injectable, NotFoundException } from '@nestjs/common';
import {
  AvailabilityConfidence,
  InventoryAlertState,
  Prisma,
  StockMovementType,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { MedibaseService } from '../../medibase/medibase.service';
import { normalizeBatchNumber } from '../domain/invoice-rules';
import {
  BatchStockStatus,
  DEFAULT_EXPIRY_WINDOWS,
  batchStockStatus,
  compareFefo,
  deriveAvailabilityStatus,
  isExpired,
  isSellable,
  utcToday,
} from '../domain/stock-rules';
import { InventoryAlertService } from '../alerts/inventory-alert.service';

export type StockFilter = 'all' | 'low' | 'out' | 'expiring' | 'expired';

const BARCODE_SYSTEMS = ['GTIN', 'EAN', 'UPC', 'NDC', 'LOCAL'] as const;

const money = (d: Prisma.Decimal | null | undefined, dp = 2) => (d === null || d === undefined ? null : d.toFixed(dp));
const dateOnly = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

/**
 * Read models for the batch inventory: stock by medicine, the movement
 * ledger, the dashboard, and barcode lookup.
 *
 * `canSeeCost` is decided by the controller from the caller's role. When it is
 * false, purchase prices and valuation are omitted from the response entirely —
 * not returned and hidden by the client — the same rule the billing endpoint
 * applies to financial detail.
 */
@Injectable()
export class StockQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly medibase: MedibaseService,
    private readonly alerts: InventoryAlertService,
  ) {}

  async listStock(
    pharmacyId: string,
    opts: { search?: string; filter?: StockFilter; medicineId?: string },
    canSeeCost: boolean,
  ) {
    const today = utcToday();
    const settings = await this.alerts.getSettings(pharmacyId);
    const search = opts.search?.trim();
    const batches = await this.prisma.stockBatch.findMany({
      where: {
        pharmacyId,
        ...(opts.medicineId ? { medicineId: opts.medicineId } : {}),
        ...(search
          ? {
              OR: [
                { batchNumber: { contains: search, mode: 'insensitive' as const } },
                { medicine: { canonicalName: { contains: search, mode: 'insensitive' as const } } },
                { medicine: { genericName: { contains: search, mode: 'insensitive' as const } } },
                { medicine: { brandNames: { has: search } } },
              ],
            }
          : {}),
      },
      include: {
        medicine: { select: { id: true, canonicalName: true, genericName: true, strength: true, dosageForm: true } },
        supplier: { select: { id: true, name: true } },
      },
      take: 5000,
    });

    const byMedicine = new Map<string, typeof batches>();
    for (const b of batches) byMedicine.set(b.medicineId, [...(byMedicine.get(b.medicineId) ?? []), b]);

    const maxWindow = Math.max(...settings.expiryWindowsDays, 0);
    const rows = [...byMedicine.values()].map((list) => {
      const m = list[0].medicine;
      const sorted = [...list].sort(compareFefo);
      const sellable = sorted.reduce((s, b) => (isSellable(b, today) ? s + b.quantity : s), 0);
      const expiredQty = sorted.reduce((s, b) => (isExpired(b.expiryDate, today) ? s + b.quantity : s), 0);
      const onHold = sorted.reduce(
        (s, b) => (!isExpired(b.expiryDate, today) && b.status !== 'ACTIVE' ? s + b.quantity : s),
        0,
      );
      const nextSellable = sorted.find((b) => isSellable(b, today));
      const statuses = sorted.map((b) => batchStockStatus(b, today, settings.expiryWindowsDays));
      return {
        medicineId: m.id,
        name: m.canonicalName,
        generic: m.genericName,
        strength: m.strength,
        dosageForm: m.dosageForm,
        sellableQuantity: sellable,
        expiredQuantity: expiredQty,
        onHoldQuantity: onHold,
        totalQuantity: sorted.reduce((s, b) => s + b.quantity, 0),
        availability: deriveAvailabilityStatus(sellable, settings.lowStockThreshold),
        nextExpiry: dateOnly(nextSellable?.expiryDate),
        hasExpiring: statuses.includes('expiring'),
        hasExpired: sorted.some((b, i) => statuses[i] === 'expired' && b.quantity > 0),
        batchCount: sorted.length,
        batches: sorted.map((b, i) => this.presentBatch(b, statuses[i], canSeeCost)),
      };
    });

    const filtered = rows.filter((r) => {
      switch (opts.filter) {
        case 'low':
          return r.availability === 'limited';
        case 'out':
          return r.availability === 'out-of-stock';
        case 'expiring':
          return r.hasExpiring;
        case 'expired':
          return r.hasExpired;
        default:
          return true;
      }
    });

    return {
      lowStockThreshold: settings.lowStockThreshold,
      expiryWindowsDays: settings.expiryWindowsDays,
      maxExpiryWindowDays: maxWindow,
      medicines: filtered.sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  async getBatch(pharmacyId: string, batchId: string, canSeeCost: boolean) {
    const b = await this.prisma.stockBatch.findFirst({
      where: { id: batchId, pharmacyId },
      include: {
        medicine: { select: { id: true, canonicalName: true, genericName: true, strength: true, dosageForm: true } },
        supplier: { select: { id: true, name: true } },
      },
    });
    if (!b) throw new NotFoundException('Batch not found.');
    const settings = await this.alerts.getSettings(pharmacyId);
    const movements = await this.listMovements(pharmacyId, { batchId, take: 100 }, canSeeCost);
    return {
      ...this.presentBatch(b, batchStockStatus(b, utcToday(), settings.expiryWindowsDays), canSeeCost),
      medicine: b.medicine,
      movements,
    };
  }

  async listMovements(
    pharmacyId: string,
    opts: { medicineId?: string; batchId?: string; type?: StockMovementType; take?: number; before?: string },
    canSeeCost: boolean,
  ) {
    const rows = await this.prisma.stockMovement.findMany({
      where: {
        pharmacyId,
        ...(opts.medicineId ? { medicineId: opts.medicineId } : {}),
        ...(opts.batchId ? { batchId: opts.batchId } : {}),
        ...(opts.type ? { type: opts.type } : {}),
        ...(opts.before ? { createdAt: { lt: new Date(opts.before) } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(opts.take ?? 50, 1), 200),
      include: {
        medicine: { select: { canonicalName: true, strength: true } },
        batch: { select: { batchNumber: true, expiryDate: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      quantityDelta: r.quantityDelta,
      balanceAfter: r.balanceAfter,
      reason: r.reason,
      referenceType: r.referenceType,
      referenceId: r.referenceId,
      medicineId: r.medicineId,
      medicineName: r.medicine.canonicalName,
      strength: r.medicine.strength,
      batchId: r.batchId,
      batchNumber: r.batch.batchNumber,
      expiryDate: dateOnly(r.batch.expiryDate),
      ...(canSeeCost ? { unitCost: money(r.unitCost, 4) } : {}),
      actorId: r.actorId,
      createdAt: r.createdAt,
    }));
  }

  /**
   * Inventory dashboard.
   *
   * Medicine counts and the low/out-of-stock figures come from
   * AvailabilitySignal — the same rows the existing dashboard and patient
   * search read — so a manually maintained medicine and a batch-tracked one
   * are counted the same way. Batch figures (units, expiry, value) come from
   * StockBatch and cover batch-tracked medicines only.
   */
  async dashboard(pharmacyId: string, canSeeCost: boolean) {
    const today = utcToday();
    const settings = await this.alerts.getSettings(pharmacyId);
    const maxWindow = Math.max(...settings.expiryWindowsDays, ...DEFAULT_EXPIRY_WINDOWS);

    const [signals, batches, recentMovements, recentInvoices, alertCounts, pendingInvoices] = await Promise.all([
      this.prisma.availabilitySignal.groupBy({
        by: ['confidence'],
        where: { pharmacyId },
        _count: { _all: true },
      }),
      this.prisma.stockBatch.findMany({
        where: { pharmacyId },
        select: {
          id: true,
          medicineId: true,
          quantity: true,
          expiryDate: true,
          status: true,
          createdAt: true,
          purchasePrice: true,
        },
      }),
      this.listMovements(pharmacyId, { take: 8 }, canSeeCost),
      this.prisma.purchaseInvoice.findMany({
        where: { pharmacyId },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: {
          id: true,
          status: true,
          invoiceNumber: true,
          invoiceDate: true,
          supplierName: true,
          supplier: { select: { name: true } },
          grandTotal: true,
          createdAt: true,
          _count: { select: { lines: true } },
        },
      }),
      this.prisma.inventoryAlert.groupBy({
        by: ['type'],
        where: { pharmacyId, state: { in: [InventoryAlertState.OPEN, InventoryAlertState.ACKNOWLEDGED] } },
        _count: { _all: true },
      }),
      this.prisma.purchaseInvoice.count({
        where: { pharmacyId, status: { in: ['PENDING_REVIEW', 'EXTRACTION_FAILED'] } },
      }),
    ]);

    const countFor = (c: AvailabilityConfidence[]) =>
      signals.filter((s) => c.includes(s.confidence)).reduce((n, s) => n + s._count._all, 0);

    const tracked = new Set(batches.map((b) => b.medicineId));
    let sellableUnits = 0;
    let expiringBatches = 0;
    let expiredBatches = 0;
    let expiredUnits = 0;
    let value = new Prisma.Decimal(0);
    let expiredValue = new Prisma.Decimal(0);
    let unpricedUnits = 0;

    for (const b of batches) {
      const expired = isExpired(b.expiryDate, today);
      if (isSellable(b, today)) {
        sellableUnits += b.quantity;
        if (b.purchasePrice) value = value.add(b.purchasePrice.mul(b.quantity));
        else unpricedUnits += b.quantity;
      }
      if (b.quantity > 0 && expired) {
        expiredBatches++;
        expiredUnits += b.quantity;
        if (b.purchasePrice) expiredValue = expiredValue.add(b.purchasePrice.mul(b.quantity));
      } else if (b.quantity > 0) {
        const days = Math.round((b.expiryDate.getTime() - today.getTime()) / 86_400_000);
        if (days <= maxWindow) expiringBatches++;
      }
    }

    const alerts = Object.fromEntries(alertCounts.map((a) => [a.type, a._count._all]));

    return {
      stats: {
        totalMedicines: countFor(Object.values(AvailabilityConfidence)),
        batchTrackedMedicines: tracked.size,
        totalSellableUnits: sellableUnits,
        lowStockMedicines: countFor([AvailabilityConfidence.MODERATE]),
        outOfStockMedicines: countFor([
          AvailabilityConfidence.LOW,
          AvailabilityConfidence.UNKNOWN,
          AvailabilityConfidence.SUPPRESSED,
        ]),
        expiringBatches,
        expiredBatches,
        expiredUnits,
        pendingInvoices,
      },
      expiryWindowDays: maxWindow,
      lowStockThreshold: settings.lowStockThreshold,
      alerts: {
        lowStock: alerts.LOW_STOCK ?? 0,
        outOfStock: alerts.OUT_OF_STOCK ?? 0,
        expiringSoon: alerts.EXPIRING_SOON ?? 0,
        expired: alerts.EXPIRED ?? 0,
      },
      ...(canSeeCost
        ? {
            valuation: {
              sellableValue: value.toFixed(2),
              expiredValue: expiredValue.toFixed(2),
              unpricedUnits,
              basis:
                'Purchase cost: for each sellable batch, units on hand × the batch\'s weighted-average purchase cost per unit ' +
                '(free goods lower the unit cost). Expired, quarantined and recalled stock is excluded from the sellable value; ' +
                'expired stock is shown separately. Units with no recorded purchase price are not valued and are counted as unpriced.',
            },
          }
        : {}),
      recentMovements,
      recentInvoices: recentInvoices.map((i) => ({
        id: i.id,
        status: i.status,
        invoiceNumber: i.invoiceNumber,
        invoiceDate: dateOnly(i.invoiceDate),
        supplierName: i.supplier?.name ?? i.supplierName,
        ...(canSeeCost ? { grandTotal: money(i.grandTotal) } : {}),
        lineCount: i._count.lines,
        createdAt: i.createdAt,
      })),
    };
  }

  /**
   * What a scanned code refers to: one of this pharmacy's batches (by batch
   * number), a catalogue medicine (by GTIN/EAN/UPC/NDC/local code), or both.
   * Scanners type the code and press Enter, so the input is any string.
   */
  async lookup(pharmacyId: string, code: string, canSeeCost: boolean) {
    const raw = (code ?? '').trim();
    if (!raw) return { code: raw, medicine: null, batches: [] };
    const today = utcToday();
    const settings = await this.alerts.getSettings(pharmacyId);

    const batchNumber = normalizeBatchNumber(raw);
    const batchHits = batchNumber
      ? await this.prisma.stockBatch.findMany({
          where: { pharmacyId, batchNumber },
          include: {
            medicine: { select: { id: true, canonicalName: true, genericName: true, strength: true, dosageForm: true } },
            supplier: { select: { id: true, name: true } },
          },
        })
      : [];

    let medicine: unknown = null;
    for (const system of BARCODE_SYSTEMS) {
      try {
        medicine = await this.medibase.lookupByIdentifier(system, raw);
        if (medicine) break;
      } catch {
        // Not a well-formed code for this system, or no mapping: try the next.
      }
    }
    const medicineId = (medicine as { id?: string } | null)?.id;
    const medicineBatches = medicineId
      ? await this.prisma.stockBatch.findMany({
          where: { pharmacyId, medicineId },
          include: {
            medicine: { select: { id: true, canonicalName: true, genericName: true, strength: true, dosageForm: true } },
            supplier: { select: { id: true, name: true } },
          },
        })
      : [];

    const seen = new Set<string>();
    const batches = [...batchHits, ...medicineBatches]
      .filter((b) => (seen.has(b.id) ? false : (seen.add(b.id), true)))
      .sort(compareFefo)
      .map((b) => ({
        ...this.presentBatch(b, batchStockStatus(b, today, settings.expiryWindowsDays), canSeeCost),
        medicine: b.medicine,
      }));

    return { code: raw, medicine, batches };
  }

  private presentBatch(
    b: {
      id: string;
      medicineId: string;
      batchNumber: string;
      manufacturer: string | null;
      manufacturingDate: Date | null;
      expiryDate: Date;
      quantity: number;
      receivedQuantity: number;
      purchasePrice: Prisma.Decimal | null;
      sellingPrice: Prisma.Decimal | null;
      status: string;
      supplier?: { id: string; name: string } | null;
      createdAt: Date;
    },
    stockStatus: BatchStockStatus,
    canSeeCost: boolean,
  ) {
    return {
      id: b.id,
      medicineId: b.medicineId,
      batchNumber: b.batchNumber,
      manufacturer: b.manufacturer,
      manufacturingDate: dateOnly(b.manufacturingDate),
      expiryDate: dateOnly(b.expiryDate),
      quantity: b.quantity,
      receivedQuantity: b.receivedQuantity,
      sellingPrice: money(b.sellingPrice),
      ...(canSeeCost ? { purchasePrice: money(b.purchasePrice, 4) } : {}),
      status: b.status,
      stockStatus,
      supplier: b.supplier ?? null,
      receivedAt: b.createdAt,
    };
  }
}
