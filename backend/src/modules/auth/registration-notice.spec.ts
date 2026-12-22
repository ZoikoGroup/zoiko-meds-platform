import { ConflictException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, UserRole } from '@prisma/client';
import { AuthService } from './auth.service';
import { PrismaService } from '../../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import { AuditWriter } from '../admin/audit.writer';
import { MfaService } from './mfa/mfa.service';
import { SessionService } from './session/session.service';

/**
 * Registration emails: the new user gets their welcome, and the admin inbox
 * (ADMIN_REGISTRATION_NOTIFICATION_EMAIL) gets one notice per new account.
 *
 * The real MailService is used with its SMTP transport replaced by a recorder,
 * so these tests see the actual recipients the registration flow produces.
 */

jest.mock('bcryptjs', () => ({
  hash: jest.fn().mockResolvedValue('hashed-password'),
  compare: jest.fn().mockResolvedValue(true),
}));

const ADMIN = 'info@zoikomeds.com';

const cfg = (values: Record<string, string>) =>
  ({ get: (k: string) => values[k] }) as unknown as ConfigService;

/** Let the fire-and-forget mail promises settle. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function buildUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-1',
    email: 'asha@example.com',
    fullName: 'Asha Rao',
    phone: '+919876543210',
    role: UserRole.PUBLIC,
    passwordHash: 'hashed-password',
    pharmacyId: null,
    isActive: true,
    mustChangePassword: false,
    mfaSecret: null,
    mfaEnabledAt: null,
    mfaEmailEnabled: false,
    createdAt: new Date('2026-12-11T09:30:00Z'),
    ...overrides,
  };
}

function harness(opts: { sendMail?: jest.Mock; existing?: unknown } = {}) {
  const sendMail = opts.sendMail ?? jest.fn().mockResolvedValue({});
  const mail = new MailService(
    cfg({
      SMTP_HOST: 'smtp.example.test',
      SMTP_FROM_ADDRESS: 'no-reply@zoikomeds.com',
      APP_BASE_URL: 'https://app.zoikomeds.com',
      ADMIN_REGISTRATION_NOTIFICATION_EMAIL: ADMIN,
    }),
  );
  (mail as unknown as { transporter: unknown }).transporter = { sendMail };

  const created = buildUser();
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue(opts.existing ?? null),
      create: jest.fn().mockResolvedValue(created),
    },
    authSession: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: 's1' }),
    },
    organization: { findUnique: jest.fn().mockResolvedValue({ allowOauthSignIn: true }) },
  };
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const jwt = { signAsync: jest.fn().mockResolvedValue('signed.jwt.token') };

  const service = new AuthService(
    prisma as unknown as PrismaService,
    mail,
    audit as unknown as AuditWriter,
    {} as MfaService,
    new SessionService(
      prisma as unknown as PrismaService,
      jwt as never,
      { get: () => undefined } as unknown as ConfigService,
      audit as unknown as AuditWriter,
    ),
  );

  const recipientsOf = () =>
    sendMail.mock.calls.map((c) => ({
      to: c[0].to as string | string[],
      subject: c[0].subject as string,
    }));
  const adminNotices = () =>
    recipientsOf().filter((m) => m.subject === 'New User Registration – ZoikoMeds');
  const welcomes = () => recipientsOf().filter((m) => m.subject === 'Welcome to ZoikoMeds');

  return { service, prisma, mail, sendMail, audit, adminNotices, welcomes };
}

const DTO = { email: 'Asha@Example.com ', fullName: 'Asha Rao', password: 'Str0ngPass!' };

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('register — registration emails', () => {
  it('sends the welcome to the user and one notice to the admin inbox', async () => {
    const h = harness();
    const result = await h.service.register(DTO, '203.0.113.7', 'Mozilla/5.0');
    await flush();

    expect(result.accessToken).toBe('signed.jwt.token');
    expect(h.welcomes()).toEqual([{ to: 'asha@example.com', subject: 'Welcome to ZoikoMeds' }]);
    expect(h.adminNotices()).toEqual([{ to: [ADMIN], subject: 'New User Registration – ZoikoMeds' }]);
    expect(h.sendMail).toHaveBeenCalledTimes(2);
  });

  it('never sends the admin notice to the user, or the welcome to the admin', async () => {
    const h = harness();
    await h.service.register(DTO);
    await flush();

    expect(h.adminNotices().flatMap((m) => m.to)).not.toContain('asha@example.com');
    expect(h.welcomes().map((m) => m.to)).not.toContain(ADMIN);
  });

  it('keeps phone, IP address and user agent out of the admin notice', async () => {
    const h = harness();
    await h.service.register({ ...DTO, phone: '+919876543210' }, '203.0.113.7', 'Mozilla/5.0');
    await flush();

    const notice = h.sendMail.mock.calls.find(
      (c) => c[0].subject === 'New User Registration – ZoikoMeds',
    )![0];
    for (const body of [notice.html, notice.text]) {
      expect(body).not.toContain('+919876543210');
      expect(body).not.toContain('203.0.113.7');
      expect(body).not.toContain('Mozilla');
    }
  });

  it('still registers the user when SMTP fails for every message', async () => {
    const h = harness({ sendMail: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) });
    const result = await h.service.register(DTO);
    await flush();

    expect(result.accessToken).toBe('signed.jwt.token');
    expect(result.user.email).toBe('asha@example.com');
    expect(h.prisma.user.create).toHaveBeenCalledTimes(1);
    expect(h.audit.write).toHaveBeenCalledWith(
      'user-1',
      'auth.register',
      'User',
      'user-1',
      expect.objectContaining({ status: 'Success' }),
      undefined,
    );
  });

  it('sends no email at all for a duplicate registration', async () => {
    const h = harness({ existing: buildUser() });
    await expect(h.service.register(DTO)).rejects.toBeInstanceOf(ConflictException);
    await flush();

    expect(h.prisma.user.create).not.toHaveBeenCalled();
    expect(h.sendMail).not.toHaveBeenCalled();
  });

  it('sends no notice when a concurrent request wins the unique email', async () => {
    const h = harness();
    h.prisma.user.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`email`)', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    await expect(h.service.register(DTO)).rejects.toBeDefined();
    await flush();

    expect(h.sendMail).not.toHaveBeenCalled();
  });

  it('sends exactly one notice across a registration followed by a retry', async () => {
    const h = harness();
    await h.service.register(DTO);
    // The retry finds the row the first request created.
    h.prisma.user.findUnique.mockResolvedValue(buildUser());
    await expect(h.service.register(DTO)).rejects.toBeInstanceOf(ConflictException);
    await flush();

    expect(h.adminNotices()).toHaveLength(1);
    expect(h.welcomes()).toHaveLength(1);
  });
});

describe('oauthLogin — registration emails', () => {
  const PROFILE = {
    provider: 'google' as const,
    providerId: 'g-1',
    email: 'asha@example.com',
    fullName: 'Asha Rao',
  };

  it('notifies the admin inbox on the first Google sign-in, which creates the account', async () => {
    const h = harness();
    await h.service.oauthLogin(PROFILE);
    await flush();

    expect(h.welcomes()).toEqual([{ to: 'asha@example.com', subject: 'Welcome to ZoikoMeds' }]);
    expect(h.adminNotices()).toEqual([{ to: [ADMIN], subject: 'New User Registration – ZoikoMeds' }]);
    const notice = h.sendMail.mock.calls.find(
      (c) => c[0].subject === 'New User Registration – ZoikoMeds',
    )![0];
    expect(notice.text).toContain('Sign-up method: Google sign-in');
  });

  it('sends nothing on a later Google sign-in to an existing account', async () => {
    const h = harness({ existing: buildUser({ passwordHash: null }) });
    await h.service.oauthLogin(PROFILE);
    await flush();

    expect(h.prisma.user.create).not.toHaveBeenCalled();
    expect(h.sendMail).not.toHaveBeenCalled();
  });
});
