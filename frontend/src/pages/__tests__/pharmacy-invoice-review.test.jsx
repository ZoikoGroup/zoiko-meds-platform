// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let role = 'PHARMACY_ADMIN'
vi.mock('@/providers/auth-provider', () => ({ useAuth: () => ({ user: { role } }) }))

const getInvoice = vi.fn()
const updateInvoiceLine = vi.fn()
const approveInvoice = vi.fn()
vi.mock('@/services/inventory-api', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    getInvoice: (...a) => getInvoice(...a),
    getInvoiceDocument: vi.fn(() => new Promise(() => {})),
    getSuppliers: vi.fn(async () => [{ id: 'sup_abc', name: 'ABC Pharma Distributors' }]),
    updateInvoiceLine: (...a) => updateInvoiceLine(...a),
    updateInvoiceHeader: vi.fn(),
    approveInvoice: (...a) => approveInvoice(...a),
    rejectInvoice: vi.fn(),
    addInvoiceLine: vi.fn(),
    deleteInvoiceLine: vi.fn(),
    reExtractInvoice: vi.fn(),
    recordInvoicePayment: vi.fn(),
  }
})
vi.mock('@/services/medicine-api', () => ({ matchMedicines: vi.fn(async () => []) }))
vi.mock('@/lib/api-client', () => ({ apiFetch: vi.fn(), apiFetchBlob: vi.fn() }))

const { default: PharmacyInvoiceReview } = await import('../pharmacy/PharmacyInvoiceReview')

const line = (over = {}) => ({
  id: 'l1', lineNo: 1, rawText: 'DOLO 650 TAB DL2407 06/28 10 20.00', medicineName: 'Dolo', strength: '650 mg', dosageForm: 'Tablet',
  packSize: null, manufacturer: null, batchNumber: 'DL2407', manufacturingDate: null, expiryDate: '2028-06-30', quantity: 10,
  freeQuantity: 0, purchasePrice: '20.0000', sellingPrice: '30.00', taxRate: null, taxAmount: null, lineTotal: '200.00',
  matchStatus: 'MATCHED', medicineId: 'med_dolo', medicine: { id: 'med_dolo', canonicalName: 'Dolo', strength: '650 mg', dosageForm: 'Tablet' },
  candidates: [], uncertainFields: [], excluded: false, batchId: null, issues: [], ...over,
})

const invoice = (over = {}) => ({
  id: 'inv1', status: 'PENDING_REVIEW', source: 'UPLOAD', supplier: { id: 'sup_abc', name: 'ABC Pharma Distributors' },
  supplierId: 'sup_abc', supplierName: 'ABC Pharma Distributors Pvt Ltd', supplierTaxId: null, invoiceNumber: 'INV/2026/0042',
  invoiceDate: '2026-12-07', currency: 'INR', subtotal: null, taxTotal: null, grandTotal: '672.00', headerUncertainFields: [],
  extractionModel: 'gemini', extractionError: null, document: null, duplicateOf: null, issues: [], lines: [line()],
  readyForApproval: true, blockingIssueCount: 0, amountPaid: '0.00', ...over,
})

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/pharmacy/invoices/inv1']}>
      <Routes>
        <Route path="/pharmacy/invoices/:id" element={<PharmacyInvoiceReview />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  role = 'PHARMACY_ADMIN'
})
afterEach(cleanup)

describe('invoice verification screen', () => {
  it('highlights every reading the AI was unsure of', async () => {
    getInvoice.mockResolvedValue(
      invoice({
        readyForApproval: true,
        lines: [line({ uncertainFields: ['batchNumber', 'expiryDate'], issues: [{ field: 'batchNumber', code: 'UNCERTAIN_READING', severity: 'warning', message: 'x' }] })],
      }),
    )
    renderPage()
    const batch = await screen.findByLabelText(/Batch number/)
    expect(batch.className).toMatch(/border-warning/)
    expect(screen.getAllByText('Check')).toHaveLength(2)
    expect(screen.getByText('2 uncertain readings')).toBeTruthy()
    expect(screen.getByLabelText(/Quantity/).className).not.toMatch(/border-warning/)
  })

  it('keeps Approve disabled while issues remain, and says how many', async () => {
    getInvoice.mockResolvedValue(
      invoice({
        readyForApproval: false,
        blockingIssueCount: 1,
        lines: [line({ matchStatus: 'NOT_FOUND', medicineId: null, medicine: null, issues: [{ field: 'medicineId', code: 'MEDICINE_UNMATCHED', severity: 'error', message: 'This medicine is not matched to the catalogue.' }] })],
      }),
    )
    renderPage()
    const approve = await screen.findByRole('button', { name: /Approve & add stock/ })
    expect(approve.disabled).toBe(true)
    expect(screen.getByText('1 issue to resolve')).toBeTruthy()
    expect(screen.getByText('This medicine is not matched to the catalogue.')).toBeTruthy()
    expect(screen.getByText(/medicines are never created from an invoice/)).toBeTruthy()
  })

  it('lets a manager approve a ready invoice, once confirmed', async () => {
    getInvoice.mockResolvedValue(invoice())
    approveInvoice.mockResolvedValue(invoice({ status: 'APPROVED', readyForApproval: false }))
    renderPage()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /Approve & add stock/ }))
    expect(screen.getByText(/1 line — 10 units — will be received/)).toBeTruthy()
    expect(approveInvoice).not.toHaveBeenCalled()
    const confirm = screen.getAllByRole('button', { name: /Approve & add stock/ }).at(-1)
    await user.click(confirm)
    await waitFor(() => expect(approveInvoice).toHaveBeenCalledWith('inv1', { registerSupplier: false }))
  })

  it('shows staff no approve or reject controls — only a manager can add the stock', async () => {
    role = 'PHARMACY_STAFF'
    getInvoice.mockResolvedValue(invoice())
    renderPage()
    await screen.findByText(/A pharmacy manager approves it before stock is added/)
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Reject/ })).toBeNull()
    // Staff can still correct the readings.
    expect(screen.getByLabelText(/Batch number/).disabled).toBe(false)
  })

  it('warns loudly about a duplicate of an approved invoice', async () => {
    getInvoice.mockResolvedValue(
      invoice({ readyForApproval: false, blockingIssueCount: 1, duplicateOf: { id: 'inv0', status: 'APPROVED', invoiceNumber: 'INV/2026/0042' } }),
    )
    renderPage()
    expect(await screen.findByText(/would add the same stock twice/)).toBeTruthy()
    expect(screen.getByRole('link', { name: /Open the other copy/ }).getAttribute('href')).toBe('/pharmacy/invoices/inv0')
  })

  it('makes the reviewer choose between ambiguous catalogue candidates', async () => {
    getInvoice.mockResolvedValue(
      invoice({
        readyForApproval: false,
        blockingIssueCount: 1,
        lines: [
          line({
            matchStatus: 'AMBIGUOUS', medicineId: null, medicine: null, medicineName: 'Pan D',
            candidates: [{ id: 'med_pand40', brandName: 'Pan D', strength: '40 mg' }, { id: 'med_pandsr', brandName: 'Pan D SR', strength: '40 mg' }],
          }),
        ],
      }),
    )
    updateInvoiceLine.mockResolvedValue(invoice())
    renderPage()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Pan D SR · 40 mg' }))
    await waitFor(() => expect(updateInvoiceLine).toHaveBeenCalledWith('inv1', 'l1', { medicineId: 'med_pandsr' }))
  })

  it('is read-only once approved', async () => {
    getInvoice.mockResolvedValue(invoice({ status: 'APPROVED', readyForApproval: false, lines: [line({ batchId: 'b1' })] }))
    renderPage()
    expect((await screen.findByLabelText(/Batch number/)).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull()
    expect(screen.getByText('Received')).toBeTruthy()
  })
})
