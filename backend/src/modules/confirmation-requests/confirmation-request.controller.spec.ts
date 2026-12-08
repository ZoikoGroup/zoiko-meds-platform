/* eslint-disable @typescript-eslint/no-explicit-any */
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { UserRole } from '@prisma/client';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PharmacyController } from '../pharmacy/pharmacy.controller';
import { ConfirmationRequestController } from './confirmation-request.controller';

type Route = { handler: string; method: string; path: string; roles?: UserRole[] };

function routesOf(ctrl: any): Route[] {
  const proto = ctrl.prototype;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor' && Reflect.hasMetadata(PATH_METADATA, proto[name]))
    .map((name) => ({
      handler: name,
      method: RequestMethod[Reflect.getMetadata(METHOD_METADATA, proto[name])],
      path: Reflect.getMetadata(PATH_METADATA, proto[name]),
      roles: Reflect.getMetadata(ROLES_KEY, proto[name]),
    }));
}

/** Express-style match of a route template against a concrete path. */
function matches(template: string, path: string): boolean {
  const re = new RegExp(`^${template.replace(/:[^/]+/g, '[^/]+')}$`);
  return re.test(path);
}

describe('ConfirmationRequestController — the contract the app calls', () => {
  const routes = routesOf(ConfirmationRequestController);
  const PHARMACY_ROLES = [UserRole.PHARMACY_ADMIN, UserRole.PHARMACY_STAFF];

  it('mounts under /pharmacies', () => {
    expect(Reflect.getMetadata(PATH_METADATA, ConfirmationRequestController)).toBe('pharmacies');
  });

  it('serves exactly the four routes the app calls, with the right roles', () => {
    const table = routes.map((r) => `${r.method} /pharmacies/${r.path}`).sort();
    expect(table).toEqual(
      [
        'GET /pharmacies/confirmation-requests/mine',
        'GET /pharmacies/me/confirmation-requests',
        'PATCH /pharmacies/me/confirmation-requests/:id',
        'POST /pharmacies/:id/confirmation-requests',
      ].sort(),
    );
    const roles = Object.fromEntries(routes.map((r) => [r.handler, r.roles]));
    expect(roles.create).toEqual([UserRole.PUBLIC]);
    expect(roles.listMine).toEqual([UserRole.PUBLIC]);
    expect(roles.listForPharmacy).toEqual(PHARMACY_ROLES);
    expect(roles.respond).toEqual(PHARMACY_ROLES);
  });

  it('requires a signed-in user on every route, then checks the role', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ConfirmationRequestController)).toEqual([
      JwtAuthGuard,
      RolesGuard,
    ]);
  });

  it('rate-limits sending requests more tightly than the global limit', () => {
    const keys = Reflect.getMetadataKeys(ConfirmationRequestController.prototype.create);
    expect(keys.some((k: unknown) => String(k).startsWith('THROTTLER:LIMIT'))).toBe(true);
  });

  it('cannot be shadowed by an existing PharmacyController route', () => {
    const concrete: Record<string, string> = {
      GET_mine: 'confirmation-requests/mine',
      GET_list: 'me/confirmation-requests',
      PATCH: 'me/confirmation-requests/req123',
      POST: 'ph123/confirmation-requests',
    };
    const ours = [
      ['GET', concrete.GET_mine],
      ['GET', concrete.GET_list],
      ['PATCH', concrete.PATCH],
      ['POST', concrete.POST],
    ];
    for (const existing of routesOf(PharmacyController)) {
      for (const [method, path] of ours) {
        if (existing.method !== method) continue;
        expect({ existing: `${existing.method} ${existing.path}`, path, hit: matches(existing.path, path) }).toEqual({
          existing: `${existing.method} ${existing.path}`,
          path,
          hit: false,
        });
      }
    }
  });
});
