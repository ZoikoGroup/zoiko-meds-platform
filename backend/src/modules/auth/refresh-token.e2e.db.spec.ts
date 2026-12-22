import { Controller, Get, INestApplication, UseGuards, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { PrismaClient, UserRole } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'crypto';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { PrismaModule } from '../../prisma/prisma.module';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminService } from '../admin/admin.service';
import { AuditWriter } from '../admin/audit.writer';
import { MailModule } from '../mail/mail.module';
import { MailService } from '../mail/mail.service';
import { AuthModule } from './auth.module';
import { AuthService } from './auth.service';
import { Roles } from './decorators/roles.decorator';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { RolesGuard } from './guards/roles.guard';

/**
 * BUG-2, end to end over HTTP against real PostgreSQL: the real AuthModule,
 * guards, ValidationPipe (main.ts options) and error filter.
 *
 * Opt-in, because it needs a database with every migration applied:
 *
 *   AUTH_DB_TEST_URL=postgresql://…/scratch_db npx jest refresh-token.e2e.db
 *
 * Seeds its own users under a unique run id and deletes them afterwards.
 */
const URL = process.env.AUTH_DB_TEST_URL;
const maybe = URL ? describe : describe.skip;
const PASSWORD = 'correct-horse-battery';
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

@Controller('probe')
@UseGuards(JwtAuthGuard, RolesGuard)
class ProbeController {
  @Get('admin')
  @Roles(UserRole.SUPER_ADMIN)
  admin() {
    return { ok: true };
  }
}

maybe('refresh tokens, end to end', () => {
  const run = Date.now().toString(36);
  let prisma: PrismaClient;
  let app: INestApplication;
  let base: string;
  let jwt: JwtService;
  let auth: AuthService;
  let admin: AdminService;
  let n = 0;

  async function call(
    method: string,
    path: string,
    { token, body }: { token?: string; body?: unknown } = {},
  ) {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  const newUser = async (role: UserRole = UserRole.PUBLIC) =>
    prisma.user.create({
      data: {
        email: `u${++n}.${run}@e2e.zoikomeds.test`,
        fullName: 'E2E',
        role,
        passwordHash: await bcrypt.hash(PASSWORD, 4),
      },
    });
  const login = async (email: string, password = PASSWORD) =>
    (await call('POST', '/auth/login', { body: { email, password } })).body as {
      accessToken: string;
      refreshToken: string;
    };
  const refresh = (refreshToken: unknown) => call('POST', '/auth/refresh', { body: { refreshToken } });
  const me = (token: string) => call('GET', '/auth/me', { token });
  /** Move an account's sign-ins, and with them their deadlines, into the past. */
  const age = async (userId: string, ms: number) => {
    for (const s of await prisma.authSession.findMany({ where: { userId } })) {
      await prisma.authSession.update({
        where: { id: s.id },
        data: { createdAt: new Date(+s.createdAt - ms), expiresAt: new Date(+s.expiresAt - ms) },
      });
    }
  };
  const hash = (raw: string) => createHash('sha256').update(raw).digest('hex');
  const expiredCopy = (token: string) => {
    const { sub, email, role, sid } = jwt.decode(token);
    return jwt.sign({ sub, email, role, sid }, { expiresIn: -10 });
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: URL } } });
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ JWT_SECRET: 'refresh-e2e-secret' })],
        }),
        PrismaModule,
        MailModule,
        AuthModule,
      ],
      controllers: [ProbeController],
    })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(MailService)
      .useValue({
        sendWelcome: jest.fn(),
        sendAdminRegistrationNotice: jest.fn(),
        sendPasswordReset: jest.fn(),
      })
      .compile();

    jwt = moduleRef.get(JwtService, { strict: false });
    auth = moduleRef.get(AuthService);
    admin = new AdminService(
      prisma as unknown as PrismaService,
      moduleRef.get(AuditWriter, { strict: false }),
      auth,
      {} as MailService,
    );
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    const mine = await prisma.user.findMany({
      where: { email: { endsWith: `.${run}@e2e.zoikomeds.test` } },
      select: { id: true },
    });
    const ids = mine.map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { entityId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await app?.close();
    await prisma.$disconnect();
  });

  it('login and register both issue an access token and a refresh token', async () => {
    const user = await newUser();
    const tokens = await login(user.email);
    expect((await me(tokens.accessToken)).body.email).toBe(user.email);
    expect(tokens.refreshToken).toHaveLength(43);

    const registered = await call('POST', '/auth/register', {
      body: { email: `reg.${run}@e2e.zoikomeds.test`, fullName: 'New Person', password: PASSWORD },
    });
    expect(registered.status).toBe(201);
    expect((await refresh(registered.body.refreshToken)).status).toBe(200);

    const stored = await prisma.refreshToken.findMany({ where: { session: { userId: user.id } } });
    expect(stored.map((t) => t.tokenHash)).toEqual([hash(tokens.refreshToken)]);
  });

  it('an expired access token is refused, and the refresh token renews the session', async () => {
    const user = await newUser();
    const tokens = await login(user.email);
    expect((await me(expiredCopy(tokens.accessToken))).status).toBe(401);

    const renewed = await refresh(tokens.refreshToken);
    expect(renewed.status).toBe(200);
    expect(Object.keys(renewed.body).sort()).toEqual(['accessToken', 'refreshToken', 'user']);
    expect(renewed.body.user).not.toHaveProperty('passwordHash');
    expect(renewed.body.accessToken).not.toBe(tokens.accessToken);
    expect(renewed.body.refreshToken).not.toBe(tokens.refreshToken);
    expect((await me(renewed.body.accessToken)).status).toBe(200);
  });

  it('refuses a used token, and ends the session when it is replayed later', async () => {
    const user = await newUser();
    const { refreshToken } = await login(user.email);
    const next = (await refresh(refreshToken)).body;
    expect((await refresh(refreshToken)).status).toBe(401);
    expect((await me(next.accessToken)).status).toBe(200);

    await prisma.refreshToken.update({
      where: { tokenHash: hash(refreshToken) },
      data: { usedAt: new Date(Date.now() - 60_000) },
    });
    expect((await refresh(refreshToken)).status).toBe(401);
    expect((await refresh(next.refreshToken)).status).toBe(401);
    expect((await me(next.accessToken)).status).toBe(401);
  });

  it('refuses invalid and expired tokens with 401, and a missing one with 400', async () => {
    const user = await newUser();
    const { refreshToken, accessToken } = await login(user.email);
    expect((await refresh(randomBytes(32).toString('base64url'))).status).toBe(401);
    expect((await refresh(accessToken)).status).toBe(401);
    expect((await refresh(undefined)).status).toBe(400);

    await age(user.id, 14 * DAY);
    expect((await refresh(refreshToken)).status).toBe(401);
  });

  it('logout ends this device only, and at once', async () => {
    const user = await newUser();
    const phone = await login(user.email);
    const laptop = await login(user.email);
    expect((await call('POST', '/auth/logout', { token: phone.accessToken })).status).toBe(200);

    expect((await refresh(phone.refreshToken)).status).toBe(401);
    expect((await me(phone.accessToken)).status).toBe(401);
    expect((await me(laptop.accessToken)).status).toBe(200);
    expect((await refresh(laptop.refreshToken)).status).toBe(200);
  });

  it('logout works from the refresh token alone, and needs one or the other', async () => {
    const user = await newUser();
    const tokens = await login(user.email);
    const out = await call('POST', '/auth/logout', {
      token: expiredCopy(tokens.accessToken),
      body: { refreshToken: tokens.refreshToken },
    });
    expect(out.status).toBe(200);
    expect((await refresh(tokens.refreshToken)).status).toBe(401);
    expect((await call('POST', '/auth/logout')).status).toBe(401);
    expect((await call('POST', '/auth/logout', { body: { refreshToken: 'nonsense' } })).status).toBe(401);
  });

  it('a deactivated user cannot refresh, nor resume after reactivation; a deleted one cannot either', async () => {
    const user = await newUser();
    const viaToggle = await login(user.email);
    await admin.setActive('actor', user.id, false);
    expect((await refresh(viaToggle.refreshToken)).status).toBe(401);
    await admin.setActive('actor', user.id, true);
    expect((await refresh(viaToggle.refreshToken)).status).toBe(401);

    const viaEdit = await login(user.email);
    await admin.updateUser('actor', user.id, { isActive: false });
    await admin.updateUser('actor', user.id, { isActive: true });
    expect((await refresh(viaEdit.refreshToken)).status).toBe(401);

    // Deactivated behind the service's back: the refresh itself still checks.
    const direct = await login(user.email);
    await prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
    expect((await refresh(direct.refreshToken)).status).toBe(401);

    await admin.deleteUser('actor', user.id);
    expect((await refresh(direct.refreshToken)).status).toBe(401);
    expect(await prisma.authSession.count({ where: { userId: user.id } })).toBe(0);
  });

  it('password change keeps this device and ends the others; a reset ends them all', async () => {
    const user = await newUser();
    const here = await login(user.email);
    const there = await login(user.email);
    const changed = await call('POST', '/auth/change-password', {
      token: here.accessToken,
      body: { currentPassword: PASSWORD, newPassword: 'another-password' },
    });
    expect(changed.status).toBe(201);
    expect((await refresh(there.refreshToken)).status).toBe(401);
    const stillHere = await refresh(here.refreshToken);
    expect(stillHere.status).toBe(200);

    await prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash: hash(`reset-${run}`), expiresAt: new Date(Date.now() + 60_000) },
    });
    const reset = await call('POST', '/auth/reset-password', {
      body: { token: `reset-${run}`, newPassword: 'third-password' },
    });
    expect(reset.status).toBe(200);
    expect((await refresh(stillHere.body.refreshToken)).status).toBe(401);
    expect((await me(stillHere.body.accessToken)).status).toBe(401);

    const again = await login(user.email, 'third-password');
    await admin.resetPassword('actor', user.id, 'fourth-password');
    expect((await refresh(again.refreshToken)).status).toBe(401);
  });

  it('of many simultaneous refreshes with one token exactly one wins, and the session survives', async () => {
    const user = await newUser();
    const { refreshToken } = await login(user.email);
    const results = await Promise.all(Array.from({ length: 12 }, () => refresh(refreshToken)));
    const winners = results.filter((r) => r.status === 200);
    expect(winners).toHaveLength(1);
    expect(results.filter((r) => r.status === 401)).toHaveLength(11);
    expect((await refresh(winners[0].body.refreshToken)).status).toBe(200);
  });

  it('a refresh racing a revocation never leaves a usable session behind', async () => {
    const user = await newUser();
    for (let i = 0; i < 10; i++) {
      const { refreshToken } = await login(user.email);
      const [raced] = await Promise.all([refresh(refreshToken), auth.revokeUserSessions(user.id, 'password_reset')]);
      if (raced.status === 200) {
        expect((await refresh(raced.body.refreshToken)).status).toBe(401);
        expect((await me(raced.body.accessToken)).status).toBe(401);
      }
    }
  });

  describe.each([
    [UserRole.PUBLIC, 14 * DAY],
    [UserRole.PHARMACY_ADMIN, 7 * DAY],
    [UserRole.SUPER_ADMIN, 8 * HOUR],
  ])('session lifetime: %s', (role, lifetime) => {
    it('renews until the limit, then ends for both tokens', async () => {
      const user = await newUser(role);
      const first = await login(user.email);
      const opened = await prisma.authSession.findFirstOrThrow({ where: { userId: user.id } });
      expect(+opened.expiresAt - +opened.createdAt).toBe(lifetime);

      await age(user.id, lifetime - MINUTE);
      const last = await refresh(first.refreshToken);
      expect(last.status).toBe(200);
      expect((await me(last.body.accessToken)).status).toBe(200);
      const after = await prisma.authSession.findFirstOrThrow({ where: { userId: user.id } });
      expect(+after.expiresAt - +after.createdAt).toBe(lifetime);

      // The access token just issued has most of an hour left. It ends too.
      await age(user.id, MINUTE);
      expect((await me(last.body.accessToken)).status).toBe(401);
      expect((await refresh(last.body.refreshToken)).status).toBe(401);
      expect((await login(user.email)).refreshToken).toBeDefined();
    });

    it('a revoked session cannot be renewed', async () => {
      const user = await newUser(role);
      const { accessToken, refreshToken } = await login(user.email);
      await call('POST', '/auth/logout', { token: accessToken });
      expect((await refresh(refreshToken)).status).toBe(401);
    });
  });

  it('a role change applies to sessions already open, through the real admin action', async () => {
    const spare = await newUser(UserRole.SUPER_ADMIN); // so the last-admin guard never trips
    const user = await newUser();
    const nineHoursIn = await login(user.email);
    await age(user.id, 9 * HOUR);
    expect((await me(nineHoursIn.accessToken)).status).toBe(200);

    // Promotion: nine hours is past a super admin's limit, at once.
    await admin.setRole(spare.id, user.id, UserRole.SUPER_ADMIN);
    expect((await me(nineHoursIn.accessToken)).status).toBe(401);
    expect((await refresh(nineHoursIn.refreshToken)).status).toBe(401);

    // Demotion: a live session takes the longer limit when it next renews…
    const asAdmin = await login(user.email);
    await age(user.id, 7 * HOUR);
    await admin.setRole(spare.id, user.id, UserRole.PUBLIC);
    const renewed = await refresh(asAdmin.refreshToken);
    expect(renewed.status).toBe(200);
    expect(renewed.body.user.role).toBe('PUBLIC');
    await age(user.id, 2 * HOUR);
    expect((await me(renewed.body.accessToken)).status).toBe(200);

    // …and one that had already ended stays ended.
    await admin.setRole(spare.id, user.id, UserRole.SUPER_ADMIN);
    const ended = await login(user.email);
    await age(user.id, 9 * HOUR);
    await admin.setRole(spare.id, user.id, UserRole.PUBLIC);
    expect((await refresh(ended.refreshToken)).status).toBe(401);
  });

  it('role checks are unchanged, before and after a refresh', async () => {
    const root = await login((await newUser(UserRole.SUPER_ADMIN)).email);
    const patient = await login((await newUser()).email);
    const probe = (token?: string) => call('GET', '/probe/admin', { token }).then((r) => r.status);
    expect([await probe(), await probe(patient.accessToken), await probe(root.accessToken)]).toEqual([401, 403, 200]);
    expect(await probe((await refresh(patient.refreshToken)).body.accessToken)).toBe(403);
    expect(await probe((await refresh(root.refreshToken)).body.accessToken)).toBe(200);
  });

  it('access tokens issued before this release keep working until they expire', async () => {
    const user = await newUser();
    const legacy = jwt.sign({ sub: user.id, email: user.email, role: user.role });
    expect((await me(legacy)).status).toBe(200);
    expect((await call('POST', '/auth/logout', { token: legacy })).status).toBe(200);
    expect((await call('POST', '/auth/refresh/claim', { token: legacy })).status).toBe(401);
  });

  it('a Google sign-in collects its refresh token once', async () => {
    const user = await newUser();
    const { accessToken, ...rest } = await auth.oauthLogin({
      provider: 'google',
      providerId: 'g1',
      email: user.email,
      fullName: 'E2E',
    } as never);
    expect(rest).not.toHaveProperty('refreshToken');
    const claims = await Promise.all(
      [1, 2, 3].map(() => call('POST', '/auth/refresh/claim', { token: accessToken })),
    );
    const won = claims.filter((c) => c.status === 200);
    expect(won).toHaveLength(1);
    expect((await refresh(won[0].body.refreshToken)).status).toBe(200);
    expect((await call('POST', '/auth/refresh/claim')).status).toBe(401);
  });
});
