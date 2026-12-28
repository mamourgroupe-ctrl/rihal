# Authorization and the ACCOUNTANT Role

## Current model (VERIFIED)

Roles live on the tenant-scoped `User` row: `ADMIN`, `OPERATOR`,
`SUPERVISOR`, `VIEWER` (Prisma `Role` enum). Enforcement chain per request:
`ThrottlerGuard` → `JwtAuthGuard` (verifies token **and** re-checks session/
user/tenant/role in the DB) → `RolesGuard` (@Roles metadata) → Phase 0:
`PermissionsGuard` (@Permissions metadata). `tenantId` and role come from the
verified JWT claims only.

**Phase 0 change (IMPLEMENTED + TESTED):** permission-based authorization is
now available as `apps/api/src/auth/permissions.ts` + `PermissionsGuard` +
`@Permissions(...)`. It is backward-compatible: routes without permission
metadata behave exactly as before. No domain HTTP controllers exist yet, so
no route declares permissions today — financial/document routes added in
Phase 1 **must** declare them. Frontend role checks are never a security
boundary.

## Permission catalogue and current bundles

Permissions: `users.manage`, `tenant.configure`, `pilgrims.read/write`,
`groups.read/write`, `documents.read`, `documents.download`,
`documents.write`, `invoices.read/write`, `payments.read`, `payments.record`,
`fxRates.enter`, `reports.financial.read`, `reports.financial.export`,
`refunds.process`.

| Permission | ADMIN | SUPERVISOR | OPERATOR | VIEWER | ACCOUNTANT (target) |
|---|:-:|:-:|:-:|:-:|:-:|
| users.manage / tenant.configure | ✓ | | | | |
| pilgrims/groups read+write | ✓ | ✓ | ✓ | read | |
| documents.read / write | ✓ | ✓ | ✓ | read | |
| documents.download (identity docs) | ✓ | | | | |
| invoices.read | ✓ | ✓ | ✓ | ✓ | ✓ |
| invoices.write | ✓ | ✓ | | | ✓ |
| payments.read | ✓ | ✓ | | ✓ | ✓ |
| payments.record | ✓ | | | | ✓ |
| fxRates.enter | ✓ | | | | ✓ |
| reports.financial.read | ✓ | ✓ | | | ✓ |
| reports.financial.export | ✓ | | | | ✓ |
| refunds.process | ✓ | | | | ✓* |

\* subject to the explicit refund permission decision (see below).

## ACCOUNTANT target bundle (locked design, NOT IMPLEMENTED)

A dedicated **tenant-scoped** role for agency accounting staff:

- May: read/create invoices, read payments, record payments, enter exchange
  rates, read + export authorized financial reports, process refunds when the
  `refunds.process` grant is explicitly given (default decision for Phase 1:
  granted to ACCOUNTANT, denied to all other non-admin roles).
- Must NOT receive: `users.manage`, `tenant.configure`, pilgrim/group/
  document editing, `documents.download`, or any path to erase confirmed
  financial records (corrections are reversal/refund records, audited).
- No unrestricted pilgrim-data access: financial screens show the invoice/
  payment data fields the job needs, nothing more.

### Why it is not in code yet

Adding the role requires a Prisma migration (`ALTER TYPE "Role" ADD VALUE
'ACCOUNTANT'` — additive and safe in PostgreSQL, but it must be applied,
generated, seeded and integration-tested through the real migration pipeline;
this sandbox cannot run `prisma generate`). Phase 0 therefore locks the
bundle in this document and ADR-0003, and Phase 1 implements it as:
migration → `AUTH_ROLES`/`ROLE_PERMISSIONS` entry → JWT claim acceptance →
seed users → guard integration tests (incl. cross-role negatives) → audit
events for financial mutations.

## Customer access (open design point)

There is no customer/login identity today: `Pilgrim` is an operational record,
not an authenticated user, and no `CUSTOMER` role exists. Phase 1 must decide
how the customer portal authenticates (separate customer identity linked to a
pilgrim/booking vs. invite-based magic links). Do not stretch the staff `User`
model into customer accounts without that decision. REQUIRES APPROVAL.

## Rules

- Backend enforcement only; every financial/document mutation is audited
  (Phase 1 append-only tenant audit log) with actor, tenant, permission used.
- Fail-closed: missing/invalid token 401, insufficient role/permission 403,
  missing tenant context rejected before any query.
- Role bundles are data (`ROLE_PERMISSIONS`), reviewed in code review like
  schema changes; adding a permission to a bundle is a security change.
