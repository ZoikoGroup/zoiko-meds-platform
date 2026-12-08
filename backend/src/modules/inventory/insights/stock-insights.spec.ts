import { FakeDb } from '../__fixtures__/fake-prisma';
import { ConsumptionEvent, StockInsightsService, analyse, monthlySeries, seasonality, unitsLikelyToExpire } from './stock-insights.service';

const TODAY = new Date(Date.UTC(2026, 11, 8));
const DAY = 86_400_000;
const ago = (days: number) => new Date(TODAY.getTime() - days * DAY);
const ahead = (days: number) => new Date(TODAY.getTime() + days * DAY);

const med = (name: string) => ({ canonicalName: name, strength: null, dosageForm: 'Tablet' });
const batch = (medicineId: string, quantity: number, expiryInDays: number, heldDays = 365, over: Record<string, unknown> = {}) => ({
  id: `${medicineId}-${quantity}-${expiryInDays}`,
  medicineId,
  quantity,
  expiryDate: ahead(expiryInDays),
  status: 'ACTIVE',
  createdAt: ago(heldDays),
  medicine: med(medicineId),
  ...over,
});
/** `perDay` units every day for `days` days. */
const daily = (medicineId: string, perDay: number, days: number): ConsumptionEvent[] =>
  Array.from({ length: days }, (_, i) => ({ medicineId, units: perDay, at: ago(i + 1) }));

describe('stock insights — computed only from recorded consumption', () => {
  it('forecasts nothing for a medicine with no recorded sales, and says so', () => {
    const out = analyse([batch('m1', 100, 300)], [], TODAY, 7, 30);
    expect(out.medicines[0].forecast).toEqual(
      expect.objectContaining({ confidence: 'none', averageDailyUse: 0, daysOfCover: null, projectedStockoutDate: null, suggestedReorderQuantity: null }),
    );
    expect(out.medicines[0].movement).toBe('slow'); // in stock for a year, never sold
    expect(out.reorderSuggestions).toEqual([]);
  });

  it('projects cover, stockout date and a reorder quantity from the average rate', () => {
    const out = analyse([batch('m1', 20, 300)], daily('m1', 2, 90), TODAY, 7, 30);
    const f = out.medicines[0].forecast;
    expect(f).toEqual(
      expect.objectContaining({
        confidence: 'high',
        averageDailyUse: 2,
        averagingWindowDays: 90,
        daysOfCover: 10,
        projectedStockoutDate: '2026-12-18',
        reorderSoon: false,
        suggestedReorderQuantity: 54, // 2/day × (7 lead + 30 cover) − 20 on hand
      }),
    );
    expect(out.reorderSuggestions.map((r) => r.medicineId)).toEqual(['m1']);
  });

  it('nets returns out of consumption', () => {
    const events = [...daily('m1', 2, 30), { medicineId: 'm1', units: -30, at: ago(2) }];
    expect(analyse([batch('m1', 50, 300)], events, TODAY, 7, 30).medicines[0].history.consumedLast30Days).toBe(30);
  });

  it('averages over how long a new medicine has been held, not a fixed 90 days', () => {
    const out = analyse([batch('m1', 50, 300, 9)], daily('m1', 2, 10), TODAY, 7, 30);
    expect(out.medicines[0].forecast).toEqual(expect.objectContaining({ averagingWindowDays: 11, confidence: 'low' }));
    expect(out.medicines[0].forecast.averageDailyUse).toBeCloseTo(20 / 11, 2);
  });

  it('excludes expired and on-hold stock from cover', () => {
    const out = analyse(
      [batch('m1', 500, -1), batch('m1', 500, 300, 365, { status: 'QUARANTINED' }), batch('m1', 10, 300)],
      daily('m1', 1, 90),
      TODAY,
      7,
      30,
    );
    expect(out.medicines[0].stock.sellableQuantity).toBe(10);
    expect(out.medicines[0].forecast.reorderSoon).toBe(false);
  });

  it('ranks fast and slow movers against the pharmacy\'s own catalogue', () => {
    const batches = ['a', 'b', 'c', 'd', 'e'].map((m) => batch(m, 100, 300));
    const events = [...daily('a', 10, 90), ...daily('b', 4, 90), ...daily('c', 4, 90), ...daily('d', 3, 90), { medicineId: 'e', units: 1, at: ago(5) }];
    const out = analyse(batches, events, TODAY, 7, 30);
    expect(out.fastMoving).toEqual(['a']);
    expect(out.slowMoving).toEqual(['e']);
    expect(out.medicines.find((m) => m.medicineId === 'c')?.movement).toBe('steady');
  });

  it('estimates units that will expire before they can be sold, drawing FEFO', () => {
    expect(unitsLikelyToExpire([batch('m1', 100, 9)], 2, TODAY)).toBe(80); // 10 days × 2 sold, 80 left
    expect(unitsLikelyToExpire([batch('m1', 10, 9), batch('m1', 100, 300)], 2, TODAY)).toBe(0);
    expect(unitsLikelyToExpire([batch('m1', 100, 9)], 0, TODAY)).toBe(100);
  });

  it('reports seasonality only with a year of history', () => {
    expect(seasonality(daily('m1', 1, 200), TODAY).status).toBe('insufficient-history');
    expect(seasonality(daily('m1', 1, 360), TODAY).status).toBe('stable');
    const spike = [...daily('m1', 1, 360), ...Array.from({ length: 20 }, (_, i) => ({ medicineId: 'm1', units: 10, at: ago(130 + i) }))];
    const s = seasonality(spike, TODAY);
    expect(s).toEqual(expect.objectContaining({ status: 'seasonal', peakMonth: '2026-07' }));
  });

  it('buckets twelve calendar months', () => {
    const series = monthlySeries([{ medicineId: 'm', units: 5, at: ago(1) }], TODAY);
    expect(series).toHaveLength(12);
    expect(series.at(-1)).toEqual({ month: '2026-12', units: 5 });
    expect(series[0].month).toBe('2026-01');
  });
});

describe('StockInsightsService', () => {
  it('labels the result a forecast with its basis, from this pharmacy\'s ledger only', async () => {
    const db = new FakeDb();
    db.tables.medicineEntity.push({ id: 'm1', ...med('Dolo') });
    db.tables.stockBatch.push(
      { ...batch('m1', 20, 300), pharmacyId: 'ph_a' },
      { ...batch('m1', 999, 300), id: 'theirs', pharmacyId: 'ph_b' },
    );
    for (const e of daily('m1', 2, 90)) {
      db.tables.stockMovement.push({ id: `mv${e.at.getTime()}`, pharmacyId: 'ph_a', medicineId: 'm1', type: 'DEDUCTION', quantityDelta: -e.units, createdAt: e.at });
    }
    db.tables.stockMovement.push({ id: 'other', pharmacyId: 'ph_b', medicineId: 'm1', type: 'DEDUCTION', quantityDelta: -500, createdAt: ago(1) });
    db.tables.stockMovement.push({ id: 'rcpt', pharmacyId: 'ph_a', medicineId: 'm1', type: 'RECEIPT', quantityDelta: 1000, createdAt: ago(1) });

    const out: any = await new StockInsightsService(db.client()).insights('ph_a', {}, TODAY);
    expect(out).toEqual(expect.objectContaining({ enabled: true, kind: 'forecast', parameters: { leadTimeDays: 7, coverDays: 30 } }));
    expect(out.basis).toEqual(expect.objectContaining({ events: 90, medicinesWithHistory: 1 }));
    expect(out.basis.note).toMatch(/recommendations/);
    expect(out.medicines[0].stock.sellableQuantity).toBe(20);
    expect(out.medicines[0].history.consumedLast90Days).toBe(180);
  });

  it('can be turned off without affecting stock', async () => {
    process.env.INVENTORY_INSIGHTS = 'off';
    try {
      expect(await new StockInsightsService(new FakeDb().client()).insights('ph_a')).toEqual(expect.objectContaining({ enabled: false }));
    } finally {
      delete process.env.INVENTORY_INSIGHTS;
    }
  });
});
