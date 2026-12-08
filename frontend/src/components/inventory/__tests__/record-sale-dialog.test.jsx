// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const createDeduction = vi.fn()
vi.mock('@/services/inventory-api', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, createDeduction: (...a) => createDeduction(...a) }
})
vi.mock('@/services/medicine-api', () => ({ matchMedicines: vi.fn(async () => []) }))
vi.mock('@/lib/api-client', () => ({ apiFetch: vi.fn(), apiFetchBlob: vi.fn() }))

const { RecordSaleDialog } = await import('../stock-dialogs')

afterEach(cleanup)

const DOLO = { id: 'med_dolo', name: 'Dolo', strength: '650 mg' }

describe('Record sale', () => {
  it('retries with the same idempotency key, so a dropped response never deducts twice', async () => {
    createDeduction
      .mockRejectedValueOnce(new Error('Unable to reach the ZoikoMeds API. Please check your connection and try again.'))
      .mockResolvedValueOnce({ id: 'd1', allocations: [{ quantity: 3 }] })
    const onSaved = vi.fn()
    render(<RecordSaleDialog open onOpenChange={() => {}} initialMedicine={DOLO} onSaved={onSaved} />)
    const user = userEvent.setup()

    await user.type(screen.getByLabelText('Units'), '3')
    await user.click(screen.getByRole('button', { name: /Deduct stock/ }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /Deduct stock/ }))

    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    const [first, second] = createDeduction.mock.calls.map(([body]) => body)
    expect(second.idempotencyKey).toBe(first.idempotencyKey)
    expect(first).toEqual(expect.objectContaining({ referenceType: 'SALE', lines: [{ medicineId: 'med_dolo', quantity: 3 }] }))
  })

  it('shows the server\'s insufficient-stock explanation and deducts nothing locally', async () => {
    createDeduction.mockRejectedValueOnce(
      Object.assign(new Error('Conflict'), { body: { code: 'INSUFFICIENT_STOCK', available: 2, message: 'Only 2 sellable units of Dolo 650 mg are in stock.' } }),
    )
    const onSaved = vi.fn()
    render(<RecordSaleDialog open onOpenChange={() => {}} initialMedicine={DOLO} onSaved={onSaved} />)
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Units'), '5')
    await user.click(screen.getByRole('button', { name: /Deduct stock/ }))
    expect((await screen.findByRole('alert')).textContent).toContain('Only 2 sellable units')
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('refuses a non-whole quantity before calling the server', async () => {
    render(<RecordSaleDialog open onOpenChange={() => {}} initialMedicine={DOLO} onSaved={vi.fn()} />)
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Units'), '1.5')
    await user.click(screen.getByRole('button', { name: /Deduct stock/ }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/whole number/)
    expect(createDeduction).not.toHaveBeenCalled()
  })
})
