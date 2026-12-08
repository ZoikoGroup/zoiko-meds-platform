import {
  BadRequestException,
  ConflictException,
  HttpException,
  NotFoundException,
  PayloadTooLargeException,
  UnprocessableEntityException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { FakeDb, FakeLocks, daysFromToday } from '../__fixtures__/fake-prisma';
import { AvailabilitySyncService } from '../ledger/availability-sync.service';
import { StockLedgerService } from '../ledger/stock-ledger.service';
import { ExtractedInvoice, ExtractedInvoiceLine, sanitizeExtraction } from './invoice-reader.service';
import { MAX_INVOICE_BYTES, PurchaseInvoiceService, effectiveUnitCost, parseLine } from './purchase-invoice.service';

const PH = 'ph_apollo';
const OTHER = 'ph_other';
const STAFF = { id: 'user_staff', role: 'PHARMACY_STAFF' };
const MANAGER = { id: 'user_manager', role: 'PHARMACY_ADMIN' };

const PNG = (seed = 0) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, seed, 1, 2, 3]);
const PDF = (seed = 0) => Buffer.concat([Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n'), Buffer.from([seed])]);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const ddmmyyyy = (d: Date) =>
  `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;

function line(over: Partial<ExtractedInvoiceLine> = {}): ExtractedInvoiceLine {
  return {
    rawText: 'printed row',
    medicineName: 'Dolo',
    strength: '650 mg',
    dosageForm: 'Tablet',
    packSize: '15s',
    manufacturer: 'Micro Labs',
    batchNumber: 'DL2407',
    manufacturingDate: null,
    expiryDate: ddmmyyyy(daysFromToday(400)),
    quantity: '10',
    freeQuantity: null,
    unitPrice: '20.00',
    mrp: '30.00',
    taxRate: '12%',
    taxAmount: '24.00',
    lineTotal: '200.00',
    isUncertain: false,
    uncertainFields: [],
    ...over,
  };
}

function invoice(over: Partial<ExtractedInvoice> = {}): ExtractedInvoice {
  return {
    supplierName: 'ABC Pharma Distributors Pvt. Ltd.',
    supplierTaxId: '29ABCDE1234F1Z5',
    supplierAddress: '12 Market Road',
    supplierPhone: '080 1234 5678',
    invoiceNumber: 'INV/2026/0042',
    invoiceDate: ddmmyyyy(daysFromToday(-1)),
    currency: 'INR',
    subtotal: '600.00',
    taxTotal: '72.00',
    grandTotal: '672.00',
    uncertainFields: [],
    lines: [
      line(),
      line({ medicineName: 'Azee', strength: '500 mg', batchNumber: 'AZ1100', quantity: '20', freeQuantity: '2', unitPrice: '20.00', lineTotal: '400.00' }),
    ],
    ...over,
  };
}

/** The catalogue the stub matcher answers from. */
const CATALOGUE: Record<string, { status: string; id?: string }> = {
  dolo: { status: 'MATCHED', id: 'med_dolo' },
  azee: { status: 'MATCHED', id: 'med_azee' },
  'pan d': { status: 'AMBIGUOUS' },
  zinkovit: { status: 'USER_CONFIRMATION_REQUIRED' },
};

function setup(opts: { aiConfigured?: boolean } = {}) {
  const db = new FakeDb();
  const prisma = db.client();
  const locks = new FakeLocks(db);
  const sync = new AvailabilitySyncService(
    { inventoryBecameAvailable: jest.fn(), inventoryBecameUnavailable: jest.fn() } as any,
    { linkPendingSaves: jest.fn().mockResolvedValue(0) } as any,
  );
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const ledger = new StockLedgerService(prisma, locks, sync, audit as any, { evaluatePharmacy: jest.fn().mockResolvedValue({}) } as any);
  const reader = {
    isConfigured: jest.fn(() => opts.aiConfigured ?? true),
    read: jest.fn(async () => ({ invoice: invoice(), model: 'gemini-test' })),
  };
  const matcher = {
    verifyAll: jest.fn(async ([reading]: Array<{ name: string }>) => {
      const hit = CATALOGUE[reading.name.toLowerCase()] ?? { status: 'NOT_FOUND' };
      return [
        {
          verification: {
            status: hit.status,
            medicine: hit.id ? { id: hit.id } : null,
            candidates: hit.status === 'AMBIGUOUS' ? [{ id: 'med_pand40', canonicalName: 'Pan D' }, { id: 'med_pandsr', canonicalName: 'Pan D SR' }] : [],
          },
        },
      ];
    }),
  };
  const service = new PurchaseInvoiceService(prisma, reader as any, matcher as any, ledger, locks, sync);

  db.tables.medicineEntity.push(
    { id: 'med_dolo', canonicalName: 'Dolo', strength: '650 mg', isSuppressed: false, manufacturer: 'Micro Labs' },
    { id: 'med_azee', canonicalName: 'Azee', strength: '500 mg', isSuppressed: false, manufacturer: 'Cipla' },
    { id: 'med_pand40', canonicalName: 'Pan D', strength: '40 mg', isSuppressed: false },
    { id: 'med_withdrawn', canonicalName: 'Old Brand', isSuppressed: true },
  );
  db.tables.supplier.push({ id: 'sup_abc', pharmacyId: PH, name: 'ABC Pharma Distributors', normalizedName: 'abc pharma distributors', isActive: true });
  return { db, service, reader, matcher, audit };
}

/** Upload + make every line approvable (the "happy path" a reviewer ends at). */
async function uploadedAndResolved(ctx: ReturnType<typeof setup>, seed = 0) {
  const inv = await ctx.service.upload(PH, { buffer: PNG(seed), originalname: 'invoice.png' }, STAFF);
  return inv;
}

describe('invoice reader — sanitising the model output', () => {
  it('keeps only known fields, trims, truncates, and drops empty rows', () => {
    const raw = JSON.stringify({
      supplierName: '  ABC Pharma  ',
      invoiceNumber: 42,
      uncertainFields: ['invoiceDate', 'secretField'],
      lines: [
        { medicineName: 'Dolo', batchNumber: 'B1', uncertainFields: ['batchNumber', 'patientName'], extra: 'ignored' },
        { medicineName: '', batchNumber: null, rawText: '' },
        { medicineName: 'X'.repeat(2000), isUncertain: true },
      ],
    });
    const out = sanitizeExtraction(raw);
    expect(out.supplierName).toBe('ABC Pharma');
    expect(out.invoiceNumber).toBe('42');
    expect(out.uncertainFields).toEqual(['invoiceDate']);
    expect(out.lines).toHaveLength(2);
    expect(out.lines[0].uncertainFields).toEqual(['batchNumber']);
    expect(out.lines[0]).not.toHaveProperty('extra');
    expect(out.lines[1].medicineName).toHaveLength(500);
    // Flagged uncertain without saying where: the name is assumed doubtful, never trusted.
    expect(out.lines[1].uncertainFields).toEqual(['medicineName']);
  });

  it('treats unparseable output as an empty reading rather than throwing', () => {
    expect(sanitizeExtraction('not json').lines).toEqual([]);
    expect(sanitizeExtraction('').supplierName).toBeNull();
  });
});

describe('invoice extraction — validating what was read', () => {
  it('types each field, and marks anything it could not read as uncertain instead of guessing', () => {
    const parsed = parseLine(line({ expiryDate: '06/2027', quantity: 'ten', unitPrice: '1.234,50', freeQuantity: '2' }));
    expect(iso(parsed.expiryDate!)).toBe('2027-06-30'); // month-only → last day of month
    expect(parsed.quantity).toBeNull();
    expect(parsed.purchasePrice).toBeNull();
    expect(parsed.freeQuantity).toBe(2);
    expect(parsed.uncertainFields.sort()).toEqual(['purchasePrice', 'quantity']);
    expect(parsed.taxRate?.toFixed(2)).toBe('12.00');
  });

  it('carries the model\'s own doubts through, in the column names the review screen uses', () => {
    expect(parseLine(line({ uncertainFields: ['unitPrice', 'mrp', 'batchNumber'] })).uncertainFields.sort()).toEqual([
      'batchNumber',
      'purchasePrice',
      'sellingPrice',
    ]);
  });

  it('spreads billed cost over free goods for valuation', () => {
    expect(effectiveUnitCost(new Prisma.Decimal(50), 10, 12)?.toFixed(4)).toBe('41.6667');
    expect(effectiveUnitCost(new Prisma.Decimal(50), 10, 10)?.toFixed(2)).toBe('50.00');
    expect(effectiveUnitCost(null, 10, 12)).toBeNull();
  });
});

describe('invoice upload', () => {
  it('validates the file by its bytes and size', async () => {
    const { service } = setup();
    await expect(service.upload(PH, undefined, STAFF)).rejects.toThrow(BadRequestException);
    await expect(service.upload(PH, { buffer: Buffer.from('MZ\x90\x00 this is an exe....'), originalname: 'invoice.pdf' }, STAFF)).rejects.toThrow(
      UnsupportedMediaTypeException,
    );
    const big = Buffer.alloc(MAX_INVOICE_BYTES + 1);
    PNG().copy(big);
    await expect(service.upload(PH, { buffer: big }, STAFF)).rejects.toThrow(PayloadTooLargeException);
  });

  it('extracts, matches against the catalogue, and stores a draft — without touching stock', async () => {
    const ctx = setup();
    ctx.reader.read.mockResolvedValueOnce({
      model: 'gemini-test',
      invoice: invoice({
        lines: [
          line(),
          line({ medicineName: 'Pan D', strength: null, batchNumber: 'PD01' }),
          line({ medicineName: 'Zinkovit', batchNumber: 'ZK01', uncertainFields: ['medicineName'] }),
          line({ medicineName: 'Unknownol', batchNumber: 'UN01' }),
        ],
      }),
    });

    const inv = await ctx.service.upload(PH, { buffer: PDF(), originalname: '../../etc/invoice.pdf' }, STAFF);

    expect(inv.status).toBe('PENDING_REVIEW');
    expect(inv.extractionModel).toBe('gemini-test');
    expect(inv.document).toEqual(expect.objectContaining({ mimeType: 'application/pdf', filename: 'invoice.pdf' }));
    expect(inv.supplierId).toBe('sup_abc'); // "Pvt. Ltd." ignored when matching the registered supplier
    expect(inv.grandTotal).toBe('672.00');
    expect(inv.lines.map((l: any) => [l.medicineName, l.matchStatus, l.medicineId])).toEqual([
      ['Dolo', 'MATCHED', 'med_dolo'],
      ['Pan D', 'AMBIGUOUS', null],
      ['Zinkovit', 'NEEDS_CONFIRMATION', null],
      ['Unknownol', 'NOT_FOUND', null],
    ]);
    expect(inv.lines[1].candidates).toHaveLength(2); // the reviewer chooses; nothing is picked for them
    expect(inv.lines[2].uncertainFields).toContain('medicineName');
    expect(inv.readyForApproval).toBe(false);
    expect(inv.lines.slice(1).map((l: any) => l.issues.find((i: any) => i.severity === 'error')?.code)).toEqual([
      'MEDICINE_AMBIGUOUS',
      'MEDICINE_UNMATCHED',
      'MEDICINE_UNMATCHED',
    ]);
    expect(ctx.db.tables.stockBatch).toHaveLength(0);
    expect(ctx.db.tables.stockMovement).toHaveLength(0);
  });

  it('refuses the exact same file twice', async () => {
    const ctx = setup();
    const first = await ctx.service.upload(PH, { buffer: PNG(7) }, STAFF);
    const err = await ctx.service.upload(PH, { buffer: PNG(7) }, STAFF).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toEqual(expect.objectContaining({ code: 'DUPLICATE_FILE', invoiceId: first.id }));
  });

  it('keeps the upload and allows manual entry when the AI read fails', async () => {
    const ctx = setup();
    ctx.reader.read.mockRejectedValueOnce(new Error('upstream 503 with key=sk-secret'));
    const inv = await ctx.service.upload(PH, { buffer: PNG(1) }, STAFF);
    expect(inv.status).toBe('EXTRACTION_FAILED');
    expect(inv.extractionError).toBe('This invoice could not be read automatically. Enter the lines manually.');
    expect(inv.extractionError).not.toContain('secret');
    expect(ctx.db.tables.purchaseInvoiceDocument).toHaveLength(1);

    const withLine = await ctx.service.addLine(PH, inv.id, {
      medicineId: 'med_dolo',
      batchNumber: 'M1',
      expiryDate: iso(daysFromToday(300)),
      quantity: 5,
    });
    expect(withLine.lines[0]).toEqual(expect.objectContaining({ matchStatus: 'CONFIRMED', batchNumber: 'M1', quantity: 5 }));
  });

  it('accepts uploads when AI is not configured, for manual entry, without calling a model', async () => {
    const ctx = setup({ aiConfigured: false });
    const inv = await ctx.service.upload(PH, { buffer: PNG(2) }, STAFF);
    expect(inv.status).toBe('PENDING_REVIEW');
    expect(inv.extractionError).toMatch(/not configured/);
    expect(ctx.reader.read).not.toHaveBeenCalled();
  });
});

describe('invoice verification edits', () => {
  it('only maps a line to an existing, unsuppressed catalogue medicine — never creates one', async () => {
    const ctx = setup();
    const inv = await uploadedAndResolved(ctx);
    const before = ctx.db.tables.medicineEntity.length;
    await expect(ctx.service.updateLine(PH, inv.id, inv.lines[0].id, { medicineId: 'med_made_up' })).rejects.toThrow(NotFoundException);
    await expect(ctx.service.updateLine(PH, inv.id, inv.lines[0].id, { medicineId: 'med_withdrawn' })).rejects.toThrow(NotFoundException);
    expect(ctx.db.tables.medicineEntity).toHaveLength(before);
  });

  it('clears the uncertain flag on a field once a person has corrected it', async () => {
    const ctx = setup();
    ctx.reader.read.mockResolvedValueOnce({ model: 'm', invoice: invoice({ lines: [line({ uncertainFields: ['batchNumber', 'expiryDate'] })] }) });
    const inv = await ctx.service.upload(PH, { buffer: PNG(3) }, STAFF);
    expect(inv.lines[0].uncertainFields.sort()).toEqual(['batchNumber', 'expiryDate']);
    const edited = await ctx.service.updateLine(PH, inv.id, inv.lines[0].id, { batchNumber: 'DL2408' });
    expect(edited.lines[0].uncertainFields).toEqual(['expiryDate']);
    expect(edited.lines[0].batchNumber).toBe('DL2408');
  });

  it('rejects edits that are not readable values', async () => {
    const ctx = setup();
    const inv = await uploadedAndResolved(ctx);
    await expect(ctx.service.updateLine(PH, inv.id, inv.lines[0].id, { expiryDate: 'next year' })).rejects.toThrow(BadRequestException);
    await expect(ctx.service.updateLine(PH, inv.id, inv.lines[0].id, { quantity: 2.5 })).rejects.toThrow(BadRequestException);
  });

  it('is invisible to other pharmacies', async () => {
    const ctx = setup();
    const inv = await uploadedAndResolved(ctx);
    await expect(ctx.service.get(OTHER, inv.id)).rejects.toThrow(NotFoundException);
    await expect(ctx.service.updateHeader(OTHER, inv.id, { invoiceNumber: 'X' })).rejects.toThrow(NotFoundException);
    await expect(ctx.service.approve(OTHER, inv.id, {}, MANAGER)).rejects.toThrow(NotFoundException);
    await expect(ctx.service.document(OTHER, inv.id)).rejects.toThrow(NotFoundException);
    expect(await ctx.service.list(OTHER)).toEqual([]);
  });
});

describe('invoice approval — the only way invoice stock is added', () => {
  it('refuses while any line is unresolved, and adds nothing', async () => {
    const ctx = setup();
    ctx.reader.read.mockResolvedValueOnce({
      model: 'm',
      invoice: invoice({ lines: [line(), line({ medicineName: 'Pan D', batchNumber: 'PD01' }), line({ medicineName: 'Azee', batchNumber: null })] }),
    });
    const inv = await ctx.service.upload(PH, { buffer: PNG(4) }, STAFF);

    const err = await ctx.service.approve(PH, inv.id, {}, MANAGER).catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    const body = err.getResponse();
    expect(body.code).toBe('INVOICE_NOT_READY');
    expect(Object.values(body.lineIssues).flat().map((i: any) => i.code).sort()).toEqual(['BATCH_MISSING', 'MEDICINE_AMBIGUOUS']);
    expect(ctx.db.tables.stockBatch).toHaveLength(0);
    expect(ctx.db.tables.purchaseInvoice[0].status).toBe('PENDING_REVIEW');
  });

  it('refuses an already-expired line', async () => {
    const ctx = setup();
    ctx.reader.read.mockResolvedValueOnce({ model: 'm', invoice: invoice({ lines: [line({ expiryDate: ddmmyyyy(daysFromToday(-3)) })] }) });
    const inv = await ctx.service.upload(PH, { buffer: PNG(5) }, STAFF);
    expect(inv.lines[0].issues.map((i: any) => i.code)).toContain('EXPIRY_PASSED');
    await expect(ctx.service.approve(PH, inv.id, {}, MANAGER)).rejects.toThrow(UnprocessableEntityException);
  });

  it('receives every included line into batches in one step, once', async () => {
    const ctx = setup();
    ctx.reader.read.mockResolvedValueOnce({
      model: 'm',
      invoice: invoice({
        lines: [
          line(),
          line({ medicineName: 'Azee', strength: '500 mg', batchNumber: 'az 1100', quantity: '20', freeQuantity: '2', unitPrice: '20.00', lineTotal: '400.00' }),
          line({ medicineName: 'Pan D', batchNumber: 'PD01' }),
          line({ medicineName: 'Unknownol', batchNumber: 'UN01' }),
        ],
      }),
    });
    const inv = await ctx.service.upload(PH, { buffer: PNG(6) }, STAFF);
    // Reviewer resolves: picks the right Pan D, excludes the line not in the catalogue.
    await ctx.service.updateLine(PH, inv.id, inv.lines[2].id, { medicineId: 'med_pand40' });
    const ready = await ctx.service.updateLine(PH, inv.id, inv.lines[3].id, { excluded: true });
    expect(ready.readyForApproval).toBe(true);

    const approved = await ctx.service.approve(PH, inv.id, {}, MANAGER);

    expect(approved.status).toBe('APPROVED');
    expect(approved.approvedById).toBe(MANAGER.id);
    const batches = ctx.db.tables.stockBatch.map((b) => [b.medicineId, b.batchNumber, b.quantity, b.supplierId, b.purchasePrice?.toFixed(4)]);
    expect(batches).toEqual([
      ['med_dolo', 'DL2407', 10, 'sup_abc', '20.0000'],
      ['med_azee', 'AZ1100', 22, 'sup_abc', '18.1818'], // 20 billed + 2 free; 400 / 22
      ['med_pand40', 'PD01', 10, 'sup_abc', '20.0000'],
    ]);
    expect(ctx.db.tables.stockMovement.map((m) => [m.type, m.quantityDelta, m.referenceType, m.referenceId])).toEqual([
      ['RECEIPT', 10, 'PURCHASE_INVOICE', inv.id],
      ['RECEIPT', 22, 'PURCHASE_INVOICE', inv.id],
      ['RECEIPT', 10, 'PURCHASE_INVOICE', inv.id],
    ]);
    expect(approved.lines.filter((l: any) => !l.excluded).every((l: any) => l.batchId)).toBe(true);
    expect(approved.lines.find((l: any) => l.excluded)?.batchId).toBeNull();
    // Stock now shows to patients through the existing availability signal.
    expect(ctx.db.tables.availabilitySignal.map((s) => [s.medicineId, s.confidence]).sort()).toEqual([
      ['med_azee', 'HIGH'],
      ['med_dolo', 'MODERATE'],
      ['med_pand40', 'MODERATE'],
    ]);
    expect(ctx.audit.write).toHaveBeenCalledWith(
      MANAGER.id, 'inventory.invoice.approve', 'Inventory', inv.id, expect.objectContaining({ lines: 3, units: 42 }), undefined,
    );

    // Second approval: refused, nothing doubles.
    await expect(ctx.service.approve(PH, inv.id, {}, MANAGER)).rejects.toThrow(/already been approved/);
    expect(ctx.db.tables.stockBatch.reduce((s, b) => s + b.quantity, 0)).toBe(42);
    // And it is now read-only.
    await expect(ctx.service.updateLine(PH, inv.id, inv.lines[0].id, { quantity: 99 })).rejects.toThrow(ConflictException);
  });

  it('collapses concurrent approvals into one receipt', async () => {
    const ctx = setup();
    const inv = await ctx.service.upload(PH, { buffer: PNG(8) }, STAFF);
    const outcomes = await Promise.all(
      [1, 2, 3].map(() => ctx.service.approve(PH, inv.id, {}, MANAGER).then(() => 'ok').catch((e: HttpException) => e.getStatus())),
    );
    expect(outcomes.sort()).toEqual([409, 409, 'ok']);
    expect(ctx.db.tables.stockMovement).toHaveLength(2);
  });

  it('requires a registered supplier, and can register the printed one on approval', async () => {
    const ctx = setup();
    ctx.reader.read.mockResolvedValueOnce({ model: 'm', invoice: invoice({ supplierName: 'New Distributor LLP', supplierTaxId: '27XYZ' }) });
    const inv = await ctx.service.upload(PH, { buffer: PNG(9) }, STAFF);
    expect(inv.supplierId).toBeNull();
    expect(inv.issues.map((i: any) => i.code)).toContain('SUPPLIER_UNLINKED');
    await expect(ctx.service.approve(PH, inv.id, {}, MANAGER)).rejects.toThrow(UnprocessableEntityException);
    expect(ctx.db.tables.supplier).toHaveLength(1);

    const approved = await ctx.service.approve(PH, inv.id, { registerSupplier: true }, MANAGER);
    const created = ctx.db.tables.supplier.find((s) => s.name === 'New Distributor LLP')!;
    expect(created).toEqual(expect.objectContaining({ pharmacyId: PH, taxId: '27XYZ', createdById: MANAGER.id }));
    expect(approved.supplierId).toBe(created.id);
  });
});

describe('invoice duplicate detection', () => {
  it('blocks a second copy of an approved invoice — even re-scanned, re-spelled, or unlinked', async () => {
    const ctx = setup();
    const first = await ctx.service.upload(PH, { buffer: PNG(10) }, STAFF);
    await ctx.service.approve(PH, first.id, {}, MANAGER);

    // A photo of the same paper invoice: different bytes, number punctuated differently,
    // supplier written out in full and not yet linked to the registered record.
    ctx.reader.read.mockResolvedValueOnce({
      model: 'm',
      invoice: invoice({ invoiceNumber: 'inv-2026-0042', supplierName: 'A.B.C. Pharma Distributors Private Limited' }),
    });
    const copy = await ctx.service.upload(PH, { buffer: PDF(11) }, STAFF);

    expect(copy.duplicateOf).toEqual(expect.objectContaining({ id: first.id, status: 'APPROVED' }));
    expect(copy.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'DUPLICATE_APPROVED', severity: 'error' })]));
    expect(copy.readyForApproval).toBe(false);
    const stockBefore = ctx.db.tables.stockBatch.reduce((s, b) => s + b.quantity, 0);
    await expect(ctx.service.approve(PH, copy.id, { registerSupplier: true }, MANAGER)).rejects.toThrow(UnprocessableEntityException);
    expect(ctx.db.tables.stockBatch.reduce((s, b) => s + b.quantity, 0)).toBe(stockBefore);
  });

  it('recognises the same supplier by tax ID when the name is printed differently', async () => {
    const ctx = setup();
    const first = await ctx.service.upload(PH, { buffer: PNG(20) }, STAFF);
    await ctx.service.approve(PH, first.id, {}, MANAGER);

    ctx.reader.read.mockResolvedValueOnce({
      model: 'm',
      invoice: invoice({ supplierName: 'ABC Healthcare (trading name)', supplierTaxId: '29 abcde 1234 f1z5', invoiceNumber: 'INV 2026 0042' }),
    });
    const copy = await ctx.service.upload(PH, { buffer: PNG(21) }, STAFF);
    expect(copy.duplicateOf).toEqual(expect.objectContaining({ id: first.id, status: 'APPROVED' }));

    // Registering the printed name as a "new" supplier must not launder the duplicate.
    await expect(ctx.service.approve(PH, copy.id, { registerSupplier: true }, MANAGER)).rejects.toThrow(UnprocessableEntityException);
    expect(ctx.db.tables.supplier).toHaveLength(1); // the twin's creation rolled back with the refusal
    expect(ctx.db.tables.stockMovement).toHaveLength(2);
  });

  it('links an invoice to the registered supplier by tax ID', async () => {
    const ctx = setup();
    ctx.db.tables.supplier[0].taxId = '29ABCDE1234F1Z5';
    ctx.reader.read.mockResolvedValueOnce({ model: 'm', invoice: invoice({ supplierName: 'ABC Healthcare' }) });
    const inv = await ctx.service.upload(PH, { buffer: PNG(22) }, STAFF);
    expect(inv.supplierId).toBe('sup_abc');
  });

  it('only warns while the other copy is still pending, and re-checks at approval time', async () => {
    const ctx = setup();
    const a = await ctx.service.upload(PH, { buffer: PNG(12) }, STAFF);
    const b = await ctx.service.upload(PH, { buffer: PNG(13) }, STAFF);
    expect(b.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'DUPLICATE_PENDING', severity: 'warning' })]));

    await ctx.service.approve(PH, a.id, {}, MANAGER);
    // The pending copy now collides with an approved one, so approval refuses.
    await expect(ctx.service.approve(PH, b.id, {}, MANAGER)).rejects.toThrow(UnprocessableEntityException);
    expect(ctx.db.tables.stockMovement).toHaveLength(2);
  });

  it('does not treat the same number from a different supplier as a duplicate', async () => {
    const ctx = setup();
    ctx.db.tables.supplier.push({ id: 'sup_xyz', pharmacyId: PH, name: 'XYZ Medisales', normalizedName: 'xyz medisales', isActive: true });
    const a = await ctx.service.upload(PH, { buffer: PNG(14) }, STAFF);
    await ctx.service.approve(PH, a.id, {}, MANAGER);
    ctx.reader.read.mockResolvedValueOnce({ model: 'm', invoice: invoice({ supplierName: 'XYZ Medisales', supplierTaxId: '27XYZAB9876K1Z2', lines: [line({ batchNumber: 'X9' })] }) });
    const b = await ctx.service.upload(PH, { buffer: PNG(15) }, STAFF);
    expect(b.duplicateOf).toBeNull();
    await expect(ctx.service.approve(PH, b.id, {}, MANAGER)).resolves.toEqual(expect.objectContaining({ status: 'APPROVED' }));
  });

  it('lets a rejected invoice be uploaded again', async () => {
    const ctx = setup();
    const a = await ctx.service.upload(PH, { buffer: PNG(16) }, STAFF);
    await expect(ctx.service.reject(PH, a.id, '  ', MANAGER)).rejects.toThrow(BadRequestException);
    await ctx.service.reject(PH, a.id, 'Wrong pharmacy on the invoice', MANAGER);
    await expect(ctx.service.approve(PH, a.id, {}, MANAGER)).rejects.toThrow(ConflictException);
    const again = await ctx.service.upload(PH, { buffer: PNG(16) }, STAFF);
    expect(again.duplicateOf).toBeNull();
  });
});

describe('supplier payments against invoices', () => {
  it('tracks outstanding amounts on approved invoices only', async () => {
    const ctx = setup();
    const inv = await ctx.service.upload(PH, { buffer: PNG(17) }, STAFF);
    await expect(ctx.service.recordPayment(PH, inv.id, 100, MANAGER)).rejects.toThrow(ConflictException);
    await ctx.service.approve(PH, inv.id, {}, MANAGER);
    expect((await ctx.service.recordPayment(PH, inv.id, '300', MANAGER)).paymentStatus).toBe('PARTIALLY_PAID');
    expect((await ctx.service.recordPayment(PH, inv.id, 672, MANAGER)).paymentStatus).toBe('PAID');
    await expect(ctx.service.recordPayment(PH, inv.id, 700, MANAGER)).rejects.toThrow(/exceed/);
  });
});

describe('inventory access control', () => {
  // Read the decorators straight off the controller: this is what RolesGuard enforces.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { InventoryController, canSeeCost } = require('../inventory.controller');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { ROLES_KEY } = require('../../auth/decorators/roles.decorator');
  const roles = (handler: string) => Reflect.getMetadata(ROLES_KEY, InventoryController.prototype[handler]);

  it('lets only pharmacy managers approve, reject, pay, adjust, write off and configure', () => {
    for (const h of ['approve', 'reject', 'payment', 'receive', 'adjust', 'writeOff', 'setStatus', 'updateAlertSettings', 'getSupplier', 'createSupplier', 'updateSupplier']) {
      expect([h, roles(h)]).toEqual([h, [UserRole.PHARMACY_ADMIN]]);
    }
  });

  it('lets pharmacy staff upload and verify invoices and record sales, but not approve', () => {
    for (const h of ['upload', 'updateInvoice', 'updateLine', 'addLine', 'deduct', 'reverse', 'listStock', 'dashboard']) {
      expect([h, roles(h)]).toEqual([h, [UserRole.PHARMACY_ADMIN, UserRole.PHARMACY_STAFF]]);
    }
  });

  it('declares roles on every route, and only pharmacy roles — never patients or other tenants', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { PATH_METADATA } = require('@nestjs/common/constants');
    const handlers = Object.getOwnPropertyNames(InventoryController.prototype).filter(
      (n) => n !== 'constructor' && Reflect.getMetadata(PATH_METADATA, InventoryController.prototype[n]) !== undefined,
    );
    expect(handlers.length).toBeGreaterThan(30);
    const pharmacyRoles: string[] = [UserRole.PHARMACY_ADMIN, UserRole.PHARMACY_STAFF];
    for (const h of handlers) {
      const r: string[] | undefined = roles(h);
      expect([h, Array.isArray(r) && r.length > 0]).toEqual([h, true]);
      expect([h, r!.every((x) => pharmacyRoles.includes(x))]).toEqual([h, true]);
    }
  });

  it('shows purchase costs to managers only', () => {
    expect(canSeeCost({ role: UserRole.PHARMACY_ADMIN })).toBe(true);
    expect(canSeeCost({ role: UserRole.SUPER_ADMIN })).toBe(true);
    expect(canSeeCost({ role: UserRole.PHARMACY_STAFF })).toBe(false);
  });
});
