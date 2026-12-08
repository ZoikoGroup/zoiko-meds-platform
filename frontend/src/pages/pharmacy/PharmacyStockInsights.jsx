import { useCallback, useEffect, useState } from 'react'
import { BarChart3, Info, Loader2, TrendingDown, TrendingUp } from 'lucide-react'
import { PageHeader } from '@/components/shared/page-header'
import { DataTable } from '@/components/shared/data-table'
import { StatusBadge } from '@/components/shared/status'
import { EmptyState, ErrorState } from '@/components/shared/states'
import { PharmacyOnboardingState } from '@/components/shared/pharmacy-onboarding-state'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { formatDate, getStockInsights } from '@/services/inventory-api'

const CONFIDENCE = {
  high: { tone: 'good', label: 'High confidence' },
  medium: { tone: 'serious', label: 'Medium confidence' },
  low: { tone: 'warning', label: 'Low confidence' },
  none: { tone: 'neutral', label: 'No history' },
}
const MOVEMENT = {
  fast: { tone: 'good', label: 'Fast-moving' },
  steady: { tone: 'serious', label: 'Steady' },
  slow: { tone: 'warning', label: 'Slow-moving' },
  'no-history': { tone: 'neutral', label: 'No sales recorded' },
}

export default function PharmacyStockInsights() {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [notLinked, setNotLinked] = useState(false)
  const [lead, setLead] = useState('7')
  const [cover, setCover] = useState('30')

  const load = useCallback((params) => {
    setError('')
    getStockInsights(params)
      .then(setData)
      .catch((err) => {
        if (err?.notLinked) return setNotLinked(true)
        setError(err?.message || 'Could not load stock insights.')
      })
  }, [])

  useEffect(() => {
    load({ leadTimeDays: 7, coverDays: 30 })
  }, [load])

  const header = (
    <PageHeader
      title="Stock reports & insights"
      subtitle="Consumption, movers and reorder suggestions computed from your own recorded sales. Every projection is a recommendation for you to review."
    />
  )

  if (notLinked) return <div className="flex flex-col gap-6">{header}<PharmacyOnboardingState className="max-w-4xl" /></div>
  if (error) return <ErrorState title="Could not load stock insights" description={error} onRetry={() => load({ leadTimeDays: lead, coverDays: cover })} className="max-w-3xl" />
  if (!data) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Analysing stock…
      </div>
    )
  }
  if (data.enabled === false) {
    return <div className="flex flex-col gap-6">{header}<EmptyState icon={BarChart3} title="Stock intelligence is off" description={data.reason} /></div>
  }

  const byId = Object.fromEntries(data.medicines.map((m) => [m.medicineId, m]))

  const reorderColumns = [
    { key: 'name', header: 'Medicine', sortable: true, accessor: (r) => r.name, cell: (r) => <span className="font-semibold">{r.name}{r.strength ? <span className="font-normal text-muted-foreground"> · {r.strength}</span> : null}</span> },
    { key: 'stock', header: 'Sellable now', align: 'right', cell: (r) => <span className="tabular">{r.sellableQuantity.toLocaleString()}</span> },
    { key: 'use', header: 'Avg daily use', align: 'right', cell: (r) => <span className="tabular">{byId[r.medicineId]?.forecast.averageDailyUse ?? '—'}</span> },
    { key: 'cover', header: 'Days of cover', align: 'right', sortable: true, sortValue: (r) => byId[r.medicineId]?.forecast.daysOfCover ?? 9999, cell: (r) => <span className="tabular">{byId[r.medicineId]?.forecast.daysOfCover ?? '—'}</span> },
    { key: 'stockout', header: 'Projected stockout', cell: (r) => <span className="text-sm">{formatDate(r.projectedStockoutDate)}</span> },
    { key: 'qty', header: 'Suggested reorder', align: 'right', cell: (r) => <span className="tabular font-semibold">{r.suggestedReorderQuantity?.toLocaleString() ?? '—'}</span> },
    { key: 'conf', header: 'Confidence', cell: (r) => <StatusBadge tone={CONFIDENCE[r.confidence]?.tone || 'neutral'} size="sm">{CONFIDENCE[r.confidence]?.label || r.confidence}</StatusBadge> },
  ]

  const allColumns = [
    { key: 'name', header: 'Medicine', sortable: true, accessor: (r) => r.name, cell: (r) => <span className="font-semibold">{r.name}{r.strength ? <span className="font-normal text-muted-foreground"> · {r.strength}</span> : null}</span> },
    { key: 'movement', header: 'Movement', cell: (r) => <StatusBadge tone={MOVEMENT[r.movement]?.tone || 'neutral'} size="sm">{MOVEMENT[r.movement]?.label || r.movement}</StatusBadge> },
    { key: 'c30', header: 'Used 30 d', align: 'right', sortable: true, sortValue: (r) => r.history.consumedLast30Days, cell: (r) => <span className="tabular">{r.history.consumedLast30Days.toLocaleString()}</span> },
    { key: 'c90', header: 'Used 90 d', align: 'right', sortable: true, sortValue: (r) => r.history.consumedLast90Days, cell: (r) => <span className="tabular">{r.history.consumedLast90Days.toLocaleString()}</span> },
    { key: 'c365', header: 'Used 12 mo', align: 'right', cell: (r) => <span className="tabular">{r.history.consumedLast365Days.toLocaleString()}</span> },
    { key: 'stock', header: 'Sellable', align: 'right', cell: (r) => <span className="tabular">{r.stock.sellableQuantity.toLocaleString()}</span> },
    {
      key: 'risk', header: 'Likely to expire unsold', align: 'right', sortable: true, sortValue: (r) => r.forecast.unitsAtRiskOfExpiry,
      cell: (r) => <span className={`tabular ${r.forecast.unitsAtRiskOfExpiry > 0 ? 'font-semibold text-warning' : ''}`}>{r.forecast.confidence === 'none' ? '—' : r.forecast.unitsAtRiskOfExpiry.toLocaleString()}</span>,
    },
    { key: 'season', header: 'Seasonality', cell: (r) => <span className="text-xs text-muted-foreground">{r.forecast.seasonality.detail}</span> },
  ]

  return (
    <div className="flex flex-col gap-6">
      {header}

      <Card className="flex flex-col gap-3 border-info/30 bg-info/5 p-5">
        <p className="flex items-start gap-2 text-sm text-foreground">
          <Info className="mt-0.5 size-4 shrink-0 text-info" />
          <span>
            <span className="font-semibold">Forecast — recommendations, not confirmed stock.</span> {data.basis.source} Based on{' '}
            {data.basis.events.toLocaleString()} recorded sale{data.basis.events === 1 ? '' : 's'} across {data.basis.medicinesWithHistory} medicine
            {data.basis.medicinesWithHistory === 1 ? '' : 's'}. {data.basis.note}
          </span>
        </p>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            load({ leadTimeDays: lead, coverDays: cover })
          }}
        >
          <div className="flex flex-col gap-1">
            <Label htmlFor="ins-lead" className="text-xs">Supplier lead time (days)</Label>
            <Input id="ins-lead" type="number" min="0" max="90" value={lead} onChange={(e) => setLead(e.target.value)} className="h-8 w-28" />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="ins-cover" className="text-xs">Stock to hold after delivery (days)</Label>
            <Input id="ins-cover" type="number" min="1" max="180" value={cover} onChange={(e) => setCover(e.target.value)} className="h-8 w-28" />
          </div>
          <Button type="submit" size="sm" variant="outline">Recalculate</Button>
        </form>
      </Card>

      {data.basis.events === 0 ? (
        <EmptyState
          icon={BarChart3}
          title="No recorded sales yet"
          description="Insights are computed only from sales recorded against batch stock. Record sales (or connect your POS) and they will appear here — nothing is estimated without data."
        />
      ) : (
        <>
          <section className="flex flex-col gap-3">
            <h3 className="text-sm font-bold uppercase tracking-wider text-muted-foreground">Reorder suggestions</h3>
            <DataTable
              columns={reorderColumns}
              data={data.reorderSuggestions}
              getRowId={(r) => r.medicineId}
              searchable={false}
              pageSize={8}
              emptyTitle="Nothing to reorder"
              emptyDescription="Every medicine with recorded sales has enough stock for the lead time and cover you set."
            />
          </section>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <MoverList title="Fast-moving" icon={TrendingUp} ids={data.fastMoving} byId={byId} empty="Not enough sales to rank yet." />
            <MoverList title="Slow-moving (in stock, rarely sold)" icon={TrendingDown} ids={data.slowMoving} byId={byId} empty="No slow movers." />
          </div>

          <section className="flex flex-col gap-3">
            <h3 className="text-sm font-bold uppercase tracking-wider text-muted-foreground">Consumption by medicine</h3>
            <DataTable
              columns={allColumns}
              data={data.medicines}
              getRowId={(r) => r.medicineId}
              searchPlaceholder="Search medicine…"
              searchAccessor={(r) => `${r.name} ${r.strength || ''}`}
              pageSize={10}
              emptyTitle="No batch-tracked medicines"
            />
          </section>
        </>
      )}
    </div>
  )
}

function MoverList({ title, icon: Icon, ids, byId, empty }) {
  return (
    <Card className="flex flex-col gap-3 p-5">
      <h3 className="flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-muted-foreground">
        <Icon className="size-4 text-primary" /> {title}
      </h3>
      {ids.length === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-border">
          {ids.slice(0, 8).map((id) => {
            const m = byId[id]
            return (
              <li key={id} className="flex items-center justify-between gap-2 py-2 text-sm">
                <span className="min-w-0 truncate font-medium">{m.name}{m.strength ? <span className="text-muted-foreground"> · {m.strength}</span> : null}</span>
                <span className="whitespace-nowrap text-xs text-muted-foreground">{m.history.consumedLast90Days.toLocaleString()} in 90 d</span>
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}
