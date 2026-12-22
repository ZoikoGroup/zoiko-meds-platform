import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';
import {
  isWithinLifetime,
  sessionDeadline,
  sessionLifetimeLabel,
  sessionLifetimeProblems,
} from './session-lifetime';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const cfg = (env: Record<string, string> = {}) =>
  ({ get: (key: string) => env[key] }) as unknown as ConfigService;

describe('session lifetimes', () => {
  it.each([
    [UserRole.PUBLIC, 14 * DAY],
    [UserRole.PHARMACY_STAFF, 14 * DAY],
    [UserRole.ENTERPRISE, 14 * DAY],
    [UserRole.GOVERNMENT, 14 * DAY],
    [UserRole.PHARMACY_ADMIN, 7 * DAY],
    [UserRole.ADMIN, 8 * HOUR],
    [UserRole.SUPER_ADMIN, 8 * HOUR],
  ])('%s is held to its limit', (role, ms) => {
    const start = new Date('2026-12-22T09:00:00Z');
    expect(+sessionDeadline(cfg(), role, start) - +start).toBe(ms);
  });

  it('can be shortened by configuration, one tier at a time', () => {
    const config = cfg({ SESSION_LIFETIME_SUPER_ADMIN: '30m' });
    expect(sessionLifetimeLabel(config, UserRole.SUPER_ADMIN)).toBe('30m');
    expect(sessionLifetimeLabel(config, UserRole.PUBLIC)).toBe('14d');
  });

  it('falls back to the policy, never past it, if a bad value gets by validation', () => {
    for (const value of ['30d', '9h', '8', 'forever', '0h']) {
      expect(sessionLifetimeLabel(cfg({ SESSION_LIFETIME_SUPER_ADMIN: value }), UserRole.SUPER_ADMIN)).toBe('8h');
    }
  });

  it('reports values that are malformed, too short, or longer than the policy', () => {
    const problems = (value: string) => sessionLifetimeProblems({ SESSION_LIFETIME_PHARMACY_ADMIN: value });
    for (const ok of ['', '7d', '168h', '5m']) expect(problems(ok)).toEqual([]);
    for (const bad of ['8d', '169h', '7', '-7d', 'week', '4m', '3600s']) {
      expect(problems(bad)).toEqual([expect.stringContaining('SESSION_LIFETIME_PHARMACY_ADMIN')]);
    }
    expect(sessionLifetimeProblems({})).toEqual([]);
  });

  it('ends at the earlier of the recorded deadline and the current role’s', () => {
    const now = new Date();
    const ago = (ms: number) => new Date(+now - ms);
    const session = (age: number, limit: number) => ({ createdAt: ago(age), expiresAt: new Date(+ago(age) + limit) });
    const live = (role: UserRole, s: { createdAt: Date; expiresAt: Date }) => isWithinLifetime(cfg(), role, s, now);

    // Promoted: nine hours in is fine for a patient and over for a super admin.
    expect(live(UserRole.PUBLIC, session(9 * HOUR, 14 * DAY))).toBe(true);
    expect(live(UserRole.SUPER_ADMIN, session(9 * HOUR, 14 * DAY))).toBe(false);
    // Demoted after the end: does not come back to life.
    expect(live(UserRole.PUBLIC, session(9 * HOUR, 8 * HOUR))).toBe(false);
    // The deadline itself is already over.
    expect(live(UserRole.SUPER_ADMIN, session(8 * HOUR, 8 * HOUR))).toBe(false);
  });
});
