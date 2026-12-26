# ADR-0003 — Permission-based authorization and the tenant-scoped ACCOUNTANT role

Status: Accepted (design Phase 0; ACCOUNTANT role implementation Phase 1)

## Context
Authorization today is role-only (`RolesGuard` with ADMIN/OPERATOR/SUPERVISOR/
VIEWER). Agencies need accounting staff who can record payments and enter
exchange rates without user administration, tenant configuration, or pilgrim
editing. Approved decision: introduce a dedicated tenant-scoped ACCOUNTANT
role with least-privilege financial permissions, enforced in the backend.

## Decision
Authorization becomes permission-based: routes declare `@Permissions(...)`,
`PermissionsGuard` enforces bundles (`apps/api/src/auth/permissions.ts`,
implemented Phase 0 for the four existing roles, no-op without metadata).
ACCOUNTANT's target bundle is locked in `docs/architecture/authorization.md`:
invoices read/write, payments read/record, `fxRates.enter`, financial
reports read/export, `refunds.process`; explicitly no user/tenant admin, no
pilgrim/group/document editing, no `documents.download`, no erasure of
confirmed financial records. The role itself lands in Phase 1 via migration.

## Alternatives Considered
- Give OPERATOR financial rights — rejected: mixes operations and cash
  handling; violates separation of duties the business approved.
- Frontend-only role hiding — rejected: not a security boundary.
- Per-user permission rows from day one — deferred: fixed role bundles are
  simpler to audit now; the permission catalogue already allows per-role
  tuning later without API changes.
- Create ACCOUNTANT in code before the DB enum exists — rejected: tokens
  could claim a role the database cannot store/seed; Phase 0 tests assert its
  absence from the runtime map to prevent drift.

## Consequences
One-line permission grants per route in Phase 1; role bundles become
security-reviewed code. SUPERVISOR intentionally cannot record payments or
enter rates (oversight ≠ cash handling) — confirm with agency owners if this
surprises them.

## Security Implications
Backend-only enforcement, claim-derived tenant+role, fail-closed 401/403,
financial mutations audited by actor+permission in Phase 1. `documents.download`
stays ADMIN-only by default because identity documents are the highest-PII
asset.

## Migration Implications
Phase 1 migration: `ALTER TYPE "Role" ADD VALUE 'ACCOUNTANT'` (additive),
regenerate client, extend `AUTH_ROLES` + `ROLE_PERMISSIONS`, seed guidance,
guard integration tests including negative cross-role cases. No existing user
rows change unless an admin reassigns them.
