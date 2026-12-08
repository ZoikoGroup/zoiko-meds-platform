import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The batch-inventory migration must be purely additive: it may create its own
 * types, tables, indexes, foreign keys and CHECK constraints, and nothing else.
 * Existing tables, types and rows are never altered, dropped or rewritten, so
 * existing manually maintained inventory keeps working exactly as it did.
 * (Applied for real against a copy of a seeded database: see the report.)
 */
const DIR = join(__dirname, '..', '..', '..', 'prisma', 'migrations');
const NAME = '20261208120000_batch_inventory';
const NEW_TABLES = [
  'Supplier', 'StockBatch', 'StockMovement', 'StockDeduction', 'StockAllocation', 'StockReversal',
  'PurchaseInvoice', 'PurchaseInvoiceDocument', 'PurchaseInvoiceLine', 'InventoryAlertSetting', 'InventoryAlert',
];
const sql = readFileSync(join(DIR, NAME, 'migration.sql'), 'utf8');
const statements = sql
  .replace(/--.*$/gm, '')
  .split(';')
  .map((s) => s.trim().replace(/\s+/g, ' '))
  .filter(Boolean);

describe('batch inventory migration — backward compatibility', () => {
  it('applies after every migration that existed before it', () => {
    // Was "is the newest migration", which stops being true the moment any
    // later feature adds one. The property that matters is the ordering
    // against the migration that preceded it when it was written.
    const all = readdirSync(DIR).filter((d) => /^\d{14}_/.test(d)).sort();
    const PRECEDING = '20260904120000_verification_change_kinds';
    expect(all).toContain(NAME);
    expect(all.indexOf(NAME)).toBe(all.indexOf(PRECEDING) + 1);
  });

  it('never drops, truncates, deletes or rewrites anything', () => {
    for (const s of statements) {
      expect(s).not.toMatch(/\b(DROP|TRUNCATE|DELETE FROM|UPDATE "|RENAME|ALTER TYPE|ALTER COLUMN)\b/i);
    }
  });

  it('only creates its own tables, and only alters those it created', () => {
    for (const s of statements) {
      const created = s.match(/^CREATE TABLE "(\w+)"/);
      if (created) expect(NEW_TABLES).toContain(created[1]);
      const altered = s.match(/^ALTER TABLE "(\w+)"/);
      if (altered) expect(NEW_TABLES).toContain(altered[1]);
      const indexed = s.match(/^CREATE (?:UNIQUE )?INDEX "\w+" ON "(\w+)"/);
      if (indexed) expect(NEW_TABLES).toContain(indexed[1]);
    }
    const kinds = new Set(statements.map((s) => s.split(' ').slice(0, 2).join(' ')));
    expect([...kinds].sort()).toEqual(['ALTER TABLE', 'CREATE INDEX', 'CREATE TABLE', 'CREATE TYPE', 'CREATE UNIQUE'].sort());
  });

  it('adds no NOT NULL column to an existing table (every column it adds is on a new table)', () => {
    expect(statements.filter((s) => /ADD COLUMN/i.test(s))).toEqual([]);
  });

  it('backs the ledger\'s invariants with database CHECK constraints', () => {
    for (const name of [
      'StockBatch_quantity_nonnegative',
      'StockBatch_receivedQuantity_nonnegative',
      'StockAllocation_quantity_positive',
      'StockAllocation_reversed_within_quantity',
      'StockReversal_quantity_positive',
      'InventoryAlertSetting_threshold_nonnegative',
    ]) {
      expect(sql).toContain(`"${name}"`);
    }
  });

  it('keeps references to medicines and pharmacies safe for existing rows', () => {
    // A medicine with stock history cannot be deleted out from under its ledger.
    expect(sql).toMatch(/ALTER TABLE "StockBatch" ADD CONSTRAINT "StockBatch_medicineId_fkey" FOREIGN KEY \("medicineId"\) REFERENCES "MedicineEntity"\("id"\) ON DELETE RESTRICT/);
  });
});
