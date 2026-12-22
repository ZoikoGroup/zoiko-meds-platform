// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { AuthProvider, useAuth } from '@/providers/auth-provider'
import { getToken } from '@/lib/api-client'

// The provider over the real API client, with only the network faked.

const USER = { id: 'u1', fullName: 'Asha Rao', email: 'a@z.test', role: 'PUBLIC', isActive: true }
const REFRESH_KEY = 'zoiko-refresh-token'
let auth
let routes

function Probe() {
  auth = useAuth()
  return <p>{auth.bootstrapping ? 'loading' : auth.user ? auth.user.name : 'signed out'}</p>
}
const open = () => render(<AuthProvider><Probe /></AuthProvider>)
const store = (access, refresh) => {
  localStorage.setItem('zoiko-token', access)
  if (refresh) localStorage.setItem(REFRESH_KEY, refresh)
}
const calls = (path) => fetch.mock.calls.filter(([url]) => url === `/internal${path}`)

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  routes = {
    '/auth/me': (init) => (init.headers.Authorization === 'Bearer good' ? [200, USER] : [401, {}]),
    '/auth/refresh': () => [200, { accessToken: 'good', refreshToken: 'r2', user: USER }],
    '/auth/refresh/claim': () => [200, { refreshToken: 'claimed' }],
    '/auth/login': () => [200, { accessToken: 'good', refreshToken: 'r1', user: USER }],
    '/auth/register': () => [201, { accessToken: 'good', refreshToken: 'r1', user: USER }],
    '/auth/logout': () => [200, {}],
  }
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    const [status, body] = routes[url.replace('/internal', '')](init)
    return new Response(JSON.stringify(body), { status })
  }))
})
afterEach(cleanup)

describe('AuthProvider sessions', () => {
  it('reopening the app after the access token expired keeps the user signed in', async () => {
    store('expired', 'r1')
    open()
    await screen.findByText('Asha Rao')
    expect(localStorage.getItem(REFRESH_KEY)).toBe('r2')
  })

  it('reopening without a connection does not discard the session', async () => {
    store('expired', 'r1')
    routes['/auth/me'] = () => { throw new TypeError('Failed to fetch') }
    open()
    await screen.findByText('signed out')
    expect([getToken(), localStorage.getItem(REFRESH_KEY)]).toEqual(['expired', 'r1'])
  })

  it('reopening with a dead session goes to signed out', async () => {
    store('expired', 'r1')
    routes['/auth/refresh'] = () => [401, {}]
    open()
    await screen.findByText('signed out')
    expect(getToken()).toBeNull()
    expect(calls('/auth/logout')).toHaveLength(0)
  })

  it.each([
    ['login', () => auth.login('a@z.test', 'pw')],
    ['register', () => auth.register({ name: 'Asha', email: 'a@z.test', password: 'pw' })],
  ])('%s stores both tokens', async (_name, act_) => {
    open()
    await screen.findByText('signed out')
    await act(act_)
    await screen.findByText('Asha Rao')
    expect([getToken(), localStorage.getItem(REFRESH_KEY)]).toEqual(['good', 'r1'])
  })

  it('a Google sign-in collects its refresh token', async () => {
    open()
    await screen.findByText('signed out')
    await act(() => auth.loginWithToken('good'))
    await screen.findByText('Asha Rao')
    expect(localStorage.getItem(REFRESH_KEY)).toBe('claimed')
  })

  it('logout tells the server which session, then forgets it', async () => {
    store('good', 'r1')
    open()
    await screen.findByText('Asha Rao')
    act(() => auth.logout())
    await screen.findByText('signed out')
    expect([getToken(), localStorage.getItem(REFRESH_KEY)]).toEqual([null, null])
    await waitFor(() => expect(calls('/auth/logout')).toHaveLength(1))
    expect(calls('/auth/logout')[0][1]).toMatchObject({
      headers: { Authorization: 'Bearer good' },
      body: JSON.stringify({ refreshToken: 'r1' }),
    })
  })
})
