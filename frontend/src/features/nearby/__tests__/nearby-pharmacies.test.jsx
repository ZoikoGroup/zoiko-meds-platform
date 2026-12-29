// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

/**
 * "Nearby verified pharmacies" has to mean nearby. The dashboard asked for the
 * list without saying where the patient was, so someone in Hyderabad was shown
 * a pharmacy in Anantapur with "km · —" for its distance.
 */

const listMock = vi.hoisted(() => vi.fn())
vi.mock('@/services/user-api', () => ({ listNearbyPharmacies: (...args) => listMock(...args) }))

const { LanguageProvider } = await import('@/providers/language-provider')
const { NearbyPharmacies } = await import('../nearby-pharmacies')

const pharmacy = (over = {}) => ({
  id: 'ph_1',
  name: 'Yaswanth Medi Store',
  address: 'Miyapur, Hyderabad',
  confidence: 'high',
  distance: 0.6,
  approximate: false,
  open: true,
  phone: '+91 98765 43210',
  updated: '1 hr ago',
  latitude: 17.49,
  longitude: 78.35,
  ...over,
})

const LOCATION = 'Serilingampally, Telangana'
const onSetLocation = vi.fn()
const show = (location = LOCATION) =>
  render(<NearbyPharmacies location={location} onSetLocation={onSetLocation} />, { wrapper: LanguageProvider })

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('zoiko-user-loc', LOCATION)
  listMock.mockReset()
  onSetLocation.mockReset()
})
afterEach(cleanup)

describe('nearby verified pharmacies', () => {
  it('asks for pharmacies around the patient, within the default radius', async () => {
    listMock.mockResolvedValue([pharmacy()])
    show()

    expect(await screen.findByText('0.6 km')).toBeTruthy()
    expect(listMock).toHaveBeenCalledWith({ city: LOCATION, maxDistance: 15 })
  })

  it('says none are nearby rather than showing distant ones', async () => {
    listMock.mockResolvedValue([])
    show()

    expect(await screen.findByText('No verified pharmacies nearby')).toBeTruthy()
    expect(screen.getByText(/within 15 km/)).toBeTruthy()
  })

  it('asks for a location, and loads nothing, when none is set', async () => {
    show('')

    await userEvent.setup().click(screen.getByRole('button', { name: 'Set location' }))
    expect(onSetLocation).toHaveBeenCalled()
    expect(listMock).not.toHaveBeenCalled()
  })

  it('reports a failed load instead of claiming none are nearby, and can retry', async () => {
    listMock.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([pharmacy()])
    show()

    expect(await screen.findByText('Nearby pharmacies could not be loaded')).toBeTruthy()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Yaswanth Medi Store')).toBeTruthy()
  })

  it('words a missing distance, and offers no call button without a number', async () => {
    listMock.mockResolvedValue([pharmacy({ distance: null, phone: '' })])
    show()

    expect(await screen.findByText('Distance unavailable')).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Call' })).toBeNull()
  })

  it.each(['low', 'unknown'])('does not call a whole pharmacy out of stock on a %s band', async (confidence) => {
    listMock.mockResolvedValue([pharmacy({ confidence })])
    show()

    expect(await screen.findByText(/Confirm with the pharmacy before visiting/)).toBeTruthy()
    expect(screen.queryByText(/out of stock/i)).toBeNull()
  })

  it('keeps a long list short until asked', async () => {
    listMock.mockResolvedValue(
      Array.from({ length: 8 }, (_, i) => pharmacy({ id: `ph_${i}`, name: `Pharmacy ${i}` })),
    )
    show()

    await screen.findByText('Pharmacy 0')
    expect(screen.queryByText('Pharmacy 7')).toBeNull()
    await userEvent.setup().click(screen.getByRole('button', { name: /show all \(8\)/i }))
    expect(screen.getByText('Pharmacy 7')).toBeTruthy()
  })
})
