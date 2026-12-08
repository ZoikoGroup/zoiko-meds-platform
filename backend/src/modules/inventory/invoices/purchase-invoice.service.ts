import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  UnprocessableEntityException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  InvoiceLineMatchStatus,
  Prisma,
  PurchaseInvoicePaymentStatus,
  PurchaseInvoiceStatus,
} from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { sniffMimeType } from '../../scan/file-type';
import { PrescriptionMatcherService } from '../../scan/prescription-matcher.service';
import type { ExtractedMedicine } from '../../scan/gemini-prescription.service';
import {
  Issue,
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
} from '../domain/invoice-rules';
import { utcToday } from '../domain/stock-rules';
import { ActorContext, StockLedgerService } from '../ledger/stock-ledger.service';
import { AvailabilitySyncService } from '../ledger/availability-sync.service';
import { StockLocks } from '../ledger/stock-locks';
import { ExtractedInvoice, ExtractedInvoiceLine, InvoiceReaderService } from './invoice-reader.service';

/** Largest invoice file accepted. Same promise the prescription upload makes. */
export const MAX_INVOICE_BYTES = 10 * 1024 * 1024;

/** States in which an invoice may still be edited and approved. */
const REVIEWABLE: PurchaseInvoiceStatus[] = [
  PurchaseInvoiceStatus.PENDING_REVIEW,
  PurchaseInvoiceStatus.EXTRACTION_FAILED,
];

export interface UploadedInvoiceFile {
  buffer: Buffer;
  originalname?: string;
  size?: number;
}

export interface InvoiceHeaderPatch {
  supplierId?: string | null;
  supplierName?: string | null;
  supplierTaxId?: string | null;
  supplierAddress?: string | null;
  supplierPhone?: string | null;
  invoiceNumber?: string | null;
  invoiceDate?: string | null;
  currency?: string | null;
  subtotal?: string | number | null;
  taxTotal?: string | number | null;
  grandTotal?: string | number | null;
}

export interface InvoiceLinePatch {
  medicineId?: string | null;
  medicineName?: string | null;
  strength?: string | null;
  dosageForm?: string | null;
  packSize?: string | null;
  manufacturer?: string | null;
  batchNumber?: string | null;
  manufacturingDate?: string | null;
  expiryDate?: string | null;
  quantity?: number | null;
  freeQuantity?: number | null;
  purchasePrice?: string | number | null;
  sellingPrice?: string | number | null;
  taxRate?: string | number | null;
  taxAmount?: string | number | null;
  lineTotal?: string | number | null;
  excluded?: boolean;
}

const LINE_INCLUDE = {
  medicine: { select: { id: true, canonicalName: true, genericName: true, strength: true, dosageForm: true, manufacturer: true } },
} satisfies Prisma.PurchaseInvoiceLineInclude;

const INVOICE_INCLUDE = {
  supplier: { select: { id: true, name: true, taxId: true, phone: true } },
  document: { select: { filename: true, mimeType: true, sizeBytes: true } },
  lines: { orderBy: { lineNo: 'asc' as const }, include: LINE_INCLUDE },
} satisfies Prisma.PurchaseInvoiceInclude;

type InvoiceDetail = Prisma.PurchaseInvoiceGetPayload<{ include: typeof INVOICE_INCLUDE }>;
type LineDetail = InvoiceDetail['lines'][number];

const money = (d: Prisma.Decimal | null | undefined, dp = 2) => (d === null || d === undefined ? null : d.toFixed(dp));
const dateOnly = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

/**
 * Supplier invoice → verified stock.
 *
 *   upload → AI transcription → catalogue matching → duplicate check →
 *   editable verification → manager approval (one transaction) → stock
 *
 * The rule the whole workflow exists to keep: nothing an invoice says reaches
 * stock until a pharmacy manager has approved it, and approval refuses while
 * any line is unmatched, ambiguous, missing a batch or expiry, or already
 * expired — or while the invoice duplicates one already approved. No MediBase
 * identity is ever created from an invoice: a line the catalogue cannot place
 * is mapped by a person, or excluded.
 */
@Injectable()
export class PurchaseInvoiceService {
  private readonly logger = new Logger(PurchaseInvoiceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly reader: InvoiceReaderService,
    private readonly matcher: PrescriptionMatcherService,
    private readonly ledger: StockLedgerService,
    private readonly locks: StockLocks,
    private readonly sync: AvailabilitySyncService,
  ) {}

  status() {
    return {
      aiConfigured: this.reader.isConfigured(),
      maxBytes: MAX_INVOICE_BYTES,
      acceptedTypes: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'],
    };
  }

  // -------------------------------------------------------------------------
  // Upload & extraction
  // -------------------------------------------------------------------------

  async upload(pharmacyId: string, file: UploadedInvoiceFile | undefined, actor: ActorContext) {
    if (!file?.buffer?.length) throw new BadRequestException('Choose an invoice file to upload.');
    if (file.buffer.length > MAX_INVOICE_BYTES) {
      throw new PayloadTooLargeException('That file is larger than 10 MB. Upload a smaller scan or split the PDF.');
    }
    const mimeType = sniffMimeType(file.buffer);
    if (!mimeType) {
      throw new UnsupportedMediaTypeException('Upload the invoice as a PDF, JPG, PNG or WebP file.');
    }

    const contentHash = createHash('sha256').update(file.buffer).digest('hex');
    const sameFile = await this.prisma.purchaseInvoice.findFirst({
      where: { pharmacyId, contentHash, status: { not: PurchaseInvoiceStatus.REJECTED } },
      select: { id: true, invoiceNumber: true, status: true },
    });
    if (sameFile) {
      throw new ConflictException({
        message: `This exact file has already been uploaded${sameFile.invoiceNumber ? ` (invoice ${sameFile.invoiceNumber})` : ''}.`,
        code: 'DUPLICATE_FILE',
        invoiceId: sameFile.id,
        status: sameFile.status,
      });
    }

    const aiConfigured = this.reader.isConfigured();
    const invoice = await this.prisma.purchaseInvoice.create({
      data: {
        pharmacyId,
        source: 'UPLOAD',
        status: aiConfigured ? PurchaseInvoiceStatus.EXTRACTING : PurchaseInvoiceStatus.PENDING_REVIEW,
        contentHash,
        uploadedById: actor.id,
        extractionError: aiConfigured
          ? null
          : 'AI invoice reading is not configured on this deployment. Enter the lines from the invoice manually.',
        document: {
          create: {
            filename: sanitizeFilename(file.originalname),
            mimeType,
            sizeBytes: file.buffer.length,
            data: file.buffer,
          },
        },
      },
      select: { id: true },
    });

    if (aiConfigured) await this.runExtraction(pharmacyId, invoice.id, file.buffer, mimeType);
    return this.get(pharmacyId, invoice.id);
  }

  /** Read the stored file again, replacing the current lines. */
  async reExtract(pharmacyId: string, id: string) {
    const invoice = await this.prisma.purchaseInvoice.findFirst({
      where: { id, pharmacyId },
      include: { document: true },
    });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    if (!REVIEWABLE.includes(invoice.status) && invoice.status !== PurchaseInvoiceStatus.EXTRACTING) {
      throw new ConflictException('Only an invoice that is still under review can be read again.');
    }
    if (!invoice.document) throw new BadRequestException('This invoice has no uploaded file to read.');
    if (!this.reader.isConfigured()) {
      throw new ConflictException('AI invoice reading is not configured on this deployment.');
    }
    await this.prisma.purchaseInvoice.update({ where: { id }, data: { status: PurchaseInvoiceStatus.EXTRACTING } });
    await this.runExtraction(pharmacyId, id, Buffer.from(invoice.document.data), invoice.document.mimeType);
    return this.get(pharmacyId, id);
  }

  /**
   * Transcribe, parse, match, and store the draft. A failed read leaves the
   * invoice reviewable with a customer-safe reason, so staff can still enter
   * the lines by hand — the upload is never lost to a provider outage.
   */
  private async runExtraction(pharmacyId: string, id: string, bytes: Buffer, mimeType: string) {
    try {
      const { invoice: extracted, model } = await this.reader.read(bytes, mimeType);
      const draft = await this.buildDraft(pharmacyId, extracted);
      await this.prisma.$transaction(async (tx) => {
        await tx.purchaseInvoiceLine.deleteMany({ where: { invoiceId: id } });
        await tx.purchaseInvoice.update({
          where: { id },
          data: {
            ...draft.header,
            status: PurchaseInvoiceStatus.PENDING_REVIEW,
            extractionModel: model,
            extractionError: null,
            extractedAt: new Date(),
          },
        });
        if (draft.lines.length) {
          await tx.purchaseInvoiceLine.createMany({
            data: draft.lines.map((l, i) => ({ ...l, invoiceId: id, lineNo: i + 1 })),
          });
        }
      });
      await this.refreshDuplicateFlag(pharmacyId, id);
    } catch (err) {
      const reason =
        err instanceof Error && 'getStatus' in err
          ? err.message
          : 'This invoice could not be read automatically. Enter the lines manually.';
      this.logger.warn(`Invoice ${id} extraction failed: ${err instanceof Error ? err.name : 'error'}`);
      await this.prisma.purchaseInvoice.update({
        where: { id },
        data: { status: PurchaseInvoiceStatus.EXTRACTION_FAILED, extractionError: reason },
      });
    }
  }

  /** Turn transcribed text into typed draft rows. Exposed for tests. */
  async buildDraft(pharmacyId: string, extracted: ExtractedInvoice) {
    const supplier = await this.findSupplier(this.prisma, pharmacyId, extracted.supplierName, extracted.supplierTaxId);

    const headerUncertain = new Set(extracted.uncertainFields);
    const invoiceDate = parseInvoiceDate(extracted.invoiceDate);
    if (extracted.invoiceDate && !invoiceDate) headerUncertain.add('invoiceDate');
    const grandTotal = parseAmount(extracted.grandTotal);
    if (extracted.grandTotal && !grandTotal) headerUncertain.add('grandTotal');

    const header = {
      supplierId: supplier?.id ?? null,
      supplierName: extracted.supplierName,
      supplierTaxId: extracted.supplierTaxId,
      supplierAddress: extracted.supplierAddress,
      supplierPhone: extracted.supplierPhone,
      invoiceNumber: extracted.invoiceNumber,
      normalizedInvoiceNumber: normalizeInvoiceNumber(extracted.invoiceNumber),
      invoiceDate,
      currency: extracted.currency,
      subtotal: parseAmount(extracted.subtotal),
      taxTotal: parseAmount(extracted.taxTotal),
      grandTotal,
      headerUncertainFields: [...headerUncertain],
    };

    const parsed = extracted.lines.map((l) => parseLine(l));
    const matches = await this.matchLines(extracted.lines);
    const lines = parsed.map((p, i) => ({ ...p, ...matches[i] }));
    return { header, lines };
  }

  /** Catalogue matching, one line at a time so results stay aligned with lines. */
  private async matchLines(lines: ExtractedInvoiceLine[]) {
    const results: Array<{
      matchStatus: InvoiceLineMatchStatus;
      medicineId: string | null;
      candidates: Prisma.InputJsonValue | typeof Prisma.JsonNull;
    }> = new Array(lines.length);
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < lines.length; i = next++) {
        results[i] = await this.matchOne(lines[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, lines.length) }, worker));
    return results;
  }

  private async matchOne(line: ExtractedInvoiceLine) {
    if (!line.medicineName) {
      return { matchStatus: InvoiceLineMatchStatus.NOT_FOUND, medicineId: null, candidates: Prisma.JsonNull };
    }
    const reading: ExtractedMedicine = {
      // The descriptive part of the line only: the full printed row carries
      // batch numbers and prices that would only add noise to a name search.
      rawText: [line.medicineName, line.strength, line.dosageForm].filter(Boolean).join(' '),
      name: line.medicineName,
      strength: line.strength,
      dosageForm: line.dosageForm,
      dose: null,
      frequency: null,
      duration: null,
      route: null,
      instructions: null,
      isUncertain: line.uncertainFields.includes('medicineName') || line.uncertainFields.includes('strength'),
      uncertainFields: line.uncertainFields
        .map((f) => (f === 'medicineName' ? 'name' : f))
        .filter((f) => f === 'name' || f === 'strength' || f === 'dosageForm'),
      uncertainText: null,
    };
    try {
      const [verified] = await this.matcher.verifyAll([reading]);
      const v = verified.verification;
      const candidates = v.candidates.length ? (v.candidates as unknown as Prisma.InputJsonValue) : Prisma.JsonNull;
      switch (v.status) {
        case 'MATCHED':
          return { matchStatus: InvoiceLineMatchStatus.MATCHED, medicineId: v.medicine?.id ?? null, candidates };
        case 'AMBIGUOUS':
          return { matchStatus: InvoiceLineMatchStatus.AMBIGUOUS, medicineId: null, candidates };
        case 'USER_CONFIRMATION_REQUIRED':
          return { matchStatus: InvoiceLineMatchStatus.NEEDS_CONFIRMATION, medicineId: null, candidates };
        default:
          return { matchStatus: InvoiceLineMatchStatus.NOT_FOUND, medicineId: null, candidates: Prisma.JsonNull };
      }
    } catch (err) {
      this.logger.warn(`Catalogue match failed for an invoice line: ${(err as Error)?.name}`);
      return { matchStatus: InvoiceLineMatchStatus.NOT_FOUND, medicineId: null, candidates: Prisma.JsonNull };
    }
  }

  /** A manually keyed invoice — the same review and approval, without a file. */
  async createManual(pharmacyId: string, header: InvoiceHeaderPatch, actor: ActorContext) {
    const invoice = await this.prisma.purchaseInvoice.create({
      data: { pharmacyId, source: 'MANUAL', status: PurchaseInvoiceStatus.PENDING_REVIEW, uploadedById: actor.id },
      select: { id: true },
    });
    if (Object.keys(header ?? {}).length) await this.updateHeader(pharmacyId, invoice.id, header);
    return this.get(pharmacyId, invoice.id);
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async list(pharmacyId: string, opts: { status?: PurchaseInvoiceStatus; supplierId?: string; take?: number } = {}) {
    const rows = await this.prisma.purchaseInvoice.findMany({
      where: {
        pharmacyId,
        ...(opts.status ? { status: opts.status } : {}),
        ...(opts.supplierId ? { supplierId: opts.supplierId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(opts.take ?? 100, 1), 300),
      select: {
        id: true,
        status: true,
        source: true,
        invoiceNumber: true,
        invoiceDate: true,
        supplierName: true,
        supplier: { select: { id: true, name: true } },
        grandTotal: true,
        currency: true,
        paymentStatus: true,
        amountPaid: true,
        duplicateOfId: true,
        extractionError: true,
        createdAt: true,
        approvedAt: true,
        _count: { select: { lines: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      status: r.status,
      source: r.source,
      invoiceNumber: r.invoiceNumber,
      invoiceDate: dateOnly(r.invoiceDate),
      supplierName: r.supplier?.name ?? r.supplierName,
      supplierId: r.supplier?.id ?? null,
      grandTotal: money(r.grandTotal),
      currency: r.currency,
      paymentStatus: r.paymentStatus,
      amountPaid: money(r.amountPaid),
      possibleDuplicate: !!r.duplicateOfId,
      extractionError: r.extractionError,
      lineCount: r._count.lines,
      createdAt: r.createdAt,
      approvedAt: r.approvedAt,
    }));
  }

  async get(pharmacyId: string, id: string) {
    const invoice = await this.prisma.purchaseInvoice.findFirst({ where: { id, pharmacyId }, include: INVOICE_INCLUDE });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    const duplicateOf = await this.findDuplicate(pharmacyId, invoice);
    const review = this.review(invoice, duplicateOf);
    return {
      ...this.presentInvoice(invoice),
      duplicateOf: duplicateOf
        ? { id: duplicateOf.id, status: duplicateOf.status, invoiceNumber: duplicateOf.invoiceNumber }
        : null,
      issues: review.header,
      lines: invoice.lines.map((l) => ({ ...this.presentLine(l), issues: review.lines[l.id] ?? [] })),
      readyForApproval: REVIEWABLE.includes(invoice.status) && !review.blocking,
      blockingIssueCount: review.blockingCount,
    };
  }

  async document(pharmacyId: string, id: string) {
    const doc = await this.prisma.purchaseInvoiceDocument.findFirst({
      where: { invoiceId: id, invoice: { pharmacyId } },
    });
    if (!doc) throw new NotFoundException('No file is stored for this invoice.');
    return { ...doc, data: Buffer.from(doc.data) };
  }

  // -------------------------------------------------------------------------
  // Verification edits
  // -------------------------------------------------------------------------

  async updateHeader(pharmacyId: string, id: string, patch: InvoiceHeaderPatch) {
    const invoice = await this.requireReviewable(pharmacyId, id);
    const data: Prisma.PurchaseInvoiceUpdateInput = {};
    const cleared = new Set<string>();

    if (patch.supplierId !== undefined) {
      if (patch.supplierId) await this.ledger.assertSupplier(pharmacyId, patch.supplierId);
      data.supplier = patch.supplierId ? { connect: { id: patch.supplierId } } : { disconnect: true };
      cleared.add('supplierName');
    }
    for (const key of ['supplierName', 'supplierTaxId', 'supplierAddress', 'supplierPhone', 'currency'] as const) {
      if (patch[key] !== undefined) {
        data[key] = patch[key]?.toString().trim() || null;
        cleared.add(key);
      }
    }
    if (patch.invoiceNumber !== undefined) {
      data.invoiceNumber = patch.invoiceNumber?.trim() || null;
      data.normalizedInvoiceNumber = normalizeInvoiceNumber(patch.invoiceNumber);
      cleared.add('invoiceNumber');
    }
    if (patch.invoiceDate !== undefined) {
      data.invoiceDate = patch.invoiceDate ? requireDate(patch.invoiceDate, parseInvoiceDate, 'Invoice date') : null;
      cleared.add('invoiceDate');
    }
    for (const key of ['subtotal', 'taxTotal', 'grandTotal'] as const) {
      if (patch[key] !== undefined) {
        data[key] = patch[key] === null || patch[key] === '' ? null : requireAmount(patch[key], key);
        cleared.add(key);
      }
    }
    data.headerUncertainFields = invoice.headerUncertainFields.filter((f) => !cleared.has(f));

    await this.prisma.purchaseInvoice.update({ where: { id }, data });
    await this.refreshDuplicateFlag(pharmacyId, id);
    return this.get(pharmacyId, id);
  }

  async addLine(pharmacyId: string, id: string, patch: InvoiceLinePatch) {
    await this.requireReviewable(pharmacyId, id);
    const last = await this.prisma.purchaseInvoiceLine.aggregate({ where: { invoiceId: id }, _max: { lineNo: true } });
    const line = await this.prisma.purchaseInvoiceLine.create({
      data: { invoiceId: id, lineNo: (last._max.lineNo ?? 0) + 1, matchStatus: InvoiceLineMatchStatus.NOT_FOUND },
    });
    return this.updateLine(pharmacyId, id, line.id, patch ?? {});
  }

  async updateLine(pharmacyId: string, id: string, lineId: string, patch: InvoiceLinePatch) {
    await this.requireReviewable(pharmacyId, id);
    const line = await this.prisma.purchaseInvoiceLine.findFirst({ where: { id: lineId, invoiceId: id } });
    if (!line) throw new NotFoundException('Invoice line not found.');

    const data: Prisma.PurchaseInvoiceLineUpdateInput = {};
    const cleared = new Set<string>();

    if (patch.medicineId !== undefined) {
      if (patch.medicineId) {
        const medicine = await this.prisma.medicineEntity.findFirst({
          where: { id: patch.medicineId, isSuppressed: false },
          select: { id: true },
        });
        if (!medicine) throw new NotFoundException('That medicine is not in the MediBase catalogue.');
        data.medicine = { connect: { id: medicine.id } };
        data.matchStatus = InvoiceLineMatchStatus.CONFIRMED;
      } else {
        data.medicine = { disconnect: true };
        data.matchStatus = InvoiceLineMatchStatus.NOT_FOUND;
      }
      cleared.add('medicineName');
    }
    for (const key of ['medicineName', 'strength', 'dosageForm', 'packSize', 'manufacturer', 'batchNumber'] as const) {
      if (patch[key] !== undefined) {
        data[key] = patch[key]?.toString().trim() || null;
        cleared.add(key);
      }
    }
    if (patch.expiryDate !== undefined) {
      data.expiryDate = patch.expiryDate ? requireDate(patch.expiryDate, (v) => parsePackDate(v, 'end'), 'Expiry date') : null;
      cleared.add('expiryDate');
    }
    if (patch.manufacturingDate !== undefined) {
      data.manufacturingDate = patch.manufacturingDate
        ? requireDate(patch.manufacturingDate, (v) => parsePackDate(v, 'start'), 'Manufacturing date')
        : null;
      cleared.add('manufacturingDate');
    }
    if (patch.quantity !== undefined) {
      data.quantity = patch.quantity === null ? null : requireCount(patch.quantity, 'Quantity');
      cleared.add('quantity');
    }
    if (patch.freeQuantity !== undefined) {
      data.freeQuantity = patch.freeQuantity === null ? 0 : requireCount(patch.freeQuantity, 'Free quantity');
      cleared.add('freeQuantity');
    }
    for (const key of ['purchasePrice', 'sellingPrice', 'taxRate', 'taxAmount', 'lineTotal'] as const) {
      if (patch[key] !== undefined) {
        data[key] = patch[key] === null || patch[key] === '' ? null : requireAmount(patch[key], key);
        cleared.add(key === 'purchasePrice' ? 'unitPrice' : key === 'sellingPrice' ? 'mrp' : key);
        cleared.add(key);
      }
    }
    if (patch.excluded !== undefined) data.excluded = patch.excluded;
    data.uncertainFields = line.uncertainFields.filter((f) => !cleared.has(f));

    await this.prisma.purchaseInvoiceLine.update({ where: { id: lineId }, data });
    return this.get(pharmacyId, id);
  }

  async deleteLine(pharmacyId: string, id: string, lineId: string) {
    await this.requireReviewable(pharmacyId, id);
    const { count } = await this.prisma.purchaseInvoiceLine.deleteMany({ where: { id: lineId, invoiceId: id } });
    if (count === 0) throw new NotFoundException('Invoice line not found.');
    return this.get(pharmacyId, id);
  }

  // -------------------------------------------------------------------------
  // Decision
  // -------------------------------------------------------------------------

  /**
   * Approve: receive every included line into stock in ONE transaction.
   *
   * Receipts for the pharmacy are serialised by an advisory lock, which also
   * makes the duplicate check race-free: two managers approving two uploads
   * of the same invoice at the same moment cannot both pass it. The status
   * flip is conditional on the status read, so approving twice is refused.
   */
  async approve(pharmacyId: string, id: string, opts: { registerSupplier?: boolean }, actor: ActorContext) {
    const outcome = await this.prisma.$transaction(
      async (tx) => {
        await this.locks.lockPharmacyReceipts(tx, pharmacyId);
        const invoice = await tx.purchaseInvoice.findFirst({ where: { id, pharmacyId }, include: INVOICE_INCLUDE });
        if (!invoice) throw new NotFoundException('Invoice not found.');
        if (invoice.status === PurchaseInvoiceStatus.APPROVED) {
          throw new ConflictException('This invoice has already been approved. Its stock was added once.');
        }
        if (!REVIEWABLE.includes(invoice.status)) {
          throw new ConflictException('Only an invoice under review can be approved.');
        }

        let supplierId = invoice.supplierId;
        if (!supplierId && opts.registerSupplier && invoice.supplierName?.trim()) {
          // An existing record under another spelling, or with the same tax
          // ID, is the same supplier: link it rather than registering a twin
          // (a twin would also slip past the duplicate-invoice check).
          const normalizedName = normalizeSupplierName(invoice.supplierName);
          const found = await this.findSupplier(tx, pharmacyId, invoice.supplierName, invoice.supplierTaxId);
          supplierId =
            found?.id ??
            (
              await tx.supplier.create({
                data: {
                  pharmacyId,
                  name: invoice.supplierName.trim(),
                  normalizedName,
                  taxId: invoice.supplierTaxId,
                  phone: invoice.supplierPhone,
                  addressLine: invoice.supplierAddress,
                  createdById: actor.id,
                },
                select: { id: true },
              })
            ).id;
        }

        const effective = { ...invoice, supplierId };
        const duplicateOf = await this.findDuplicate(pharmacyId, effective, tx);
        const review = this.review(effective, duplicateOf);
        if (review.blocking) {
          throw new UnprocessableEntityException({
            message: `This invoice has ${review.blockingCount} unresolved issue${review.blockingCount === 1 ? '' : 's'}. Resolve them before approving.`,
            code: 'INVOICE_NOT_READY',
            issues: review.header.filter((i) => i.severity === 'error'),
            lineIssues: Object.fromEntries(
              Object.entries(review.lines)
                .map(([k, v]) => [k, v.filter((i) => i.severity === 'error')] as const)
                .filter(([, v]) => v.length),
            ),
          });
        }

        const included = invoice.lines.filter((l) => !l.excluded);
        if (included.length === 0) {
          throw new UnprocessableEntityException('Every line is excluded, so there is no stock to receive.');
        }

        const reason = `Purchase invoice ${invoice.invoiceNumber ?? invoice.id}`;
        const medicineIds = new Set<string>();
        for (const line of included) {
          const billed = line.quantity ?? 0;
          const units = billed + (line.freeQuantity ?? 0);
          const received = await this.ledger.receiveInTx(
            tx,
            pharmacyId,
            {
              medicineId: line.medicineId as string,
              batchNumber: line.batchNumber as string,
              expiryDate: line.expiryDate as Date,
              manufacturingDate: line.manufacturingDate,
              manufacturer: line.manufacturer ?? line.medicine?.manufacturer ?? null,
              quantity: units,
              purchasePrice: effectiveUnitCost(line.purchasePrice, billed, units),
              sellingPrice: line.sellingPrice,
              supplierId,
            },
            { type: 'PURCHASE_INVOICE', id: invoice.id, reason },
            actor,
          );
          await tx.purchaseInvoiceLine.update({ where: { id: line.id }, data: { batchId: received.batchId } });
          medicineIds.add(received.medicineId);
        }

        const { count } = await tx.purchaseInvoice.updateMany({
          where: { id, pharmacyId, status: invoice.status },
          data: {
            status: PurchaseInvoiceStatus.APPROVED,
            supplierId,
            approvedById: actor.id,
            approvedAt: new Date(),
            duplicateOfId: null,
          },
        });
        if (count !== 1) throw new ConflictException('This invoice changed while it was being approved. Reload it.');

        const transitions = await this.sync.syncInTx(tx, pharmacyId, medicineIds);
        return { transitions, lines: included.length, units: included.reduce((s, l) => s + (l.quantity ?? 0) + l.freeQuantity, 0), invoiceNumber: invoice.invoiceNumber, supplierId };
      },
      { timeout: 60_000, maxWait: 15_000 },
    );

    await this.ledger.afterCommit(pharmacyId, outcome.transitions, actor, {
      action: 'inventory.invoice.approve',
      entityId: id,
      metadata: { invoiceNumber: outcome.invoiceNumber, supplierId: outcome.supplierId, lines: outcome.lines, units: outcome.units },
      promote: true,
    });
    return this.get(pharmacyId, id);
  }

  async reject(pharmacyId: string, id: string, reason: string, actor: ActorContext) {
    if (!reason?.trim()) throw new BadRequestException('Say why the invoice is being rejected.');
    const { count } = await this.prisma.purchaseInvoice.updateMany({
      where: { id, pharmacyId, status: { in: [...REVIEWABLE, PurchaseInvoiceStatus.EXTRACTING] } },
      data: {
        status: PurchaseInvoiceStatus.REJECTED,
        rejectedById: actor.id,
        rejectedAt: new Date(),
        rejectionReason: reason.trim(),
      },
    });
    if (count === 0) {
      const exists = await this.prisma.purchaseInvoice.findFirst({ where: { id, pharmacyId }, select: { status: true } });
      if (!exists) throw new NotFoundException('Invoice not found.');
      throw new ConflictException(`An ${exists.status.toLowerCase().replace('_', ' ')} invoice cannot be rejected.`);
    }
    await this.ledger.afterCommit(pharmacyId, [], actor, {
      action: 'inventory.invoice.reject',
      entityId: id,
      metadata: { reason: reason.trim() },
    });
    return this.get(pharmacyId, id);
  }

  /** Record what has been paid against an approved invoice. */
  async recordPayment(pharmacyId: string, id: string, amountPaid: string | number, actor: ActorContext) {
    const invoice = await this.prisma.purchaseInvoice.findFirst({ where: { id, pharmacyId } });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    if (invoice.status !== PurchaseInvoiceStatus.APPROVED) {
      throw new ConflictException('Payments are recorded against approved invoices only.');
    }
    const paid = requireAmount(amountPaid, 'amountPaid');
    if (invoice.grandTotal && paid.gt(invoice.grandTotal)) {
      throw new BadRequestException('Amount paid cannot exceed the invoice total.');
    }
    const paymentStatus = paid.isZero()
      ? PurchaseInvoicePaymentStatus.UNPAID
      : invoice.grandTotal && paid.gte(invoice.grandTotal)
        ? PurchaseInvoicePaymentStatus.PAID
        : PurchaseInvoicePaymentStatus.PARTIALLY_PAID;
    await this.prisma.purchaseInvoice.update({ where: { id }, data: { amountPaid: paid, paymentStatus } });
    await this.ledger.afterCommit(pharmacyId, [], actor, {
      action: 'inventory.invoice.payment',
      entityId: id,
      metadata: { amountPaid: paid.toFixed(2), paymentStatus },
    });
    return this.get(pharmacyId, id);
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private async requireReviewable(pharmacyId: string, id: string) {
    const invoice = await this.prisma.purchaseInvoice.findFirst({ where: { id, pharmacyId } });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    if (!REVIEWABLE.includes(invoice.status)) {
      throw new ConflictException(
        invoice.status === PurchaseInvoiceStatus.APPROVED
          ? 'This invoice is approved and its stock has been received. Correct stock with an adjustment instead.'
          : 'This invoice can no longer be edited.',
      );
    }
    return invoice;
  }

  /**
   * Another live invoice from the same supplier with the same number.
   *
   * Supplier is compared by id when both are linked, otherwise by normalised
   * name — an unlinked upload of an invoice already approved under a
   * registered supplier is still a duplicate. An approved match is preferred,
   * because that is the one that blocks.
   */
  private async findDuplicate(
    pharmacyId: string,
    invoice: {
      id: string;
      supplierId: string | null;
      supplierName: string | null;
      supplierTaxId: string | null;
      normalizedInvoiceNumber: string | null;
    },
    db: Pick<Prisma.TransactionClient, 'purchaseInvoice' | 'supplier'> = this.prisma,
  ) {
    if (!invoice.normalizedInvoiceNumber) return null;
    const others = await db.purchaseInvoice.findMany({
      where: {
        pharmacyId,
        id: { not: invoice.id },
        normalizedInvoiceNumber: invoice.normalizedInvoiceNumber,
        status: { not: PurchaseInvoiceStatus.REJECTED },
      },
      select: {
        id: true,
        status: true,
        invoiceNumber: true,
        supplierId: true,
        supplierName: true,
        supplierTaxId: true,
        supplier: { select: { name: true, taxId: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (others.length === 0) return null;

    const linked = invoice.supplierId
      ? await db.supplier.findFirst({ where: { id: invoice.supplierId, pharmacyId }, select: { name: true, taxId: true } })
      : null;
    const myNames = new Set([normalizeSupplierName(invoice.supplierName), normalizeSupplierName(linked?.name)].filter(Boolean));
    const myTaxIds = new Set([normalizeTaxId(invoice.supplierTaxId), normalizeTaxId(linked?.taxId)].filter(Boolean));
    // Same supplier if the records agree, or the printed name or the tax ID
    // does. Inclusive on purpose: a false "possible duplicate" costs a
    // reviewer a glance; a missed one receives the same stock twice.
    const same = others.filter((o) => {
      if (invoice.supplierId && o.supplierId === invoice.supplierId) return true;
      const theirNames = [normalizeSupplierName(o.supplierName), normalizeSupplierName(o.supplier?.name)].filter(Boolean);
      const theirTaxIds = [normalizeTaxId(o.supplierTaxId), normalizeTaxId(o.supplier?.taxId)].filter(Boolean);
      return theirNames.some((n) => myNames.has(n)) || theirTaxIds.some((t) => myTaxIds.has(t));
    });
    return same.find((o) => o.status === PurchaseInvoiceStatus.APPROVED) ?? same[0] ?? null;
  }

  /**
   * The pharmacy's supplier this invoice names: by normalised name first, then
   * by tax ID. Null when neither identifies one — a person then links it.
   */
  private async findSupplier(
    db: Pick<Prisma.TransactionClient, 'supplier'>,
    pharmacyId: string,
    name: string | null,
    taxId: string | null,
  ) {
    const normalizedName = normalizeSupplierName(name);
    if (normalizedName) {
      const byName = await db.supplier.findUnique({
        where: { pharmacyId_normalizedName: { pharmacyId, normalizedName } },
        select: { id: true },
      });
      if (byName) return byName;
    }
    const tax = normalizeTaxId(taxId);
    if (!tax) return null;
    const withTax = await db.supplier.findMany({
      where: { pharmacyId, taxId: { not: null } },
      select: { id: true, taxId: true },
    });
    const byTax = withTax.filter((s) => normalizeTaxId(s.taxId) === tax);
    // Two records sharing a tax ID is a data problem for a person to settle.
    return byTax.length === 1 ? { id: byTax[0].id } : null;
  }

  private async refreshDuplicateFlag(pharmacyId: string, id: string) {
    const invoice = await this.prisma.purchaseInvoice.findFirst({
      where: { id, pharmacyId },
      select: { id: true, supplierId: true, supplierName: true, supplierTaxId: true, normalizedInvoiceNumber: true },
    });
    if (!invoice) return;
    const dup = await this.findDuplicate(pharmacyId, invoice);
    await this.prisma.purchaseInvoice.update({ where: { id }, data: { duplicateOfId: dup?.id ?? null } });
  }

  /** Every issue on the invoice, computed fresh from what is stored. */
  private review(
    invoice: Pick<InvoiceDetail, 'supplierId' | 'supplierName' | 'invoiceNumber' | 'invoiceDate' | 'headerUncertainFields' | 'lines'>,
    duplicateOf: { id: string; status: string } | null,
  ) {
    const today = utcToday();
    const header = validateInvoiceHeader(
      {
        supplierId: invoice.supplierId,
        supplierName: invoice.supplierName,
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: invoice.invoiceDate,
        headerUncertainFields: invoice.headerUncertainFields,
        duplicateOf,
      },
      today,
    );
    const repeated = repeatedBatchLineIds(invoice.lines);
    const lines: Record<string, Issue[]> = {};
    for (const l of invoice.lines) {
      lines[l.id] = validateInvoiceLine(l, today, { duplicateBatchInInvoice: repeated.has(l.id) });
    }
    const all = [...header, ...Object.values(lines).flat()];
    const included = invoice.lines.filter((l) => !l.excluded).length;
    if (included === 0) {
      header.push({
        field: 'lines',
        code: 'NO_LINES',
        message: 'There are no lines to receive. Add the invoice lines, or reject the invoice.',
        severity: 'error',
      });
    }
    const blockingCount = all.filter((i) => i.severity === 'error').length + (included === 0 ? 1 : 0);
    return { header, lines, blocking: hasBlockingIssues(all) || included === 0, blockingCount };
  }

  private presentInvoice(i: InvoiceDetail) {
    return {
      id: i.id,
      status: i.status,
      source: i.source,
      supplier: i.supplier,
      supplierId: i.supplierId,
      supplierName: i.supplierName,
      supplierTaxId: i.supplierTaxId,
      supplierAddress: i.supplierAddress,
      supplierPhone: i.supplierPhone,
      invoiceNumber: i.invoiceNumber,
      invoiceDate: dateOnly(i.invoiceDate),
      currency: i.currency,
      subtotal: money(i.subtotal),
      taxTotal: money(i.taxTotal),
      grandTotal: money(i.grandTotal),
      headerUncertainFields: i.headerUncertainFields,
      extractionModel: i.extractionModel,
      extractionError: i.extractionError,
      extractedAt: i.extractedAt,
      paymentStatus: i.paymentStatus,
      amountPaid: money(i.amountPaid),
      document: i.document,
      uploadedById: i.uploadedById,
      approvedById: i.approvedById,
      approvedAt: i.approvedAt,
      rejectedAt: i.rejectedAt,
      rejectionReason: i.rejectionReason,
      createdAt: i.createdAt,
      updatedAt: i.updatedAt,
    };
  }

  private presentLine(l: LineDetail) {
    return {
      id: l.id,
      lineNo: l.lineNo,
      rawText: l.rawText,
      medicineName: l.medicineName,
      strength: l.strength,
      dosageForm: l.dosageForm,
      packSize: l.packSize,
      manufacturer: l.manufacturer,
      batchNumber: l.batchNumber,
      manufacturingDate: dateOnly(l.manufacturingDate),
      expiryDate: dateOnly(l.expiryDate),
      quantity: l.quantity,
      freeQuantity: l.freeQuantity,
      purchasePrice: money(l.purchasePrice, 4),
      sellingPrice: money(l.sellingPrice),
      taxRate: money(l.taxRate, 3),
      taxAmount: money(l.taxAmount),
      lineTotal: money(l.lineTotal),
      matchStatus: l.matchStatus,
      medicineId: l.medicineId,
      medicine: l.medicine,
      candidates: Array.isArray(l.candidates) ? l.candidates : [],
      uncertainFields: l.uncertainFields,
      excluded: l.excluded,
      batchId: l.batchId,
    };
  }
}

/** Parse one transcribed line into typed draft columns, marking what did not parse. */
export function parseLine(l: ExtractedInvoiceLine) {
  const uncertain = new Set(l.uncertainFields);
  const expiryDate = parsePackDate(l.expiryDate, 'end');
  if (l.expiryDate && !expiryDate) uncertain.add('expiryDate');
  const manufacturingDate = parsePackDate(l.manufacturingDate, 'start');
  if (l.manufacturingDate && !manufacturingDate) uncertain.add('manufacturingDate');
  const quantity = parseCount(l.quantity);
  if (l.quantity && quantity === null) uncertain.add('quantity');
  const freeQuantity = parseCount(l.freeQuantity);
  if (l.freeQuantity && freeQuantity === null) uncertain.add('freeQuantity');
  const purchasePrice = parseAmount(l.unitPrice);
  if (l.unitPrice && !purchasePrice) uncertain.add('purchasePrice');

  return {
    rawText: l.rawText || null,
    medicineName: l.medicineName,
    strength: l.strength,
    dosageForm: l.dosageForm,
    packSize: l.packSize,
    manufacturer: l.manufacturer,
    batchNumber: l.batchNumber,
    expiryDate,
    manufacturingDate,
    quantity,
    freeQuantity: freeQuantity ?? 0,
    purchasePrice,
    sellingPrice: parseAmount(l.mrp),
    taxRate: parseAmount(l.taxRate?.replace('%', '') ?? null),
    taxAmount: parseAmount(l.taxAmount),
    lineTotal: parseAmount(l.lineTotal),
    uncertainFields: [...uncertain].map((f) => (f === 'unitPrice' ? 'purchasePrice' : f === 'mrp' ? 'sellingPrice' : f)),
  };
}

/**
 * Cost per unit actually received. Free goods (schemes) lower it: 10 billed at
 * 50 with 2 free is 500 for 12 units, 41.6667 each. That is the figure the
 * valuation uses, so "inventory value" is what the stock really cost.
 */
export function effectiveUnitCost(price: Prisma.Decimal | null, billed: number, units: number) {
  if (!price || units <= 0) return price;
  if (units === billed) return price;
  return price.mul(billed).div(units).toDecimalPlaces(4);
}

function sanitizeFilename(name: string | undefined): string {
  const base = String(name ?? 'invoice').split(/[\\/]/).pop() ?? 'invoice';
  return base.replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'invoice';
}

function requireDate(value: string, parse: (v: string) => Date | null, label: string): Date {
  const d = parse(value);
  if (!d) throw new BadRequestException(`${label} "${value}" is not a date this system can read. Use YYYY-MM-DD.`);
  return d;
}

function requireAmount(value: string | number | null | undefined, label: string): Prisma.Decimal {
  const d = parseAmount(value as string | number);
  if (!d) throw new BadRequestException(`${label} must be a non-negative amount.`);
  return d;
}

function requireCount(value: number, label: string): number {
  const n = parseCount(value);
  if (n === null) throw new BadRequestException(`${label} must be a whole number of zero or more.`);
  return n;
}
