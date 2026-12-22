import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * How long a sign-in lasts, counted from the sign-in itself. Renewing the access
 * token never moves the end: when it arrives, the person signs in again.
 *
 * `max` is the policy and the default. The setting can shorten it for one
 * deployment but not lengthen it — a longer session is a change to the policy,
 * made here and reviewed, not a line in one server's .env.
 */
const POLICY = {
  user: { env: 'SESSION_LIFETIME_USER', max: '14d' },
  pharmacyAdmin: { env: 'SESSION_LIFETIME_PHARMACY_ADMIN', max: '7d' },
  superAdmin: { env: 'SESSION_LIFETIME_SUPER_ADMIN', max: '8h' },
} as const;

type Tier = keyof typeof POLICY;

/**
 * Every role, spelled out: a Record, so adding a role without deciding this
 * does not compile. ADMIN reaches platform billing and the medicine catalogue,
 * so it is held to the administrator limit rather than the ordinary user's.
 */
const TIER: Record<UserRole, Tier> = {
  PUBLIC: 'user',
  PHARMACY_STAFF: 'user',
  ENTERPRISE: 'user',
  GOVERNMENT: 'user',
  PHARMACY_ADMIN: 'pharmacyAdmin',
  ADMIN: 'superAdmin',
  SUPER_ADMIN: 'superAdmin',
};

const MIN_LIFETIME_MS = 5 * MINUTE;
const UNITS: Record<string, number> = { m: MINUTE, h: HOUR, d: DAY };

/**
 * `14d`, `8h`, `30m` → milliseconds; null when it is none of those. The unit is
 * required: a bare `8` could be meant as hours or days, and either would boot.
 */
function parseLifetime(value: string): number | null {
  const match = /^(\d+)\s*([mhd])$/i.exec(value.trim());
  return match ? Number(match[1]) * UNITS[match[2].toLowerCase()] : null;
}

/** What is wrong with the configured lifetimes, one line each. Unset is fine. */
export function sessionLifetimeProblems(env: Record<string, unknown>): string[] {
  return Object.values(POLICY).flatMap(({ env: name, max }) => {
    const raw = String(env[name] ?? '').trim();
    if (!raw) return [];
    const ms = parseLifetime(raw);
    if (ms !== null && ms >= MIN_LIFETIME_MS && ms <= parseLifetime(max)!) return [];
    return [
      `${name} must be a number with a unit (m, h or d), from 5m up to the policy limit of ${max} (got "${raw}").`,
    ];
  });
}

/** The lifetime in force for a role, as written (`14d`). */
export function sessionLifetimeLabel(config: ConfigService, role: UserRole): string {
  const { env, max } = POLICY[TIER[role]];
  const raw = config.get<string>(env)?.trim();
  // Boot validation has refused anything else already; checked again so that a
  // value which slipped past it falls back to the policy, never beyond it.
  return raw && sessionLifetimeProblems({ [env]: raw }).length === 0 ? raw : max;
}

/** When a session opened at `createdAt` must end, for someone holding `role`. */
export function sessionDeadline(config: ConfigService, role: UserRole, createdAt: Date): Date {
  return new Date(createdAt.getTime() + parseLifetime(sessionLifetimeLabel(config, role))!);
}

/**
 * Whether a session is still within its lifetime for the role its owner holds
 * now. Both limits apply. The role's, so a promotion shortens a session at once;
 * and the recorded one, so a session that has ended stays ended if its owner is
 * later moved to a role with a longer limit.
 */
export function isWithinLifetime(
  config: ConfigService,
  role: UserRole,
  session: { createdAt: Date; expiresAt: Date },
  now = new Date(),
): boolean {
  return now < session.expiresAt && now < sessionDeadline(config, role, session.createdAt);
}
