/* eslint-disable @typescript-eslint/no-explicit-any */
import { Prisma } from '@prisma/client';
import { LockedBatch, StockLocks, Tx } from '../ledger/stock-locks';

/**
 * A small in-memory stand-in for the Prisma client, covering exactly the API
 * the inventory services use. Test-only.
 *
 * Transactions run one at a time (a global mutex) and roll back by snapshot on
 * throw — a conservative model of what row locks give the real database. The
 * real locking SQL is exercised against Postgres in stock-ledger.db.spec.ts.
 * Unique indexes raise P2002 like Postgres does, and the batch quantity CHECK
 * constraint is enforced on every write.
 */

type Row = Record<string, any>;

const UNIQUES: Record<string, string[][]> = {
  stockBatch: [['pharmacyId', 'medicineId', 'batchNumber']],
  stockDeduction: [['pharmacyId', 'idempotencyKey']],
  stockReversal: [['deductionId', 'idempotencyKey']],
  availabilitySignal: [['medicineId', 'pharmacyId']],
  supplier: [['pharmacyId', 'normalizedName']],
  inventoryAlert: [['pharmacyId', 'dedupeKey']],
  signalNotification: [['userId', 'dedupeKey']],
  inventoryAlertSetting: [['pharmacyId']],
  purchaseInvoiceDocument: [['invoiceId']],
};

/** relation name → [target table, local FK, target key, many?] */
const RELATIONS: Record<string, Record<string, [string, string, string, boolean]>> = {
  stockBatch: {
    medicine: ['medicineEntity', 'medicineId', 'id', false],
    supplier: ['supplier', 'supplierId', 'id', false],
  },
  stockMovement: {
    medicine: ['medicineEntity', 'medicineId', 'id', false],
    batch: ['stockBatch', 'batchId', 'id', false],
  },
  stockDeduction: {
    allocations: ['stockAllocation', 'id', 'deductionId', true],
    reversals: ['stockReversal', 'id', 'deductionId', true],
  },
  stockAllocation: { batch: ['stockBatch', 'batchId', 'id', false] },
  purchaseInvoice: {
    supplier: ['supplier', 'supplierId', 'id', false],
    document: ['purchaseInvoiceDocument', 'id', 'invoiceId', false],
    lines: ['purchaseInvoiceLine', 'id', 'invoiceId', true],
  },
  purchaseInvoiceLine: { medicine: ['medicineEntity', 'medicineId', 'id', false] },
  purchaseInvoiceDocument: { invoice: ['purchaseInvoice', 'invoiceId', 'id', false] },
  availabilitySignal: { medicine: ['medicineEntity', 'medicineId', 'id', false] },
};

const COMPOUND_KEYS: Record<string, string[]> = {
  pharmacyId_medicineId_batchNumber: ['pharmacyId', 'medicineId', 'batchNumber'],
  pharmacyId_idempotencyKey: ['pharmacyId', 'idempotencyKey'],
  medicineId_pharmacyId: ['medicineId', 'pharmacyId'],
  pharmacyId_normalizedName: ['pharmacyId', 'normalizedName'],
  userId_dedupeKey: ['userId', 'dedupeKey'],
  pharmacyId_dedupeKey: ['pharmacyId', 'dedupeKey'],
};

const DEFAULTS: Record<string, () => Row> = {
  stockBatch: () => ({ status: 'ACTIVE', quantity: 0, receivedQuantity: 0, purchasePrice: null, sellingPrice: null, supplierId: null, manufacturer: null, manufacturingDate: null }),
  stockDeduction: () => ({ status: 'APPLIED', referenceId: null }),
  stockAllocation: () => ({ reversedQuantity: 0 }),
  purchaseInvoice: () => ({
    status: 'PENDING_REVIEW', source: 'UPLOAD', supplierId: null, supplierName: null, invoiceNumber: null,
    normalizedInvoiceNumber: null, invoiceDate: null, headerUncertainFields: [], duplicateOfId: null,
    paymentStatus: 'UNPAID', amountPaid: new Prisma.Decimal(0), grandTotal: null, subtotal: null, taxTotal: null,
    contentHash: null, extractionError: null, currency: null, supplierTaxId: null, supplierAddress: null, supplierPhone: null,
  }),
  purchaseInvoiceLine: () => ({
    medicineId: null, matchStatus: 'NOT_FOUND', uncertainFields: [], excluded: false, freeQuantity: 0, quantity: null,
    batchNumber: null, expiryDate: null, manufacturingDate: null, purchasePrice: null, sellingPrice: null,
    lineTotal: null, manufacturer: null, medicineName: null, candidates: null, batchId: null,
  }),
  inventoryAlert: () => ({ state: 'OPEN', notifiedAt: null, acknowledgedAt: null, resolvedAt: null }),
  signalNotification: () => ({ read: false, archived: false, dismissed: false }),
  supplier: () => ({ isActive: true }),
  medicineEntity: () => ({ isSuppressed: false, strength: null, genericName: null, dosageForm: null, manufacturer: null, brandNames: [] }),
};

let seq = 0;
const nextId = (table: string) => `${table}_${++seq}`;

function clone<T>(v: T): T {
  if (v instanceof Date) return new Date(v.getTime()) as any;
  if (v instanceof Prisma.Decimal) return new Prisma.Decimal(v) as any;
  if (Buffer.isBuffer(v)) return Buffer.from(v) as any;
  if (Array.isArray(v)) return v.map(clone) as any;
  if (v && typeof v === 'object') {
    const out: Row = {};
    for (const [k, val] of Object.entries(v)) out[k] = clone(val);
    return out as T;
  }
  return v;
}

function cmp(a: any, b: any): number {
  const av = a instanceof Date ? a.getTime() : a instanceof Prisma.Decimal ? a.toNumber() : a;
  const bv = b instanceof Date ? b.getTime() : b instanceof Prisma.Decimal ? b.toNumber() : b;
  return av < bv ? -1 : av > bv ? 1 : 0;
}

function eq(a: any, b: any) {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  return cmp(a, b) === 0;
}

export class FakeDb {
  tables: Record<string, Row[]> = {};
  private chain: Promise<unknown> = Promise.resolve();

  constructor() {
    for (const t of [
      'stockBatch', 'stockMovement', 'stockDeduction', 'stockAllocation', 'stockReversal', 'availabilitySignal',
      'inventorySignal', 'inventoryAlertSetting', 'medicineEntity', 'supplier', 'purchaseInvoice',
      'purchaseInvoiceLine', 'purchaseInvoiceDocument', 'inventoryAlert', 'signalNotification', 'user', 'auditLog',
      'pharmacy',
    ]) {
      this.tables[t] = [];
    }
  }

  // --- where ---------------------------------------------------------------

  matches(table: string, row: Row, where: Row | undefined): boolean {
    if (!where) return true;
    for (const [key, cond] of Object.entries(where)) {
      if (cond === undefined) continue;
      if (key === 'AND') {
        if (![].concat(cond as any).every((w: Row) => this.matches(table, row, w))) return false;
        continue;
      }
      if (key === 'OR') {
        if (!(cond as Row[]).some((w) => this.matches(table, row, w))) return false;
        continue;
      }
      if (COMPOUND_KEYS[key]) {
        if (!COMPOUND_KEYS[key].every((f) => eq(row[f], (cond as Row)[f]))) return false;
        continue;
      }
      const rel = RELATIONS[table]?.[key];
      if (rel) {
        const [target, fk, tk] = rel;
        const related = this.tables[target].find((r) => eq(r[tk], row[fk]));
        if (!related || !this.matches(target, related, cond as Row)) return false;
        continue;
      }
      if (!this.matchField(row[key], cond)) return false;
    }
    return true;
  }

  private matchField(value: any, cond: any): boolean {
    if (cond === null || typeof cond !== 'object' || cond instanceof Date || cond instanceof Prisma.Decimal) {
      return eq(value, cond);
    }
    for (const [op, arg] of Object.entries(cond)) {
      if (arg === undefined) continue;
      switch (op) {
        case 'equals':
          if ((cond as any).mode === 'insensitive' ? String(value ?? '').toLowerCase() !== String(arg).toLowerCase() : !eq(value, arg)) return false;
          break;
        case 'in':
          if (!(arg as any[]).some((a) => eq(value, a))) return false;
          break;
        case 'not':
          if (arg !== null && typeof arg === 'object' && !(arg instanceof Date)) {
            if (this.matchField(value, arg)) return false;
          } else if (eq(value, arg)) return false;
          break;
        case 'gte':
          if (value === null || cmp(value, arg) < 0) return false;
          break;
        case 'gt':
          if (value === null || cmp(value, arg) <= 0) return false;
          break;
        case 'lte':
          if (value === null || cmp(value, arg) > 0) return false;
          break;
        case 'lt':
          if (value === null || cmp(value, arg) >= 0) return false;
          break;
        case 'contains':
          if (!String(value ?? '').toLowerCase().includes(String(arg).toLowerCase())) return false;
          break;
        case 'has':
          if (!(value ?? []).includes(arg)) return false;
          break;
        case 'mode':
          break;
        default:
          throw new Error(`fake-prisma: unsupported operator ${op}`);
      }
    }
    return true;
  }

  // --- shaping -------------------------------------------------------------

  shape(table: string, row: Row, args: Row = {}): Row {
    const out = clone(row);
    const nested = args.include ?? args.select;
    if (nested) {
      for (const [key, spec] of Object.entries(nested)) {
        if (!spec) continue;
        if (key === '_count') {
          out._count = {};
          for (const relName of Object.keys((spec as Row).select ?? {})) {
            const [target, fk, tk] = RELATIONS[table][relName];
            out._count[relName] = this.tables[target].filter((r) => eq(r[tk], row[fk])).length;
          }
          continue;
        }
        const rel = RELATIONS[table]?.[key];
        if (!rel) continue;
        const [target, fk, tk, many] = rel;
        const sub = spec === true ? {} : (spec as Row);
        let related = this.tables[target].filter((r) => eq(r[tk], row[fk]));
        if (many) {
          related = this.order(related, sub.orderBy);
          out[key] = related.map((r) => this.shape(target, r, sub));
        } else {
          out[key] = related[0] ? this.shape(target, related[0], sub) : null;
        }
      }
    }
    return out;
  }

  order(rows: Row[], orderBy: any): Row[] {
    if (!orderBy) return rows;
    const specs = [].concat(orderBy) as Row[];
    return [...rows].sort((a, b) => {
      for (const s of specs) {
        const [field, dir] = Object.entries(s)[0] as [string, string];
        const c = cmp(a[field], b[field]);
        if (c !== 0) return dir === 'desc' ? -c : c;
      }
      return 0;
    });
  }

  // --- writes --------------------------------------------------------------

  applyData(table: string, row: Row, data: Row) {
    for (const [key, val] of Object.entries(data)) {
      if (val === undefined) continue;
      const rel = RELATIONS[table]?.[key];
      if (rel && val && typeof val === 'object' && ('connect' in val || 'disconnect' in val)) {
        row[rel[1]] = 'connect' in val ? (val as any).connect.id : null;
        continue;
      }
      if (val && typeof val === 'object' && !(val instanceof Date) && !(val instanceof Prisma.Decimal) && !Array.isArray(val) && !Buffer.isBuffer(val)) {
        if ('increment' in val) {
          row[key] = (row[key] ?? 0) + (val as any).increment;
          continue;
        }
        if ('decrement' in val) {
          row[key] = (row[key] ?? 0) - (val as any).decrement;
          continue;
        }
        if ('create' in val && rel) {
          const [target, , tk] = rel;
          this.insert(target, { ...(val as any).create, [tk]: row.id });
          continue;
        }
      }
      row[key] = val === Prisma.JsonNull ? null : clone(val);
    }
    row.updatedAt = new Date();
    if (table === 'stockBatch' && (row.quantity < 0 || row.receivedQuantity < 0)) {
      throw new Error('new row for relation "StockBatch" violates check constraint "StockBatch_quantity_nonnegative"');
    }
    if (table === 'stockAllocation' && (row.reversedQuantity > row.quantity || row.reversedQuantity < 0)) {
      throw new Error('violates check constraint "StockAllocation_reversed_within_quantity"');
    }
  }

  checkUnique(table: string, row: Row) {
    for (const fields of UNIQUES[table] ?? []) {
      const clash = this.tables[table].find((r) => r !== row && fields.every((f) => eq(r[f], row[f])));
      if (clash) {
        throw new Prisma.PrismaClientKnownRequestError(`Unique constraint failed on the fields: (${fields.join(',')})`, {
          code: 'P2002',
          clientVersion: 'test',
          meta: { target: fields },
        });
      }
    }
  }

  insert(table: string, data: Row): Row {
    const now = new Date();
    const row: Row = { id: data.id ?? nextId(table), createdAt: now, ...(DEFAULTS[table]?.() ?? {}) };
    const nestedCreates: Array<[string, Row]> = [];
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && 'create' in (v as Row) && RELATIONS[table]?.[k]) nestedCreates.push([k, v as Row]);
    }
    const flat = Object.fromEntries(Object.entries(data).filter(([k]) => !nestedCreates.some(([n]) => n === k)));
    this.applyData(table, row, flat);
    this.checkUnique(table, row);
    this.tables[table].push(row);
    for (const [k, v] of nestedCreates) {
      const [target, , tk] = RELATIONS[table][k];
      this.insert(target, { ...v.create, [tk]: row.id });
    }
    return row;
  }

  // --- client --------------------------------------------------------------

  model(table: string) {
    const db = this;
    const find = (args: Row = {}) => db.order(db.tables[table].filter((r) => db.matches(table, r, args.where)), args.orderBy);
    return {
      findUnique: async (args: Row) => {
        const r = find(args)[0];
        return r ? db.shape(table, r, args) : null;
      },
      findFirst: async (args: Row = {}) => {
        const r = find(args)[0];
        return r ? db.shape(table, r, args) : null;
      },
      findMany: async (args: Row = {}) => {
        let rows = find(args);
        if (args.distinct) {
          const seen = new Set<string>();
          rows = rows.filter((r) => {
            const key = (args.distinct as string[]).map((f) => r[f]).join('|');
            return seen.has(key) ? false : (seen.add(key), true);
          });
        }
        if (args.take) rows = rows.slice(0, args.take);
        return rows.map((r) => db.shape(table, r, args));
      },
      count: async (args: Row = {}) => find(args).length,
      create: async (args: Row) => db.shape(table, db.insert(table, args.data), args),
      createMany: async (args: Row) => {
        for (const d of args.data) db.insert(table, d);
        return { count: args.data.length };
      },
      update: async (args: Row) => {
        const r = find(args)[0];
        if (!r) throw new Prisma.PrismaClientKnownRequestError('Record to update not found.', { code: 'P2025', clientVersion: 'test' });
        db.applyData(table, r, args.data);
        db.checkUnique(table, r);
        return db.shape(table, r, args);
      },
      updateMany: async (args: Row) => {
        const rows = find(args);
        for (const r of rows) db.applyData(table, r, args.data);
        return { count: rows.length };
      },
      upsert: async (args: Row) => {
        const r = find(args)[0];
        if (r) {
          db.applyData(table, r, args.update);
          return db.shape(table, r, args);
        }
        return db.shape(table, db.insert(table, args.create), args);
      },
      delete: async (args: Row) => {
        const r = find(args)[0];
        db.tables[table] = db.tables[table].filter((x) => x !== r);
        return r;
      },
      deleteMany: async (args: Row = {}) => {
        const rows = find(args);
        db.tables[table] = db.tables[table].filter((x) => !rows.includes(x));
        return { count: rows.length };
      },
      aggregate: async (args: Row) => {
        const rows = find(args);
        const out: Row = {};
        if (args._max) {
          out._max = {};
          for (const f of Object.keys(args._max)) out._max[f] = rows.length ? rows.map((r) => r[f]).sort(cmp).at(-1) : null;
        }
        return out;
      },
      groupBy: async (args: Row) => {
        const rows = find(args);
        const groups = new Map<string, Row[]>();
        for (const r of rows) {
          const key = (args.by as string[]).map((f) => r[f]).join('|');
          groups.set(key, [...(groups.get(key) ?? []), r]);
        }
        return [...groups.values()].map((g) => ({
          ...Object.fromEntries((args.by as string[]).map((f) => [f, g[0][f]])),
          _count: { _all: g.length },
        }));
      },
    };
  }

  client(): any {
    const db = this;
    const handler: ProxyHandler<Row> = {
      get(target, prop: string) {
        if (prop === '$transaction') {
          return (fn: (tx: any) => Promise<unknown>) => db.transaction(fn);
        }
        if (prop === '$executeRaw' || prop === '$queryRaw') {
          return async () => {
            throw new Error('fake-prisma: raw SQL must go through FakeLocks');
          };
        }
        if (prop === 'then') return undefined;
        if (!(prop in target)) target[prop] = db.model(prop);
        return target[prop];
      },
    };
    return new Proxy({}, handler);
  }

  /** Serialised, all-or-nothing transaction. */
  transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const run = async () => {
      const snapshot = clone(this.tables);
      try {
        return await fn(this.client());
      } catch (err) {
        this.tables = snapshot;
        throw err;
      }
    };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => undefined);
    return result;
  }
}

/** Locks for the fake: transactions already run one at a time, so these just read. */
export class FakeLocks extends StockLocks {
  constructor(private readonly db: FakeDb) {
    super();
  }

  private toLocked(r: Row): LockedBatch {
    return {
      id: r.id,
      medicineId: r.medicineId,
      quantity: r.quantity,
      expiryDate: r.expiryDate,
      status: r.status,
      createdAt: r.createdAt,
      purchasePrice: r.purchasePrice ?? null,
    };
  }

  async lockPharmacyReceipts(_tx: Tx, _pharmacyId: string) {
    return;
  }

  async lockMedicineBatches(_tx: Tx, pharmacyId: string, medicineId: string) {
    return this.db
      .order(
        this.db.tables.stockBatch.filter((b) => b.pharmacyId === pharmacyId && b.medicineId === medicineId),
        [{ expiryDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      )
      .map((r) => this.toLocked(r));
  }

  async lockBatch(_tx: Tx, pharmacyId: string, batchId: string) {
    const r = this.db.tables.stockBatch.find((b) => b.id === batchId && b.pharmacyId === pharmacyId);
    return r ? this.toLocked(r) : null;
  }

  async lockBatches(_tx: Tx, pharmacyId: string, batchIds: string[]) {
    return this.db.tables.stockBatch
      .filter((b) => b.pharmacyId === pharmacyId && batchIds.includes(b.id))
      .map((r) => this.toLocked(r));
  }

  async lockDeduction(_tx: Tx, pharmacyId: string, deductionId: string) {
    return this.db.tables.stockDeduction.some((d) => d.id === deductionId && d.pharmacyId === pharmacyId);
  }
}

/** Date helper: midnight UTC `days` from today. */
export function daysFromToday(days: number): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days));
}
