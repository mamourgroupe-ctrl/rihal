import { ForbiddenException } from '@nestjs/common';
import type { AuthRole } from './auth.types';

/**
 * Phase 0 permission model (see docs/architecture/authorization.md).
 *
 * Authorization is permission-based: routes declare @Permissions(...) and
 * PermissionsGuard enforces them in the backend. Roles are only bundles of
 * permissions. The four roles below are the roles that exist in the
 * database today.
 *
 * The approved ACCOUNTANT role is deliberately NOT in this map: it does not
 * exist in the Prisma Role enum yet. Adding it requires a Phase 1 schema
 * migration (enum value + backfill policy); pretending it exists in code
 * would issue tokens the database cannot represent. Its target permission
 * bundle is locked in docs/architecture/authorization.md (ADR-0003).
 */
export const PERMISSIONS = [
  'users.manage',
  'tenant.configure',
  'pilgrims.read',
  'pilgrims.write',
  'groups.read',
  'groups.write',
  'documents.read',
  'documents.download',
  'documents.write',
  'invoices.read',
  'invoices.write',
  'payments.read',
  'payments.record',
  'fxRates.enter',
  'reports.financial.read',
  'reports.financial.export',
  'refunds.process',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Record<AuthRole, readonly Permission[]> = {
  // Tenant administrator: everything inside the tenant. There is no
  // platform/super-admin role in the current model.
  ADMIN: PERMISSIONS,
  // Day-to-day operations. No financial recording, no exports, no user or
  // tenant administration, and no direct download of identity documents.
  OPERATOR: [
    'pilgrims.read',
    'pilgrims.write',
    'groups.read',
    'groups.write',
    'documents.read',
    'documents.write',
    'invoices.read',
  ],
  // Operational oversight: like OPERATOR plus invoice creation and
  // read-only payment/financial-report visibility. Recording payments,
  // entering exchange rates, refunds and exports stay out.
  SUPERVISOR: [
    'pilgrims.read',
    'pilgrims.write',
    'groups.read',
    'groups.write',
    'documents.read',
    'documents.write',
    'invoices.read',
    'invoices.write',
    'payments.read',
    'reports.financial.read',
  ],
  // Read-only visibility, including financial reads. Metadata only:
  // documents.download is intentionally excluded (identity documents).
  VIEWER: [
    'pilgrims.read',
    'groups.read',
    'documents.read',
    'invoices.read',
    'payments.read',
  ],
};

// Bundles are security policy: freeze them so no importer can widen a role
// at runtime by mutating the shared arrays.
Object.freeze(PERMISSIONS);
for (const bundle of Object.values(ROLE_PERMISSIONS)) {
  Object.freeze(bundle);
}
Object.freeze(ROLE_PERMISSIONS);

export function hasPermission(role: AuthRole, permission: Permission): boolean {
  // Fail closed: an unrecognized role (e.g. a future DB enum value whose
  // bundle has not been added yet) gets no permissions instead of throwing.
  // The own-property check is load-bearing: ROLE_PERMISSIONS is a plain
  // object, so a lookup like ROLE_PERMISSIONS['__proto__'] (likewise
  // 'constructor', 'toString', 'hasOwnProperty') resolves to an inherited
  // Object.prototype member instead of undefined, and the old optional-chain
  // lookup then threw a TypeError instead of denying. Only own keys (the
  // four real bundles) may ever grant a permission.
  if (!Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, role)) {
    return false;
  }
  return ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
}

export function assertPermission(role: AuthRole, permission: Permission): void {
  if (!hasPermission(role, permission)) {
    throw new ForbiddenException(`Role ${role} lacks required permission ${permission}`);
  }
}
