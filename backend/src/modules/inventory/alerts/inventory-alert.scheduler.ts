import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { StockLedgerService } from '../ledger/stock-ledger.service';
import { InventoryAlertService } from './inventory-alert.service';

/** Default cadence: hourly. Expiry is day-granular, so this is ample. */
export const DEFAULT_ALERT_INTERVAL_MS = 60 * 60 * 1000;
const MIN_INTERVAL_MS = 60 * 1000;
const FIRST_RUN_DELAY_MS = 30 * 1000;

/**
 * Background job for stock alerts: expire batches whose date has passed (which
 * re-derives patient availability), then reconcile every pharmacy's alerts.
 *
 * A guarded interval, matching the API's other schedulers rather than adding a
 * scheduling dependency. Safe to run on several instances at once: alert rows
 * and portal notifications are keyed, so a concurrent run cannot duplicate
 * them, and batch expiry is a conditional update.
 *
 * Off under NODE_ENV=test; disable elsewhere with INVENTORY_ALERT_SCHEDULER=off.
 * INVENTORY_ALERT_INTERVAL_MS overrides the cadence (minimum one minute).
 */
@Injectable()
export class InventoryAlertScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InventoryAlertScheduler.name);
  private timer: NodeJS.Timeout | null = null;
  private firstRun: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly ledger: StockLedgerService,
    private readonly alerts: InventoryAlertService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    if (process.env.INVENTORY_ALERT_SCHEDULER === 'off') {
      this.logger.log('Inventory alert scheduler disabled by INVENTORY_ALERT_SCHEDULER=off');
      return;
    }
    const interval = Math.max(
      Number(process.env.INVENTORY_ALERT_INTERVAL_MS) || DEFAULT_ALERT_INTERVAL_MS,
      MIN_INTERVAL_MS,
    );
    this.timer = setInterval(() => void this.tick(), interval);
    this.timer.unref?.();
    this.firstRun = setTimeout(() => void this.tick(), FIRST_RUN_DELAY_MS);
    this.firstRun.unref?.();
    this.logger.log(`Inventory alert scheduler started (every ${Math.round(interval / 1000)}s)`);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.firstRun) clearTimeout(this.firstRun);
    this.timer = null;
    this.firstRun = null;
  }

  async tick(now: Date = new Date()) {
    if (this.running) return null;
    this.running = true;
    try {
      const expired = await this.ledger.expireDueBatches(now);
      const totals = await this.alerts.evaluateAll(now);
      if (expired || totals.opened || totals.reopened || totals.resolved) {
        this.logger.log(
          `Inventory alerts: ${expired} batch(es) expired, ${totals.opened} opened, ${totals.reopened} reopened, ` +
            `${totals.resolved} resolved, ${totals.notified} notified across ${totals.pharmacies} pharmacies`,
        );
      }
      return { expired, ...totals };
    } catch (err) {
      this.logger.error(`Inventory alert pass failed: ${(err as Error)?.message}`);
      return null;
    } finally {
      this.running = false;
    }
  }
}
