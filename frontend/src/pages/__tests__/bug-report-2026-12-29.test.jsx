// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'

/** Screens changed for the 29 December 2026 bug report. */

const auth = vi.hoisted(() => ({ current: null }))
const notifications = vi.hoisted(() => vi.fn())
const inventory = vi.hoisted(() => vi.fn())
const overview = vi.hoisted(() => vi.fn())

vi.mock('@/providers/auth-provider', () => ({ useAuth: () => auth.current }))
vi.mock('@/providers/theme-provider', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }) }))
vi.mock('@/components/shared/email-second-factor-card', () => ({ EmailSecondFactorCard: () => null }))
vi.mock('@/services/patient-notifications-api', () => ({
  getPatientNotifications: (...args) => notifications(...args),
  markPatientNotificationRead: vi.fn(),
  markAllPatientNotificationsRead: vi.fn(),
}))
vi.mock('@/services/signal-api', () => ({
  getSignalDigest: async () => ({ unread: 0, alerts: [] }),
}))
vi.mock('@/services/user-api', () => ({
  getUserOverview: (...args) => overview(...args),
  listNearbyPharmacies: async () => [],
}))
vi.mock('@/services/pharmacy-api', () => ({
  getInventory: (...args) => inventory(...args),
  updateAvailability: vi.fn(),
}))

const { LanguageProvider } = await import('@/providers/language-provider')
const { default: UserProfile } = await import('../UserProfile')
const { default: UserNotifications } = await import('../UserNotifications')
const { default: UserHome } = await import('../UserHome')
const { default: PharmacyAvailability } = await import('../pharmacy/PharmacyAvailability')
const { UserLayout } = await import('@/layouts/user-layout')
const { SavedMedicineCard } = await import('@/features/signal/saved-medicine-card')

const show = (ui) => render(<MemoryRouter><LanguageProvider>{ui}</LanguageProvider></MemoryRouter>)
const logout = vi.fn()

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('zoiko-loc-permission', 'granted')
  logout.mockReset()
  auth.current = {
    user: { name: 'Asha', email: 'asha@example.com', phone: '+919876543210', initials: 'A' },
    logout,
    updateProfile: vi.fn(),
    changePassword: vi.fn(),
  }
  notifications.mockResolvedValue([])
  overview.mockResolvedValue({ summary: {}, featured: [], recentSearches: [] })
})
afterEach(cleanup)

describe('BUG-10: Save changes', () => {
  it('is enabled only while a detail differs from the account', async () => {
    const user = userEvent.setup()
    show(<UserProfile />)
    const save = screen.getByRole('button', { name: 'Save changes' })
    expect(save.disabled).toBe(true)

    await user.type(screen.getByLabelText('Full name'), 'x')
    expect(save.disabled).toBe(false)
    await user.type(screen.getByLabelText('Full name'), '{Backspace}')
    expect(save.disabled).toBe(true)

    await user.type(screen.getByLabelText('Phone'), '{Backspace}')
    expect(save.disabled).toBe(false)
  })
})

describe('BUG-11: Sign Out', () => {
  it('asks first, and stays signed in on Cancel', async () => {
    const user = userEvent.setup()
    show(<UserLayout />)

    await user.click(screen.getByRole('button', { name: 'Sign Out' }))
    expect(screen.getByText('Are you sure you want to sign out?')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(logout).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Sign Out' }))
    await user.click(screen.getByRole('dialog').querySelector('[data-slot=dialog-footer] button:last-child'))
    expect(logout).toHaveBeenCalledTimes(1)
  })
})

describe('BUG-7: notification icons', () => {
  it('gives each kind of stock alert its ZoikoSignal icon', async () => {
    const row = (subType) => ({ id: subType, type: 'stock', subType, title: subType, message: '', when: '', unread: false })
    notifications.mockResolvedValue([row('running-low'), row('limited'), row('back-in-stock')])
    const { container } = show(<UserNotifications />)

    await screen.findByText('limited')
    expect(container.querySelector('.lucide-trending-down')).toBeTruthy()
    expect(container.querySelector('.lucide-triangle-alert')).toBeTruthy()
    expect(container.querySelector('.lucide-package-check')).toBeTruthy()
    expect(container.querySelector('.lucide-trending-up')).toBeNull()
  })
})

describe('BUG-6 and BUG-8: saved medicine card', () => {
  const med = {
    id: 'm', name: 'Moov', generic: 'Topical', strength: '30 g', priority: 'medium', updated: 'just now',
    nearest: { name: 'yaswanth MEDI store', distance: 5.2 },
  }

  it('reads Out of Stock, with no estimate, when the pharmacy said so', () => {
    show(<SavedMedicineCard med={{ ...med, status: 'running-low', estDuration: null }} />)
    expect(screen.getByText('Out of Stock')).toBeTruthy()
    expect(screen.queryByText(/running low/i)).toBeNull()
    expect(screen.queryByText('Expected to stay in stock')).toBeNull()
  })

  it('says what the estimate means when there is one', () => {
    show(<SavedMedicineCard med={{ ...med, status: 'available', estDuration: '2+ weeks' }} />)
    expect(screen.getByText('Expected to stay in stock')).toBeTruthy()
    expect(screen.getByText('2+ weeks')).toBeTruthy()
  })
})

describe('BUG-9: pharmacy availability buttons', () => {
  it('spells out "Out of Stock"', async () => {
    inventory.mockResolvedValue([
      { id: '1', name: 'Moov', generic: 'Topical', strength: '30 g', status: 'available', confidence: 'high', updated: 'now' },
    ])
    show(<PharmacyAvailability />)
    expect(await screen.findByRole('button', { name: 'Out of Stock' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Limited' })).toBeTruthy()
  })
})

describe('BUG-14, 15, 18 and 20: dashboard', () => {
  it('has no static map, no stray separator and no bare dash', async () => {
    localStorage.setItem('zoiko-user-loc', 'Serilingampally, Telangana')
    overview.mockResolvedValue({
      summary: {},
      recentSearches: [],
      featured: [
        { id: 'a', name: 'Insulin Glargine', generic: 'Insulin Glargine', strength: '', confidence: 'high', pharmacy: 'Zoiko Group Pharmacy', distance: null, updated: 'now' },
        { id: 'b', name: 'Dolo 650', generic: 'Paracetamol', strength: '650 mg', confidence: 'high', pharmacy: 'Zoiko Group Pharmacy', distance: 4.2, updated: 'now' },
      ],
    })
    show(<UserHome />)

    expect(await screen.findByText('Distance unavailable')).toBeTruthy()
    expect(screen.getByText('Distance: 4.2 km')).toBeTruthy()
    expect(screen.getByText('Paracetamol · 650 mg')).toBeTruthy()
    expect(screen.queryByText(/·\s*$/)).toBeNull()
    expect(screen.queryByRole('img', { name: /map/i })).toBeNull()
    await waitFor(() =>
      expect(overview).toHaveBeenCalledWith({ city: 'Serilingampally, Telangana', maxDistance: 15 }),
    )
  })
})
