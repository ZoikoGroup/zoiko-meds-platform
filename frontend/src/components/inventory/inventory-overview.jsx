import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  ArrowRight, BarChart3, CalendarClock, FileText, Wallet, Layers, Package, Plus, ScanLine, ShieldAlert, Truck,
} from 'lucide-react'
import { useAuth } from '@/providers/auth-provider'
import { StatTile } from '@/components/shared/stat-tile'
import { StatusBadge } from '@/components/shared/status'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import {
  INVOICE_STATUS_META, MOVEMENT_LABELS, formatMoney, getInventoryDashboard, isInventoryManager,
} from '@/services/inventory-api'

/**
 * Batch inventory at a glance, for the pharmacy dashboard. Self-contained: it
 * loads its own data, and if batch inventory cannot be reached it renders
 * nothing rather than taking the existing dashboard down with it.
 */
export function InventoryOverview() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const manager = isInventoryManager(user?.role)
  const [data, setData] = useState(null)

  const load = useCallback(() => {
    getInventoryDashboard().then(setData).catch(() => setData(null))
  }, [])

  useEffect(() => {
    load()
    window.addEventListener('pharmacy-inventory-updated', load)
    return () => window.removeEventListener('pharmacy-inventory-updated', load)
  }, [load])

  if (!data) return null
  const s = data.stats

  const actions = [
    { label: 'Add stock', icon: Plus, to: '/pharmacy/stock', show: manager },
    { label: 'Upload invoice', icon: FileText, to: '/pharmacy/invoices' },
    { label: 'Scan barcode', icon: ScanLine, to: '/pharmacy/stock' },
    { label: 'View batches', icon: Layers, to: '/pharmacy/stock?tab=stock' },
    { label: 'Manage suppliers', icon: Truck, to: '/pharmacy/suppliers' },
    { label: 'Stock reports', icon: BarChart3, to: '/pharmacy/stock-insights' },
  ].filter((a) => a.show !== false)

  if (s.batchTrackedMedicines === 0 && s.pendingInvoices === 0) {
    return (
      <Card className="flex flex-col gap-4 p-6 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3.5">
          <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <Package className="size-5" />
          </span>
          <span className="flex flex-col gap-0.5">
            <span className="text-sm font-bold text-foreground">Track batches and expiry</span>
            <span className="text-xs leading-relaxed text-muted-foreground">
              Upload a supplier invoice — AI reads the batches and expiry dates, you verify, a manager approves — and your availability
              updates itself as stock is sold.
            </span>
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => navigate('/pharmacy/invoices')}><FileText className="size-4" /> Upload invoice</Button>
          {manager && <Button size="sm" variant="outline" onClick={() => navigate('/pharmacy/stock')}><Plus className="size-4" /> Add stock</Button>}
        </div>
      </Card>
    )
  }

  const tiles = [
    { label: 'Sellable units', value: s.totalSellableUnits.toLocaleString(), icon: Package, severity: 'good' },
    { label: `Expiring ≤ ${data.expiryWindowDays} d`, value: s.expiringBatches, unit: 'batches', icon: CalendarClock, severity: 'serious' },
    { label: 'Expired on hand', value: s.expiredBatches, unit: 'batches', icon: ShieldAlert, severity: 'critical' },
    { label: 'Invoices to review', value: s.pendingInvoices, icon: FileText, severity: s.pendingInvoices ? 'warning' : undefined },
    ...(manager && data.valuation ? [{ label: 'Value at cost', value: formatMoney(data.valuation.sellableValue), icon: Wallet }] : []),
  ]

  return (
    <section className="flex flex-col gap-4" aria-labelledby="inventory-overview-heading">
      <div className="flex items-center justify-between">
        <h3 id="inventory-overview-heading" className="flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-muted-foreground">
          <Layers className="size-4 text-primary" /> Batch stock
        </h3>
        <button onClick={() => navigate('/pharmacy/stock')} className="flex items-center gap-1 text-xs font-semibold text-primary hover:underline">
          Open stock <ArrowRight className="size-3.5" />
        </button>
      </div>
      <div className={`grid grid-cols-2 gap-4 ${tiles.length === 5 ? 'lg:grid-cols-5' : 'lg:grid-cols-4'}`}>
        {tiles.map((t) => <StatTile key={t.label} {...t} />)}
      </div>
      <div className="flex flex-wrap gap-2">
        {actions.map((a) => (
          <Button key={a.label} variant="outline" size="sm" onClick={() => navigate(a.to)}>
            <a.icon className="size-4" /> {a.label}
          </Button>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card className="flex flex-col gap-3 p-5">
          <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Recent stock movements</h4>
          {data.recentMovements.length === 0 ? (
            <p className="text-sm text-muted-foreground">No movements yet.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-border">
              {data.recentMovements.slice(0, 5).map((m) => (
                <li key={m.id} className="flex items-center justify-between gap-2 py-2 text-sm">
                  <span className="min-w-0 truncate">
                    <span className="font-medium">{m.medicineName}</span>
                    <span className="text-muted-foreground"> · {MOVEMENT_LABELS[m.type] || m.type} · {m.batchNumber}</span>
                  </span>
                  <span className={`tabular font-semibold ${m.quantityDelta < 0 ? 'text-danger' : 'text-success'}`}>
                    {m.quantityDelta > 0 ? `+${m.quantityDelta}` : m.quantityDelta}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card className="flex flex-col gap-3 p-5">
          <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Recent invoices</h4>
          {data.recentInvoices.length === 0 ? (
            <p className="text-sm text-muted-foreground">No invoices yet.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-border">
              {data.recentInvoices.map((i) => {
                const meta = INVOICE_STATUS_META[i.status] || { tone: 'neutral', label: i.status }
                return (
                  <li key={i.id}>
                    <button type="button" onClick={() => navigate(`/pharmacy/invoices/${i.id}`)} className="flex w-full items-center justify-between gap-2 py-2 text-left text-sm hover:text-primary">
                      <span className="min-w-0 truncate">
                        <span className="font-medium">{i.invoiceNumber || 'No number'}</span>
                        <span className="text-muted-foreground"> · {i.supplierName || 'Supplier not set'}</span>
                      </span>
                      <StatusBadge tone={meta.tone} size="sm">{meta.label}</StatusBadge>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </Card>
      </div>
    </section>
  )
}
