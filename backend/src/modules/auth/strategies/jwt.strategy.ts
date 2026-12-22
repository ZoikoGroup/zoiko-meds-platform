import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { UserRole } from '@prisma/client';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { isWithinLifetime } from '../../../config/session-lifetime';
import { PrismaService } from '../../../prisma/prisma.service';

export interface JwtPayload {
  sub: string;
  email: string;
  role: UserRole;
  /** The AuthSession this token belongs to. Absent on tokens issued before sessions existed. */
  sid?: string;
  jti?: string;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  pharmacyId: string | null;
  sessionId?: string;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      // Guaranteed present & safe by validateEnv at boot.
      secretOrKey: config.getOrThrow<string>('JWT_SECRET'),
    });
  }

  // Re-hydrate from the DB on every request so role changes / deactivations
  // take effect immediately rather than living stale inside an old token.
  async validate(payload: JwtPayload): Promise<AuthenticatedUser> {
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
    });
    if (!user || !user.isActive) {
      throw new UnauthorizedException('Account is inactive or no longer exists');
    }
    // Same reasoning for the session: signing out, changing a password or reaching
    // the role's time limit ends it now, not whenever this token happens to expire.
    if (payload.sid) {
      const session = await this.prisma.authSession.findUnique({
        where: { id: payload.sid },
        select: { revokedAt: true, createdAt: true, expiresAt: true },
      });
      if (
        !session ||
        session.revokedAt ||
        !isWithinLifetime(this.config, user.role, session)
      ) {
        throw new UnauthorizedException('This session has ended');
      }
    }
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      pharmacyId: user.pharmacyId,
      sessionId: payload.sid,
    };
  }
}
