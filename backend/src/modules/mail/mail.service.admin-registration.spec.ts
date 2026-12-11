import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MailService } from './mail.service';

/**
 * The admin inbox (info@zoikomeds.com in production) hears about every new
 * registration. These tests pin the recipient, the content, what is left out,
 * and that a delivery failure never escapes to the caller.
 */

const cfg = (values: Record<string, string>) =>
  ({ get: (k: string) => values[k] }) as unknown as ConfigService;

type Mail = {
  from: string;
  to: string | string[];
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
};

const SMTP_ENV = {
  SMTP_HOST: 'smtp.example.test',
  SMTP_USERNAME: 'mailer@example.test',
  SMTP_PASSWORD: 'not-a-real-password',
  SMTP_FROM_ADDRESS: 'no-reply@zoikomeds.com',
  APP_BASE_URL: 'https://app.zoikomeds.com',
  ADMIN_REGISTRATION_NOTIFICATION_EMAIL: 'info@zoikomeds.com',
};

const NOTICE = {
  userId: 'user-123',
  fullName: 'Asha Rao',
  email: 'asha@example.com',
  roleLabel: 'Patient',
  registeredAt: new Date('2026-12-11T09:30:00Z'),
  method: 'password' as const,
  isActive: true,
};

/** A MailService whose SMTP transport records instead of sending. */
function build(env: Record<string, string>, sendMail = jest.fn().mockResolvedValue({})) {
  const service = new MailService(cfg(env));
  (service as unknown as { transporter: unknown }).transporter = { sendMail };
  return { service, sendMail, sent: () => sendMail.mock.calls.map((c) => c[0] as Mail) };
}

let errorLog: jest.SpyInstance;
let warnLog: jest.SpyInstance;
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  warnLog = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('sendAdminRegistrationNotice', () => {
  it('sends one email to the configured admin address with the agreed subject', async () => {
    const { service, sent } = build(SMTP_ENV);
    await service.sendAdminRegistrationNotice(NOTICE);

    expect(sent()).toHaveLength(1);
    expect(sent()[0].to).toEqual(['info@zoikomeds.com']);
    expect(sent()[0].subject).toBe('New User Registration – ZoikoMeds');
  });

  it('carries name, email, date and time, account type and status', async () => {
    const { service, sent } = build(SMTP_ENV);
    await service.sendAdminRegistrationNotice(NOTICE);
    const { html, text } = sent()[0];

    for (const body of [html, text]) {
      expect(body).toContain('Asha Rao');
      expect(body).toContain('asha@example.com');
      expect(body).toContain('11 Dec 2026, 09:30 UTC');
      expect(body).toContain('Patient');
      expect(body).toContain('Completed — account active');
      expect(body).toContain('Email and password');
      expect(body).toContain('https://app.zoikomeds.com/admin/users');
    }
  });

  it('names Google sign-in as the method for a provider registration', async () => {
    const { service, sent } = build(SMTP_ENV);
    await service.sendAdminRegistrationNotice({ ...NOTICE, method: 'google' });
    expect(sent()[0].text).toContain('Sign-up method: Google sign-in');
  });

  it('is sent from the internal-alerts identity, not the patient-facing one', async () => {
    const { service, sent } = build({ ...SMTP_ENV, SMTP_FROM_INTERNAL: 'alerts@zoikomeds.com' });
    await service.sendAdminRegistrationNotice(NOTICE);
    expect(sent()[0].from).toBe('"ZoikoMeds Internal Alerts" <alerts@zoikomeds.com>');
    expect(sent()[0].headers).toEqual({ 'X-ZoikoMeds-Stream': 'INTERNAL' });
  });

  it('falls back to SMTP_FROM_ADDRESS when no internal sender is configured', async () => {
    const { service, sent } = build(SMTP_ENV);
    await service.sendAdminRegistrationNotice(NOTICE);
    expect(sent()[0].from).toBe('"ZoikoMeds Internal Alerts" <no-reply@zoikomeds.com>');
  });

  it('escapes user-supplied text in the HTML body', async () => {
    const { service, sent } = build(SMTP_ENV);
    await service.sendAdminRegistrationNotice({ ...NOTICE, fullName: '<img src=x onerror=alert(1)>' });
    expect(sent()[0].html).not.toContain('<img src=x');
    expect(sent()[0].html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('carries no phone number, IP address or device details', async () => {
    const { service, sent } = build(SMTP_ENV);
    // Extra fields a caller might pass by mistake are not rendered.
    await service.sendAdminRegistrationNotice({
      ...NOTICE,
      ...({ phone: '+919876543210', ipAddress: '203.0.113.7', userAgent: 'Mozilla/5.0' } as object),
    });
    const { html, text } = sent()[0];
    for (const body of [html, text]) {
      expect(body).not.toContain('+919876543210');
      expect(body).not.toContain('203.0.113.7');
      expect(body).not.toContain('Mozilla');
    }
  });

  it('sends nothing when no admin address is configured, and says so at boot', async () => {
    const env: Record<string, string> = { ...SMTP_ENV };
    delete env.ADMIN_REGISTRATION_NOTIFICATION_EMAIL;
    const { service, sendMail } = build(env);
    await service.sendAdminRegistrationNotice(NOTICE);
    expect(sendMail).not.toHaveBeenCalled();
    expect(warnLog).toHaveBeenCalledWith(
      expect.stringContaining('ADMIN_REGISTRATION_NOTIFICATION_EMAIL not set'),
    );
  });

  it('accepts a comma-separated list, dropping malformed and repeated entries', async () => {
    const { service, sent } = build({
      ...SMTP_ENV,
      ADMIN_REGISTRATION_NOTIFICATION_EMAIL:
        ' info@zoikomeds.com , not-an-address, ops@zoikomeds.com, INFO@zoikomeds.com ',
    });
    await service.sendAdminRegistrationNotice(NOTICE);
    expect(sent()[0].to).toEqual(['info@zoikomeds.com', 'ops@zoikomeds.com']);
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('not-an-address'));
  });

  it('does not throw when SMTP rejects, and logs the failure against the user id', async () => {
    const { service } = build(SMTP_ENV, jest.fn().mockRejectedValue(new Error('535 auth failed')));
    await expect(service.sendAdminRegistrationNotice(NOTICE)).resolves.toBeUndefined();
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringMatching(/user-123.*not delivered.*535 auth failed/),
    );
  });

  it('writes to the log instead of sending when SMTP is not configured', async () => {
    const logSpy = jest.spyOn(Logger.prototype, 'log');
    const service = new MailService(
      cfg({ APP_BASE_URL: SMTP_ENV.APP_BASE_URL, ADMIN_REGISTRATION_NOTIFICATION_EMAIL: 'info@zoikomeds.com' }),
    );
    await service.sendAdminRegistrationNotice(NOTICE);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('[log-only mail] to=info@zoikomeds.com subject="New User Registration – ZoikoMeds"'),
    );
  });
});
