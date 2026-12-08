import { useEffect, useId, useRef, useState } from 'react'
import { Loader2, Search, X } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { matchMedicines } from '@/services/medicine-api'
import { cn } from '@/lib/utils'

/**
 * Choose a medicine from the MediBase catalogue.
 *
 * Selection only — it never creates a medicine. A line or batch can only be
 * tied to an identity patients already search, which is what keeps invoice
 * stock from inventing catalogue records.
 */
export function MedicinePicker({ value, onChange, placeholder = 'Search the medicine catalogue…', autoFocus, invalid, id }) {
  const generatedId = useId()
  const inputId = id || generatedId
  const [query, setQuery] = useState('')
  const [results, setResults] = useState([])
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const seq = useRef(0)

  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) {
      setResults([])
      setLoading(false)
      return undefined
    }
    const mine = ++seq.current
    setLoading(true)
    const timer = setTimeout(() => {
      matchMedicines(q, 8)
        .then((rows) => {
          if (mine !== seq.current) return
          setResults(rows || [])
          setError('')
        })
        .catch(() => {
          if (mine !== seq.current) return
          setResults([])
          setError('The catalogue could not be searched. Try again.')
        })
        .finally(() => mine === seq.current && setLoading(false))
    }, 250)
    return () => clearTimeout(timer)
  }, [query])

  if (value) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm">
        <span className="min-w-0 truncate">
          <span className="font-semibold text-foreground">{value.name}</span>
          {value.strength && <span className="text-muted-foreground"> · {value.strength}</span>}
          {value.form && <span className="text-muted-foreground"> · {value.form}</span>}
        </span>
        <button
          type="button"
          onClick={() => onChange(null)}
          className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          aria-label={`Clear ${value.name}`}
        >
          <X className="size-3.5" />
        </button>
      </div>
    )
  }

  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
      <Input
        id={inputId}
        value={query}
        autoFocus={autoFocus}
        onChange={(e) => {
          setQuery(e.target.value)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        placeholder={placeholder}
        className={cn('pl-9', invalid && 'border-danger')}
        role="combobox"
        aria-expanded={open && results.length > 0}
        aria-controls={`${inputId}-list`}
        aria-autocomplete="list"
      />
      {loading && <Loader2 className="absolute right-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden />}
      {open && query.trim().length >= 2 && !loading && (
        <ul
          id={`${inputId}-list`}
          role="listbox"
          className="absolute z-50 mt-1 max-h-64 w-full overflow-auto rounded-lg border border-border bg-popover p-1 shadow-card"
        >
          {error && <li className="px-3 py-2 text-xs text-danger">{error}</li>}
          {!error && results.length === 0 && (
            <li className="px-3 py-2 text-xs text-muted-foreground">
              No catalogue medicine matches “{query.trim()}”. Check the spelling or search by generic name.
            </li>
          )}
          {results.map((m) => (
            <li key={m.id} role="option" aria-selected={false}>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onChange(m)
                  setQuery('')
                  setOpen(false)
                }}
                className="flex w-full flex-col items-start rounded-md px-3 py-2 text-left text-sm hover:bg-accent"
              >
                <span className="font-semibold text-foreground">
                  {m.name}
                  {m.strength && <span className="font-normal text-muted-foreground"> · {m.strength}</span>}
                </span>
                <span className="text-xs text-muted-foreground">
                  {[m.generic, m.form, m.manufacturer].filter(Boolean).join(' · ') || 'MediBase identity'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
