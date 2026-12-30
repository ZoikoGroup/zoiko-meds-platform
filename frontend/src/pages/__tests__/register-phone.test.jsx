// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'

/** BUG-12: sign-up must not promise SMS alerts, and phone stays optional. */

const register = vi.hoisted(() => vi.fn())

vi.mock('@/providers/auth-provider', () => ({ useAuth: () => ({ register }) }))
vi.mock('@/providers/theme-provider', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }) }))
vi.mock('@/components/login-showcase/login-showcase', () => ({ LoginShowcase: () => null }))
vi.mock('@/components/shared/oauth-buttons', () => ({ OAuthButtons: () => null }))

const { default: Register } = await import('../Register')

const phoneField = () => screen.getByLabelText('Phone number')
const submit = () => screen.getByRole('button', { name: 'Create account' })

async function fillRequired(user) {
  await user.type(screen.getByLabelText(/Full name/), 'Asha Rao')
  await user.type(screen.getByLabelText(/Email/), 'asha@example.com')
  await user.type(screen.getByLabelText(/^Password/), 'Passw0rd!')
}

beforeEach(() => {
  register.mockReset()
  register.mockResolvedValue({})
  render(<MemoryRouter><Register /></MemoryRouter>)
})
afterEach(cleanup)

describe('BUG-12: phone number on sign-up', () => {
  it('is offered as optional, with no mention of SMS', () => {
    expect(phoneField().required).toBe(false)
    expect(phoneField().disabled).toBe(false)
    expect(screen.getByText('optional')).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/sms|text message/i)
    // The removed helper must not leave a dangling description behind.
    expect(phoneField().getAttribute('aria-describedby')).toBeNull()
  })

  it('registers without a phone number', async () => {
    const user = userEvent.setup()
    await fillRequired(user)
    await user.click(submit())
    await waitFor(() => expect(register).toHaveBeenCalledWith({
      name: 'Asha Rao', email: 'asha@example.com', phone: undefined, password: 'Passw0rd!',
    }))
  })

  it('registers with a phone number', async () => {
    const user = userEvent.setup()
    await fillRequired(user)
    await user.type(phoneField(), '9876543210')
    await user.click(submit())
    await waitFor(() => expect(register).toHaveBeenCalledTimes(1))
    expect(register.mock.calls[0][0].phone.replace(/\s/g, '')).toBe('+919876543210')
  })

  it('still explains an invalid number and blocks sign-up', async () => {
    const user = userEvent.setup()
    await fillRequired(user)
    await user.type(phoneField(), '98765')
    const alert = await screen.findByRole('alert')
    expect(phoneField().getAttribute('aria-describedby')).toBe(alert.id)
    expect(submit().disabled).toBe(true)
    expect(register).not.toHaveBeenCalled()
  })
})
