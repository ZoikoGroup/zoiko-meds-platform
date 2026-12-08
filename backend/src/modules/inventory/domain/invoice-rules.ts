import { Prisma } from '@prisma/client';
import { daysUntil, utcToday } from './stock-rules';

/**
 * Pure rules for supplier invoices: reading the values a model transcribed,
 * recognising duplicates, and deciding what still needs a human.
 *
 * The extraction model only transcribes (see invoice-reader.service.ts). Every
 * date, number and identity it returns is parsed here, and anything that does
 * not parse cleanly becomes an issue for the reviewer rather than a guess.
 */

// ---------------------------------------------------------------------------
// Normalisation keys
// ---------------------------------------------------------------------------

/** Corporate suffixes that do not distinguish one supplier from another. */
const SUPPLIER_SUFFIXES = new Set([
  'pvt', 'private', 'ltd', 'limited', 'llp', 'inc', 'co', 'company', 'corp',
  'corporation', 'plc', 'gmbh', 'the',
]);

/**
 * Supplier matching key.
 *
 * "ABC Pharma Pvt. Ltd." and "abc pharma private limited" are one supplier.
 * Punctuation, case, spacing and the usual corporate suffixes are ignored;
 * everything else is kept, so two genuinely different distributors whose names
 * share a word are not merged.
 */
export function normalizeSupplierName(name: string | null | undefined): string {
  const tokens = String(name ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  // Initials written with stops or spaces ("A.B.C.", "A B C") are one word:
  // "ABC Pharma" and "A.B.C. Pharma" are the same distributor.
  const joined: string[] = [];
  let inInitials = false;
  for (const t of tokens) {
    const initial = t.length === 1 && t >= 'a' && t <= 'z';
    if (initial && inInitials) joined[joined.length - 1] += t;
    else joined.push(t);
    inInitials = initial;
  }
  const meaningful = joined.filter((t) => !SUPPLIER_SUFFIXES.has(t));
  return (meaningful.length ? meaningful : joined).join(' ');
}

/**
 * A supplier tax registration (GSTIN, VAT number) compared without spaces,
 * punctuation or case. Null when blank. Two invoices carrying the same tax ID
 * come from the same legal entity, however its name was printed.
 */
export function normalizeTaxId(taxId: string | null | undefined): string | null {
  const v = String(taxId ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return v.length >= 5 ? v : null;
}

/**
 * Invoice-number matching key.
 *
 * Separators are not part of an invoice's identity: "INV/2026/0042",
 * "INV-2026-0042" and "inv 2026 0042" are the same document. Leading zeros are
 * kept — "0042" and "42" can be different invoices in a supplier's sequence.
 */
export function normalizeInvoiceNumber(value: string | null | undefined): string | null {
  const key = String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return key || null;
}

/** Batch numbers are compared case-insensitively with surrounding space trimmed. */
export function normalizeBatchNumber(value: string | null | undefined): string | null {
  const key = String(value ?? '').trim().replace(/\s+/g, '').toUpperCase();
  return key || null;
}

// ---------------------------------------------------------------------------
// Values as printed
// ---------------------------------------------------------------------------

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9,
  oct: 10, nov: 11, dec: 12,
};

function expandYear(y: number): number {
  return y < 100 ? 2000 + y : y;
}

function validYmd(y: number, m: number, d: number): Date | null {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 ? date : null;
}

function lastDayOfMonth(y: number, m: number): Date {
  return new Date(Date.UTC(y, m, 0));
}

/**
 * A full calendar date as printed on an invoice.
 *
 * ISO (2026-12-08) is unambiguous. Numeric dates with the year last are read
 * day-first (08/12/2026 = 8 December), the convention on invoices in the
 * markets this platform serves; when the first number cannot be a day-of-month
 * reading but the second can (12/31/2026), the US order is accepted instead.
 * Month names are always unambiguous. Anything else is null — a reviewer types
 * the date rather than the system guessing it.
 */
export function parseInvoiceDate(raw: string | null | undefined): Date | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;

  let m = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return validYmd(+m[1], +m[2], +m[3]);

  m = text.match(/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2,4})$/);
  if (m) {
    const a = +m[1];
    const b = +m[2];
    const y = expandYear(+m[3]);
    if (b > 12 && a <= 12) return validYmd(y, a, b);
    return validYmd(y, b, a);
  }

  m = text.match(/^(\d{1,2})[-/. ]?([A-Za-z]{3,9})[-/., ]*(\d{2,4})$/);
  if (m) {
    const month = MONTHS[m[2].slice(0, 4).toLowerCase()] ?? MONTHS[m[2].slice(0, 3).toLowerCase()];
    return month ? validYmd(expandYear(+m[3]), month, +m[1]) : null;
  }

  m = text.match(/^([A-Za-z]{3,9})[ .-]?(\d{1,2}),?[ ]+(\d{4})$/);
  if (m) {
    const month = MONTHS[m[1].slice(0, 3).toLowerCase()];
    return month ? validYmd(+m[3], month, +m[2]) : null;
  }

  return null;
}

/**
 * An expiry or manufacturing date as printed on a medicine line.
 *
 * Packs usually print month and year only ("EXP 06/27", "JUN-2027"). A
 * month-only expiry means the medicine may be used through the end of that
 * month, so it resolves to the month's last day; a month-only manufacturing
 * date resolves to the first (pass `monthAnchor: 'start'`). Full dates are
 * read as parseInvoiceDate reads them.
 */
export function parsePackDate(
  raw: string | null | undefined,
  monthAnchor: 'start' | 'end' = 'end',
): Date | null {
  const text = String(raw ?? '')
    .trim()
    .replace(/^(exp(iry)?|mfg|mfd|manufactured)[.:\s-]*/i, '');
  if (!text) return null;

  const full = parseInvoiceDate(text);
  if (full) return full;

  const anchor = (y: number, mo: number) =>
    mo >= 1 && mo <= 12 && y >= 1990 && y <= 2100
      ? monthAnchor === 'end'
        ? lastDayOfMonth(y, mo)
        : new Date(Date.UTC(y, mo - 1, 1))
      : null;

  let m = text.match(/^(\d{1,2})[-/. ](\d{2}|\d{4})$/);
  if (m) return anchor(expandYear(+m[2]), +m[1]);

  m = text.match(/^(\d{4})[-/.](\d{1,2})$/);
  if (m) return anchor(+m[1], +m[2]);

  m = text.match(/^([A-Za-z]{3,9})[-/. ']*(\d{2}|\d{4})$/);
  if (m) {
    const month = MONTHS[m[1].slice(0, 3).toLowerCase()];
    return month ? anchor(expandYear(+m[2]), month) : null;
  }

  return null;
}

/**
 * A money amount as printed: "₹1,234.50", "1.234,50" is NOT accepted (comma
 * decimals are ambiguous with thousands separators), "Rs. 99" is. Null when the
 * text is not a plain non-negative amount.
 */
export function parseAmount(raw: string | number | null | undefined): Prisma.Decimal | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? new Prisma.Decimal(raw) : null;
  }
  const text = raw.trim().replace(/^(rs\.?|inr|usd|gbp|eur|aed)\s*/i, '').replace(/[₹$£€\s]/g, '');
  if (!/^\d{1,3}(,\d{2,3})*(\.\d+)?$|^\d+(\.\d+)?$/.test(text)) return null;
  const value = new Prisma.Decimal(text.replace(/,/g, ''));
  return value.isNegative() ? null : value;
}

/** A whole, non-negative count. "10", "10.0", " 10 " are 10; "10.5", "ten" are null. */
export function parseCount(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim().replace(/,/g, ''));
  return Number.isFinite(n) && Number.isInteger(n) && n >= 0 ? n : null;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type IssueSeverity = 'error' | 'warning';

export interface Issue {
  field: string;
  code: string;
  message: string;
  /** error blocks approval; warning is shown but does not. */
  severity: IssueSeverity;
}

/** The line fields validation reads. Mirrors PurchaseInvoiceLine. */
export interface LineForValidation {
  medicineId: string | null;
  matchStatus: string;
  medicineName: string | null;
  batchNumber: string | null;
  expiryDate: Date | null;
  manufacturingDate: Date | null;
  quantity: number | null;
  freeQuantity: number;
  purchasePrice: Prisma.Decimal | null;
  lineTotal: Prisma.Decimal | null;
  uncertainFields: string[];
  excluded: boolean;
}

/** Match states a human has settled. Anything else still needs a decision. */
const SETTLED_MATCHES = new Set(['MATCHED', 'CONFIRMED']);

/**
 * Everything wrong with one line, for the verification screen.
 *
 * An excluded line has no issues — the reviewer has decided it does not enter
 * stock. Errors are what approval refuses on; warnings are what a careful
 * reviewer should look at but may accept.
 */
export function validateInvoiceLine(
  line: LineForValidation,
  today: Date = utcToday(),
  context: { duplicateBatchInInvoice?: boolean } = {},
): Issue[] {
  if (line.excluded) return [];
  const issues: Issue[] = [];
  const err = (field: string, code: string, message: string) =>
    issues.push({ field, code, message, severity: 'error' });
  const warn = (field: string, code: string, message: string) =>
    issues.push({ field, code, message, severity: 'warning' });

  if (!line.medicineId) {
    err(
      'medicineId',
      line.matchStatus === 'AMBIGUOUS' ? 'MEDICINE_AMBIGUOUS' : 'MEDICINE_UNMATCHED',
      line.matchStatus === 'AMBIGUOUS'
        ? 'Several catalogue medicines fit this line. Choose the right one.'
        : 'No catalogue medicine is linked. Search the catalogue and choose one, or exclude the line.',
    );
  } else if (!SETTLED_MATCHES.has(line.matchStatus)) {
    err('medicineId', 'MEDICINE_UNCONFIRMED', 'Confirm the catalogue medicine for this line.');
  }

  if (!line.batchNumber?.trim()) err('batchNumber', 'BATCH_MISSING', 'Batch number is missing.');
  if (context.duplicateBatchInInvoice) {
    warn('batchNumber', 'BATCH_REPEATED', 'This medicine and batch appear on more than one line.');
  }

  if (!line.expiryDate) {
    err('expiryDate', 'EXPIRY_MISSING', 'Expiry date is missing or could not be read.');
  } else if (daysUntil(line.expiryDate, today) < 0) {
    err('expiryDate', 'EXPIRY_PASSED', 'This batch has already expired and cannot be received into sellable stock.');
  } else if (daysUntil(line.expiryDate, today) <= 90) {
    warn('expiryDate', 'EXPIRY_SHORT', 'Short-dated: this batch expires within 90 days.');
  }

  if (line.manufacturingDate) {
    if (daysUntil(line.manufacturingDate, today) > 0) {
      err('manufacturingDate', 'MFG_IN_FUTURE', 'Manufacturing date is in the future.');
    }
    if (line.expiryDate && line.manufacturingDate.getTime() >= line.expiryDate.getTime()) {
      err('expiryDate', 'EXPIRY_BEFORE_MFG', 'Expiry date is not after the manufacturing date.');
    }
  }

  if (line.quantity === null || line.quantity === undefined) {
    err('quantity', 'QUANTITY_MISSING', 'Quantity is missing.');
  } else if (line.quantity + (line.freeQuantity ?? 0) <= 0) {
    err('quantity', 'QUANTITY_NOT_POSITIVE', 'Quantity must be more than zero.');
  }

  if (!line.purchasePrice) {
    warn('purchasePrice', 'PRICE_MISSING', 'Purchase price is missing; this stock will be excluded from valuation.');
  } else if (line.quantity && line.lineTotal) {
    // Line totals are often printed after discount or tax, so only a large gap
    // is worth a reviewer's attention.
    const expected = line.purchasePrice.mul(line.quantity);
    const gap = expected.sub(line.lineTotal).abs();
    if (gap.gt(expected.mul(0.25)) && gap.gt(1)) {
      warn('lineTotal', 'TOTAL_MISMATCH', 'Quantity × price is far from the printed line total. Check the quantity and unit price.');
    }
  }

  for (const field of line.uncertainFields ?? []) {
    warn(field, 'UNCERTAIN_READING', `The reader was unsure of the ${humanField(field)}. Check it against the invoice.`);
  }

  return issues;
}

export interface HeaderForValidation {
  supplierId: string | null;
  supplierName: string | null;
  invoiceNumber: string | null;
  invoiceDate: Date | null;
  headerUncertainFields: string[];
  duplicateOf?: { id: string; status: string } | null;
}

export function validateInvoiceHeader(
  header: HeaderForValidation,
  today: Date = utcToday(),
): Issue[] {
  const issues: Issue[] = [];
  if (!header.supplierId && !header.supplierName?.trim()) {
    issues.push({ field: 'supplier', code: 'SUPPLIER_MISSING', message: 'Supplier is missing.', severity: 'error' });
  } else if (!header.supplierId) {
    issues.push({
      field: 'supplier',
      code: 'SUPPLIER_UNLINKED',
      message: 'This supplier is not registered yet. Choose an existing supplier or register it on approval.',
      severity: 'error',
    });
  }
  if (!header.invoiceNumber?.trim()) {
    issues.push({ field: 'invoiceNumber', code: 'INVOICE_NUMBER_MISSING', message: 'Invoice number is missing.', severity: 'error' });
  }
  if (!header.invoiceDate) {
    issues.push({ field: 'invoiceDate', code: 'INVOICE_DATE_MISSING', message: 'Invoice date is missing or could not be read.', severity: 'warning' });
  } else if (daysUntil(header.invoiceDate, today) > 0) {
    issues.push({ field: 'invoiceDate', code: 'INVOICE_DATE_FUTURE', message: 'Invoice date is in the future.', severity: 'error' });
  }
  if (header.duplicateOf) {
    const approved = header.duplicateOf.status === 'APPROVED';
    issues.push({
      field: 'invoiceNumber',
      code: approved ? 'DUPLICATE_APPROVED' : 'DUPLICATE_PENDING',
      message: approved
        ? 'An invoice with this supplier and number has already been approved. Approving it again would add the same stock twice.'
        : 'Another invoice with this supplier and number is already waiting for review.',
      severity: approved ? 'error' : 'warning',
    });
  }
  for (const field of header.headerUncertainFields ?? []) {
    issues.push({
      field,
      code: 'UNCERTAIN_READING',
      message: `The reader was unsure of the ${humanField(field)}. Check it against the invoice.`,
      severity: 'warning',
    });
  }
  return issues;
}

/** Lines sharing one medicine and batch number, by line id. */
export function repeatedBatchLineIds(
  lines: Array<{ id: string; medicineId: string | null; batchNumber: string | null; excluded: boolean }>,
): Set<string> {
  const seen = new Map<string, string[]>();
  for (const l of lines) {
    const batch = normalizeBatchNumber(l.batchNumber);
    if (l.excluded || !l.medicineId || !batch) continue;
    const key = `${l.medicineId}::${batch}`;
    seen.set(key, [...(seen.get(key) ?? []), l.id]);
  }
  return new Set([...seen.values()].filter((ids) => ids.length > 1).flat());
}

function humanField(field: string): string {
  return (
    {
      medicineName: 'medicine name',
      batchNumber: 'batch number',
      expiryDate: 'expiry date',
      manufacturingDate: 'manufacturing date',
      purchasePrice: 'purchase price',
      sellingPrice: 'selling price (MRP)',
      lineTotal: 'line total',
      freeQuantity: 'free quantity',
      invoiceNumber: 'invoice number',
      invoiceDate: 'invoice date',
      supplierName: 'supplier name',
      grandTotal: 'invoice total',
      taxTotal: 'tax total',
    }[field] ?? field
  );
}

export function hasBlockingIssues(issues: Issue[]): boolean {
  return issues.some((i) => i.severity === 'error');
}
