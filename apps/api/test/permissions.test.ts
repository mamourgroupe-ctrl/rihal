import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { PermissionsGuard } from '../src/auth/permissions.guard';
import { assertPermission, hasPermission, PERMISSIONS, ROLE_PERMISSIONS } from '../src/auth/permissions';
import type { AuthenticatedRequest } from '../src/auth/auth.types';

function executionContext(request: AuthenticatedRequest): ExecutionContext {
  return {
    getHandler: () => function handler() {},
    getClass: () => class TestController {},
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function reflectorReturning(metadata: unknown): Reflector {
  return { getAllAndOverride: vi.fn().mockReturnValue(metadata) } as unknown as Reflector;
}

function requestFor(role: AuthenticatedRequest['auth'] extends infer U ? U extends { role: infer R } ? R : never : never) {
  return {
    headers: {},
    auth: { sub: 'user-test', tenantId: 'tenant-test', role, sid: 'session-test' },
  } as AuthenticatedRequest;
}

describe('role permission bundles (existing roles only)', () => {
  it('gives ADMIN every permission inside the tenant', () => {
    expect(ROLE_PERMISSIONS.ADMIN).toEqual(PERMISSIONS);
  });

  it('denies financial recording, FX entry, exports and document download to OPERATOR', () => {
    expect(hasPermission('OPERATOR', 'payments.record')).toBe(false);
    expect(hasPermission('OPERATOR', 'fxRates.enter')).toBe(false);
    expect(hasPermission('OPERATOR', 'reports.financial.export')).toBe(false);
    expect(hasPermission('OPERATOR', 'documents.download')).toBe(false);
    expect(hasPermission('OPERATOR', 'users.manage')).toBe(false);
    expect(hasPermission('OPERATOR', 'pilgrims.write')).toBe(true);
  });

  it('lets SUPERVISOR create invoices and read payments without recording them', () => {
    expect(hasPermission('SUPERVISOR', 'invoices.write')).toBe(true);
    expect(hasPermission('SUPERVISOR', 'payments.read')).toBe(true);
    expect(hasPermission('SUPERVISOR', 'payments.record')).toBe(false);
    expect(hasPermission('SUPERVISOR', 'refunds.process')).toBe(false);
  });

  it('keeps VIEWER read-only, including read-only financial visibility', () => {
    expect(hasPermission('VIEWER', 'payments.read')).toBe(true);
    expect(hasPermission('VIEWER', 'pilgrims.write')).toBe(false);
    expect(hasPermission('VIEWER', 'invoices.write')).toBe(false);
    expect(hasPermission('VIEWER', 'reports.financial.read')).toBe(false);
  });

  it('fails closed for an unrecognized role instead of throwing', () => {
    // Runtime callers may supply roles the TS type forbids (e.g. a future
    // DB enum value). hasPermission must deny, never throw a TypeError.
    expect(hasPermission('ACCOUNTANT' as never, 'payments.record')).toBe(false);
    expect(hasPermission('ADMIN', 'bogus.permission' as never)).toBe(false);
  });

  // Regression (Phase 0 minimal fix): ROLE_PERMISSIONS is a plain object, so
  // prototype keys resolve to inherited Object.prototype members. A naive
  // ROLE_PERMISSIONS[role]?.includes(...) lookup throws a TypeError for
  // these instead of failing closed.
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    'fails closed without throwing for prototype-key role %j',
    (role) => {
      expect(() => hasPermission(role as never, 'pilgrims.read')).not.toThrow();
      expect(() => hasPermission(role as never, 'payments.record')).not.toThrow();
      expect(hasPermission(role as never, 'pilgrims.read')).toBe(false);
      expect(hasPermission(role as never, 'payments.record')).toBe(false);
      expect(() => assertPermission(role as never, 'pilgrims.read')).toThrow(ForbiddenException);
    },
  );

  it('freezes the permission bundles so importers cannot widen a role at runtime', () => {
    expect(Object.isFrozen(PERMISSIONS)).toBe(true);
    expect(Object.isFrozen(ROLE_PERMISSIONS)).toBe(true);
    expect(Object.isFrozen(ROLE_PERMISSIONS.OPERATOR)).toBe(true);
  });

  it('does not pretend the ACCOUNTANT role exists before its Phase 1 migration', () => {
    // Locked target bundle lives in docs/architecture/authorization.md.
    // The Prisma Role enum has no ACCOUNTANT value yet, so the runtime map
    // must not contain one either.
    expect((ROLE_PERMISSIONS as Record<string, unknown>)['ACCOUNTANT']).toBeUndefined();
  });
});

describe('PermissionsGuard', () => {
  it('allows any authenticated user when no permission metadata is declared', () => {
    const guard = new PermissionsGuard(reflectorReturning(undefined));
    expect(guard.canActivate(executionContext(requestFor('VIEWER')))).toBe(true);
  });

  it('allows a role holding the required permission', () => {
    const guard = new PermissionsGuard(reflectorReturning(['invoices.write']));
    expect(guard.canActivate(executionContext(requestFor('SUPERVISOR')))).toBe(true);
  });

  it('returns HTTP 403 when the role lacks the required permission', () => {
    const guard = new PermissionsGuard(reflectorReturning(['payments.record']));
    let thrown: unknown;
    try {
      guard.canActivate(executionContext(requestFor('SUPERVISOR')));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ForbiddenException);
    expect((thrown as ForbiddenException).getStatus()).toBe(403);
  });

  it('returns HTTP 403 when permission metadata exists but there is no user', () => {
    const guard = new PermissionsGuard(reflectorReturning(['invoices.read']));
    let thrown: unknown;
    try {
      guard.canActivate(executionContext({ headers: {} } as AuthenticatedRequest));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ForbiddenException);
  });
});
