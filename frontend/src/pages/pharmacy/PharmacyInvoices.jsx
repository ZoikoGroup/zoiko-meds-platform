import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertCircle, FilePlus2, FileText, Loader2, Sparkles, UploadCloud } from 'lucide-react'
import { PageHeader } from '@/components/shared/page-header'
import { DataTable } from '@/components/shared/data-table'
import { StatusBadge } from '@/components/shared/status'
import { ErrorState } from '@/components/shared/states'
import { PharmacyOnboardingState } from '@/components/shared/pharmacy-onboarding-state'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import {
  INVOICE_STATUS_META, createManualInvoice, formatDate, formatMoney, getInvoiceStatus, listInvoices, uploadInvoice,
} from '@/services/inventory-api'
import { cn } from '@/lib/utils'

const ACCEPT = '.pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp'
const STATUS_FILTERS = [
  ['', 'All invoices'],
  ['PENDING_REVIEW', 'Awaiting review'],
  ['EXTRACTION_FAILED', 'Needs manual entry'],
  ['APPROVED', 'Approved'],
  ['REJECTED', 'Rejected'],
]

export default function PharmacyInvoices() {
  const navigate = useNavigate()
  const [rows, setRows] = useState(null)
  const [status, setStatus] = useState('')
  const [service, setService] = useState(null)
  const [notLinked, setNotLinked] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState(null)
  const [dragging, setDragging] = useState(false)
  const fileRef = useRef(null)

  const load = useCallback(() => {
    setLoadError('')
    listInvoices({ status })
      .then((r) => {
        setRows(r || [])
        setNotLinked(false)
      })
      .catch((err) => {
        if (err?.notLinked) return setNotLinked(true)
        setLoadError(err?.message || 'Could not load invoices.')
      })
  }, [status])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    getInvoiceStatus().then(setService).catch(() => setService(null))
  }, [])

  const upload = async (file) => {
    if (!file) return
    setUploadError(null)
    if (service && file.size > service.maxBytes) {
      setUploadError({ message: 'That file is larger than 10 MB. Upload a smaller scan or split the PDF.' })
      return
    }
    setUploading(true)
    try {
      const invoice = await uploadInvoice(file)
      navigate(`/pharmacy/invoices/${invoice.id}`)
    } catch (err) {
      setUploadError({ message: err.message || 'The invoice could not be uploaded.', invoiceId: err.body?.invoiceId })
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const manual = async () => {
    try {
      const invoice = await createManualInvoice({})
      navigate(`/pharmacy/invoices/${invoice.id}`)
    } catch (err) {
      setUploadError({ message: err.message || 'Could not start a manual invoice.' })
    }
  }

  if (notLinked) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader title="Purchase invoices" subtitle="Supplier invoices, verified before they become stock." />
        <PharmacyOnboardingState className="max-w-4xl" />
      </div>
    )
  }
  if (loadError) return <ErrorState title="Could not load invoices" description={loadError} onRetry={load} className="max-w-3xl" />

  const columns = [
    {
      key: 'invoice', header: 'Invoice', sortable: true, accessor: (r) => r.invoiceNumber || '',
      cell: (r) => (
        <span className="flex flex-col">
          <span className="font-semibold text-foreground">{r.invoiceNumber || 'No number yet'}</span>
          <span className="text-xs text-muted-foreground">{r.source === 'MANUAL' ? 'Keyed manually' : 'Uploaded'} · {r.lineCount} line{r.lineCount === 1 ? '' : 's'}</span>
        </span>
      ),
    },
    { key: 'supplier', header: 'Supplier', sortable: true, accessor: (r) => r.supplierName || '', cell: (r) => <span className="text-sm">{r.supplierName || '—'}</span> },
    { key: 'date', header: 'Invoice date', sortable: true, sortValue: (r) => r.invoiceDate || '', cell: (r) => <span className="text-sm tabular">{formatDate(r.invoiceDate)}</span> },
    { key: 'total', header: 'Total', align: 'right', cell: (r) => <span className="tabular text-sm">{formatMoney(r.grandTotal, r.currency)}</span> },
    {
      key: 'status', header: 'Status',
      cell: (r) => {
        const m = INVOICE_STATUS_META[r.status] || { tone: 'neutral', label: r.status }
        return (
          <span className="flex flex-wrap items-center gap-1.5">
            <StatusBadge tone={m.tone} size="sm">{m.label}</StatusBadge>
            {r.possibleDuplicate && r.status !== 'APPROVED' && <StatusBadge tone="critical" size="sm">Possible duplicate</StatusBadge>}
          </span>
        )
      },
    },
    { key: 'created', header: 'Received', align: 'right', sortable: true, sortValue: (r) => r.createdAt, cell: (r) => <span className="text-xs text-muted-foreground">{new Date(r.createdAt).toLocaleDateString()}</span> },
  ]

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Purchase invoices"
        subtitle="Upload a supplier invoice: AI reads it, you verify every line, and a manager approves before any stock is added."
        actions={
          <Button variant="outline" size="sm" onClick={manual}>
            <FilePlus2 className="size-4" /> Enter manually
          </Button>
        }
      />

      <Card
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          upload(e.dataTransfer.files?.[0])
        }}
        className={cn('flex flex-col items-center gap-3 border-2 border-dashed p-8 text-center transition-colors', dragging ? 'border-primary bg-primary/5' : 'border-border')}
      >
        <span className="flex size-12 items-center justify-center rounded-xl bg-primary/10 text-primary">
          {uploading ? <Loader2 className="size-6 animate-spin" /> : <UploadCloud className="size-6" />}
        </span>
        <div className="flex flex-col gap-1">
          <p className="text-sm font-semibold text-foreground">{uploading ? 'Reading the invoice…' : 'Drop an invoice here, or choose a file'}</p>
          <p className="text-xs text-muted-foreground">PDF, JPG, PNG or WebP · up to 10 MB</p>
        </div>
        <input ref={fileRef} type="file" accept={ACCEPT} className="sr-only" id="invoice-file" onChange={(e) => upload(e.target.files?.[0])} disabled={uploading} />
        <Button asChild size="sm" disabled={uploading}>
          <label htmlFor="invoice-file" className="cursor-pointer">
            <FileText className="size-4" /> Choose invoice
          </label>
        </Button>
        {service && (
          <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Sparkles className="size-3.5" aria-hidden />
            {service.aiConfigured
              ? 'AI reads the supplier, invoice number, batches, expiry dates, quantities and prices. Uncertain readings are highlighted for you to check.'
              : 'AI reading is not configured on this deployment — uploads are kept and you enter the lines from the invoice.'}
          </p>
        )}
        {uploadError && (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-left text-xs font-medium text-danger">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {uploadError.message}
              {uploadError.invoiceId && (
                <>
                  {' '}
                  <button type="button" className="underline" onClick={() => navigate(`/pharmacy/invoices/${uploadError.invoiceId}`)}>Open it</button>
                </>
              )}
            </span>
          </div>
        )}
      </Card>

      {!rows ? (
        <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Loading invoices…
        </div>
      ) : (
        <DataTable
          columns={columns}
          data={rows}
          getRowId={(r) => r.id}
          searchPlaceholder="Search invoice number or supplier…"
          searchAccessor={(r) => `${r.invoiceNumber || ''} ${r.supplierName || ''}`}
          pageSize={10}
          emptyTitle="No invoices yet"
          emptyDescription="Upload your first supplier invoice above."
          toolbar={
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              aria-label="Filter by status"
              className="rounded-lg border border-border bg-card px-3 py-2 text-sm font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {STATUS_FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          }
          rowActions={(r) => (
            <Button variant="outline" size="sm" onClick={() => navigate(`/pharmacy/invoices/${r.id}`)}>
              {r.status === 'PENDING_REVIEW' || r.status === 'EXTRACTION_FAILED' ? 'Review' : 'View'}
            </Button>
          )}
        />
      )}
    </div>
  )
}
