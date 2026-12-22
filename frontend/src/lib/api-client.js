// Thin fetch wrapper for the ZoikoMeds API. Handles the base URL, JSON
// encoding, bearer-token auth, and normalizing Nest error responses.

// Resolve the API base URL. Vite inlines env at build time, so a missing
// VITE_API_BASE_URL in a production build defaults to the same-origin
// internal proxy route "/internal"; local dev also uses "/internal" proxied via Vite.
function resolveApiBaseUrl() {
  const configured = import.meta.env.VITE_API_BASE_URL
  if (configured) return configured
  return '/internal'
}

const BASE_URL = resolveApiBaseUrl()
const TOKEN_KEY = 'zoiko-token'
const REFRESH_TOKEN_KEY = 'zoiko-refresh-token'

/** Absolute API base, e.g. for full-page redirects (OAuth). */
export function apiBaseUrl() {
  return BASE_URL
}

export function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

function getRefreshToken() {
  try {
    return localStorage.getItem(REFRESH_TOKEN_KEY)
  } catch {
    return null
  }
}

/**
 * Store a session, replacing whatever was there. The two tokens are always
 * written together: a refresh token left over from a previous account would
 * otherwise quietly renew the app back into it.
 */
export function setSession({ accessToken, refreshToken } = {}) {
  try {
    if (accessToken) localStorage.setItem(TOKEN_KEY, accessToken)
    else localStorage.removeItem(TOKEN_KEY)
    if (accessToken && refreshToken) localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken)
    else localStorage.removeItem(REFRESH_TOKEN_KEY)
  } catch {
    /* ignore storage errors */
  }
}

export function clearSession() {
  setSession()
}

// Registered by the auth provider — invoked when an authenticated request is
// rejected with 401 (expired / revoked token) so the app can log the user out.
let unauthorizedHandler = null
export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = fn
}

// Survives the logout and the redirect that follows it, so the login screen can
// say why the user is looking at it. Without this the session simply ends
// mid-action and the sign-in form appears with no explanation.
const SESSION_EXPIRED_KEY = 'zoiko-session-expired'

function markSessionExpired() {
  try {
    sessionStorage.setItem(SESSION_EXPIRED_KEY, '1')
  } catch {
    /* ignore storage errors */
  }
}

/** True once, for the login screen: reading it clears the flag. */
export function consumeSessionExpired() {
  try {
    const expired = sessionStorage.getItem(SESSION_EXPIRED_KEY) === '1'
    if (expired) sessionStorage.removeItem(SESSION_EXPIRED_KEY)
    return expired
  } catch {
    return false
  }
}

const UNREACHABLE =
  'Unable to reach the ZoikoMeds API. Please check your connection and try again.'

// --- Session renewal ---------------------------------------------------------

// The one refresh in flight. Every request that meets a 401 while it runs waits
// for this same promise: a refresh token works once, so a second concurrent
// attempt would be refused.
let refreshInFlight = null

/**
 * Renew the session after `staleToken` was refused. Resolves to the access token
 * to retry with, or null when the session is really over. Throws when that could
 * not be found out — offline, or the API is failing — because a phone losing
 * signal is no reason to sign anybody out.
 */
function renewSession(staleToken) {
  if (!refreshInFlight) {
    refreshInFlight = acrossTabs(() => exchangeRefreshToken(staleToken)).finally(() => {
      refreshInFlight = null
    })
  }
  return refreshInFlight
}

/** Browser tabs share one stored session, so they take turns renewing it. */
function acrossTabs(task) {
  const locks = globalThis.navigator?.locks
  return locks?.request ? locks.request('zoiko-session-refresh', task) : task()
}

async function exchangeRefreshToken(staleToken) {
  // Renewed (or signed out) by another tab or an earlier request already.
  const current = getToken()
  if (current !== staleToken) return current

  const refreshToken = getRefreshToken()
  if (!refreshToken) return null

  let res
  let data
  try {
    // A bare fetch, never apiFetch: a refused refresh must not start another.
    res = await fetch(`${BASE_URL}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    })
    data = res.ok ? await res.json() : null
  } catch {
    throw new Error(UNREACHABLE)
  }

  // Signed out, or in as someone else, while the request was out. What is
  // stored now wins over the answer that has just arrived.
  if (getRefreshToken() !== refreshToken) return getToken()

  if (res.ok && data?.accessToken) {
    setSession(data)
    return data.accessToken
  }
  if (res.status === 400 || res.status === 401) return null
  throw new Error(UNREACHABLE)
}

/**
 * fetch() against the API as the signed-in user. When the access token has
 * expired the session is renewed and the request repeated, once.
 */
export async function authorizedFetch(path, { headers = {}, ...init } = {}) {
  const send = (token) =>
    fetch(`${BASE_URL}${path}`, {
      ...init,
      headers: token ? { ...headers, Authorization: `Bearer ${token}` } : headers,
    })

  const token = getToken()
  const res = await send(token)
  if (res.status !== 401 || !token) return res

  const renewed = await renewSession(token)
  return renewed ? send(renewed) : res
}

/**
 * Collect the refresh token of a Google sign-in, whose redirect carries only the
 * access token. Best effort: without one the session simply ends when the
 * access token does.
 */
export async function claimRefreshToken() {
  const accessToken = getToken()
  try {
    const res = await fetch(`${BASE_URL}/auth/refresh/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!res.ok) return
    const { refreshToken } = await res.json()
    if (getToken() === accessToken) setSession({ accessToken, refreshToken })
  } catch {
    /* keep the session we have */
  }
}

/**
 * End this device's session on the server. Never throws and never renews:
 * signing out has to work offline, and the refresh token identifies the session
 * even when the access token has expired.
 */
export async function revokeSession() {
  const token = getToken()
  const refreshToken = getRefreshToken()
  if (!token) return
  try {
    await fetch(`${BASE_URL}/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(refreshToken ? { refreshToken } : {}),
      // Outlives the page, for a sign-out that also closes it.
      keepalive: true,
    })
  } catch {
    /* signed out locally regardless */
  }
}

/**
 * Fetch a binary response (a document, an export) as a Blob.
 *
 * Separate from apiFetch, which parses every response as text. A protected file
 * cannot be reached with a plain <a href>: the link carries no Authorization
 * header, so the request arrives unauthenticated and the browser shows the 401
 * instead of the file.
 */
export async function apiFetchBlob(path, { headers = {} } = {}) {
  let res
  try {
    res = await authorizedFetch(path, { headers })
  } catch {
    throw new Error(UNREACHABLE)
  }

  if (!res.ok) {
    // Error bodies are JSON even here, so the reason can still be shown.
    let message = res.statusText || 'Request failed'
    try {
      const body = await res.json()
      if (body?.message) message = Array.isArray(body.message) ? body.message.join(', ') : body.message
    } catch {
      /* keep the status text */
    }
    throw new Error(message)
  }

  return res.blob()
}

export async function apiFetch(
  path,
  {
    method = 'GET',
    body,
    auth = true,
    headers = {},
    // Optional AbortSignal. Requests have no deadline of their own — a caller
    // that needs one (prescription assisted reading, which waits on a model)
    // supplies it rather than every request in the app inheriting a timeout.
    signal,
  } = {}
) {
  // FormData carries its own multipart boundary, which only the browser can
  // generate: setting Content-Type by hand here produces a header with no
  // boundary and the server rejects the body as malformed.
  const isFormData = typeof FormData !== 'undefined' && body instanceof FormData
  const finalHeaders = { ...headers }
  if (body !== undefined && !isFormData) finalHeaders['Content-Type'] = 'application/json'

  const token = auth ? getToken() : null
  const init = {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : isFormData ? body : JSON.stringify(body),
    signal,
  }

  let res
  try {
    res = auth ? await authorizedFetch(path, init) : await fetch(`${BASE_URL}${path}`, init)
  } catch (err) {
    // An aborted request is the caller's own deadline firing, not an unreachable
    // API — it has a better message for the user than "check your connection".
    if (err?.name === 'AbortError') throw err
    throw new Error(UNREACHABLE)
  }

  const text = await res.text()
  let data = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }

  if (!res.ok) {
    // A 401 that survived authorizedFetch means the session is over: it could
    // not be renewed, or the renewed token was refused too — trigger a logout.
    // (Login/register use auth:false, so a bad-credentials 401 there does not
    // fire this.)
    //
    // Every authenticated route goes through here: a 401 from one of them is
    // always a dead session, never a rejected input. An endpoint that means
    // "these credentials are wrong" says so with 400, so nothing needs to opt
    // out of this — an opt-out only turns an expired session into a mystery.
    if (res.status === 401 && auth && token) {
      markSessionExpired()
      if (unauthorizedHandler) unauthorizedHandler()
      // Passport answers a rejected token with the bare word "Unauthorized",
      // which tells the person in front of the screen nothing at all.
      const expired = new Error('Your session has expired. Please sign in again.')
      expired.status = 401
      throw expired
    }
    // Nest validation errors arrive as { message: string[] }.
    const raw = (data && data.message) || res.statusText || 'Request failed'
    const error = new Error(Array.isArray(raw) ? raw.join(', ') : raw)
    // The envelope, kept alongside the message. Some failures carry a fact the
    // caller has to act on rather than only display: a sign-in refused for want
    // of a second factor is not a wrong password, and the login form cannot
    // know to ask for a code unless it can read why it was refused (MSA-42).
    error.status = res.status
    error.body = data
    throw error
  }

  return data
}
