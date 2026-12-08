import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
  AlertCircle, AlertTriangle, ArrowLeft, CheckCircle2, Copy, Eye, EyeOff, FileWarning, Loader2, Plus, RefreshCw, ShieldCheck,
  Trash2, XCircle,
} from 'lucide-react'
import { useAuth } from '@/providers/auth-provider'
import { PageHeader } from '@/components/shared/page-header'
import { StatusBadge } from '@/components/shared/status'
import { ErrorState } from '@/components/shared/states'
import { Flash, useFlash } from '@/components/shared/flash'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { MedicinePicker } from '@/components/inventory/medicine-picker'
import {
  INVOICE_STATUS_META, MATCH_STATUS_META, addInvoiceLine, approveInvoice, deleteInvoiceLine, formatDate, formatMoney,
  getInvoice, getInvoiceDocument, getSuppliers, isInventoryManager, isUncertain, issuesFor, reExtractInvoice,
  recordInvoicePayment, rejectInvoice, updateInvoiceHeader, updateInvoiceLine,
} from '@/services/inventory-api'
import { cn } from '@/lib/utils'

const EDITABLE = ['PENDING_REVIEW', 'EXTRACTION_FAILED']

/** One issue line, error or warning. */
function IssueText({ issue }) {
  const error = issue.severity === 'error'
  return (
    <p className={cn('flex items-start gap-1.5 text-[11px] font-medium', error ? 'text-danger' : 'text-warning')}>
      {error ? <XCircle className="mt-px size-3 shrink-0" aria-hidden /> : <AlertTriangle className="mt-px size-3 shrink-0" aria-hidden />}
      {issue.message}
    </p>
  )
}

/**
 * An input that saves on blur. Highlighted when the reader was unsure of it,
 * so the reviewer's eye goes to exactly the readings that need checking.
 */
function ReviewField({ id, label, value, type = 'text', uncertain, issues = [], disabled, onSave, step, mono, className }) {
  const [draft, setDraft] = useState(value ?? '')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    setDraft(value ?? '')
  }, [value])
  const error = issues.some((i) => i.severity === 'error')

  const commit = async () => {
    const next = draft === '' ? null : draft
    if ((value ?? null) === next || (value != null && String(value) === String(next))) return
    setSaving(true)
    try {
      await onSave(next)
    } catch {
      setDraft(value ?? '')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <Label htmlFor={id} className="flex items-center gap-1.5 text-xs">
        {label}
        {uncertain && (
          <span className="rounded bg-warning/15 px-1 text-[10px] font-semibold uppercase tracking-wide text-warning" title="The reader was unsure of this value">
            Check
          </span>
        )}
        {saving && <Loader2 className="size-3 animate-spin text-muted-foreground" aria-hidden />}
      </Label>
      <Input
        id={id}
        type={type}
        step={step}
        value={draft}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        aria-invalid={error || undefined}
        className={cn(
          'h-8 text-sm',
          mono && 'font-mono',
          uncertain && 'border-warning bg-warning/5 ring-1 ring-warning/40',
          error && 'border-danger',
        )}
      />
      {issues.filter((i) => i.code !== 'UNCERTAIN_READING').map((i) => <IssueText key={i.code} issue={i} />)}
    </div>
  )
}

export default function PharmacyInvoiceReview() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { user } = useAuth()
  const manager = isInventoryManager(user?.role)
  const [invoice, setInvoice] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [docUrl, setDocUrl] = useState(null)
  const [docType, setDocType] = useState('')
  const [showDoc, setShowDoc] = useState(true)
  const [suppliers, setSuppliers] = useState([])
  const [flashMsg, flash] = useFlash(4000)
  const [busy, setBusy] = useState('')
  const [actionError, setActionError] = useState('')
  const [approveOpen, setApproveOpen] = useState(false)
  const [rejectOpen, setRejectOpen] = useState(false)

  const load = useCallback(() => {
    setLoadError('')
    getInvoice(id)
      .then(setInvoice)
      .catch((err) => setLoadError(err?.message || 'Could not load this invoice.'))
  }, [id])

  useEffect(() => {
    load()
    getSuppliers().then((r) => setSuppliers(r || [])).catch(() => setSuppliers([]))
  }, [load])

  // The stored file, fetched with the session (a plain link would carry no token).
  useEffect(() => {
    if (!invoice?.document) return undefined
    let url = null
    getInvoiceDocument(invoice.id)
      .then((blob) => {
        url = URL.createObjectURL(blob)
        setDocUrl(url)
        setDocType(blob.type || invoice.document.mimeType)
      })
      .catch(() => setDocUrl(null))
    return () => url && URL.revokeObjectURL(url)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoice?.id, invoice?.document?.sizeBytes])

  if (loadError) {
    return (
      <ErrorState title="Could not load this invoice" description={loadError} onRetry={load} className="max-w-3xl" />
    )
  }
  if (!invoice) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Loading invoice…
      </div>
    )
  }

  const editable = EDITABLE.includes(invoice.status)
  const status = INVOICE_STATUS_META[invoice.status] || { tone: 'neutral', label: invoice.status }
  const headerIssues = invoice.issues || []
  const included = invoice.lines.filter((l) => !l.excluded)
  const units = included.reduce((s, l) => s + (l.quantity || 0) + (l.freeQuantity || 0), 0)
  const errorCount = invoice.blockingIssueCount ?? 0
  const uncertainCount =
    (invoice.headerUncertainFields?.length || 0) + invoice.lines.reduce((n, l) => n + (l.excluded ? 0 : l.uncertainFields.length), 0)

  const run = async (label, fn, success) => {
    setBusy(label)
    setActionError('')
    try {
      const next = await fn()
      if (next?.id) setInvoice(next)
      if (success) flash(success)
      return next
    } catch (err) {
      setActionError(err.message || 'That change could not be saved.')
      throw err
    } finally {
      setBusy('')
    }
  }

  const saveHeader = (field) => (value) => run(`h-${field}`, () => updateInvoiceHeader(invoice.id, { [field]: value }))
  const saveLine = (line, field, convert = (v) => v) => (value) =>
    run(`l-${line.id}-${field}`, () => updateInvoiceLine(invoice.id, line.id, { [field]: value === null ? null : convert(value) }))

  const supplierLinked = !!invoice.supplierId
  const printedSupplier = invoice.supplierName?.trim()

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        breadcrumbs={[{ label: 'Purchase invoices', to: '/pharmacy/invoices' }, { label: invoice.invoiceNumber || 'Invoice' }]}
        title={invoice.invoiceNumber ? `Invoice ${invoice.invoiceNumber}` : 'Invoice review'}
        subtitle={
          editable
            ? 'Check every highlighted value against the invoice. Nothing is added to stock until a pharmacy manager approves.'
            : invoice.status === 'APPROVED'
              ? `Approved ${invoice.approvedAt ? new Date(invoice.approvedAt).toLocaleString() : ''} — stock was received once.`
              : invoice.status === 'REJECTED'
                ? `Rejected: ${invoice.rejectionReason || 'no reason recorded'}`
                : 'This invoice is being read.'
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => navigate('/pharmacy/invoices')}>
              <ArrowLeft className="size-4" /> All invoices
            </Button>
            {editable && invoice.document && invoice.source === 'UPLOAD' && (
              <Button
                variant="outline"
                size="sm"
                disabled={!!busy}
                onClick={() => run('reread', () => reExtractInvoice(invoice.id), 'Invoice read again. Earlier edits to lines were replaced.').catch(() => {})}
              >
                {busy === 'reread' ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />} Read again
              </Button>
            )}
            {editable && manager && (
              <>
                <Button variant="outline" size="sm" onClick={() => setRejectOpen(true)} disabled={!!busy}>
                  <XCircle className="size-4" /> Reject
                </Button>
                <Button size="sm" onClick={() => setApproveOpen(true)} disabled={!!busy || !invoice.readyForApproval} title={invoice.readyForApproval ? undefined : 'Resolve the issues marked in red first'}>
                  <ShieldCheck className="size-4" /> Approve & add stock
                </Button>
              </>
            )}
          </div>
        }
      />

      {flashMsg && <Flash message={flashMsg} />}

      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        {editable && (
          errorCount > 0 ? (
            <StatusBadge tone="critical">{errorCount} issue{errorCount === 1 ? '' : 's'} to resolve</StatusBadge>
          ) : (
            <StatusBadge tone="good">Ready for approval</StatusBadge>
          )
        )}
        {editable && uncertainCount > 0 && <StatusBadge tone="warning">{uncertainCount} uncertain reading{uncertainCount === 1 ? '' : 's'}</StatusBadge>}
        {invoice.extractionModel && <span className="text-xs text-muted-foreground">Read by AI · verify before approving</span>}
      </div>

      {invoice.extractionError && editable && (
        <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-foreground">
          <FileWarning className="mt-0.5 size-4 shrink-0 text-warning" />
          <span>{invoice.extractionError}</span>
        </div>
      )}

      {invoice.duplicateOf && invoice.status !== 'APPROVED' && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-foreground">
          <Copy className="mt-0.5 size-4 shrink-0 text-danger" />
          <span>
            {invoice.duplicateOf.status === 'APPROVED'
              ? 'This invoice was already approved and its stock received. Approving it again would add the same stock twice, so it is blocked. '
              : 'Another upload of this invoice is awaiting review. Approve only one of them. '}
            <Link to={`/pharmacy/invoices/${invoice.duplicateOf.id}`} className="font-semibold underline">Open the other copy</Link>
          </span>
        </div>
      )}

      {!manager && editable && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <ShieldCheck className="size-3.5" /> You can verify and correct this invoice. A pharmacy manager approves it before stock is added.
        </p>
      )}

      {actionError && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs font-medium text-danger">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" /> {actionError}
        </div>
      )}

      <div className={cn('grid grid-cols-1 gap-6', invoice.document && showDoc && 'xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]')}>
        {invoice.document && showDoc && (
          <Card className="flex min-h-[420px] flex-col gap-2 p-3 xl:sticky xl:top-20 xl:max-h-[calc(100vh-7rem)]">
            <div className="flex items-center justify-between px-1">
              <span className="truncate text-xs text-muted-foreground">{invoice.document.filename}</span>
              <Button variant="ghost" size="sm" onClick={() => setShowDoc(false)}><EyeOff className="size-4" /> Hide</Button>
            </div>
            {!docUrl ? (
              <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground"><Loader2 className="mr-2 size-4 animate-spin" /> Loading file…</div>
            ) : docType === 'application/pdf' ? (
              <iframe title="Invoice document" src={docUrl} className="min-h-[60vh] w-full flex-1 rounded-lg border border-border bg-white" />
            ) : (
              <div className="flex-1 overflow-auto rounded-lg border border-border bg-muted/30">
                <img src={docUrl} alt="Uploaded invoice" className="w-full" />
              </div>
            )}
          </Card>
        )}

        <div className="flex min-w-0 flex-col gap-6">
          {invoice.document && !showDoc && (
            <Button variant="outline" size="sm" className="self-start" onClick={() => setShowDoc(true)}><Eye className="size-4" /> Show invoice</Button>
          )}

          {/* Header */}
          <Card className="flex flex-col gap-4 p-5">
            <h3 className="text-sm font-bold uppercase tracking-wider text-muted-foreground">Supplier & invoice</h3>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="inv-supplier" className="text-xs">Registered supplier</Label>
              <select
                id="inv-supplier"
                value={invoice.supplierId || ''}
                disabled={!editable || !!busy}
                onChange={(e) => run('h-supplier', () => updateInvoiceHeader(invoice.id, { supplierId: e.target.value || null })).catch(() => {})}
                className={cn(
                  'h-8 rounded-lg border border-input bg-card px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                  issuesFor(headerIssues, 'supplier').some((i) => i.severity === 'error') && 'border-danger',
                )}
              >
                <option value="">Not linked</option>
                {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              {issuesFor(headerIssues, 'supplier').map((i) => <IssueText key={i.code} issue={i} />)}
              {!supplierLinked && printedSupplier && editable && (
                <p className="text-[11px] text-muted-foreground">
                  Printed as “{printedSupplier}”. Pick the matching supplier, or {manager ? 'register it when approving' : 'ask a manager to register it'}.
                </p>
              )}
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <ReviewField id="inv-sname" label="Supplier name (as printed)" value={invoice.supplierName} uncertain={isUncertain({ uncertainFields: invoice.headerUncertainFields }, 'supplierName')} disabled={!editable} onSave={saveHeader('supplierName')} />
              <ReviewField id="inv-tax" label="Supplier tax ID (GSTIN)" value={invoice.supplierTaxId} mono uncertain={isUncertain({ uncertainFields: invoice.headerUncertainFields }, 'supplierTaxId')} disabled={!editable} onSave={saveHeader('supplierTaxId')} />
              <ReviewField id="inv-no" label="Invoice number *" value={invoice.invoiceNumber} mono uncertain={isUncertain({ uncertainFields: invoice.headerUncertainFields }, 'invoiceNumber')} issues={issuesFor(headerIssues, 'invoiceNumber')} disabled={!editable} onSave={saveHeader('invoiceNumber')} />
              <ReviewField id="inv-date" label="Invoice date" type="date" value={invoice.invoiceDate} uncertain={isUncertain({ uncertainFields: invoice.headerUncertainFields }, 'invoiceDate')} issues={issuesFor(headerIssues, 'invoiceDate')} disabled={!editable} onSave={saveHeader('invoiceDate')} />
              <ReviewField id="inv-tax-total" label="Tax total" type="number" step="0.01" value={invoice.taxTotal} uncertain={isUncertain({ uncertainFields: invoice.headerUncertainFields }, 'taxTotal')} disabled={!editable} onSave={(v) => saveHeader('taxTotal')(v === null ? null : Number(v))} />
              <ReviewField id="inv-total" label={`Grand total${invoice.currency ? ` (${invoice.currency})` : ''}`} type="number" step="0.01" value={invoice.grandTotal} uncertain={isUncertain({ uncertainFields: invoice.headerUncertainFields }, 'grandTotal')} disabled={!editable} onSave={(v) => saveHeader('grandTotal')(v === null ? null : Number(v))} />
            </div>
            {issuesFor(headerIssues, 'lines').map((i) => <IssueText key={i.code} issue={i} />)}
          </Card>

          {invoice.status === 'APPROVED' && manager && <PaymentCard invoice={invoice} onSaved={(next, msg) => { setInvoice(next); flash(msg) }} />}
        </div>
      </div>

      {/* Lines */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-bold uppercase tracking-wider text-muted-foreground">
            Lines · {included.length} to receive · {units.toLocaleString()} units
          </h3>
          {editable && (
            <Button variant="outline" size="sm" disabled={!!busy} onClick={() => run('add', () => addInvoiceLine(invoice.id, {})).catch(() => {})}>
              <Plus className="size-4" /> Add line
            </Button>
          )}
        </div>
        {invoice.lines.length === 0 && (
          <Card className="p-6 text-sm text-muted-foreground">No lines yet. Add each medicine from the invoice.</Card>
        )}
        {invoice.lines.map((line) => (
          <LineCard
            key={line.id}
            line={line}
            editable={editable}
            busy={busy}
            saveLine={saveLine}
            onPick={(medicineId) => run(`l-${line.id}-medicine`, () => updateInvoiceLine(invoice.id, line.id, { medicineId })).catch(() => {})}
            onToggleExclude={() => run(`l-${line.id}-excluded`, () => updateInvoiceLine(invoice.id, line.id, { excluded: !line.excluded })).catch(() => {})}
            onDelete={() => run(`l-${line.id}-delete`, () => deleteInvoiceLine(invoice.id, line.id), 'Line removed.').catch(() => {})}
          />
        ))}
      </section>

      <ApproveDialog
        open={approveOpen}
        onOpenChange={setApproveOpen}
        invoice={invoice}
        units={units}
        lines={included.length}
        onApprove={async (registerSupplier) => {
          await run('approve', () => approveInvoice(invoice.id, { registerSupplier }), `Approved. ${units.toLocaleString()} units added to stock.`)
          window.dispatchEvent(new CustomEvent('pharmacy-inventory-updated'))
          setApproveOpen(false)
        }}
      />
      <RejectDialog
        open={rejectOpen}
        onOpenChange={setRejectOpen}
        onReject={async (reason) => {
          await run('reject', () => rejectInvoice(invoice.id, reason), 'Invoice rejected. No stock was added.')
          setRejectOpen(false)
        }}
      />
    </div>
  )
}

function LineCard({ line, editable, busy, saveLine, onPick, onToggleExclude, onDelete }) {
  const match = MATCH_STATUS_META[line.matchStatus] || { tone: 'neutral', label: line.matchStatus }
  const issues = line.issues || []
  const medicineIssues = issuesFor(issues, 'medicineId')
  const resolved = !!line.medicineId && (line.matchStatus === 'MATCHED' || line.matchStatus === 'CONFIRMED')
  const [picking, setPicking] = useState(false)
  const lineErrors = issues.filter((i) => i.severity === 'error').length
  const num = (v) => Number(v)
  const field = (name, label, opts = {}) => (
    <ReviewField
      id={`l-${line.id}-${name}`}
      label={label}
      value={line[name]}
      uncertain={isUncertain(line, name)}
      issues={issuesFor(issues, name)}
      disabled={!editable || line.excluded}
      onSave={saveLine(line, name, opts.convert)}
      {...opts}
    />
  )

  return (
    <Card className={cn('flex flex-col gap-4 p-4', line.excluded && 'opacity-60', !line.excluded && lineErrors > 0 && 'border-danger/40')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-muted-foreground">Line {line.lineNo}</span>
            {line.excluded ? <StatusBadge tone="neutral" size="sm">Excluded — not received</StatusBadge> : <StatusBadge tone={match.tone} size="sm">{match.label}</StatusBadge>}
            {line.batchId && <StatusBadge tone="good" size="sm">Received</StatusBadge>}
          </span>
          {line.medicine ? (
            <span className="text-sm">
              <span className="font-semibold text-foreground">{line.medicine.canonicalName}</span>
              {line.medicine.strength && <span className="text-muted-foreground"> · {line.medicine.strength}</span>}
              {line.medicine.dosageForm && <span className="text-muted-foreground"> · {line.medicine.dosageForm}</span>}
            </span>
          ) : (
            <span className="text-sm text-muted-foreground">Printed: “{[line.medicineName, line.strength].filter(Boolean).join(' ') || line.rawText || 'unreadable'}”</span>
          )}
          {line.rawText && <span className="max-w-3xl truncate font-mono text-[11px] text-muted-foreground" title={line.rawText}>{line.rawText}</span>}
        </div>
        {editable && (
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="sm" onClick={onToggleExclude} disabled={!!busy}>
              {line.excluded ? 'Include' : 'Exclude'}
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label={`Delete line ${line.lineNo}`} onClick={onDelete} disabled={!!busy}>
              <Trash2 className="size-4" />
            </Button>
          </div>
        )}
      </div>

      {!line.excluded && (
        <>
          {/* Catalogue match */}
          <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3">
            {medicineIssues.filter((i) => i.code !== 'UNCERTAIN_READING').map((i) => <IssueText key={i.code} issue={i} />)}
            {editable && !resolved && line.candidates?.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">Which catalogue medicine is this?</span>
                <div className="flex flex-wrap gap-2">
                  {line.candidates.map((c) => (
                    <Button key={c.id} variant="outline" size="sm" onClick={() => onPick(c.id)} disabled={!!busy}>
                      {c.brandName || c.canonicalName || c.name}{c.strength ? ` · ${c.strength}` : ''}{c.dosageForm ? ` · ${c.dosageForm}` : ''}
                    </Button>
                  ))}
                </div>
              </div>
            )}
            {editable && line.matchStatus === 'MATCHED' && line.medicineId && (
              <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <CheckCircle2 className="size-3 text-success" /> Matched automatically from the printed name — check it is the same strength and form.
              </p>
            )}
            {editable && (picking || !resolved) && (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">{line.candidates?.length ? 'Or search the catalogue' : 'Find it in the catalogue'}</span>
                <MedicinePicker
                  value={null}
                  onChange={(m) => {
                    if (m) {
                      onPick(m.id)
                      setPicking(false)
                    }
                  }}
                  placeholder={line.medicineName ? `Search for “${line.medicineName}”…` : 'Search the medicine catalogue…'}
                />
                <p className="text-[11px] text-muted-foreground">Not in the catalogue? Exclude the line — medicines are never created from an invoice.</p>
              </div>
            )}
            {editable && resolved && !picking && (
              <Button variant="link" size="sm" className="h-auto self-start p-0 text-xs" onClick={() => setPicking(true)}>Change medicine</Button>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {field('batchNumber', 'Batch number *', { mono: true })}
            {field('expiryDate', 'Expiry *', { type: 'date' })}
            {field('manufacturingDate', 'Mfg date', { type: 'date' })}
            {field('quantity', 'Quantity *', { type: 'number', step: '1', convert: num })}
            {field('freeQuantity', 'Free', { type: 'number', step: '1', convert: num })}
            {field('sellingPrice', 'MRP / unit', { type: 'number', step: '0.01', convert: num })}
            {field('purchasePrice', 'Cost / unit', { type: 'number', step: '0.0001', convert: num })}
            {field('taxRate', 'Tax %', { type: 'number', step: '0.001', convert: num })}
            {field('lineTotal', 'Line total', { type: 'number', step: '0.01', convert: num })}
            {field('medicineName', 'Name as printed', { className: 'col-span-2' })}
            {field('manufacturer', 'Manufacturer')}
          </div>
        </>
      )}
    </Card>
  )
}

function ApproveDialog({ open, onOpenChange, invoice, units, lines, onApprove }) {
  const [register, setRegister] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (open) {
      setRegister(!invoice.supplierId && !!invoice.supplierName)
      setError('')
    }
  }, [open, invoice.supplierId, invoice.supplierName])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>Approve and add stock?</DialogTitle>
          <DialogDescription>
            {lines} line{lines === 1 ? '' : 's'} — {units.toLocaleString()} units — will be received into their batches in one step. This cannot be
            approved twice; later corrections are made as stock adjustments.
          </DialogDescription>
        </DialogHeader>
        {!invoice.supplierId && invoice.supplierName && (
          <label className="flex items-start gap-2 rounded-lg border border-border bg-muted/30 p-3 text-sm">
            <input type="checkbox" checked={register} onChange={(e) => setRegister(e.target.checked)} className="mt-0.5 size-4" />
            <span>
              Register <span className="font-semibold">“{invoice.supplierName}”</span> as a supplier. If a supplier with this name or tax ID
              already exists, it is linked instead.
            </span>
          </label>
        )}
        {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button
            disabled={saving}
            onClick={async () => {
              setSaving(true)
              setError('')
              try {
                await onApprove(register)
              } catch (err) {
                setError(err.message || 'The invoice could not be approved.')
              } finally {
                setSaving(false)
              }
            }}
          >
            {saving && <Loader2 className="size-4 animate-spin" />} Approve & add stock
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function RejectDialog({ open, onOpenChange, onReject }) {
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (open) setReason('')
  }, [open])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>Reject invoice</DialogTitle>
          <DialogDescription>No stock is added. The upload is kept with your reason; the same file can be uploaded again later.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="rj-reason">Reason *</Label>
          <Input id="rj-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Wrong pharmacy on the invoice" autoFocus />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button
            variant="destructive"
            disabled={saving || !reason.trim()}
            onClick={async () => {
              setSaving(true)
              try {
                await onReject(reason.trim())
              } catch {
                /* shown by the page */
              } finally {
                setSaving(false)
              }
            }}
          >
            {saving && <Loader2 className="size-4 animate-spin" />} Reject
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function PaymentCard({ invoice, onSaved }) {
  const [amount, setAmount] = useState(invoice.amountPaid ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const outstanding = invoice.grandTotal ? Math.max(0, Number(invoice.grandTotal) - Number(invoice.amountPaid || 0)) : null
  return (
    <Card className="flex flex-col gap-3 p-5">
      <h3 className="text-sm font-bold uppercase tracking-wider text-muted-foreground">Payment</h3>
      <div className="grid grid-cols-3 gap-3 text-sm">
        <span className="flex flex-col"><span className="text-xs text-muted-foreground">Total</span>{formatMoney(invoice.grandTotal, invoice.currency)}</span>
        <span className="flex flex-col"><span className="text-xs text-muted-foreground">Paid</span>{formatMoney(invoice.amountPaid, invoice.currency)}</span>
        <span className="flex flex-col"><span className="text-xs text-muted-foreground">Outstanding</span>{outstanding === null ? '—' : formatMoney(outstanding, invoice.currency)}</span>
      </div>
      <form
        className="flex items-end gap-2"
        onSubmit={async (e) => {
          e.preventDefault()
          setSaving(true)
          setError('')
          try {
            const next = await recordInvoicePayment(invoice.id, amount)
            onSaved(next, 'Payment recorded.')
          } catch (err) {
            setError(err.message)
          } finally {
            setSaving(false)
          }
        }}
      >
        <div className="flex flex-1 flex-col gap-1.5">
          <Label htmlFor="pay-amount" className="text-xs">Total amount paid to date</Label>
          <Input id="pay-amount" type="number" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className="h-8" />
        </div>
        <Button type="submit" size="sm" disabled={saving}>{saving && <Loader2 className="size-4 animate-spin" />} Save</Button>
      </form>
      {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
      <p className="text-[11px] text-muted-foreground">Invoice dated {formatDate(invoice.invoiceDate)}.</p>
    </Card>
  )
}
