import { apiFetch } from '@/lib/api-client'

// Patient portal endpoints (backend: modules/me). All require a JWT and are
// scoped to the authenticated user. Availability is a governed confidence band.

function qs(params = {}) {
  const search = new URLSearchParams()
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') search.set(k, v)
  })
  const str = search.toString()
  return str ? `?${str}` : ''
}

// --- Search & pharmacies -------------------------------------------------
export const searchMedicines = (params) => apiFetch(`/me/search${qs(params)}`)

/** Verified pharmacies near `params` (lat/lng or city, plus a km radius). */
export const listNearbyPharmacies = (params) => apiFetch(`/me/pharmacies${qs(params)}`)

// --- Dashboard -----------------------------------------------------------
/** `params` is the caller's location, which featured medicines are measured from. */
export const getUserOverview = (params) => apiFetch(`/me/overview${qs(params)}`)

// --- Saved medicines -----------------------------------------------------
/**
 * The medicines this patient follows, each with the verified pharmacies near
 * them that stock it. `params` carries the caller's location (lat/lng or city,
 * plus a km radius) — without it the API returns the pharmacies with no
 * distances rather than measuring from a fixed point.
 */
export const listSaved = (params) => apiFetch(`/me/saved${qs(params)}`)

/**
 * Save a medicine.
 *
 * Accepts a bare MediBase id, or `{ id, name }` for a medicine the catalog does
 * not hold yet — those are stored by name and linked to a governed identity the
 * first time a verified pharmacy stocks them.
 */
export const saveMedicine = (medicine) => {
  const body =
    typeof medicine === 'string'
      ? { medicineId: medicine }
      : { medicineId: medicine?.id ?? undefined, name: medicine?.name }
  return apiFetch('/me/saved', { method: 'POST', body })
}

export const updateSavedMedicineAlerts = (medicineId, alertsEnabled) =>
  apiFetch(`/me/saved/${encodeURIComponent(medicineId)}/alerts`, {
    method: 'PATCH',
    body: { alertsEnabled },
  })

/** `key` is a MediBase id, or the medicine name for an off-catalog save. */
export const unsaveMedicine = (key) =>
  apiFetch(`/me/saved/${encodeURIComponent(key)}`, { method: 'DELETE' })

// --- Alert preferences ---------------------------------------------------
export const getAlertPreferences = () => apiFetch('/me/alerts')

export const updateAlertPreferences = (body) =>
  apiFetch('/me/alerts', { method: 'PATCH', body })
