import { Injectable } from '@nestjs/common';
import { StockMovementType } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { compareFefo, isSellable, utcToday } from '../domain/stock-rules';

const DAY_MS = 86_400_000;

export interface ConsumptionEvent {
  medicineId: string;
  /** Units consumed: positive for a deduction, negative for a reversal. */
  units: number;
  at: Date;
}

export interface InsightOptions {
  leadTimeDays?: number;
  coverDays?: number;
}

type Confidence = 'high' | 'medium' | 'low' | 'none';

/**
 * Stock intelligence: movement speed, consumption history, reorder
 * suggestions, projected stockout dates and seasonal patterns.
 *
 * Statistical, not generative, and computed only from this pharmacy's own
 * recorded deductions and reversals — never from catalogue-wide or invented
 * data. Every figure that is a projection is returned under `forecast`,
 * separately from the confirmed `stock` figures it is based on, with the size
 * of the history behind it and a confidence label, so the portal can show a
 * recommendation as a recommendation. With no recorded consumption there is
 * nothing to forecast from, and the response says so rather than guessing.
 *
 * Optional: INVENTORY_INSIGHTS=off disables it without affecting stock.
 */
@Injectable()
export class StockInsightsService {
  constructor(private readonly prisma: PrismaService) {}

  enabled(): boolean {
    return process.env.INVENTORY_INSIGHTS !== 'off';
  }

  async insights(pharmacyId: string, opts: InsightOptions = {}, now: Date = new Date()) {
    if (!this.enabled()) {
      return { enabled: false, reason: 'Stock intelligence is turned off on this deployment.' };
    }
    const leadTimeDays = clampInt(opts.leadTimeDays, 0, 90, 7);
    const coverDays = clampInt(opts.coverDays, 1, 180, 30);
    const today = utcToday(now);
    const since = new Date(today.getTime() - 365 * DAY_MS);

    const [movements, batches] = await Promise.all([
      this.prisma.stockMovement.findMany({
        where: {
          pharmacyId,
          type: { in: [StockMovementType.DEDUCTION, StockMovementType.REVERSAL] },
          createdAt: { gte: since },
        },
        select: { medicineId: true, quantityDelta: true, type: true, createdAt: true },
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
          medicine: { select: { canonicalName: true, strength: true, dosageForm: true } },
        },
      }),
    ]);

    const events: ConsumptionEvent[] = movements.map((m) => ({
      medicineId: m.medicineId,
      units: -m.quantityDelta,
      at: m.createdAt,
    }));

    return {
      enabled: true,
      kind: 'forecast',
      generatedAt: now,
      parameters: { leadTimeDays, coverDays },
      basis: {
        source: 'Stock deductions and reversals recorded in this pharmacy\'s ledger over the last 365 days.',
        events: movements.filter((m) => m.type === StockMovementType.DEDUCTION).length,
        medicinesWithHistory: new Set(events.map((e) => e.medicineId)).size,
        note:
          'Projections assume recent consumption continues. They are recommendations for a pharmacist to review, ' +
          'not confirmed stock, and they cannot see demand that was never recorded as a deduction.',
      },
      ...analyse(batches, events, today, leadTimeDays, coverDays),
    };
  }
}

interface BatchForInsight {
  id: string;
  medicineId: string;
  quantity: number;
  expiryDate: Date;
  status: string;
  createdAt: Date;
  medicine: { canonicalName: string; strength: string | null; dosageForm: string | null };
}

/** Pure analysis; exported for tests. */
export function analyse(
  batches: BatchForInsight[],
  events: ConsumptionEvent[],
  today: Date,
  leadTimeDays: number,
  coverDays: number,
) {
  const medicines = new Map<string, { info: BatchForInsight['medicine']; batches: BatchForInsight[] }>();
  for (const b of batches) {
    const entry = medicines.get(b.medicineId) ?? { info: b.medicine, batches: [] };
    entry.batches.push(b);
    medicines.set(b.medicineId, entry);
  }
  const eventsByMedicine = new Map<string, ConsumptionEvent[]>();
  for (const e of events) eventsByMedicine.set(e.medicineId, [...(eventsByMedicine.get(e.medicineId) ?? []), e]);

  const rows = [...medicines.entries()].map(([medicineId, { info, batches: list }]) => {
    const evs = eventsByMedicine.get(medicineId) ?? [];
    const sellable = list.reduce((s, b) => (isSellable(b, today) ? s + b.quantity : s), 0);
    const within = (days: number) =>
      evs.filter((e) => e.at.getTime() >= today.getTime() - days * DAY_MS).reduce((s, e) => s + e.units, 0);
    const c30 = Math.max(0, within(30));
    const c90 = Math.max(0, within(90));
    const c365 = Math.max(0, within(365));

    // The averaging window is capped by how long this medicine has been held,
    // so a medicine first stocked ten days ago is not averaged over ninety.
    const firstSeen = Math.min(
      ...list.map((b) => b.createdAt.getTime()),
      ...evs.map((e) => e.at.getTime()),
    );
    const heldDays = Math.max(1, Math.round((today.getTime() - firstSeen) / DAY_MS) + 1);
    const windowDays = Math.min(90, heldDays);
    const deductionEvents = evs.filter((e) => e.units > 0 && e.at.getTime() >= today.getTime() - 90 * DAY_MS).length;
    const avgDaily = c90 > 0 ? c90 / windowDays : 0;

    const confidence: Confidence =
      deductionEvents === 0
        ? 'none'
        : windowDays >= 60 && deductionEvents >= 20
          ? 'high'
          : windowDays >= 14 && deductionEvents >= 5
            ? 'medium'
            : 'low';

    const daysOfCover = avgDaily > 0 ? sellable / avgDaily : null;
    const stockoutDate =
      daysOfCover !== null ? new Date(today.getTime() + Math.floor(daysOfCover) * DAY_MS).toISOString().slice(0, 10) : null;
    const target = avgDaily * (leadTimeDays + coverDays);
    const suggestedReorder = avgDaily > 0 ? Math.max(0, Math.ceil(target - sellable)) : null;

    return {
      medicineId,
      name: info.canonicalName,
      strength: info.strength,
      dosageForm: info.dosageForm,
      stock: {
        sellableQuantity: sellable,
        batches: list.length,
      },
      history: {
        consumedLast30Days: c30,
        consumedLast90Days: c90,
        consumedLast365Days: c365,
        deductionEventsLast90Days: deductionEvents,
        monthly: monthlySeries(evs, today),
      },
      forecast: {
        confidence,
        averageDailyUse: round(avgDaily, 2),
        averagingWindowDays: windowDays,
        daysOfCover: daysOfCover === null ? null : round(daysOfCover, 1),
        projectedStockoutDate: stockoutDate,
        reorderSoon: daysOfCover !== null && daysOfCover <= leadTimeDays,
        suggestedReorderQuantity: suggestedReorder,
        unitsAtRiskOfExpiry: unitsLikelyToExpire(list, avgDaily, today),
        seasonality: seasonality(evs, today),
      },
    };
  });

  // Speed classes are relative to this pharmacy's own catalogue.
  const moving = rows.filter((r) => r.history.consumedLast90Days > 0).sort((a, b) => b.history.consumedLast90Days - a.history.consumedLast90Days);
  const fastCount = moving.length >= 3 ? Math.max(1, Math.ceil(moving.length * 0.2)) : moving.length;
  const fast = new Set(moving.slice(0, fastCount).map((r) => r.medicineId));
  const median = moving.length ? moving[Math.floor(moving.length / 2)].history.consumedLast90Days : 0;
  const slow = new Set(
    rows
      .filter((r) => r.stock.sellableQuantity > 0 && r.forecast.averagingWindowDays >= 30)
      .filter((r) => r.history.consumedLast90Days === 0 || (moving.length >= 3 && r.history.consumedLast90Days <= median * 0.25))
      .map((r) => r.medicineId),
  );

  const medicinesOut = rows
    .map((r) => ({
      ...r,
      movement: fast.has(r.medicineId) ? 'fast' : slow.has(r.medicineId) ? 'slow' : r.history.consumedLast90Days > 0 ? 'steady' : 'no-history',
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    medicines: medicinesOut,
    fastMoving: medicinesOut.filter((m) => m.movement === 'fast').map((m) => m.medicineId),
    slowMoving: medicinesOut.filter((m) => m.movement === 'slow').map((m) => m.medicineId),
    reorderSuggestions: medicinesOut
      .filter((m) => (m.forecast.suggestedReorderQuantity ?? 0) > 0)
      .sort((a, b) => (a.forecast.daysOfCover ?? Infinity) - (b.forecast.daysOfCover ?? Infinity))
      .map((m) => ({
        medicineId: m.medicineId,
        name: m.name,
        strength: m.strength,
        sellableQuantity: m.stock.sellableQuantity,
        suggestedReorderQuantity: m.forecast.suggestedReorderQuantity,
        projectedStockoutDate: m.forecast.projectedStockoutDate,
        confidence: m.forecast.confidence,
      })),
  };
}

/** Net units consumed per calendar month, oldest first, last 12 months. */
export function monthlySeries(events: ConsumptionEvent[], today: Date) {
  const months: Array<{ month: string; units: number }> = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - i, 1));
    months.push({ month: d.toISOString().slice(0, 7), units: 0 });
  }
  const index = new Map(months.map((m, i) => [m.month, i]));
  for (const e of events) {
    const i = index.get(e.at.toISOString().slice(0, 7));
    if (i !== undefined) months[i].units += e.units;
  }
  return months.map((m) => ({ ...m, units: Math.max(0, m.units) }));
}

/**
 * A seasonal pattern needs at least a year of history; anything less is
 * reported as insufficient rather than read as a trend.
 */
export function seasonality(events: ConsumptionEvent[], today: Date) {
  if (events.length === 0) return { status: 'insufficient-history' as const, detail: 'No consumption recorded yet.' };
  const first = Math.min(...events.map((e) => e.at.getTime()));
  const spanDays = (today.getTime() - first) / DAY_MS;
  if (spanDays < 330) {
    return {
      status: 'insufficient-history' as const,
      detail: `About ${Math.max(1, Math.round(spanDays / 30))} month(s) of history; a seasonal pattern needs at least 12.`,
    };
  }
  const series = monthlySeries(events, today);
  const mean = series.reduce((s, m) => s + m.units, 0) / series.length;
  if (mean <= 0) return { status: 'insufficient-history' as const, detail: 'No consumption in the last 12 months.' };
  const peak = series.reduce((a, b) => (b.units > a.units ? b : a));
  const ratio = peak.units / mean;
  return ratio >= 1.5
    ? { status: 'seasonal' as const, peakMonth: peak.month, peakToAverage: round(ratio, 2), detail: `Demand peaks around ${peak.month} at ${round(ratio, 1)}× the monthly average.` }
    : { status: 'stable' as const, peakToAverage: round(ratio, 2), detail: 'No strong seasonal peak in the last 12 months.' };
}

/**
 * Units that will still be on the shelf when their batch expires if
 * consumption continues at the average rate, drawing FEFO.
 */
export function unitsLikelyToExpire(batches: BatchForInsight[], avgDaily: number, today: Date): number {
  const sellable = batches.filter((b) => isSellable(b, today)).sort(compareFefo);
  let elapsedDays = 0;
  let atRisk = 0;
  for (const b of sellable) {
    const daysLeft = (b.expiryDate.getTime() - today.getTime()) / DAY_MS + 1;
    const usable = Math.max(0, daysLeft - elapsedDays);
    const consumable = avgDaily * usable;
    if (consumable >= b.quantity) {
      elapsedDays += avgDaily > 0 ? b.quantity / avgDaily : 0;
    } else {
      atRisk += Math.round(b.quantity - consumable);
      elapsedDays = Math.max(elapsedDays, daysLeft);
    }
  }
  return atRisk;
}

function round(n: number, dp: number) {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number) {
  if (value === undefined || value === null || !Number.isFinite(Number(value))) return fallback;
  return Math.min(max, Math.max(min, Math.round(Number(value))));
}
