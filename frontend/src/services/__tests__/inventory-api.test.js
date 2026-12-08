import { beforeEach, describe, expect, it, vi } from 'vitest'

const apiFetch = vi.fn()
const apiFetchBlob = vi.fn()
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args) => apiFetch(...args),
  apiFetchBlob: (...args) => apiFetchBlob(...args),
}))

const api = await import('../inventory-api')

describe('inventory API client', () => {
  beforeEach(() => apiFetch.mockResolvedValue({ id: 'x' }))

  it('calls the batch inventory endpoints, leaving /pharmacies/inventory untouched', async () => {
    await api.getStock({ filter: 'low', search: '' })
    expect(apiFetch).toHaveBeenLastCalledWith('/inventory/stock?filter=low', undefined)
    await api.getMovements({ type: 'RECEIPT', take: 50 })
    expect(apiFetch).toHaveBeenLastCalledWith('/inventory/movements?type=RECEIPT&take=50', undefined)
    await api.lookupCode('8901234567890')
    expect(apiFetch).toHaveBeenLastCalledWith('/inventory/lookup?code=8901234567890', undefined)
    expect(apiFetch.mock.calls.every(([path]) => path.startsWith('/inventory/'))).toBe(true)
  })

  it('sends deductions with the caller\'s idempotency key, unchanged', async () => {
    const body = { idempotencyKey: 'sale-1', referenceType: 'SALE', lines: [{ medicineId: 'm', quantity: 2 }] }
    await api.createDeduction(body)
    expect(apiFetch).toHaveBeenLastCalledWith('/inventory/deductions', { method: 'POST', body })
  })

  it('uploads invoices as multipart form data under "file"', async () => {
    const file = new Blob(['%PDF-1.7'], { type: 'application/pdf' })
    await api.uploadInvoice(file)
    const [path, opts] = apiFetch.mock.calls.at(-1)
    expect(path).toBe('/inventory/invoices/upload')
    expect(opts.method).toBe('POST')
    expect(opts.body).toBeInstanceOf(FormData)
    expect(opts.body.get('file')).toBeTruthy()
  })

  it('only asks to register a supplier when told to', async () => {
    await api.approveInvoice('inv1')
    expect(apiFetch).toHaveBeenLastCalledWith('/inventory/invoices/inv1/approve', { method: 'POST', body: {} })
    await api.approveInvoice('inv1', { registerSupplier: true })
    expect(apiFetch).toHaveBeenLastCalledWith('/inventory/invoices/inv1/approve', { method: 'POST', body: { registerSupplier: true } })
  })

  it('escapes ids in paths', async () => {
    await api.getInvoice('a/b')
    expect(apiFetch).toHaveBeenLastCalledWith('/inventory/invoices/a%2Fb', undefined)
  })

  it('maps "not linked to a pharmacy" to the error the portal pages already handle', async () => {
    apiFetch.mockRejectedValueOnce(new Error('Your account is not linked to a pharmacy yet.'))
    await expect(api.getInventoryDashboard()).rejects.toMatchObject({ notLinked: true })
  })

  it('fetches the invoice file as a blob, with the session', async () => {
    apiFetchBlob.mockResolvedValue(new Blob(['x']))
    await api.getInvoiceDocument('inv1')
    expect(apiFetchBlob).toHaveBeenCalledWith('/inventory/invoices/inv1/document')
  })
})

describe('inventory helpers', () => {
  it('treats only pharmacy managers (and the platform owner) as inventory managers', () => {
    expect(api.isInventoryManager('PHARMACY_ADMIN')).toBe(true)
    expect(api.isInventoryManager('SUPER_ADMIN')).toBe(true)
    expect(api.isInventoryManager('PHARMACY_STAFF')).toBe(false)
    expect(api.isInventoryManager('PUBLIC')).toBe(false)
    expect(api.isInventoryManager(undefined)).toBe(false)
  })

  it('finds uncertain fields and orders issues errors-first', () => {
    expect(api.isUncertain({ uncertainFields: ['batchNumber'] }, 'batchNumber')).toBe(true)
    expect(api.isUncertain({ uncertainFields: [] }, 'batchNumber')).toBe(false)
    expect(api.isUncertain(null, 'x')).toBe(false)
    const issues = [
      { field: 'expiryDate', code: 'EXPIRY_SHORT', severity: 'warning' },
      { field: 'expiryDate', code: 'EXPIRY_PASSED', severity: 'error' },
      { field: 'quantity', code: 'QUANTITY_MISSING', severity: 'error' },
    ]
    expect(api.issuesFor(issues, 'expiryDate').map((i) => i.code)).toEqual(['EXPIRY_PASSED', 'EXPIRY_SHORT'])
  })

  it('counts blocking issues across header and lines', () => {
    expect(
      api.blockingCount({
        issues: [{ severity: 'error' }, { severity: 'warning' }],
        lines: [{ issues: [{ severity: 'error' }, { severity: 'error' }] }, { issues: [] }],
      }),
    ).toBe(3)
    expect(api.blockingCount(null)).toBe(0)
  })

  it('computes days to expiry in UTC calendar days', () => {
    const now = new Date('2026-12-08T23:30:00Z')
    expect(api.daysUntil('2026-12-08', now)).toBe(0)
    expect(api.daysUntil('2026-12-18', now)).toBe(10)
    expect(api.daysUntil('2026-12-07', now)).toBe(-1)
    expect(api.daysUntil(null)).toBeNull()
  })

  it('makes a distinct idempotency key per attempt', () => {
    const keys = new Set(Array.from({ length: 50 }, () => api.newIdempotencyKey('sale')))
    expect(keys.size).toBe(50)
    expect([...keys].every((k) => k.startsWith('sale-'))).toBe(true)
  })

  it('explains an insufficient-stock refusal', () => {
    const err = Object.assign(new Error('Conflict'), {
      body: { code: 'INSUFFICIENT_STOCK', available: 2, message: 'Only 2 sellable units of Dolo 650 mg are in stock.' },
    })
    expect(api.describeStockError(err)).toBe('Only 2 sellable units of Dolo 650 mg are in stock.')
    expect(api.describeStockError(new Error('Network down'))).toBe('Network down')
  })

  it('never formats a missing amount as zero', () => {
    expect(api.formatMoney(null)).toBe('—')
    expect(api.formatMoney('')).toBe('—')
    expect(api.formatMoney('12.5')).toMatch(/12\.50/)
  })
})
