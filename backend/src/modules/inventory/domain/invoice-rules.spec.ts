import { Prisma } from '@prisma/client';
import {
  LineForValidation,
  hasBlockingIssues,
  normalizeInvoiceNumber,
  normalizeSupplierName,
  normalizeTaxId,
  parseAmount,
  parseCount,
  parseInvoiceDate,
  parsePackDate,
  repeatedBatchLineIds,
  validateInvoiceHeader,
  validateInvoiceLine,
} from './invoice-rules';

const TODAY = new Date(Date.UTC(2026, 11, 8));
const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

describe('invoice rules — reading printed values', () => {
  it('reads invoice dates day-first, ISO, and with month names', () => {
    expect(iso(parseInvoiceDate('2026-12-08'))).toBe('2026-12-08');
    expect(iso(parseInvoiceDate('08/12/2026'))).toBe('2026-12-08');
    expect(iso(parseInvoiceDate('08-12-26'))).toBe('2026-12-08');
    expect(iso(parseInvoiceDate('08 Dec 2026'))).toBe('2026-12-08');
    expect(iso(parseInvoiceDate('8-December-2026'))).toBe('2026-12-08');
    expect(iso(parseInvoiceDate('Dec 8, 2026'))).toBe('2026-12-08');
    // US order accepted only when day-first is impossible.
    expect(iso(parseInvoiceDate('12/31/2026'))).toBe('2026-12-31');
  });

  it('refuses dates it cannot read rather than guessing', () => {
    expect(parseInvoiceDate('31/02/2026')).toBeNull();
    expect(parseInvoiceDate('soon')).toBeNull();
    expect(parseInvoiceDate('')).toBeNull();
  });

  it('reads month-only expiry as the end of that month', () => {
    expect(iso(parsePackDate('06/27'))).toBe('2027-06-30');
    expect(iso(parsePackDate('EXP 02/2028'))).toBe('2028-02-29');
    expect(iso(parsePackDate('JUN-2027'))).toBe('2027-06-30');
    expect(iso(parsePackDate("Sep'27"))).toBe('2027-09-30');
    expect(iso(parsePackDate('2027-06'))).toBe('2027-06-30');
    expect(iso(parsePackDate('2027-06-15'))).toBe('2027-06-15');
  });

  it('reads month-only manufacturing dates as the start of the month', () => {
    expect(iso(parsePackDate('MFG 01/2026', 'start'))).toBe('2026-01-01');
  });

  it('parses amounts with currency marks and thousands separators only', () => {
    expect(parseAmount('₹1,23,456.50')?.toFixed(2)).toBe('123456.50');
    expect(parseAmount('Rs. 99')?.toFixed(2)).toBe('99.00');
    expect(parseAmount('12.5')?.toFixed(2)).toBe('12.50');
    expect(parseAmount('1.234,50')).toBeNull();
    expect(parseAmount('-5')).toBeNull();
    expect(parseAmount('abc')).toBeNull();
  });

  it('parses whole non-negative counts only', () => {
    expect(parseCount('10')).toBe(10);
    expect(parseCount('1,000')).toBe(1000);
    expect(parseCount('10.5')).toBeNull();
    expect(parseCount('-1')).toBeNull();
    expect(parseCount('ten')).toBeNull();
  });
});

describe('invoice rules — duplicate keys', () => {
  it('treats separators in invoice numbers as insignificant but keeps leading zeros', () => {
    expect(normalizeInvoiceNumber('INV/2026/0042')).toBe('INV20260042');
    expect(normalizeInvoiceNumber('inv-2026-0042')).toBe('INV20260042');
    expect(normalizeInvoiceNumber('42')).not.toBe(normalizeInvoiceNumber('0042'));
    expect(normalizeInvoiceNumber('  ')).toBeNull();
  });

  it('matches supplier names across punctuation, case and corporate suffixes', () => {
    expect(normalizeSupplierName('ABC Pharma Pvt. Ltd.')).toBe(normalizeSupplierName('abc pharma private limited'));
    expect(normalizeSupplierName('ABC Pharma')).not.toBe(normalizeSupplierName('ABC Pharmaceuticals'));
  });

  it('reads initials written with stops or spaces as one word', () => {
    expect(normalizeSupplierName('A.B.C. Pharma Pvt Ltd')).toBe('abc pharma');
    expect(normalizeSupplierName('A B C Pharma')).toBe('abc pharma');
    expect(normalizeSupplierName('Pharma A to Z')).toBe('pharma a to z'); // lone letters between words are kept apart
  });

  it('compares tax IDs without spacing, punctuation or case', () => {
    expect(normalizeTaxId('29 abcde-1234 f1z5')).toBe('29ABCDE1234F1Z5');
    expect(normalizeTaxId('  ')).toBeNull();
    expect(normalizeTaxId('N/A')).toBeNull();
  });

  it('finds lines that repeat the same medicine and batch', () => {
    const ids = repeatedBatchLineIds([
      { id: 'l1', medicineId: 'm1', batchNumber: 'b-1', excluded: false },
      { id: 'l2', medicineId: 'm1', batchNumber: 'B1', excluded: false },
      { id: 'l3', medicineId: 'm1', batchNumber: 'B2', excluded: false },
      { id: 'l4', medicineId: 'm1', batchNumber: 'b1', excluded: true },
    ]);
    expect([...ids].sort()).toEqual([]); // "b-1" ≠ "B1": hyphen is part of a batch number
    const ids2 = repeatedBatchLineIds([
      { id: 'l1', medicineId: 'm1', batchNumber: 'b1 ', excluded: false },
      { id: 'l2', medicineId: 'm1', batchNumber: 'B1', excluded: false },
    ]);
    expect([...ids2].sort()).toEqual(['l1', 'l2']);
  });
});

describe('invoice rules — extraction validation', () => {
  const good = (over: Partial<LineForValidation> = {}): LineForValidation => ({
    medicineId: 'med_1',
    matchStatus: 'MATCHED',
    medicineName: 'Dolo 650',
    batchNumber: 'B2407',
    expiryDate: new Date(Date.UTC(2028, 5, 30)),
    manufacturingDate: new Date(Date.UTC(2026, 0, 1)),
    quantity: 10,
    freeQuantity: 0,
    purchasePrice: new Prisma.Decimal(20),
    lineTotal: new Prisma.Decimal(200),
    uncertainFields: [],
    excluded: false,
    ...over,
  });
  const codes = (l: LineForValidation) => validateInvoiceLine(l, TODAY).map((i) => `${i.severity}:${i.code}`);

  it('passes a complete, matched line', () => {
    expect(validateInvoiceLine(good(), TODAY)).toEqual([]);
  });

  it('blocks unmatched, ambiguous and unconfirmed medicines', () => {
    expect(codes(good({ medicineId: null, matchStatus: 'NOT_FOUND' }))).toContain('error:MEDICINE_UNMATCHED');
    expect(codes(good({ medicineId: null, matchStatus: 'AMBIGUOUS' }))).toContain('error:MEDICINE_AMBIGUOUS');
    expect(codes(good({ matchStatus: 'NEEDS_CONFIRMATION' }))).toContain('error:MEDICINE_UNCONFIRMED');
    expect(codes(good({ matchStatus: 'CONFIRMED' }))).toEqual([]);
  });

  it('blocks missing batch, missing or past expiry, and bad quantities', () => {
    expect(codes(good({ batchNumber: ' ' }))).toContain('error:BATCH_MISSING');
    expect(codes(good({ expiryDate: null }))).toContain('error:EXPIRY_MISSING');
    expect(codes(good({ expiryDate: new Date(Date.UTC(2026, 10, 30)) }))).toContain('error:EXPIRY_PASSED');
    expect(codes(good({ quantity: null }))).toContain('error:QUANTITY_MISSING');
    expect(codes(good({ quantity: 0, freeQuantity: 0 }))).toContain('error:QUANTITY_NOT_POSITIVE');
    expect(codes(good({ quantity: 0, freeQuantity: 5 }))).not.toContain('error:QUANTITY_NOT_POSITIVE');
  });

  it('blocks impossible dates', () => {
    expect(codes(good({ manufacturingDate: new Date(Date.UTC(2027, 0, 1)) }))).toContain('error:MFG_IN_FUTURE');
    expect(
      codes(good({ manufacturingDate: new Date(Date.UTC(2026, 0, 1)), expiryDate: new Date(Date.UTC(2026, 0, 1)) })),
    ).toEqual(expect.arrayContaining(['error:EXPIRY_BEFORE_MFG']));
  });

  it('warns — without blocking — on short expiry, missing price, total mismatch and uncertain readings', () => {
    const issues = validateInvoiceLine(
      good({
        expiryDate: new Date(Date.UTC(2027, 0, 31)),
        lineTotal: new Prisma.Decimal(900),
        uncertainFields: ['batchNumber'],
      }),
      TODAY,
    );
    expect(issues.map((i) => i.code).sort()).toEqual(['EXPIRY_SHORT', 'TOTAL_MISMATCH', 'UNCERTAIN_READING']);
    expect(hasBlockingIssues(issues)).toBe(false);
    expect(codes(good({ purchasePrice: null }))).toEqual(['warning:PRICE_MISSING']);
  });

  it('has nothing to say about an excluded line', () => {
    expect(validateInvoiceLine(good({ excluded: true, medicineId: null, batchNumber: null }), TODAY)).toEqual([]);
  });

  it('blocks a header that duplicates an approved invoice, and only warns on a pending one', () => {
    const base = { supplierId: 's1', supplierName: 'ABC', invoiceNumber: 'INV-1', invoiceDate: TODAY, headerUncertainFields: [] };
    const approved = validateInvoiceHeader({ ...base, duplicateOf: { id: 'x', status: 'APPROVED' } }, TODAY);
    expect(approved).toEqual([expect.objectContaining({ code: 'DUPLICATE_APPROVED', severity: 'error' })]);
    const pending = validateInvoiceHeader({ ...base, duplicateOf: { id: 'x', status: 'PENDING_REVIEW' } }, TODAY);
    expect(pending).toEqual([expect.objectContaining({ code: 'DUPLICATE_PENDING', severity: 'warning' })]);
  });

  it('requires a registered supplier and an invoice number', () => {
    const issues = validateInvoiceHeader(
      { supplierId: null, supplierName: 'New Distributor', invoiceNumber: null, invoiceDate: null, headerUncertainFields: [] },
      TODAY,
    );
    expect(issues.map((i) => `${i.severity}:${i.code}`)).toEqual([
      'error:SUPPLIER_UNLINKED',
      'error:INVOICE_NUMBER_MISSING',
      'warning:INVOICE_DATE_MISSING',
    ]);
  });
});
