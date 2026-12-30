import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ShieldCheck } from 'lucide-react'
import { apiFetch } from '@/lib/api-client'

// Public account-deletion page. Its address goes in Play Console > Data safety,
// so it must open without signing in and name the app.

const CONTACT = 'privacy@zoikomeds.com'

const TYPES = [
  ['DELETE_ACCOUNT', 'Delete my account and its data'],
  ['DELETE_DATA', 'Delete some data, but keep my account'],
  ['COPY_DATA', 'A copy of my personal data'],
  ['CORRECT_DATA', 'Correct my personal data'],
]

const field = 'w-full rounded-lg border border-border bg-card px-3 py-3 text-sm text-foreground'
const label = 'text-xs font-semibold uppercase tracking-wide text-muted-foreground'
const card = 'rounded-2xl border border-border bg-card p-5 sm:p-6'

export default function DeleteAccount() {
  const [form, setForm] = useState({ email: '', requestType: 'DELETE_ACCOUNT', accountType: 'PATIENT', note: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [reference, setReference] = useState('')
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))

  async function submit(e) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const res = await apiFetch('/privacy-requests', { method: 'POST', auth: false, body: form })
      setReference(res.reference)
    } catch (err) {
      setError(err?.message || `We could not send your request. Please email ${CONTACT} instead.`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="min-h-dvh bg-background">
      <header className="bg-[#0b1324] px-4 pb-10 pt-8 text-white">
        <div className="mx-auto flex max-w-2xl flex-col gap-3">
          <div className="flex items-center justify-between">
            <Link to="/" className="text-lg font-bold">ZoikoMeds</Link>
            <Link to="/privacy" className="rounded-lg border border-white/20 px-3 py-2 text-xs font-semibold">Privacy policy</Link>
          </div>
          <p className="mt-4 text-xs font-semibold uppercase tracking-widest text-[#5eead4]">Privacy Center</p>
          <h1 className="flex items-center gap-2 text-2xl font-bold sm:text-3xl">
            <ShieldCheck className="size-7 shrink-0" /> Delete your ZoikoMeds account
          </h1>
          <p className="text-sm text-white/70">
            Ask us to delete your account and data, or get a copy of it, with or without signing in.
          </p>
        </div>
      </header>

      <div className="mx-auto flex max-w-2xl flex-col gap-5 px-4 py-8">
        <section className={card}>
          {reference ? (
            <div role="status" className="flex flex-col gap-2">
              <h2 className="text-lg font-semibold text-foreground">Request received</h2>
              <p className="text-sm text-muted-foreground">
                Your reference is <strong className="text-foreground">{reference}</strong>. Keep it. We will email you to
                confirm the account is yours, and act within 30 days. Your account stays active until then.
              </p>
            </div>
          ) : (
            <form onSubmit={submit} className="flex flex-col gap-4">
              <h2 className="text-lg font-semibold text-foreground">Make a request</h2>
              <label className="flex flex-col gap-1.5">
                <span className={label}>Email you sign in with</span>
                <input className={field} type="email" required maxLength={254} placeholder="you@example.com" value={form.email} onChange={set('email')} />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className={label}>What you are asking for</span>
                <select className={field} value={form.requestType} onChange={set('requestType')}>
                  {TYPES.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
                </select>
              </label>
              <label className="flex flex-col gap-1.5">
                <span className={label}>Account type</span>
                <select className={field} value={form.accountType} onChange={set('accountType')}>
                  <option value="PATIENT">Patient</option>
                  <option value="PHARMACY">Pharmacy</option>
                </select>
              </label>
              <label className="flex flex-col gap-1.5">
                <span className={label}>Anything we should know (optional)</span>
                <textarea className={field} rows={3} maxLength={1000} placeholder="Do not include passwords or medical details." value={form.note} onChange={set('note')} />
              </label>
              {error && <p role="alert" className="text-sm text-danger">{error}</p>}
              <button type="submit" disabled={busy} className="min-h-11 self-start rounded-lg bg-[#0b1324] px-5 text-sm font-semibold text-white disabled:opacity-60 dark:bg-white dark:text-[#0b1324]">
                {busy ? 'Sending…' : 'Submit request'}
              </button>
            </form>
          )}
        </section>

        <section className={`${card} flex flex-col gap-3 text-sm leading-relaxed text-muted-foreground`}>
          <h2 className="text-lg font-semibold text-foreground">What happens to your data</h2>
          <p><strong className="text-foreground">Deleted:</strong> account, name, email, phone, saved medicines, alerts and search history.</p>
          <p>
            <strong className="text-foreground">Kept:</strong> pharmacy licence and verification records, which we must keep
            while a pharmacy is operating, and the audit records our governance policy requires.
          </p>
          <p>
            You can also email <a className="font-medium text-teal underline" href={`mailto:${CONTACT}`}>{CONTACT}</a> from
            your account's address.
          </p>
        </section>
      </div>
    </main>
  )
}
