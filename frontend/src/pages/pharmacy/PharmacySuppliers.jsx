import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertCircle, Loader2, Pencil, Plus, Truck } from 'lucide-react'
import { useAuth } from '@/providers/auth-provider'
import { PageHeader } from '@/components/shared/page-header'
import { DataTable } from '@/components/shared/data-table'
import { StatusBadge } from '@/components/shared/status'
import { ErrorState } from '@/components/shared/states'
import { Flash, useFlash } from '@/components/shared/flash'
import { PharmacyOnboardingState } from '@/components/shared/pharmacy-onboarding-state'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  INVOICE_STATUS_META, createSupplier, formatDate, formatMoney, getSupplier, getSuppliers, isInventoryManager, updateSupplier,
} from '@/services/inventory-api'

const FIELDS = [
  ['name', 'Supplier name *', 'ABC Pharma Distributors'],
  ['contactName', 'Contact person', ''],
  ['phone', 'Phone', ''],
  ['email', 'Email', ''],
  ['taxId', 'Tax ID (GSTIN / VAT)', ''],
  ['licenseNumber', 'Drug licence number', ''],
  ['addressLine', 'Address', ''],
  ['city', 'City', ''],
  ['country', 'Country', ''],
  ['notes', 'Notes', ''],
]

export default function PharmacySuppliers() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const manager = isInventoryManager(user?.role)
  const [rows, setRows] = useState(null)
  const [showInactive, setShowInactive] = useState(false)
  const [notLinked, setNotLinked] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [editing, setEditing] = useState(null) // supplier | {} for new
  const [viewing, setViewing] = useState(null)
  const [flashMsg, flash] = useFlash()

  const load = useCallback(() => {
    setLoadError('')
    getSuppliers({ includeInactive: showInactive ? 'true' : undefined })
      .then((r) => {
        setRows(r || [])
        setNotLinked(false)
      })
      .catch((err) => {
        if (err?.notLinked) return setNotLinked(true)
        setLoadError(err?.message || 'Could not load suppliers.')
      })
  }, [showInactive])

  useEffect(() => {
    load()
  }, [load])

  if (notLinked) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader title="Suppliers" subtitle="The distributors you buy from." />
        <PharmacyOnboardingState className="max-w-4xl" />
      </div>
    )
  }
  if (loadError) return <ErrorState title="Could not load suppliers" description={loadError} onRetry={load} className="max-w-3xl" />
  if (!rows) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Loading suppliers…
      </div>
    )
  }

  const columns = [
    {
      key: 'name', header: 'Supplier', sortable: true, accessor: (r) => r.name,
      cell: (r) => (
        <span className="flex flex-col">
          <span className="font-semibold text-foreground">{r.name}</span>
          <span className="text-xs text-muted-foreground">{[r.contactName, r.phone, r.city].filter(Boolean).join(' · ') || '—'}</span>
        </span>
      ),
    },
    { key: 'taxId', header: 'Tax ID', cell: (r) => <span className="font-mono text-xs">{r.taxId || '—'}</span> },
    { key: 'invoices', header: 'Invoices', align: 'right', sortable: true, sortValue: (r) => r.invoiceCount, cell: (r) => <span className="tabular text-sm">{r.invoiceCount}</span> },
    { key: 'batches', header: 'Batches', align: 'right', cell: (r) => <span className="tabular text-sm">{r.batchCount}</span> },
    ...(manager
      ? [
          { key: 'purchased', header: 'Purchased', align: 'right', sortable: true, sortValue: (r) => Number(r.totalPurchased), cell: (r) => <span className="tabular text-sm">{formatMoney(r.totalPurchased)}</span> },
          {
            key: 'outstanding', header: 'Outstanding', align: 'right', sortable: true, sortValue: (r) => Number(r.outstanding),
            cell: (r) => <span className={`tabular text-sm ${Number(r.outstanding) > 0 ? 'font-semibold text-warning' : ''}`}>{formatMoney(r.outstanding)}</span>,
          },
        ]
      : []),
    { key: 'last', header: 'Last purchase', align: 'right', cell: (r) => <span className="text-xs text-muted-foreground">{r.lastPurchaseAt ? formatDate(r.lastPurchaseAt) : '—'}</span> },
    { key: 'active', header: 'Status', cell: (r) => <StatusBadge tone={r.isActive ? 'good' : 'neutral'} size="sm">{r.isActive ? 'Active' : 'Inactive'}</StatusBadge> },
  ]

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Suppliers"
        subtitle="The distributors you buy from — with their invoices, what is still owed, and the medicines they supply."
        actions={
          manager && (
            <Button size="sm" onClick={() => setEditing({})}>
              <Plus className="size-4" /> Add supplier
            </Button>
          )
        }
      />
      {flashMsg && <Flash message={flashMsg} />}
      <DataTable
        columns={columns}
        data={rows}
        getRowId={(r) => r.id}
        searchPlaceholder="Search supplier, contact, tax ID…"
        searchAccessor={(r) => `${r.name} ${r.contactName || ''} ${r.taxId || ''} ${r.city || ''}`}
        pageSize={10}
        emptyTitle="No suppliers yet"
        emptyDescription={manager ? 'Add a supplier, or register one when approving its first invoice.' : 'A pharmacy manager adds suppliers.'}
        toolbar={
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} className="size-4" />
            Show inactive
          </label>
        }
        rowActions={(r) =>
          manager ? (
            <div className="flex items-center gap-1">
              <Button variant="outline" size="sm" onClick={() => setViewing(r.id)}>Details</Button>
              <Button variant="ghost" size="icon-sm" aria-label={`Edit ${r.name}`} onClick={() => setEditing(r)}>
                <Pencil className="size-4" />
              </Button>
            </div>
          ) : null
        }
      />
      <SupplierForm
        supplier={editing}
        onClose={() => setEditing(null)}
        onSaved={(msg) => {
          setEditing(null)
          flash(msg)
          load()
        }}
      />
      <SupplierDetail id={viewing} onClose={() => setViewing(null)} onOpenInvoice={(id) => navigate(`/pharmacy/invoices/${id}`)} />
    </div>
  )
}

function SupplierForm({ supplier, onClose, onSaved }) {
  const isNew = supplier && !supplier.id
  const [form, setForm] = useState({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!supplier) return
    setForm(Object.fromEntries(FIELDS.map(([k]) => [k, supplier[k] ?? ''])))
    setError('')
  }, [supplier])

  const submit = async (e) => {
    e.preventDefault()
    if (!form.name?.trim()) return setError('Supplier name is required.')
    setSaving(true)
    setError('')
    try {
      // New: send only what was filled in. Edit: a cleared field is sent as null, which clears it.
      const body = Object.fromEntries(
        FIELDS.map(([k]) => [k, form[k]?.trim() || (isNew ? undefined : null)]).filter(([, v]) => v !== undefined),
      )
      if (isNew) await createSupplier(body)
      else await updateSupplier(supplier.id, body)
      onSaved(isNew ? `Added ${form.name.trim()}` : `Saved ${form.name.trim()}`)
    } catch (err) {
      setError(err.message || 'The supplier could not be saved.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={!!supplier} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>{isNew ? 'Add supplier' : 'Edit supplier'}</DialogTitle>
          <DialogDescription>Supplier names are matched ignoring punctuation and “Pvt Ltd”-style suffixes, so the same distributor is not registered twice.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {FIELDS.map(([key, label, placeholder]) => (
              <div key={key} className={`flex flex-col gap-1.5 ${key === 'name' || key === 'addressLine' || key === 'notes' ? 'sm:col-span-2' : ''}`}>
                <Label htmlFor={`sup-${key}`}>{label}</Label>
                <Input id={`sup-${key}`} value={form[key] ?? ''} placeholder={placeholder} onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))} />
              </div>
            ))}
          </div>
          {!isNew && supplier && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={supplier.isActive !== false}
                onChange={async (e) => {
                  try {
                    await updateSupplier(supplier.id, { isActive: e.target.checked })
                    onSaved(e.target.checked ? 'Supplier reactivated.' : 'Supplier marked inactive.')
                  } catch (err) {
                    setError(err.message)
                  }
                }}
                className="size-4"
              />
              Active supplier
            </label>
          )}
          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs font-medium text-danger">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" /> {error}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
            <Button type="submit" disabled={saving}>{saving && <Loader2 className="size-4 animate-spin" />} Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function SupplierDetail({ id, onClose, onOpenInvoice }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!id) return
    setData(null)
    setError('')
    getSupplier(id).then(setData).catch((err) => setError(err.message || 'Could not load this supplier.'))
  }, [id])

  return (
    <Dialog open={!!id} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-[760px]">
        {!data ? (
          <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
            {error || (<><Loader2 className="size-4 animate-spin" /> Loading…</>)}
          </div>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2"><Truck className="size-5 text-primary" /> {data.name}</DialogTitle>
              <DialogDescription>
                {[data.contactName, data.phone, data.email, data.taxId && `Tax ID ${data.taxId}`].filter(Boolean).join(' · ') || 'No contact details recorded.'}
              </DialogDescription>
            </DialogHeader>
            <div className="grid grid-cols-3 gap-3 text-sm">
              <span className="flex flex-col rounded-lg border border-border p-3"><span className="text-xs text-muted-foreground">Purchased (approved)</span><span className="text-lg font-semibold">{formatMoney(data.totalPurchased)}</span></span>
              <span className="flex flex-col rounded-lg border border-border p-3"><span className="text-xs text-muted-foreground">Outstanding</span><span className="text-lg font-semibold">{formatMoney(data.outstanding)}</span></span>
              <span className="flex flex-col rounded-lg border border-border p-3"><span className="text-xs text-muted-foreground">Last purchase</span><span className="text-lg font-semibold">{data.lastPurchaseAt ? formatDate(data.lastPurchaseAt) : '—'}</span></span>
            </div>
            <div className="grid max-h-[50vh] grid-cols-1 gap-4 overflow-auto md:grid-cols-2">
              <section className="flex flex-col gap-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Invoices</h4>
                {data.invoices.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No invoices yet.</p>
                ) : (
                  <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
                    {data.invoices.map((i) => {
                      const m = INVOICE_STATUS_META[i.status] || { tone: 'neutral', label: i.status }
                      return (
                        <li key={i.id}>
                          <button type="button" onClick={() => onOpenInvoice(i.id)} className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-accent">
                            <span className="flex min-w-0 flex-col">
                              <span className="font-semibold">{i.invoiceNumber || 'No number'}</span>
                              <span className="text-xs text-muted-foreground">
                                {formatDate(i.invoiceDate)} · {formatMoney(i.grandTotal)}{i.outstanding && Number(i.outstanding) > 0 ? ` · ${formatMoney(i.outstanding)} due` : ''}
                              </span>
                            </span>
                            <StatusBadge tone={m.tone} size="sm">{m.label}</StatusBadge>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </section>
              <section className="flex flex-col gap-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Medicines supplied</h4>
                {data.medicines.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No batches received from this supplier yet.</p>
                ) : (
                  <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
                    {data.medicines.map((m) => (
                      <li key={m.medicineId || m.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
                        <span>{m.name}{m.strength ? ` · ${m.strength}` : ''}</span>
                        {m.batches !== undefined && <span className="text-xs text-muted-foreground">{m.batches} batch{m.batches === 1 ? '' : 'es'}</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
            <DialogFooter><Button variant="outline" onClick={onClose}>Close</Button></DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
