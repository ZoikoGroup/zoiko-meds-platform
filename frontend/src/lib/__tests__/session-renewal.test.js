import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  apiFetch,
  apiFetchBlob,
  claimRefreshToken,
  clearSession,
  getToken,
  revokeSession,
  setSession,
  setUnauthorizedHandler,
} from '@/lib/api-client'

// BUG-2: the app signed people out whenever their access token expired. The
// Android app and the website run this same client.

const REFRESH_KEY = 'zoiko-refresh-token'

/** A stand-in API: one valid access token, one valid refresh token. */
function fakeApi() {
  const api = { access: 'a1', refresh: 'r1', n: 1, calls: [], refreshAnswer: null }
  const json = (status, body) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  api.count = (path) => api.calls.filter((c) => c.path === path).length

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init = {}) => {
      const path = String(url).replace('/internal', '')
      const bearer = (init.headers?.Authorization || '').replace('Bearer ', '')
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      api.calls.push({ path, method: init.method || 'GET', bearer, body })
      await new Promise((r) => setTimeout(r, 2))

      if (path === '/auth/refresh') {
        if (api.refreshAnswer) return api.refreshAnswer(json)
        if (body.refreshToken !== api.refresh) return json(401, { message: 'no' })
        api.n += 1
        api.access = `a${api.n}`
        api.refresh = `r${api.n}`
        return json(200, { accessToken: api.access, refreshToken: api.refresh, user: {} })
      }
      if (path === '/auth/refresh/claim') return json(200, { refreshToken: 'claimed' })
      if (path === '/auth/login') return json(401, { message: 'Invalid email or password' })
      if (path === '/always-401') return json(401, { message: 'Unauthorized' })
      return bearer === api.access ? json(200, { ok: path }) : json(401, { message: 'Unauthorized' })
    }),
  )
  return api
}

describe('session renewal', () => {
  let api
  let signedOut

  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    signedOut = vi.fn(clearSession)
    setUnauthorizedHandler(signedOut)
    api = fakeApi()
  })

  const expired = (refreshToken = 'r1') => setSession({ accessToken: 'expired', refreshToken })

  it('renews an expired session and repeats the request, unseen', async () => {
    expired()
    await expect(apiFetch('/me/saved', { method: 'POST', body: { x: 1 } })).resolves.toEqual({ ok: '/me/saved' })

    expect(api.calls.map((c) => [c.path, c.bearer])).toEqual([
      ['/me/saved', 'expired'],
      ['/auth/refresh', ''],
      ['/me/saved', 'a2'],
    ])
    expect(api.calls[2]).toMatchObject({ method: 'POST', body: { x: 1 } })
    expect([getToken(), localStorage.getItem(REFRESH_KEY)]).toEqual(['a2', 'r2'])
    expect(signedOut).not.toHaveBeenCalled()
  })

  it('does not touch the refresh endpoint while the access token works', async () => {
    setSession({ accessToken: 'a1', refreshToken: 'r1' })
    await apiFetch('/x')
    expect(api.count('/auth/refresh')).toBe(0)
  })

  it('shares one refresh between simultaneous 401s', async () => {
    expired()
    const paths = ['/a', '/b', '/c', '/d', '/e']
    const results = await Promise.all(paths.map((p) => apiFetch(p)))
    expect(results.map((r) => r.ok)).toEqual(paths)
    expect(api.count('/auth/refresh')).toBe(1)
  })

  it('renews again at the next expiry, with the rotated token', async () => {
    expired()
    await apiFetch('/x')
    api.access = 'moved-on'
    await expect(apiFetch('/x')).resolves.toBeDefined()
    expect(api.calls.filter((c) => c.path === '/auth/refresh').map((c) => c.body.refreshToken)).toEqual(['r1', 'r2'])
  })

  it('renews for file downloads too', async () => {
    expired()
    await expect(apiFetchBlob('/file')).resolves.toBeInstanceOf(Blob)
  })

  it('signs out, without looping, when the refresh token is refused', async () => {
    expired('stolen-or-old')
    await expect(apiFetch('/x')).rejects.toMatchObject({ status: 401, message: /session has expired/ })
    expect(api.count('/auth/refresh')).toBe(1)
    expect(api.count('/x')).toBe(1)
    expect(signedOut).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(REFRESH_KEY)).toBeNull()
  })

  it('retries once only: a second 401 ends it', async () => {
    expired()
    await expect(apiFetch('/always-401')).rejects.toMatchObject({ status: 401 })
    expect(api.count('/always-401')).toBe(2)
    expect(api.count('/auth/refresh')).toBe(1)
    expect(signedOut).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['offline', () => { throw new TypeError('Failed to fetch') }],
    ['server error', (json) => json(500, {})],
    ['rate limited', (json) => json(429, {})],
  ])('keeps the session when the refresh cannot be answered: %s', async (_name, answer) => {
    expired()
    api.refreshAnswer = answer
    await expect(apiFetch('/x')).rejects.toThrow(/Unable to reach/)
    expect(signedOut).not.toHaveBeenCalled()
    expect(localStorage.getItem(REFRESH_KEY)).toBe('r1')

    api.refreshAnswer = null
    await expect(apiFetch('/x')).resolves.toBeDefined()
  })

  it('uses the token another tab has just stored instead of refreshing again', async () => {
    expired()
    const pending = apiFetch('/x')
    api.access = 'from-other-tab'
    setSession({ accessToken: 'from-other-tab', refreshToken: 'r9' })
    await expect(pending).resolves.toBeDefined()
    expect(api.count('/auth/refresh')).toBe(0)
  })

  it('does not resurrect a session that was signed out during the refresh', async () => {
    expired()
    api.refreshAnswer = (json) => {
      clearSession()
      return json(200, { accessToken: 'late', refreshToken: 'late' })
    }
    await expect(apiFetch('/x')).rejects.toMatchObject({ status: 401 })
    expect(getToken()).toBeNull()
  })

  it('leaves a wrong password on the sign-in form alone', async () => {
    expired()
    await expect(apiFetch('/auth/login', { method: 'POST', body: {}, auth: false })).rejects.toThrow('Invalid email')
    expect(api.count('/auth/refresh')).toBe(0)
    expect(signedOut).not.toHaveBeenCalled()
  })

  it('still ends the session of someone signed in before refresh tokens existed', async () => {
    setSession({ accessToken: 'expired' })
    await expect(apiFetch('/x')).rejects.toMatchObject({ status: 401 })
    expect(api.count('/auth/refresh')).toBe(0)
  })

  it('never keeps the previous account’s refresh token', () => {
    setSession({ accessToken: 'x', refreshToken: 'y' })
    setSession({ accessToken: 'z' })
    expect(localStorage.getItem(REFRESH_KEY)).toBeNull()
  })

  it('collects the refresh token of a Google sign-in', async () => {
    setSession({ accessToken: 'from-redirect' })
    await claimRefreshToken()
    expect([getToken(), localStorage.getItem(REFRESH_KEY)]).toEqual(['from-redirect', 'claimed'])
  })

  it('signs out on the server with both tokens, even expired, and even offline', async () => {
    expired()
    const done = revokeSession()
    clearSession()
    await done
    expect(api.calls).toEqual([
      { path: '/auth/logout', method: 'POST', bearer: 'expired', body: { refreshToken: 'r1' } },
    ])

    expired()
    fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(revokeSession()).resolves.toBeUndefined()
  })
})
