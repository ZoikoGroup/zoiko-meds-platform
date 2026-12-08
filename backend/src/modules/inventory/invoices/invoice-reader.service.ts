import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenAI } from '@google/genai';

/**
 * Reads a supplier invoice with Gemini.
 *
 * Same contract as the prescription reader (scan/gemini-prescription.service.ts):
 * this service TRANSCRIBES. It returns what is printed on the invoice as text,
 * and every value is parsed, matched and validated downstream — dates by
 * invoice-rules.ts, medicines by MediBase, and the whole result by a pharmacy
 * manager on the verification screen before anything reaches stock.
 *
 * The model is never asked which catalogue medicine a line is, never asked to
 * fill in a missing batch or expiry, and never trusted to compute a total. A
 * line it cannot read is returned marked uncertain, which is what puts it in
 * front of a human.
 *
 * Invoices are business-confidential (supplier prices, terms), so provider
 * error messages — which can echo the request — are never logged or returned.
 */

/** One invoice line exactly as printed. All values are raw text. */
export interface ExtractedInvoiceLine {
  rawText: string;
  medicineName: string | null;
  strength: string | null;
  dosageForm: string | null;
  packSize: string | null;
  manufacturer: string | null;
  batchNumber: string | null;
  manufacturingDate: string | null;
  expiryDate: string | null;
  quantity: string | null;
  freeQuantity: string | null;
  unitPrice: string | null;
  mrp: string | null;
  taxRate: string | null;
  taxAmount: string | null;
  lineTotal: string | null;
  isUncertain: boolean;
  uncertainFields: string[];
}

export interface ExtractedInvoice {
  supplierName: string | null;
  supplierTaxId: string | null;
  supplierAddress: string | null;
  supplierPhone: string | null;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  currency: string | null;
  subtotal: string | null;
  taxTotal: string | null;
  grandTotal: string | null;
  uncertainFields: string[];
  lines: ExtractedInvoiceLine[];
}

export interface InvoiceReadResult {
  invoice: ExtractedInvoice;
  model: string;
}

const LINE_FIELDS = [
  'medicineName', 'strength', 'dosageForm', 'packSize', 'manufacturer', 'batchNumber',
  'manufacturingDate', 'expiryDate', 'quantity', 'freeQuantity', 'unitPrice', 'mrp',
  'taxRate', 'taxAmount', 'lineTotal',
] as const;

const HEADER_FIELDS = [
  'supplierName', 'supplierTaxId', 'supplierAddress', 'supplierPhone', 'invoiceNumber',
  'invoiceDate', 'currency', 'subtotal', 'taxTotal', 'grandTotal',
] as const;

const str = (description: string) => ({ type: 'string', nullable: true, description });

/** OpenAPI-3.0 subset, which is what Gemini's responseSchema accepts. */
const INVOICE_SCHEMA = {
  type: 'object',
  properties: {
    supplierName: str('Seller / distributor name exactly as printed. Null if not printed.'),
    supplierTaxId: str('Seller GSTIN / VAT / tax registration number as printed.'),
    supplierAddress: str('Seller address as printed, on one line.'),
    supplierPhone: str('Seller phone number as printed.'),
    invoiceNumber: str('Invoice / bill number exactly as printed, including prefixes and separators.'),
    invoiceDate: str('Invoice date exactly as printed, e.g. "08/12/2026" or "08-Dec-2026".'),
    currency: str('Currency code or symbol printed, e.g. "INR", "₹". Null if not printed.'),
    subtotal: str('Taxable / sub-total amount as printed, digits only with decimal point.'),
    taxTotal: str('Total tax (GST/VAT) amount as printed.'),
    grandTotal: str('Invoice grand total / net amount payable as printed.'),
    uncertainFields: {
      type: 'array',
      items: { type: 'string' },
      description: `Header fields you could not read confidently, by name: ${HEADER_FIELDS.join(', ')}.`,
    },
    lines: {
      type: 'array',
      description: 'Every product line on the invoice, in order, across all pages. Exclude subtotal/tax/summary rows.',
      items: {
        type: 'object',
        properties: {
          rawText: { type: 'string', description: 'The whole line as printed, all columns, verbatim.' },
          medicineName: str('Product / medicine name exactly as printed. Do not correct or expand it.'),
          strength: str('Strength if printed, e.g. "650 mg", "250mg/5ml".'),
          dosageForm: str('Dosage form if printed, e.g. "TAB", "SYP", "CAP", "INJ".'),
          packSize: str('Pack / packing as printed, e.g. "10x15", "1x100ml".'),
          manufacturer: str('Manufacturer / company / mfr column as printed.'),
          batchNumber: str('Batch / lot number exactly as printed.'),
          manufacturingDate: str('Manufacturing date as printed, e.g. "01/2026". Null if not printed.'),
          expiryDate: str('Expiry date as printed, e.g. "06/27", "JUN-2027". Null if not printed.'),
          quantity: str('Billed quantity as printed (number only). Do not add free quantity to it.'),
          freeQuantity: str('Free / scheme / bonus quantity as printed. Null if none.'),
          unitPrice: str('Purchase rate per unit as printed (the rate column, not MRP).'),
          mrp: str('MRP / retail price per unit as printed.'),
          taxRate: str('Tax / GST percentage for the line as printed, number only.'),
          taxAmount: str('Tax amount for the line as printed.'),
          lineTotal: str('Line amount / value as printed.'),
          isUncertain: {
            type: 'boolean',
            description: 'True when any value on this line could not be read confidently. Prefer true over a guess.',
          },
          uncertainFields: {
            type: 'array',
            items: { type: 'string' },
            description: `Fields on this line you were unsure of, by name: ${LINE_FIELDS.join(', ')}.`,
          },
        },
        required: ['rawText', 'isUncertain'],
      },
    },
  },
  required: ['lines'],
} as const;

const PROMPT = [
  'You are transcribing a pharmacy supplier (purchase) invoice.',
  '',
  'Transcribe only what is printed. Do not infer, calculate, correct or complete',
  'anything:',
  '  - Do not correct or expand medicine names, and do not substitute a generic.',
  '  - Do not invent batch numbers, expiry dates or manufacturing dates.',
  '  - Do not calculate totals, taxes or quantities. Copy printed numbers only.',
  '  - Do not add free quantity into the billed quantity.',
  '  - Copy dates exactly as printed; do not reformat them.',
  '',
  'When a value is unclear, smudged or cut off, set isUncertain to true for that',
  'line and list the field in uncertainFields. Return null for a value that is',
  'not printed at all. A human will verify every line before stock is updated.',
  '',
  'Include every product line across all pages. Exclude subtotal, tax summary,',
  'discount summary and amount-in-words rows.',
].join('\n');

const REQUEST_TIMEOUT_MS = 90_000;
const OVERALL_BUDGET_MS = 110_000;
const DEFAULT_MODELS = ['gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite'] as const;
const MAX_LINES = 300;
const MAX_FIELD_CHARS = 500;

type FailureKind = 'fatal' | 'next' | 'transient';

function statusOf(err: unknown): number | undefined {
  const e = err as { status?: unknown; statusCode?: unknown; code?: unknown; response?: { status?: unknown } };
  for (const value of [e?.status, e?.statusCode, e?.code, e?.response?.status]) {
    if (typeof value === 'number' && value >= 100 && value <= 599) return value;
    if (typeof value === 'string' && /^[1-5]\d{2}$/.test(value)) return Number(value);
  }
  return undefined;
}

/** Classify by status only — the message can quote the invoice and is never read for logs. */
function classify(err: unknown): FailureKind {
  const status = statusOf(err);
  if (status === undefined) return 'transient';
  if (status === 429 || status === 404 || status === 503) return 'next';
  if (status >= 400 && status < 500 && status !== 408) return 'fatal';
  return 'transient';
}

function describeFailure(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const status = statusOf(err);
  return status === undefined ? name : `${name} (HTTP ${status})`;
}

@Injectable()
export class InvoiceReaderService {
  private readonly logger = new Logger(InvoiceReaderService.name);
  private client: GoogleGenAI | null = null;

  constructor(private readonly config: ConfigService) {}

  /** Is AI invoice reading configured on this deployment? */
  isConfigured(): boolean {
    return !!this.config.get<string>('GEMINI_API_KEY', '').trim();
  }

  /**
   * The model chain. `GEMINI_INVOICE_MODELS` (comma-separated) replaces it;
   * otherwise `GEMINI_MODEL` leads the same default chain the prescription
   * reader uses, so one key and one quota story cover both features.
   */
  models(): string[] {
    const configured = this.config.get<string>('GEMINI_INVOICE_MODELS', '').trim();
    if (configured) {
      const list = configured.split(',').map((m) => m.trim()).filter(Boolean);
      if (list.length) return [...new Set(list)];
    }
    const primary = this.config.get<string>('GEMINI_MODEL', '').trim();
    return [...new Set(primary ? [primary, ...DEFAULT_MODELS] : [...DEFAULT_MODELS])];
  }

  private getClient(): GoogleGenAI {
    if (!this.client) {
      const apiKey = this.config.get<string>('GEMINI_API_KEY', '').trim();
      if (!apiKey) {
        throw new ServiceUnavailableException('AI invoice reading is not configured on this deployment.');
      }
      this.client = new GoogleGenAI({ apiKey, httpOptions: { retryOptions: { attempts: 1 } } });
    }
    return this.client;
  }

  /**
   * Read one invoice document.
   *
   * @param bytes     the file, already size-checked and type-sniffed by the caller
   * @param mimeType  image/jpeg | image/png | image/webp | application/pdf
   */
  async read(bytes: Buffer, mimeType: string): Promise<InvoiceReadResult> {
    const client = this.getClient();
    const data = bytes.toString('base64');
    const started = Date.now();
    const deadline = started + OVERALL_BUDGET_MS;
    const models = this.models();

    let lastError: unknown;
    for (const [index, model] of models.entries()) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.min(REQUEST_TIMEOUT_MS, remaining));
        timer.unref?.();
        try {
          const response = await client.models.generateContent({
            model,
            contents: [{ role: 'user', parts: [{ text: PROMPT }, { inlineData: { mimeType, data } }] }],
            config: {
              responseMimeType: 'application/json',
              responseSchema: INVOICE_SCHEMA as unknown as Record<string, unknown>,
              temperature: 0,
              abortSignal: controller.signal,
            },
          });
          const invoice = sanitizeExtraction(response.text ?? '');
          this.logger.log(
            `Invoice read: ${mimeType}, ${invoice.lines.length} line(s), ${Date.now() - started}ms, model ${model}` +
              (index > 0 ? ` (fallback ${index})` : ''),
          );
          return { invoice, model };
        } catch (err) {
          lastError = err;
          const kind = classify(err);
          this.logger.warn(`Invoice read failed on ${model}: ${describeFailure(err)} [${kind}]`);
          if (kind === 'fatal') throw this.toHttpError(err);
          if (kind === 'next') break;
        } finally {
          clearTimeout(timer);
        }
      }
      if (Date.now() >= deadline) break;
    }
    throw this.toHttpError(lastError);
  }

  private toHttpError(err: unknown): ServiceUnavailableException {
    const status = statusOf(err);
    if (status === 401 || status === 403) {
      return new ServiceUnavailableException('AI invoice reading is not configured correctly.');
    }
    if (status === 429) {
      return new ServiceUnavailableException('AI invoice reading is busy right now. Try again in a moment, or enter the lines manually.');
    }
    return new ServiceUnavailableException('This invoice could not be read automatically. Try a clearer scan, or enter the lines manually.');
  }
}

/**
 * Parse and re-validate model output defensively.
 *
 * Schema-constrained output is a strong hint, not a guarantee. Every field is
 * coerced to a bounded string or null, unknown uncertain-field names are
 * dropped, and a line with no readable content at all is discarded. Exported
 * for tests.
 */
export function sanitizeExtraction(raw: string): ExtractedInvoice {
  let parsed: any;
  try {
    parsed = JSON.parse(raw || '{}');
  } catch {
    parsed = {};
  }
  const text = (v: unknown): string | null => {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    return s ? s.slice(0, MAX_FIELD_CHARS) : null;
  };
  const known = <T extends readonly string[]>(list: unknown, allowed: T): string[] =>
    Array.isArray(list) ? [...new Set(list.map(String).filter((f) => (allowed as readonly string[]).includes(f)))] : [];

  const lines: ExtractedInvoiceLine[] = (Array.isArray(parsed?.lines) ? parsed.lines : [])
    .slice(0, MAX_LINES)
    .map((l: any) => {
      const line: ExtractedInvoiceLine = {
        rawText: text(l?.rawText) ?? '',
        medicineName: text(l?.medicineName),
        strength: text(l?.strength),
        dosageForm: text(l?.dosageForm),
        packSize: text(l?.packSize),
        manufacturer: text(l?.manufacturer),
        batchNumber: text(l?.batchNumber),
        manufacturingDate: text(l?.manufacturingDate),
        expiryDate: text(l?.expiryDate),
        quantity: text(l?.quantity),
        freeQuantity: text(l?.freeQuantity),
        unitPrice: text(l?.unitPrice),
        mrp: text(l?.mrp),
        taxRate: text(l?.taxRate),
        taxAmount: text(l?.taxAmount),
        lineTotal: text(l?.lineTotal),
        isUncertain: l?.isUncertain === true,
        uncertainFields: known(l?.uncertainFields, LINE_FIELDS),
      };
      if (line.isUncertain && line.uncertainFields.length === 0) line.uncertainFields = ['medicineName'];
      return line;
    })
    .filter((l: ExtractedInvoiceLine) => l.rawText || l.medicineName || l.batchNumber);

  return {
    supplierName: text(parsed?.supplierName),
    supplierTaxId: text(parsed?.supplierTaxId),
    supplierAddress: text(parsed?.supplierAddress),
    supplierPhone: text(parsed?.supplierPhone),
    invoiceNumber: text(parsed?.invoiceNumber),
    invoiceDate: text(parsed?.invoiceDate),
    currency: text(parsed?.currency),
    subtotal: text(parsed?.subtotal),
    taxTotal: text(parsed?.taxTotal),
    grandTotal: text(parsed?.grandTotal),
    uncertainFields: known(parsed?.uncertainFields, HEADER_FIELDS),
    lines,
  };
}
