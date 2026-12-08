import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  AlertTriangle, Bell, BellOff, Boxes, CalendarClock, CheckCircle2, FileText, Layers, Loader2, MoreHorizontal, Package,
  Plus, Receipt, RefreshCw, ScanLine, ShieldAlert, Truck, Undo2, XCircle, BarChart3,
} from 'lucide-react'
import { useAuth } from '@/providers/auth-provider'
import { PageHeader } from '@/components/shared/page-header'
import { StatTile } from '@/components/shared/stat-tile'
import { StatusBadge } from '@/components/shared/status'
import { DataTable } from '@/components/shared/data-table'
import { EmptyState, ErrorState } from '@/components/shared/states'
import { Flash, useFlash } from '@/components/shared/flash'
import { PharmacyOnboardingState } from '@/components/shared/pharmacy-onboarding-state'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { AddStockDialog, RecordSaleDialog, ReverseSaleDialog, ScanDialog } from '@/components/inventory/stock-dialogs'
import {
  ALERT_TYPE_LABELS, BATCH_STATUS_META, MOVEMENT_LABELS, acknowledgeAlert, adjustBatch, daysUntil, formatDate, formatMoney,
  getAlertSettings, getAlerts, getInventoryDashboard, getMovements, getStock, isInventoryManager, listDeductions, scanAlerts,
  setBatchStatus, updateAlertSettings, writeOffBatch,
} from '@/services/inventory-api'

const AVAILABILITY_META = {
  available: { tone: 'good', label: 'Available' },
  limited: { tone: 'warning', label: 'Low stock' },
  'out-of-stock': { tone: 'critical', label: 'Out of stock' },
}

const FILTERS = [
  ['all', 'All medicines'],
  ['low', 'Low stock'],
  ['out', 'Out of stock'],
  ['expiring', 'Expiring soon'],
  ['expired', 'Holding expired stock'],
]

const SEVERITY_TONE = { critical: 'critical', serious: 'serious', warning: 'warning' }

const notifyStockChanged = () => window.dispatchEvent(new CustomEvent('pharmacy-inventory-updated'))

export default function PharmacyStock() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const manager = isInventoryManager(user?.role)
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab') || 'stock'
  const [flashMsg, flash] = useFlash(4000)

  const [dashboard, setDashboard] = useState(null)
  const [notLinked, setNotLinked] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)

  const [dialog, setDialog] = useState(null) // 'add' | 'scan' | 'sale'
  const [dialogMedicine, setDialogMedicine] = useState(null)

  const reload = useCallback(() => setReloadKey((k) => k + 1), [])

  useEffect(() => {
    setLoadError('')
    getInventoryDashboard()
      .then((d) => {
        setDashboard(d)
        setNotLinked(false)
      })
      .catch((err) => {
        if (err?.notLinked) return setNotLinked(true)
        setLoadError(err?.message || 'Could not load your stock.')
      })
  }, [reloadKey])

  const done = (message) => {
    flash(message)
    notifyStockChanged()
    reload()
  }

  const openDialog = (name, medicine = null) => {
    setDialogMedicine(medicine)
    setDialog(name)
  }

  if (notLinked) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader title="Stock & batches" subtitle="Batch-wise stock, expiry and movements." />
        <PharmacyOnboardingState className="max-w-4xl" />
      </div>
    )
  }
  if (loadError) {
    return <ErrorState title="Could not load your stock" description={loadError} onRetry={reload} className="max-w-3xl" />
  }
  if (!dashboard) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Loading stock…
      </div>
    )
  }

  const s = dashboard.stats
  const tiles = [
    { label: 'Batch-tracked medicines', value: s.batchTrackedMedicines, icon: Boxes },
    { label: 'Sellable units', value: s.totalSellableUnits.toLocaleString(), icon: Package, severity: 'good' },
    { label: 'Low stock', value: s.lowStockMedicines, icon: AlertTriangle, severity: 'warning' },
    { label: 'Out of stock', value: s.outOfStockMedicines, icon: XCircle, severity: 'critical' },
    { label: `Expiring ≤ ${dashboard.expiryWindowDays} days`, value: s.expiringBatches, unit: 'batches', icon: CalendarClock, severity: 'serious' },
    { label: 'Expired, on hand', value: s.expiredBatches, unit: 'batches', icon: ShieldAlert, severity: 'critical' },
  ]

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Stock & batches"
        subtitle="Every batch with its expiry, sold soonest-expiry first. Patients see availability derived from sellable stock."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => openDialog('scan')}>
              <ScanLine className="size-4" /> Scan barcode
            </Button>
            <Button variant="outline" size="sm" onClick={() => openDialog('sale')}>
              <Receipt className="size-4" /> Record sale
            </Button>
            <Button variant="outline" size="sm" onClick={() => navigate('/pharmacy/invoices')}>
              <FileText className="size-4" /> Upload invoice
            </Button>
            {manager && (
              <Button size="sm" onClick={() => openDialog('add')}>
                <Plus className="size-4" /> Add stock
              </Button>
            )}
          </div>
        }
      />

      {flashMsg && <Flash message={flashMsg} />}

      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
        {tiles.map((t) => (
          <StatTile key={t.label} {...t} />
        ))}
      </div>

      {manager && dashboard.valuation && (
        <Card className="flex flex-col gap-2 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-col gap-1">
            <span className="text-sm text-muted-foreground">Inventory value at cost</span>
            <span className="text-2xl font-semibold tracking-tight">{formatMoney(dashboard.valuation.sellableValue)}</span>
            <span className="text-xs text-muted-foreground">
              Expired stock at cost: {formatMoney(dashboard.valuation.expiredValue)}
              {dashboard.valuation.unpricedUnits > 0 && ` · ${dashboard.valuation.unpricedUnits.toLocaleString()} units have no purchase price and are not valued`}
            </span>
          </div>
          <p className="max-w-xl text-[11px] leading-relaxed text-muted-foreground">{dashboard.valuation.basis}</p>
        </Card>
      )}

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6" aria-label="Inventory actions">
        {[
          { label: 'Add stock', icon: Plus, onClick: () => openDialog('add'), show: manager },
          { label: 'Upload invoice', icon: FileText, onClick: () => navigate('/pharmacy/invoices') },
          { label: 'Scan barcode', icon: ScanLine, onClick: () => openDialog('scan') },
          { label: 'View batches', icon: Layers, onClick: () => setParams({ tab: 'stock' }) },
          { label: 'Manage suppliers', icon: Truck, onClick: () => navigate('/pharmacy/suppliers') },
          { label: 'Stock reports', icon: BarChart3, onClick: () => navigate('/pharmacy/stock-insights') },
        ]
          .filter((a) => a.show !== false)
          .map((a) => (
            <button
              key={a.label}
              type="button"
              onClick={a.onClick}
              className="flex items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-3 text-left text-sm font-semibold text-foreground shadow-soft transition-all hover:-translate-y-0.5 hover:shadow-card"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <a.icon className="size-4" aria-hidden />
              </span>
              {a.label}
            </button>
          ))}
      </section>

      <Tabs value={tab} onValueChange={(v) => setParams({ tab: v })}>
        <TabsList>
          <TabsTrigger value="stock"><Layers /> Stock</TabsTrigger>
          <TabsTrigger value="movements"><RefreshCw /> Movements</TabsTrigger>
          <TabsTrigger value="sales"><Receipt /> Sales & returns</TabsTrigger>
          <TabsTrigger value="alerts">
            <Bell /> Alerts
            {Object.values(dashboard.alerts).reduce((a, b) => a + b, 0) > 0 && (
              <span className="rounded-full bg-danger/15 px-1.5 text-[11px] font-semibold text-danger">
                {Object.values(dashboard.alerts).reduce((a, b) => a + b, 0)}
              </span>
            )}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="stock">
          <StockTab manager={manager} reloadKey={reloadKey} onChanged={done} onAddStock={() => openDialog('add')} />
        </TabsContent>
        <TabsContent value="movements">
          <MovementsTab manager={manager} reloadKey={reloadKey} />
        </TabsContent>
        <TabsContent value="sales">
          <SalesTab reloadKey={reloadKey} onChanged={done} onRecordSale={() => openDialog('sale')} />
        </TabsContent>
        <TabsContent value="alerts">
          <AlertsTab manager={manager} reloadKey={reloadKey} onChanged={done} />
        </TabsContent>
      </Tabs>

      <AddStockDialog open={dialog === 'add'} onOpenChange={(o) => !o && setDialog(null)} initialMedicine={dialogMedicine} onSaved={done} />
      <RecordSaleDialog open={dialog === 'sale'} onOpenChange={(o) => !o && setDialog(null)} initialMedicine={dialogMedicine} onSaved={done} />
      <ScanDialog
        open={dialog === 'scan'}
        onOpenChange={(o) => !o && setDialog(null)}
        canReceive={manager}
        onReceive={(m) => openDialog('add', m)}
        onSell={(m) => openDialog('sale', m)}
      />
    </div>
  )
}

// ---------------------------------------------------------------------------

function useLoad(fn, deps) {
  const [state, setState] = useState({ data: null, error: '' })
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    let live = true
    setState((s) => ({ ...s, error: '' }))
    fn()
      .then((data) => live && setState({ data, error: '' }))
      .catch((err) => live && setState({ data: null, error: err?.message || 'Could not load this list.' }))
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce])
  return [state, () => setNonce((n) => n + 1)]
}

function Loading() {
  return (
    <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" /> Loading…
    </div>
  )
}

function ExpiryCell({ date }) {
  const days = daysUntil(date)
  return (
    <span className="flex flex-col">
      <span className="tabular text-sm text-foreground">{formatDate(date)}</span>
      {days !== null && (
        <span className={days < 0 ? 'text-xs text-danger' : days <= 90 ? 'text-xs text-warning' : 'text-xs text-muted-foreground'}>
          {days < 0 ? `expired ${-days} d ago` : days === 0 ? 'last day' : `${days} d left`}
        </span>
      )}
    </span>
  )
}

// --- Stock -------------------------------------------------------------------

function StockTab({ manager, reloadKey, onChanged, onAddStock }) {
  const [filter, setFilter] = useState('all')
  const [{ data, error }, retry] = useLoad(() => getStock({ filter }), [filter, reloadKey])
  const [open, setOpen] = useState(null)

  if (error) return <ErrorState title="Could not load stock" description={error} onRetry={retry} />
  if (!data) return <Loading />

  if (data.medicines.length === 0 && filter === 'all') {
    return (
      <EmptyState
        icon={Boxes}
        title="No batch-tracked stock yet"
        description="Approve a supplier invoice or add stock to start tracking batches and expiry. Medicines you maintain by availability status alone keep working as before."
        action={manager ? <Button size="sm" onClick={onAddStock}><Plus className="size-4" /> Add stock</Button> : null}
      />
    )
  }

  const columns = [
    {
      key: 'name', header: 'Medicine', sortable: true, accessor: (r) => r.name,
      cell: (r) => (
        <span className="flex flex-col">
          <span className="font-semibold text-foreground">{r.name}</span>
          <span className="text-xs text-muted-foreground">{[r.strength, r.dosageForm].filter(Boolean).join(' · ') || '—'}</span>
        </span>
      ),
    },
    {
      key: 'sellable', header: 'Sellable', align: 'right', sortable: true, sortValue: (r) => r.sellableQuantity,
      cell: (r) => <span className="tabular font-semibold">{r.sellableQuantity.toLocaleString()}</span>,
    },
    {
      key: 'held', header: 'Not sellable', align: 'right',
      cell: (r) => (
        <span className="tabular text-sm text-muted-foreground">
          {r.expiredQuantity + r.onHoldQuantity > 0 ? (r.expiredQuantity + r.onHoldQuantity).toLocaleString() : '—'}
        </span>
      ),
    },
    {
      key: 'availability', header: 'Patients see', sortable: true, sortValue: (r) => r.availability,
      cell: (r) => {
        const m = AVAILABILITY_META[r.availability]
        return <StatusBadge tone={m.tone} size="sm">{m.label}</StatusBadge>
      },
    },
    { key: 'next', header: 'Next expiry', sortable: true, sortValue: (r) => r.nextExpiry || '9999', cell: (r) => (r.nextExpiry ? <ExpiryCell date={r.nextExpiry} /> : <span className="text-muted-foreground">—</span>) },
    { key: 'batches', header: 'Batches', align: 'right', cell: (r) => <span className="tabular text-sm">{r.batchCount}</span> },
  ]

  const current = open ? data.medicines.find((m) => m.medicineId === open) : null

  return (
    <>
      <DataTable
        columns={columns}
        data={data.medicines}
        getRowId={(r) => r.medicineId}
        searchPlaceholder="Search medicine or batch number…"
        searchAccessor={(r) => `${r.name} ${r.generic || ''} ${r.strength || ''} ${r.batches.map((b) => b.batchNumber).join(' ')}`}
        pageSize={10}
        emptyTitle="Nothing matches"
        emptyDescription="Try another filter or search."
        toolbar={
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            Show
            <select
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              aria-label="Filter stock"
              className="rounded-lg border border-border bg-card px-3 py-2 text-sm font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
        }
        rowActions={(r) => (
          <Button variant="outline" size="sm" onClick={() => setOpen(r.medicineId)}>
            <Layers className="size-4" /> Batches
          </Button>
        )}
      />
      <BatchesDialog medicine={current} manager={manager} onClose={() => setOpen(null)} onChanged={onChanged} />
    </>
  )
}

function BatchesDialog({ medicine, manager, onClose, onChanged }) {
  const [action, setAction] = useState(null) // { kind, batch }
  return (
    <Dialog open={!!medicine} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-[760px]">
        {medicine && (
          <>
            <DialogHeader>
              <DialogTitle>{medicine.name}{medicine.strength ? ` · ${medicine.strength}` : ''}</DialogTitle>
              <DialogDescription>
                Batches in the order they will be sold (soonest expiry first). {medicine.sellableQuantity.toLocaleString()} sellable units.
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-[60vh] overflow-auto rounded-lg border border-border">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-muted/80 text-left text-xs uppercase tracking-wide text-muted-foreground backdrop-blur">
                  <tr>
                    <th className="px-3 py-2">Batch</th>
                    <th className="px-3 py-2">Expiry</th>
                    <th className="px-3 py-2 text-right">On hand</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2">Supplier</th>
                    {manager && <th className="px-3 py-2 text-right">Cost / unit</th>}
                    {manager && <th className="px-3 py-2"><span className="sr-only">Actions</span></th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {medicine.batches.map((b) => {
                    const meta = BATCH_STATUS_META[b.stockStatus] || { tone: 'neutral', label: b.stockStatus }
                    return (
                      <tr key={b.id}>
                        <td className="px-3 py-2 font-mono font-semibold">{b.batchNumber}</td>
                        <td className="px-3 py-2"><ExpiryCell date={b.expiryDate} /></td>
                        <td className="px-3 py-2 text-right tabular">{b.quantity.toLocaleString()} <span className="text-xs text-muted-foreground">/ {b.receivedQuantity}</span></td>
                        <td className="px-3 py-2"><StatusBadge tone={meta.tone} size="sm">{meta.label}</StatusBadge></td>
                        <td className="px-3 py-2 text-muted-foreground">{b.supplier?.name || '—'}</td>
                        {manager && <td className="px-3 py-2 text-right tabular">{b.purchasePrice ? formatMoney(b.purchasePrice) : '—'}</td>}
                        {manager && (
                          <td className="px-3 py-2 text-right">
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="icon-sm" aria-label={`Actions for batch ${b.batchNumber}`}>
                                  <MoreHorizontal className="size-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end" className="w-52">
                                <DropdownMenuItem onSelect={() => setAction({ kind: 'adjust', batch: b })}>Adjust quantity</DropdownMenuItem>
                                {b.status === 'ACTIVE' && (
                                  <DropdownMenuItem onSelect={() => setAction({ kind: 'QUARANTINED', batch: b })}>Put on hold</DropdownMenuItem>
                                )}
                                {b.status !== 'ACTIVE' && b.status !== 'EXPIRED' && (
                                  <DropdownMenuItem onSelect={() => setAction({ kind: 'ACTIVE', batch: b })}>Release for sale</DropdownMenuItem>
                                )}
                                {b.status !== 'RECALLED' && b.status !== 'EXPIRED' && (
                                  <DropdownMenuItem onSelect={() => setAction({ kind: 'RECALLED', batch: b })}>Mark recalled</DropdownMenuItem>
                                )}
                                {(b.stockStatus === 'expired' || b.status === 'RECALLED') && b.quantity > 0 && (
                                  <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem variant="danger" onSelect={() => setAction({ kind: 'writeoff', batch: b })}>Write off</DropdownMenuItem>
                                  </>
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </td>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <BatchActionForm
              action={action}
              onCancel={() => setAction(null)}
              onDone={(msg) => {
                setAction(null)
                onClose()
                onChanged(msg)
              }}
            />
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

const ACTION_COPY = {
  adjust: { title: 'Adjust quantity', button: 'Save adjustment' },
  QUARANTINED: { title: 'Put batch on hold', button: 'Put on hold' },
  ACTIVE: { title: 'Release batch for sale', button: 'Release' },
  RECALLED: { title: 'Mark batch recalled', button: 'Mark recalled' },
  writeoff: { title: 'Write off batch', button: 'Write off' },
}

function BatchActionForm({ action, onCancel, onDone }) {
  const [delta, setDelta] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setDelta('')
    setReason('')
    setError('')
  }, [action])

  if (!action) return null
  const { kind, batch } = action
  const copy = ACTION_COPY[kind]

  const submit = async (e) => {
    e.preventDefault()
    if (!reason.trim() && kind !== 'writeoff') return setError('A reason is required — it is kept on the stock record.')
    setSaving(true)
    setError('')
    try {
      if (kind === 'adjust') {
        const n = Number(delta)
        if (!Number.isInteger(n) || n === 0) throw new Error('Enter a whole number of units to add (e.g. 5) or remove (e.g. -3).')
        await adjustBatch(batch.id, n, reason.trim())
        onDone(`Batch ${batch.batchNumber} adjusted by ${n > 0 ? '+' : ''}${n}.`)
      } else if (kind === 'writeoff') {
        await writeOffBatch(batch.id, reason.trim())
        onDone(`Batch ${batch.batchNumber} written off.`)
      } else {
        await setBatchStatus(batch.id, kind, reason.trim())
        onDone(`Batch ${batch.batchNumber}: ${copy.button.toLowerCase()} done.`)
      }
    } catch (err) {
      setError(err.message || 'The change could not be saved.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3 rounded-lg border border-border bg-muted/30 p-4">
      <p className="text-sm font-semibold">{copy.title} — batch <span className="font-mono">{batch.batchNumber}</span></p>
      {kind === 'adjust' && (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ba-delta">Change in units</Label>
          <Input id="ba-delta" type="number" step="1" value={delta} onChange={(e) => setDelta(e.target.value)} placeholder="-3 for damaged, +2 after a recount" />
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="ba-reason">Reason{kind === 'writeoff' ? '' : ' *'}</Label>
        <Input id="ba-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder={kind === 'adjust' ? 'Damaged in storage' : 'Supplier recall notice 12/2026'} />
      </div>
      {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" onClick={onCancel} disabled={saving}>Cancel</Button>
        <Button type="submit" size="sm" variant={kind === 'writeoff' || kind === 'RECALLED' ? 'destructive' : 'default'} disabled={saving}>
          {saving && <Loader2 className="size-4 animate-spin" />}
          {copy.button}
        </Button>
      </DialogFooter>
    </form>
  )
}

// --- Movements ----------------------------------------------------------------

function MovementsTab({ manager, reloadKey }) {
  const [type, setType] = useState('')
  const [{ data, error }, retry] = useLoad(() => getMovements({ type, take: 200 }), [type, reloadKey])
  if (error) return <ErrorState title="Could not load movements" description={error} onRetry={retry} />
  if (!data) return <Loading />
  const columns = [
    { key: 'when', header: 'When', sortable: true, sortValue: (r) => r.createdAt, cell: (r) => <span className="text-xs text-muted-foreground">{new Date(r.createdAt).toLocaleString()}</span> },
    { key: 'type', header: 'Movement', cell: (r) => <span className="text-sm font-semibold">{MOVEMENT_LABELS[r.type] || r.type}</span> },
    {
      key: 'medicine', header: 'Medicine · batch', accessor: (r) => r.medicineName,
      cell: (r) => (
        <span className="flex flex-col">
          <span className="text-sm text-foreground">{r.medicineName}{r.strength ? ` · ${r.strength}` : ''}</span>
          <span className="font-mono text-xs text-muted-foreground">{r.batchNumber}</span>
        </span>
      ),
    },
    {
      key: 'delta', header: 'Units', align: 'right',
      cell: (r) => <span className={`tabular font-semibold ${r.quantityDelta < 0 ? 'text-danger' : 'text-success'}`}>{r.quantityDelta > 0 ? `+${r.quantityDelta}` : r.quantityDelta}</span>,
    },
    { key: 'balance', header: 'Batch balance', align: 'right', cell: (r) => <span className="tabular text-sm">{r.balanceAfter}</span> },
    { key: 'reason', header: 'Reason', cell: (r) => <span className="text-xs text-muted-foreground">{r.reason || '—'}</span> },
    ...(manager ? [{ key: 'cost', header: 'Unit cost', align: 'right', cell: (r) => <span className="tabular text-xs">{r.unitCost ? formatMoney(r.unitCost) : '—'}</span> }] : []),
  ]
  return (
    <DataTable
      columns={columns}
      data={data}
      getRowId={(r) => r.id}
      searchPlaceholder="Search medicine, batch or reason…"
      searchAccessor={(r) => `${r.medicineName} ${r.batchNumber} ${r.reason || ''}`}
      pageSize={12}
      emptyTitle="No stock movements yet"
      emptyDescription="Receipts, sales, returns and adjustments appear here as they happen."
      toolbar={
        <select
          value={type}
          onChange={(e) => setType(e.target.value)}
          aria-label="Filter by movement type"
          className="rounded-lg border border-border bg-card px-3 py-2 text-sm font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <option value="">All movements</option>
          {Object.entries(MOVEMENT_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
      }
    />
  )
}

// --- Sales & returns -----------------------------------------------------------

function SalesTab({ reloadKey, onChanged, onRecordSale }) {
  const [{ data, error }, retry] = useLoad(() => listDeductions(100), [reloadKey])
  const [reversing, setReversing] = useState(null)
  if (error) return <ErrorState title="Could not load sales" description={error} onRetry={retry} />
  if (!data) return <Loading />
  const STATUS = {
    APPLIED: { tone: 'good', label: 'Deducted' },
    PARTIALLY_REVERSED: { tone: 'warning', label: 'Partly returned' },
    REVERSED: { tone: 'neutral', label: 'Fully restored' },
  }
  const columns = [
    { key: 'when', header: 'When', sortable: true, sortValue: (r) => r.createdAt, cell: (r) => <span className="text-xs text-muted-foreground">{new Date(r.createdAt).toLocaleString()}</span> },
    { key: 'ref', header: 'Reference', cell: (r) => <span className="text-sm">{r.referenceId || r.referenceType}</span> },
    {
      key: 'items', header: 'Items',
      cell: (r) => (
        <span className="text-xs text-muted-foreground">
          {r.allocations.map((a) => `${a.medicineName} × ${a.quantity} (${a.batchNumber})`).join(', ')}
        </span>
      ),
    },
    { key: 'status', header: 'Status', cell: (r) => <StatusBadge tone={STATUS[r.status]?.tone || 'neutral'} size="sm">{STATUS[r.status]?.label || r.status}</StatusBadge> },
  ]
  return (
    <>
      <DataTable
        columns={columns}
        data={data}
        getRowId={(r) => r.id}
        searchAccessor={(r) => `${r.referenceId || ''} ${r.allocations.map((a) => a.medicineName).join(' ')}`}
        pageSize={10}
        emptyTitle="No sales recorded"
        emptyDescription="Record a confirmed sale to deduct stock, or connect your POS to the deductions API."
        toolbar={<Button size="sm" variant="outline" onClick={onRecordSale}><Receipt className="size-4" /> Record sale</Button>}
        rowActions={(r) =>
          r.status !== 'REVERSED' ? (
            <Button variant="outline" size="sm" onClick={() => setReversing(r)}>
              <Undo2 className="size-4" /> Cancel / return
            </Button>
          ) : null
        }
      />
      <ReverseSaleDialog open={!!reversing} deduction={reversing} onOpenChange={(o) => !o && setReversing(null)} onSaved={onChanged} />
    </>
  )
}

// --- Alerts ----------------------------------------------------------------------

function AlertsTab({ manager, reloadKey, onChanged }) {
  const [{ data, error }, retry] = useLoad(() => getAlerts('active'), [reloadKey])
  const [scanning, setScanning] = useState(false)
  if (error) return <ErrorState title="Could not load alerts" description={error} onRetry={retry} />
  if (!data) return <Loading />

  const scan = async () => {
    setScanning(true)
    try {
      await scanAlerts()
      onChanged('Stock checked — alerts are up to date.')
    } finally {
      setScanning(false)
    }
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_340px]">
      <Card className="flex flex-col gap-3 p-5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-bold uppercase tracking-wider text-muted-foreground">Active alerts</h3>
          <Button variant="outline" size="sm" onClick={scan} disabled={scanning}>
            {scanning ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />} Check now
          </Button>
        </div>
        {data.length === 0 ? (
          <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground"><CheckCircle2 className="size-4 text-success" /> No stock or expiry alerts.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {data.map((a) => (
              <li key={a.id} className="flex items-start justify-between gap-3 py-3">
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <StatusBadge tone={SEVERITY_TONE[a.severity] || 'neutral'} size="sm">{ALERT_TYPE_LABELS[a.type]}{a.windowDays ? ` · ${a.windowDays} d` : ''}</StatusBadge>
                    <span className="text-sm font-semibold text-foreground">{a.title}</span>
                  </span>
                  <span className="text-xs text-muted-foreground">{a.message}</span>
                </div>
                {a.state === 'OPEN' ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={async () => {
                      await acknowledgeAlert(a.id)
                      onChanged('Alert acknowledged. It stays listed until the condition clears.')
                    }}
                  >
                    <BellOff className="size-4" /> Acknowledge
                  </Button>
                ) : (
                  <span className="whitespace-nowrap text-xs text-muted-foreground">Acknowledged</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <AlertSettingsCard manager={manager} onChanged={onChanged} />
    </div>
  )
}

function AlertSettingsCard({ manager, onChanged }) {
  const [settings, setSettings] = useState(null)
  const [windows, setWindows] = useState('')
  const [threshold, setThreshold] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    getAlertSettings()
      .then((s) => {
        setSettings(s)
        setThreshold(String(s.lowStockThreshold))
        setWindows(s.expiryWindowsDays.join(', '))
      })
      .catch((err) => setError(err.message))
  }, [])

  if (!settings) return <Card className="p-5 text-sm text-muted-foreground">{error || 'Loading settings…'}</Card>

  const save = async (patch) => {
    setSaving(true)
    setError('')
    try {
      const next = await updateAlertSettings(patch)
      setSettings(next)
      setThreshold(String(next.lowStockThreshold))
      setWindows(next.expiryWindowsDays.join(', '))
      onChanged('Alert settings saved.')
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  const toggles = [
    ['lowStockEnabled', 'Low stock'],
    ['outOfStockEnabled', 'Out of stock'],
    ['expiryEnabled', 'Expiring soon'],
    ['expiredEnabled', 'Expired stock'],
  ]

  return (
    <Card className="flex flex-col gap-4 p-5">
      <h3 className="text-sm font-bold uppercase tracking-wider text-muted-foreground">Alert settings</h3>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="al-threshold">Low-stock threshold (sellable units)</Label>
        <Input id="al-threshold" type="number" min="0" step="1" value={threshold} disabled={!manager} onChange={(e) => setThreshold(e.target.value)} />
        <p className="text-[11px] text-muted-foreground">At or below this, the medicine shows as “limited” to patients and raises a low-stock alert.</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="al-windows">Expiry windows (days)</Label>
        <Input id="al-windows" value={windows} disabled={!manager} onChange={(e) => setWindows(e.target.value)} placeholder="30, 60, 90" />
      </div>
      <fieldset className="flex flex-col gap-2" disabled={!manager}>
        <legend className="mb-1 text-sm font-medium">Alert me about</legend>
        {toggles.map(([key, label]) => (
          <label key={key} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={!!settings[key]} onChange={(e) => save({ [key]: e.target.checked })} className="size-4 accent-[var(--color-primary)]" />
            {label}
          </label>
        ))}
      </fieldset>
      {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
      {manager ? (
        <Button
          size="sm"
          disabled={saving}
          onClick={() =>
            save({
              lowStockThreshold: Number(threshold),
              expiryWindowsDays: windows.split(/[,\s]+/).filter(Boolean).map(Number),
            })
          }
        >
          {saving && <Loader2 className="size-4 animate-spin" />} Save settings
        </Button>
      ) : (
        <p className="text-xs text-muted-foreground">Only a pharmacy manager can change alert settings.</p>
      )}
    </Card>
  )
}
