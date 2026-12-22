import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma, User } from '@prisma/client';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { isWithinLifetime, sessionDeadline } from '../../../config/session-lifetime';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditWriter } from '../../admin/audit.writer';
import { JwtPayload } from '../strategies/jwt.strategy';

/** How long after a Google sign-in the client may collect its refresh token. */
const CLAIM_WINDOW_MS = 5 * 60 * 1000;

/**
 * A spent token presented this soon after it was spent is taken for a race — two
 * browser tabs, or a retry whose first answer was lost — and is refused without
 * ending the session. Later than this it is treated as stolen. It is refused
 * either way; the window only decides whether the session survives.
 */
const REUSE_GRACE_MS = 30 * 1000;

const MAX_USER_AGENT = 255;

export type RevokeReason =
  | 'logout'
  | 'password_changed'
  | 'password_reset'
  | 'deactivated'
  | 'token_reuse';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

/**
 * Device sessions and the refresh tokens that keep them alive.
 *
 * The access token stays the short-lived JWT every guard already understands. A
 * refresh token is 32 random bytes, stored only as a SHA-256 hash (there is
 * nothing to brute-force, so no slow hash and no signing secret), and is
 * replaced each time it is used.
 *
 * A session ends a fixed time after sign-in, set by the owner's role
 * (config/session-lifetime.ts). Refreshing renews the access token within that
 * time; it does not buy more of it.
 */
@Injectable()
export class SessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly auditWriter: AuditWriter,
  ) {}

  /** Open a session for a completed sign-in. */
  async start(user: User, userAgent?: string): Promise<TokenPair> {
    const refreshToken = this.newToken();
    const session = await this.open(user, userAgent, {
      refreshTokens: { create: { tokenHash: this.hash(refreshToken) } },
    });
    return { accessToken: await this.signAccessToken(user, session.id), refreshToken };
  }

  /**
   * Open a session whose access token is about to travel in a redirect URL. No
   * refresh token is minted: URLs end up in history and proxy logs, which a
   * token lasting weeks must not. The client collects it with claim().
   */
  async startClaimable(user: User, userAgent?: string): Promise<{ accessToken: string }> {
    const session = await this.open(user, userAgent, {
      claimableUntil: new Date(Date.now() + CLAIM_WINDOW_MS),
    });
    return { accessToken: await this.signAccessToken(user, session.id) };
  }

  /** Collect the first refresh token of a session opened by startClaimable. Once. */
  async claim(sessionId: string | undefined): Promise<{ refreshToken: string }> {
    if (!sessionId) throw this.refused();
    const refreshToken = this.newToken();
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.authSession.updateMany({
        where: { id: sessionId, revokedAt: null, claimableUntil: { gt: now } },
        data: { claimableUntil: null },
      });
      if (claimed.count !== 1) throw this.refused();
      await tx.refreshToken.create({
        data: { sessionId, tokenHash: this.hash(refreshToken) },
      });
    });
    return { refreshToken };
  }

  /** Exchange a refresh token for a new access token and a new refresh token. */
  async refresh(
    rawToken: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<TokenPair & { user: User }> {
    const record = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: this.hash(rawToken) },
      include: { session: { include: { user: true } } },
    });
    if (!record) throw this.refused();

    const { session } = record;
    const { user } = session;
    const now = new Date();

    if (session.revokedAt) throw this.refused();

    // Before the expiry check: a spent token is evidence even after the session ends.
    if (record.usedAt) {
      if (now.getTime() - record.usedAt.getTime() > REUSE_GRACE_MS) {
        await this.revoke(session.id, 'token_reuse');
        await this.auditWriter.write(
          user.id,
          'auth.refresh_token_reuse',
          'User',
          user.id,
          {
            module: 'Authentication',
            action: 'Refresh Token Reuse',
            status: 'Failed',
            userEmail: user.email,
            userName: user.fullName,
            userRole: user.role,
            reason: 'A spent refresh token was presented; the session was ended',
            userAgent,
          },
          ipAddress,
        );
      }
      throw this.refused();
    }

    if (!isWithinLifetime(this.config, user.role, session, now)) throw this.refused();
    if (!user.isActive) {
      await this.revoke(session.id, 'deactivated');
      throw this.refused();
    }

    const refreshToken = this.newToken();
    // Counted from sign-in, for the role held now, so this only moves when the
    // role has changed since the last refresh.
    const expiresAt = sessionDeadline(this.config, user.role, session.createdAt);

    // Both conditional updates are the concurrency control. Of two requests
    // holding the same token, the second waits on the row lock and then matches
    // nothing; likewise a revocation that commits first makes the session
    // update match nothing. Either way everything here rolls back.
    await this.prisma.$transaction(async (tx) => {
      const spent = await tx.refreshToken.updateMany({
        where: { id: record.id, usedAt: null },
        data: { usedAt: now },
      });
      if (spent.count !== 1) throw this.refused();

      const renewed = await tx.authSession.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { lastUsedAt: now, expiresAt },
      });
      if (renewed.count !== 1) throw this.refused();

      await tx.refreshToken.create({
        data: { sessionId: session.id, tokenHash: this.hash(refreshToken) },
      });
    });

    return { accessToken: await this.signAccessToken(user, session.id), refreshToken, user };
  }

  /** The session a refresh token belongs to, spent or not. For sign-out. */
  async findByRefreshToken(rawToken: string) {
    const record = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: this.hash(rawToken) },
      select: { session: { select: { id: true, userId: true } } },
    });
    return record?.session ?? null;
  }

  /** End one session. */
  revoke(sessionId: string, reason: RevokeReason) {
    return this.prisma.authSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }

  /**
   * End every session of an account, optionally sparing the caller's own.
   * Returned un-awaited so it can join the $transaction that changes the
   * password or deactivates the account.
   */
  revokeAll(
    userId: string,
    reason: RevokeReason,
    exceptSessionId?: string,
  ): Prisma.PrismaPromise<Prisma.BatchPayload> {
    return this.prisma.authSession.updateMany({
      where: {
        userId,
        revokedAt: null,
        ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}),
      },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }

  private async open(
    user: User,
    userAgent: string | undefined,
    data: Pick<Prisma.AuthSessionUncheckedCreateInput, 'refreshTokens' | 'claimableUntil'>,
  ) {
    // Set here rather than left to the column default, so the deadline is
    // measured from the same instant.
    const createdAt = new Date();
    // Tidy this account's dead sessions while we are here; no scheduler needed.
    await this.prisma.authSession.deleteMany({
      where: { userId: user.id, expiresAt: { lt: createdAt } },
    });
    return this.prisma.authSession.create({
      data: {
        ...data,
        userId: user.id,
        userAgent: userAgent?.slice(0, MAX_USER_AGENT) ?? null,
        createdAt,
        expiresAt: sessionDeadline(this.config, user.role, createdAt),
      },
    });
  }

  private signAccessToken(user: User, sessionId: string): Promise<string> {
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      sid: sessionId,
      // Two tokens signed within one second would otherwise be identical.
      jti: randomUUID(),
    };
    return this.jwt.signAsync(payload);
  }

  private newToken(): string {
    return randomBytes(32).toString('base64url');
  }

  private hash(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }

  /** One answer for every refusal, so a caller learns nothing about the token. */
  private refused() {
    return new UnauthorizedException('Your session has expired. Please sign in again.');
  }
}
