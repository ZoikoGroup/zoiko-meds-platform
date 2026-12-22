/* eslint-disable @typescript-eslint/no-explicit-any */
import { UnauthorizedException } from '@nestjs/common';
import { SessionService } from './session.service';

/**
 * The refusal and rotation rules, over an in-memory store. What only a real
 * database can prove — row locks under concurrency, cascades, the HTTP layer —
 * is in refresh-token.e2e.db.spec.ts.
 */
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** Move a session's sign-in, and with it its deadline, into the past. */
const age = (session: any, ms: number) => {
  session.createdAt = new Date(+session.createdAt - ms);
  session.expiresAt = new Date(+session.expiresAt - ms);
};

function harness() {
  const user: any = { id: 'u1', email: 'a@z.test', fullName: 'A', role: 'PUBLIC', isActive: true };
  const sessions: any[] = [];
  const tokens: any[] = [];

  const matches = (row: any, where: any): boolean =>
    Object.entries(where).every(([key, want]: [string, any]) => {
      const have = row[key];
      if (want === null || typeof want !== 'object') return have === want;
      if ('gt' in want) return have !== null && have > want.gt;
      if ('lt' in want) return have !== null && have < want.lt;
      if ('not' in want) return have !== want.not;
      throw new Error(`unsupported filter on ${key}`);
    });
  const table = (rows: any[]) => ({
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => rows.splice(rows.indexOf(r), 1));
      return { count: hit.length };
    }),
  });
  const addToken = (data: any) => tokens.push({ id: `t${tokens.length}`, usedAt: null, ...data });

  const prisma: any = {
    authSession: {
      ...table(sessions),
      create: jest.fn(async ({ data: { refreshTokens, ...data } }: any) => {
        const row = { id: `s${sessions.length + 1}`, revokedAt: null, claimableUntil: null, ...data };
        sessions.push(row);
        if (refreshTokens) addToken({ sessionId: row.id, ...refreshTokens.create });
        return row;
      }),
    },
    refreshToken: {
      ...table(tokens),
      create: jest.fn(async ({ data }: any) => addToken(data)),
      findUnique: jest.fn(async ({ where }: any) => {
        const row = tokens.find((t) => t.tokenHash === where.tokenHash);
        if (!row) return null;
        return { ...row, session: { ...sessions.find((s) => s.id === row.sessionId), user } };
      }),
    },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  };
  let n = 0;
  const jwt: any = { signAsync: jest.fn(async () => `access-${++n}`) };
  const audit: any = { write: jest.fn() };
  const service = new SessionService(prisma, jwt, { get: () => undefined } as any, audit);
  return { service, user, sessions, tokens, jwt, audit };
}

describe('SessionService', () => {
  it('stores only a hash of the refresh token', async () => {
    const h = harness();
    const { refreshToken } = await h.service.start(h.user, 'x'.repeat(400));

    expect(JSON.stringify([h.tokens, h.sessions])).not.toContain(refreshToken);
    expect(h.tokens[0].tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(h.sessions[0].userAgent).toHaveLength(255);
    expect(h.jwt.signAsync).toHaveBeenCalledWith(expect.objectContaining({ sub: 'u1', sid: 's1' }));
  });

  it('rotates both tokens', async () => {
    const h = harness();
    const first = await h.service.start(h.user);

    const second = await h.service.refresh(first.refreshToken);

    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect(second.accessToken).not.toBe(first.accessToken);
    await expect(h.service.refresh(second.refreshToken)).resolves.toBeDefined();
  });

  describe.each([
    ['PUBLIC', 14 * DAY],
    ['PHARMACY_ADMIN', 7 * DAY],
    ['SUPER_ADMIN', 8 * HOUR],
  ])('%s', (role, lifetime) => {
    it('gets its lifetime at sign-in, and refreshing never adds to it', async () => {
      const h = harness();
      h.user.role = role;
      let { refreshToken } = await h.service.start(h.user);
      const [session] = h.sessions;
      expect(+session.expiresAt - +session.createdAt).toBe(lifetime);

      // In use right up to the last minute, refreshing all the way.
      for (let i = 0; i < 4; i++) {
        age(session, lifetime / 4 - 15_000);
        const deadline = +session.expiresAt;
        ({ refreshToken } = await h.service.refresh(refreshToken));
        expect(+session.expiresAt).toBe(deadline);
      }
      age(session, 61_000);
      await expect(h.service.refresh(refreshToken)).rejects.toThrow(UnauthorizedException);
    });

    it('cannot refresh a revoked session, however new', async () => {
      const h = harness();
      h.user.role = role;
      const { refreshToken } = await h.service.start(h.user);
      await h.service.revoke('s1', 'logout');
      await expect(h.service.refresh(refreshToken)).rejects.toThrow(UnauthorizedException);
    });
  });

  it('applies the role held now: a promotion shortens the session, a demotion lengthens a live one', async () => {
    const h = harness();
    let { refreshToken } = await h.service.start(h.user);
    age(h.sessions[0], 2 * HOUR);

    h.user.role = 'SUPER_ADMIN';
    ({ refreshToken } = await h.service.refresh(refreshToken));
    expect(+h.sessions[0].expiresAt - +h.sessions[0].createdAt).toBe(8 * HOUR);

    h.user.role = 'PHARMACY_ADMIN';
    ({ refreshToken } = await h.service.refresh(refreshToken));
    expect(+h.sessions[0].expiresAt - +h.sessions[0].createdAt).toBe(7 * DAY);

    age(h.sessions[0], 7 * HOUR);
    h.user.role = 'SUPER_ADMIN';
    await expect(h.service.refresh(refreshToken)).rejects.toThrow(UnauthorizedException);
  });

  it('refuses a token spent moments ago but leaves the session alive', async () => {
    const h = harness();
    const first = await h.service.start(h.user);
    const second = await h.service.refresh(first.refreshToken);

    await expect(h.service.refresh(first.refreshToken)).rejects.toThrow(UnauthorizedException);
    expect(h.sessions[0].revokedAt).toBeNull();
    await expect(h.service.refresh(second.refreshToken)).resolves.toBeDefined();
  });

  it('treats a later replay as theft: ends the session and audits it', async () => {
    const h = harness();
    const first = await h.service.start(h.user);
    const second = await h.service.refresh(first.refreshToken);
    h.tokens[0].usedAt = new Date(Date.now() - 31_000);

    await expect(h.service.refresh(first.refreshToken)).rejects.toThrow(UnauthorizedException);
    expect(h.sessions[0].revokedReason).toBe('token_reuse');
    expect(h.audit.write.mock.calls[0][1]).toBe('auth.refresh_token_reuse');
    expect(JSON.stringify(h.audit.write.mock.calls)).not.toContain(first.refreshToken);
    // The thief's descendant token dies with it.
    await expect(h.service.refresh(second.refreshToken)).rejects.toThrow(UnauthorizedException);
  });

  it.each([
    ['unknown', () => 'nonsense'],
    ['expired', (h: any, t: string) => (age(h.sessions[0], 14 * DAY), t)],
    ['revoked', (h: any, t: string) => ((h.sessions[0].revokedAt = new Date()), t)],
    ['deactivated', (h: any, t: string) => ((h.user.isActive = false), t)],
  ])('refuses: %s — with one indistinguishable message', async (_name, arrange) => {
    const h = harness();
    const { refreshToken } = await h.service.start(h.user);
    await expect(h.service.refresh(arrange(h, refreshToken))).rejects.toThrow(
      'Your session has expired. Please sign in again.',
    );
    expect(h.tokens).toHaveLength(1);
  });

  it('gives a redirect sign-in no refresh token until it is claimed, once and in time', async () => {
    const h = harness();
    expect(await h.service.startClaimable(h.user)).not.toHaveProperty('refreshToken');
    expect(h.tokens).toHaveLength(0);

    const { refreshToken } = await h.service.claim('s1');
    await expect(h.service.claim('s1')).rejects.toThrow(UnauthorizedException);
    await expect(h.service.refresh(refreshToken)).resolves.toBeDefined();

    await h.service.startClaimable(h.user);
    h.sessions[1].claimableUntil = new Date(Date.now() - 1);
    await expect(h.service.claim('s2')).rejects.toThrow(UnauthorizedException);
    // An ordinary sign-in was handed its token already; there is nothing to claim.
    await h.service.start(h.user);
    await expect(h.service.claim('s3')).rejects.toThrow(UnauthorizedException);
    await expect(h.service.claim(undefined)).rejects.toThrow(UnauthorizedException);
  });

  it('revokes all sessions, or all but the caller’s', async () => {
    const h = harness();
    await h.service.start(h.user);
    await h.service.start(h.user);
    await h.service.revokeAll('u1', 'password_changed', 's2');
    expect(h.sessions.map((s) => Boolean(s.revokedAt))).toEqual([true, false]);
    await h.service.revokeAll('u1', 'password_reset');
    expect(h.sessions.every((s) => s.revokedAt)).toBe(true);
  });

  it('clears an account’s expired sessions at its next sign-in', async () => {
    const h = harness();
    await h.service.start(h.user);
    h.sessions[0].expiresAt = new Date(Date.now() - 1);
    await h.service.start(h.user);
    expect(h.sessions).toHaveLength(1);
  });
});
