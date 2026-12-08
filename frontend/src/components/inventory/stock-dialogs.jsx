import { useEffect, useRef, useState } from 'react'
import { AlertCircle, Loader2, ScanLine, Plus, Trash2 } from 'lucide-react'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { StatusBadge } from '@/components/shared/status'
import { MedicinePicker } from '@/components/inventory/medicine-picker'
import {
  BATCH_STATUS_META, createDeduction, describeStockError, formatDate, getSuppliers, lookupCode,
  newIdempotencyKey, receiveStock, reverseDeduction,
} from '@/services/inventory-api'

const selectClass =
  'h-9 w-full rounded-lg border border-input bg-card px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40'

function FormError({ message }) {
  if (!message) return null
  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs font-medium text-danger">
      <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
      {message}
    </div>
  )
}

function Field({ id, label, hint, children }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Add stock (managers): one batch received outside an invoice
// ---------------------------------------------------------------------------

const EMPTY_RECEIPT = {
  medicine: null, batchNumber: '', expiryDate: '', manufacturingDate: '', manufacturer: '',
  quantity: '', purchasePrice: '', sellingPrice: '', supplierId: '', reason: '',
}

export function AddStockDialog({ open, onOpenChange, onSaved, initialMedicine = null }) {
  const [form, setForm] = useState(EMPTY_RECEIPT)
  const [suppliers, setSuppliers] = useState([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setForm({ ...EMPTY_RECEIPT, medicine: initialMedicine })
    setError('')
    getSuppliers().then((rows) => setSuppliers(rows || [])).catch(() => setSuppliers([]))
  }, [open, initialMedicine])

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))

  const submit = async (e) => {
    e.preventDefault()
    const qty = Number(form.quantity)
    if (!form.medicine) return setError('Choose the medicine from the catalogue.')
    if (!form.batchNumber.trim()) return setError('Enter the batch number printed on the pack.')
    if (!form.expiryDate) return setError('Enter the expiry date printed on the pack.')
    if (!Number.isInteger(qty) || qty <= 0) return setError('Quantity must be a whole number above zero.')
    if ([form.purchasePrice, form.sellingPrice].some((v) => v !== '' && !(Number(v) >= 0))) {
      return setError('Prices must be numbers of zero or more.')
    }
    setError('')
    setSaving(true)
    try {
      await receiveStock({
        medicineId: form.medicine.id,
        batchNumber: form.batchNumber.trim(),
        expiryDate: form.expiryDate,
        ...(form.manufacturingDate ? { manufacturingDate: form.manufacturingDate } : {}),
        ...(form.manufacturer.trim() ? { manufacturer: form.manufacturer.trim() } : {}),
        quantity: qty,
        ...(form.purchasePrice !== '' ? { purchasePrice: Number(form.purchasePrice) } : {}),
        ...(form.sellingPrice !== '' ? { sellingPrice: Number(form.sellingPrice) } : {}),
        ...(form.supplierId ? { supplierId: form.supplierId } : {}),
        ...(form.reason.trim() ? { reason: form.reason.trim() } : {}),
      })
      onSaved?.(`Received ${qty} × ${form.medicine.name} (batch ${form.batchNumber.trim().toUpperCase()})`)
      onOpenChange(false)
    } catch (err) {
      setError(err.message || 'The stock could not be added.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>Add stock</DialogTitle>
          <DialogDescription>
            Receive one batch into stock. For a supplier delivery, upload the invoice instead so it is verified and kept with its
            purchase record.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="flex flex-col gap-4">
          <Field id="as-medicine" label="Medicine *">
            <MedicinePicker id="as-medicine" value={form.medicine} onChange={(m) => setForm((f) => ({ ...f, medicine: m }))} autoFocus={!initialMedicine} />
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field id="as-batch" label="Batch number *">
              <Input id="as-batch" value={form.batchNumber} onChange={set('batchNumber')} placeholder="e.g. DL2407" autoComplete="off" />
            </Field>
            <Field id="as-qty" label="Quantity (units) *">
              <Input id="as-qty" type="number" min="1" step="1" inputMode="numeric" value={form.quantity} onChange={set('quantity')} />
            </Field>
            <Field id="as-exp" label="Expiry date *" hint="The last day it may be sold.">
              <Input id="as-exp" type="date" value={form.expiryDate} onChange={set('expiryDate')} />
            </Field>
            <Field id="as-mfg" label="Manufacturing date">
              <Input id="as-mfg" type="date" value={form.manufacturingDate} onChange={set('manufacturingDate')} />
            </Field>
            <Field id="as-cost" label="Purchase price / unit">
              <Input id="as-cost" type="number" min="0" step="0.0001" inputMode="decimal" value={form.purchasePrice} onChange={set('purchasePrice')} />
            </Field>
            <Field id="as-mrp" label="Selling price / unit">
              <Input id="as-mrp" type="number" min="0" step="0.01" inputMode="decimal" value={form.sellingPrice} onChange={set('sellingPrice')} />
            </Field>
            <Field id="as-mfr" label="Manufacturer">
              <Input id="as-mfr" value={form.manufacturer} onChange={set('manufacturer')} />
            </Field>
            <Field id="as-sup" label="Supplier">
              <select id="as-sup" value={form.supplierId} onChange={set('supplierId')} className={selectClass}>
                <option value="">Not recorded</option>
                {suppliers.filter((s) => s.isActive !== false).map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </Field>
          </div>
          <Field id="as-reason" label="Reason" hint="Recorded on the stock movement, e.g. “Opening stock”.">
            <Input id="as-reason" value={form.reason} onChange={set('reason')} placeholder="Opening stock" />
          </Field>
          <FormError message={error} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              Add stock
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Scan barcode / batch number
// ---------------------------------------------------------------------------

/**
 * Hardware scanners type the code and press Enter, so this is a focused text
 * field: scan, or type a batch number or a GTIN/EAN/UPC/NDC code.
 */
export function ScanDialog({ open, onOpenChange, onReceive, onSell, canReceive }) {
  const [code, setCode] = useState('')
  const [result, setResult] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const inputRef = useRef(null)

  useEffect(() => {
    if (open) {
      setCode('')
      setResult(null)
      setError('')
      setTimeout(() => inputRef.current?.focus(), 50)
    }
  }, [open])

  const look = async (e) => {
    e?.preventDefault()
    if (!code.trim()) return
    setLoading(true)
    setError('')
    try {
      setResult(await lookupCode(code.trim()))
    } catch (err) {
      setResult(null)
      setError(err.message || 'That code could not be looked up.')
    } finally {
      setLoading(false)
    }
  }

  const medicine = result?.medicine
    ? { id: result.medicine.id, name: result.medicine.canonicalName, strength: result.medicine.strength, form: result.medicine.dosageForm }
    : result?.batches?.[0]?.medicine
      ? { id: result.batches[0].medicine.id, name: result.batches[0].medicine.canonicalName, strength: result.batches[0].medicine.strength }
      : null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>Scan barcode</DialogTitle>
          <DialogDescription>Scan the pack, or type its barcode or batch number, then press Enter.</DialogDescription>
        </DialogHeader>
        <form onSubmit={look} className="flex gap-2">
          <div className="relative flex-1">
            <ScanLine className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input ref={inputRef} value={code} onChange={(e) => setCode(e.target.value)} className="pl-9" placeholder="Barcode or batch number" aria-label="Barcode or batch number" maxLength={64} autoComplete="off" />
          </div>
          <Button type="submit" disabled={loading || !code.trim()}>
            {loading && <Loader2 className="size-4 animate-spin" />}
            Look up
          </Button>
        </form>
        <FormError message={error} />
        {result && (
          <div className="flex flex-col gap-3">
            {!medicine && result.batches.length === 0 ? (
              <p className="rounded-lg border border-border bg-muted/40 px-3 py-3 text-sm text-muted-foreground">
                No catalogue medicine or batch at this pharmacy matches “{result.code}”. Search for the medicine by name instead.
              </p>
            ) : (
              <>
                {medicine && (
                  <p className="text-sm">
                    <span className="font-semibold text-foreground">{medicine.name}</span>
                    {medicine.strength && <span className="text-muted-foreground"> · {medicine.strength}</span>}
                  </p>
                )}
                {result.batches.length === 0 ? (
                  <p className="text-sm text-muted-foreground">You hold no batches of this medicine yet.</p>
                ) : (
                  <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
                    {result.batches.map((b) => {
                      const meta = BATCH_STATUS_META[b.stockStatus] || { tone: 'neutral', label: b.stockStatus }
                      return (
                        <li key={b.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                          <span className="min-w-0">
                            <span className="font-mono font-semibold">{b.batchNumber}</span>
                            <span className="text-muted-foreground"> · exp {formatDate(b.expiryDate)} · {b.quantity} units</span>
                          </span>
                          <StatusBadge tone={meta.tone} size="sm">{meta.label}</StatusBadge>
                        </li>
                      )
                    })}
                  </ul>
                )}
                <DialogFooter>
                  {medicine && onSell && (
                    <Button variant="outline" onClick={() => onSell(medicine)}>Record sale</Button>
                  )}
                  {medicine && canReceive && onReceive && (
                    <Button onClick={() => onReceive(medicine)}><Plus className="size-4" /> Add stock</Button>
                  )}
                </DialogFooter>
              </>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Record a confirmed sale / dispensing
// ---------------------------------------------------------------------------

/**
 * Deducts FEFO stock for a sale that has HAPPENED (paid, or handed over).
 * The idempotency key is made once per dialog session and reused on retry, so
 * a double click or a dropped response never deducts twice.
 */
export function RecordSaleDialog({ open, onOpenChange, onSaved, initialMedicine = null }) {
  const [lines, setLines] = useState([])
  const [reference, setReference] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const keyRef = useRef('')

  useEffect(() => {
    if (!open) return
    keyRef.current = newIdempotencyKey('sale')
    setLines([{ medicine: initialMedicine, quantity: '' }])
    setReference('')
    setError('')
  }, [open, initialMedicine])

  const update = (i, patch) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)))

  const submit = async (e) => {
    e.preventDefault()
    const ready = lines.filter((l) => l.medicine)
    if (ready.length === 0) return setError('Add at least one medicine.')
    if (ready.some((l) => !Number.isInteger(Number(l.quantity)) || Number(l.quantity) <= 0)) {
      return setError('Each quantity must be a whole number above zero.')
    }
    setSaving(true)
    setError('')
    try {
      const result = await createDeduction({
        idempotencyKey: keyRef.current,
        referenceType: 'SALE',
        ...(reference.trim() ? { referenceId: reference.trim() } : {}),
        lines: ready.map((l) => ({ medicineId: l.medicine.id, quantity: Number(l.quantity) })),
      })
      const units = result.allocations.reduce((s, a) => s + a.quantity, 0)
      onSaved?.(`Sale recorded: ${units} unit${units === 1 ? '' : 's'} deducted (soonest expiry first).`, result)
      onOpenChange(false)
    } catch (err) {
      setError(describeStockError(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>Record sale</DialogTitle>
          <DialogDescription>
            Deduct stock for a confirmed sale or handed-over order. Stock is taken from the soonest-expiring batch first; expired or
            on-hold batches are never sold. A patient’s request alone does not change stock.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="flex flex-col gap-4">
          {lines.map((l, i) => (
            <div key={i} className="grid grid-cols-[1fr_96px_auto] items-end gap-2">
              <Field id={`rs-med-${i}`} label={i === 0 ? 'Medicine' : ' '}>
                <MedicinePicker id={`rs-med-${i}`} value={l.medicine} onChange={(m) => update(i, { medicine: m })} />
              </Field>
              <Field id={`rs-qty-${i}`} label={i === 0 ? 'Units' : ' '}>
                <Input id={`rs-qty-${i}`} type="number" min="1" step="1" inputMode="numeric" value={l.quantity} onChange={(e) => update(i, { quantity: e.target.value })} />
              </Field>
              <Button type="button" variant="ghost" size="icon" aria-label="Remove line" disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>
                <Trash2 className="size-4" />
              </Button>
            </div>
          ))}
          <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setLines((ls) => [...ls, { medicine: null, quantity: '' }])}>
            <Plus className="size-4" /> Add medicine
          </Button>
          <Field id="rs-ref" label="Bill / order number" hint="Optional. Shown on the stock movements for this sale.">
            <Input id="rs-ref" value={reference} onChange={(e) => setReference(e.target.value)} placeholder="e.g. BILL-1042" />
          </Field>
          <FormError message={error} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              Deduct stock
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Cancel a sale / take back a return
// ---------------------------------------------------------------------------

export function ReverseSaleDialog({ open, onOpenChange, deduction, onSaved }) {
  const [kind, setKind] = useState('CANCELLATION')
  const [reason, setReason] = useState('')
  const [quantities, setQuantities] = useState({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const keyRef = useRef('')

  // Remaining returnable units per medicine on this sale.
  const remaining = {}
  for (const a of deduction?.allocations || []) {
    const left = a.quantity - a.reversedQuantity
    if (!remaining[a.medicineId]) remaining[a.medicineId] = { name: a.medicineName, strength: a.strength, units: 0 }
    remaining[a.medicineId].units += left
  }

  useEffect(() => {
    if (!open) return
    keyRef.current = newIdempotencyKey('reverse')
    setKind('CANCELLATION')
    setReason('')
    setQuantities({})
    setError('')
  }, [open])

  const submit = async (e) => {
    e.preventDefault()
    const lines = Object.entries(quantities)
      .map(([medicineId, q]) => ({ medicineId, quantity: Number(q) }))
      .filter((l) => l.quantity > 0)
    if (kind === 'RETURN' && lines.length === 0) return setError('Enter how many units of each medicine came back.')
    if (lines.some((l) => !Number.isInteger(l.quantity))) return setError('Quantities must be whole numbers.')
    if (lines.some((l) => l.quantity > (remaining[l.medicineId]?.units ?? 0))) {
      return setError('A return cannot exceed what is left on the sale.')
    }
    setSaving(true)
    setError('')
    try {
      await reverseDeduction(deduction.id, {
        idempotencyKey: keyRef.current,
        kind,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        ...(kind === 'RETURN' ? { lines } : {}),
      })
      onSaved?.(kind === 'CANCELLATION' ? 'Sale cancelled — stock restored to its batches.' : 'Return recorded — stock restored.')
      onOpenChange(false)
    } catch (err) {
      setError(err.message || 'The stock could not be restored.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Cancel or return</DialogTitle>
          <DialogDescription>
            Restores units to the batches they were sold from (a return goes back to the longest-dated batch first). Each unit can be
            restored once.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="flex flex-col gap-4">
          <div className="flex gap-2" role="radiogroup" aria-label="Kind">
            {[
              ['CANCELLATION', 'Cancel whole sale'],
              ['RETURN', 'Customer return'],
            ].map(([value, label]) => (
              <Button key={value} type="button" size="sm" variant={kind === value ? 'default' : 'outline'} role="radio" aria-checked={kind === value} onClick={() => setKind(value)}>
                {label}
              </Button>
            ))}
          </div>
          {kind === 'RETURN' && (
            <div className="flex flex-col gap-2">
              {Object.entries(remaining).map(([medicineId, r]) => (
                <div key={medicineId} className="flex items-center justify-between gap-3 text-sm">
                  <Label htmlFor={`rv-${medicineId}`} className="min-w-0 truncate">
                    {r.name}{r.strength ? ` · ${r.strength}` : ''} <span className="text-muted-foreground">({r.units} left)</span>
                  </Label>
                  <Input
                    id={`rv-${medicineId}`}
                    type="number"
                    min="0"
                    max={r.units}
                    step="1"
                    className="w-24"
                    value={quantities[medicineId] ?? ''}
                    onChange={(e) => setQuantities((q) => ({ ...q, [medicineId]: e.target.value }))}
                  />
                </div>
              ))}
            </div>
          )}
          <Field id="rv-reason" label="Reason">
            <Input id="rv-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder={kind === 'RETURN' ? 'Unopened strip returned' : 'Order cancelled'} />
          </Field>
          <FormError message={error} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Close</Button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              Restore stock
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
