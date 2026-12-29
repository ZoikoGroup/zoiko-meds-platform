// ZoikoSignal™ — patient medicine-availability notification service.
//
// Backed by the real API (backend: modules/me/signal). Notifications are
// generated server-side from the patient's saved-medicine availability signals
// and dispatched platform broadcasts; read / dismissed / archived state and
// notification settings persist per-user. The exported shapes match what the
// ZoikoSignal page, home widget and cards render.

import { apiFetch } from '@/lib/api-client'
import { userLocationParams } from '@/lib/user-location'

// Which notification types count as "safety" for the filter tab.
export const SAFETY_TYPES = ['recall', 'safety']

// ---------------------------------------------------------------------------
// Read APIs
// ---------------------------------------------------------------------------
/**
 * Saved medicines with their current availability status.
 *
 * The caller's location goes with the request: each row names the nearest
 * pharmacy, and "nearest" is only meaningful relative to the patient. Without a
 * stored location the API names the pharmacy and omits the distance rather than
 * measuring from a fixed point.
 */
export function listSavedStatus() {
  return apiFetch(`/me/signal/saved-status${locationQuery()}`)
}

/** The stored location as a query string, or '' when none is set. */
function locationQuery() {
  const params = new URLSearchParams(
    Object.entries(userLocationParams()).map(([k, v]) => [k, String(v)]),
  ).toString()
  return params ? `?${params}` : ''
}

/** How many notification cards one page of ZoikoSignal shows. */
export const NOTIFICATIONS_PAGE_SIZE = 10

/**
 * The patient's active notifications.
 *
 * Called with no arguments it answers with the whole list, as an array — the
 * shape the nav badge and the patient notifications page read, and the shape
 * this has always had. Called with a page it answers with one:
 *
 *   { items, filter, page, pageSize, pageCount, total, counts }
 *
 * `counts` describes the whole set rather than the page, which is what the
 * filter chips above the list need: they read "All 113 · Unread 47", and a
 * client counting the ten rows it was sent could only ever say ten.
 */
export function listNotifications(page) {
  if (!page) return apiFetch(`/me/signal/notifications${locationQuery()}`)

  const params = new URLSearchParams({
    ...userLocationParams(),
    page: String(page.page ?? 1),
    pageSize: String(page.pageSize ?? NOTIFICATIONS_PAGE_SIZE),
    filter: page.filter ?? 'all',
  })
  return apiFetch(`/me/signal/notifications?${params.toString()}`)
}

// Prominent, actionable alerts shown as cards at the top of the page. Sent with
// the patient's location, like every read here, so an alert is raised for the
// same medicines the cards below show as out of stock or limited.
export function listActiveAlerts() {
  return apiFetch(`/me/signal/alerts${locationQuery()}`)
}

/**
 * The counters above the saved-medicine cards.
 *
 * Sent with the same location as the cards themselves: "running low" counts the
 * medicines those cards band, and both are scoped to the patient's radius. Sent
 * without it, the tile counted every saved medicine low anywhere in the network
 * and disagreed with the list right underneath it.
 */
export function getSignalSummary() {
  return apiFetch(`/me/signal/summary${locationQuery()}`)
}

// Lightweight, fast summary for the sidebar unread badge + home widget.
export function getSignalDigest() {
  return apiFetch(`/me/signal/digest${locationQuery()}`)
}

export function getNotificationSettings() {
  return apiFetch('/me/signal/settings')
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------
export function updateNotificationSettings(patch) {
  return apiFetch('/me/signal/settings', { method: 'PATCH', body: patch })
}

export function markRead(id) {
  return apiFetch(`/me/signal/notifications/${id}/read`, { method: 'POST' })
}

export function markAllRead() {
  return apiFetch('/me/signal/notifications/read-all', { method: 'POST' })
}

export function dismissNotification(id) {
  return apiFetch(`/me/signal/notifications/${id}/dismiss`, { method: 'POST' })
}

export function archiveNotification(id) {
  return apiFetch(`/me/signal/notifications/${id}/archive`, { method: 'POST' })
}

export function setMedicinePriority(id, priority) {
  return apiFetch(`/me/signal/saved/${id}/priority`, {
    method: 'POST',
    body: { priority: String(priority).toUpperCase() },
  })
}
