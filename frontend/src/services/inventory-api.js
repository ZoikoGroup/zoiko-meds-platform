// Batch inventory service layer: stock and batches (FEFO), purchase invoices,
// suppliers, stock alerts and stock intelligence. All of it is the real NestJS
// /inventory API — no demo data, ever: a failed request surfaces as an error,
// never as fixture stock the operator could mistake for their own.
//
// The existing /pharmacies/inventory contract (manual availability) is
// untouched and still lives in pharmacy-api.js.

import { apiFetch, apiFetchBlob } from '@/lib/api-client'
import { PharmacyNotLinkedError } from '@/services/pharmacy-api'
import { ROLES } from '@/lib/roles'

const isNotLinked = (err) => /not linked to a pharmacy/i.test(err?.message || '')

/** apiFetch, with "no pharmacy linked" mapped to the error the portal pages already handle. */
async function call(path, options) {
  try {
    return await apiFetch(path, options)
  } catch (err) {
    if (isNotLinked(err)) throw new PharmacyNotLinkedError(err.message)
    throw err
  }
}

const qs = (params = {}) => {
  const search = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') search.set(k, String(v))
  }
  const s = search.toString()
  return s ? `?${s}` : ''
}

// --- Dashboard & stock -------------------------------------------------------

export const getInventoryDashboard = () => call('/inventory/dashboard')

/** filter: all | low | out | expiring | expired */
export const getStock = (params = {}) => call(`/inventory/stock${qs(params)}`)

export const getBatch = (id) => call(`/inventory/batches/${encodeURIComponent(id)}`)

export const getMovements = (params = {}) => call(`/inventory/movements${qs(params)}`)

/** A scanned barcode or a typed batch number. */
export const lookupCode = (code) => call(`/inventory/lookup${qs({ code })}`)

/** Add stock outside an invoice (managers). */
export const receiveStock = (body) => call('/inventory/batches', { method: 'POST', body })

export const adjustBatch = (id, delta, reason) =>
  call(`/inventory/batches/${encodeURIComponent(id)}/adjust`, { method: 'POST', body: { delta, reason } })

export const writeOffBatch = (id, reason) =>
  call(`/inventory/batches/${encodeURIComponent(id)}/write-off`, { method: 'POST', body: reason ? { reason } : {} })

export const setBatchStatus = (id, status, reason) =>
  call(`/inventory/batches/${encodeURIComponent(id)}/status`, { method: 'PATCH', body: { status, reason } })

// --- Sales, fulfilment, cancellations, returns --------------------------------

/**
 * Deduct stock for a CONFIRMED sale or handed-over order. Pass the same
 * idempotencyKey when retrying, so a flaky connection never deducts twice.
 */
export const createDeduction = (body) => call('/inventory/deductions', { method: 'POST', body })

export const listDeductions = (take) => call(`/inventory/deductions${qs({ take })}`)

export const getDeduction = (id) => call(`/inventory/deductions/${encodeURIComponent(id)}`)

/** kind: CANCELLATION (restores everything left) | RETURN (needs lines). */
export const reverseDeduction = (id, body) =>
  call(`/inventory/deductions/${encodeURIComponent(id)}/reverse`, { method: 'POST', body })

// --- Alerts --------------------------------------------------------------------

export const getAlerts = (state) => call(`/inventory/alerts${qs({ state })}`)
export const scanAlerts = () => call('/inventory/alerts/scan', { method: 'POST' })
export const acknowledgeAlert = (id) => call(`/inventory/alerts/${encodeURIComponent(id)}/acknowledge`, { method: 'POST' })
export const getAlertSettings = () => call('/inventory/alert-settings')
export const updateAlertSettings = (body) => call('/inventory/alert-settings', { method: 'PATCH', body })

// --- Suppliers ---------------------------------------------------------------

export const getSuppliers = (params = {}) => call(`/inventory/suppliers${qs(params)}`)
export const getSupplier = (id) => call(`/inventory/suppliers/${encodeURIComponent(id)}`)
export const createSupplier = (body) => call('/inventory/suppliers', { method: 'POST', body })
export const updateSupplier = (id, body) => call(`/inventory/suppliers/${encodeURIComponent(id)}`, { method: 'PATCH', body })

// --- Purchase invoices ---------------------------------------------------------

export const getInvoiceStatus = () => call('/inventory/invoices/status')
export const listInvoices = (params = {}) => call(`/inventory/invoices${qs(params)}`)
export const getInvoice = (id) => call(`/inventory/invoices/${encodeURIComponent(id)}`)

/** Upload a PDF/JPG/PNG/WebP invoice. Extraction runs before this resolves. */
export const uploadInvoice = (file) => {
  const form = new FormData()
  form.append('file', file)
  return call('/inventory/invoices/upload', { method: 'POST', body: form })
}

/** An invoice keyed by hand: the same review and approval, without a file. */
export const createManualInvoice = (header = {}) => call('/inventory/invoices', { method: 'POST', body: header })

export const getInvoiceDocument = (id) => apiFetchBlob(`/inventory/invoices/${encodeURIComponent(id)}/document`)

export const updateInvoiceHeader = (id, patch) =>
  call(`/inventory/invoices/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch })

export const reExtractInvoice = (id) => call(`/inventory/invoices/${encodeURIComponent(id)}/re-extract`, { method: 'POST' })

export const addInvoiceLine = (id, line = {}) =>
  call(`/inventory/invoices/${encodeURIComponent(id)}/lines`, { method: 'POST', body: line })

export const updateInvoiceLine = (id, lineId, patch) =>
  call(`/inventory/invoices/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}`, { method: 'PATCH', body: patch })

export const deleteInvoiceLine = (id, lineId) =>
  call(`/inventory/invoices/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}`, { method: 'DELETE' })

/** Managers only. Receives every included line into stock in one transaction. */
export const approveInvoice = (id, { registerSupplier = false } = {}) =>
  call(`/inventory/invoices/${encodeURIComponent(id)}/approve`, { method: 'POST', body: registerSupplier ? { registerSupplier: true } : {} })

export const rejectInvoice = (id, reason) =>
  call(`/inventory/invoices/${encodeURIComponent(id)}/reject`, { method: 'POST', body: { reason } })

export const recordInvoicePayment = (id, amountPaid) =>
  call(`/inventory/invoices/${encodeURIComponent(id)}/payment`, { method: 'POST', body: { amountPaid: Number(amountPaid) } })

// --- Stock intelligence --------------------------------------------------------

export const getStockInsights = (params = {}) => call(`/inventory/insights${qs(params)}`)

// --- Pure helpers (unit-tested) ------------------------------------------------

/** Pharmacy Manager (or platform owner): approves invoices, adds/adjusts stock, sees costs. */
export function isInventoryManager(role) {
  return role === ROLES.PHARMACY_ADMIN || role === ROLES.SUPER_ADMIN
}

/** A fresh idempotency key for one sale/return attempt. Reused on retry, never across attempts. */
export function newIdempotencyKey(prefix = 'portal') {
  const rand =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `${prefix}-${rand}`
}

/** Display tone for a batch's stock status (StatusBadge tones). */
export const BATCH_STATUS_META = {
  available: { tone: 'good', label: 'Available' },
  expiring: { tone: 'warning', label: 'Expiring soon' },
  depleted: { tone: 'neutral', label: 'Depleted' },
  expired: { tone: 'critical', label: 'Expired' },
  quarantined: { tone: 'serious', label: 'Quarantined' },
  recalled: { tone: 'critical', label: 'Recalled' },
}

export const INVOICE_STATUS_META = {
  EXTRACTING: { tone: 'serious', label: 'Reading…' },
  EXTRACTION_FAILED: { tone: 'warning', label: 'Needs manual entry' },
  PENDING_REVIEW: { tone: 'warning', label: 'Awaiting review' },
  APPROVED: { tone: 'good', label: 'Approved' },
  REJECTED: { tone: 'neutral', label: 'Rejected' },
}

export const MATCH_STATUS_META = {
  MATCHED: { tone: 'good', label: 'Matched' },
  CONFIRMED: { tone: 'good', label: 'Confirmed' },
  AMBIGUOUS: { tone: 'warning', label: 'Choose medicine' },
  NEEDS_CONFIRMATION: { tone: 'warning', label: 'Confirm medicine' },
  NOT_FOUND: { tone: 'critical', label: 'Not in catalogue' },
}

export const MOVEMENT_LABELS = {
  RECEIPT: 'Received',
  DEDUCTION: 'Sold / dispensed',
  REVERSAL: 'Returned / cancelled',
  ADJUSTMENT: 'Adjustment',
  EXPIRY_WRITE_OFF: 'Written off',
}

export const ALERT_TYPE_LABELS = {
  LOW_STOCK: 'Low stock',
  OUT_OF_STOCK: 'Out of stock',
  EXPIRING_SOON: 'Expiring soon',
  EXPIRED: 'Expired',
}

/** Was this field flagged by the reader as uncertain? Used to highlight it for review. */
export function isUncertain(entity, field) {
  return Array.isArray(entity?.uncertainFields) && entity.uncertainFields.includes(field)
}

/** Issues for one field, worst first (errors before warnings). */
export function issuesFor(issues, field) {
  return (issues || [])
    .filter((i) => i.field === field)
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1))
}

/** Count blocking issues across an invoice payload. */
export function blockingCount(invoice) {
  if (!invoice) return 0
  const header = (invoice.issues || []).filter((i) => i.severity === 'error').length
  const lines = (invoice.lines || []).reduce(
    (n, l) => n + (l.issues || []).filter((i) => i.severity === 'error').length,
    0,
  )
  return header + lines
}

/** "₹1,234.50" when a currency is known, plain grouped number otherwise. */
export function formatMoney(value, currency) {
  if (value === null || value === undefined || value === '') return '—'
  const n = Number(value)
  if (!Number.isFinite(n)) return String(value)
  try {
    if (currency && /^[A-Z]{3}$/.test(currency)) {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(n)
    }
  } catch {
    /* unknown currency code: fall through */
  }
  return new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n)
}

export function formatDate(value) {
  if (!value) return '—'
  const d = new Date(value.length === 10 ? `${value}T00:00:00Z` : value)
  if (Number.isNaN(d.getTime())) return String(value)
  return d.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric', timeZone: value.length === 10 ? 'UTC' : undefined })
}

/** Days from today (UTC) to a YYYY-MM-DD expiry; negative once expired. */
export function daysUntil(isoDate, now = new Date()) {
  if (!isoDate) return null
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const target = Date.parse(`${isoDate}T00:00:00Z`)
  return Math.round((target - today) / 86_400_000)
}

/** The message a 409 INSUFFICIENT_STOCK carries, else the error text. */
export function describeStockError(err) {
  const body = err?.body
  if (body?.code === 'INSUFFICIENT_STOCK' && typeof body.available === 'number') {
    return body.message || `Only ${body.available} sellable units are in stock.`
  }
  return err?.message || 'Something went wrong.'
}
