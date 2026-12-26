# Multi-Tenancy and PostgreSQL RLS

## How isolation works today (VERIFIED)

```
Login (tenantSlug + email)           Protected request
─────────────────────────            ─────────────────
tenant row resolved by slug    →     JwtAuthGuard verifies HS256 JWT (iss/aud)
(column-limited SELECT grant)        and re-checks DB session/user/tenant/role
user read inside withTenant          TenantContextInterceptor copies the
                                     verified tenantId claim into AsyncLocalStorage
                                     PrismaService.withTenant(tenantId, fn):
                                       • rejects tenantId ≠ ALS context (403)
                                       • $transaction + set_config('app.current_tenant_id', …, true)
                                     PostgreSQL RLS (ENABLE + FORCE) filters every row
```

Defense layers, in order:

1. **Identity**: `tenantId` is taken only from signed JWT claims after
   `AuthService.isAccessSessionActive` revalidates session, user, tenant status
   and role against the database. Clients never supply `tenantId` (extra body
   fields are rejected by Zod schemas); login uses `tenantSlug`.
2. **Application context**: `TenantContext` (AsyncLocalStorage) carries the
   verified tenant through async work. `PrismaService.withTenant` refuses an
   explicit tenant that differs from the ALS value and refuses an empty tenant.
3. **Database RLS**: every tenant-scoped table (11: users, pilgrims, groups,
   group_members, documents, invoices, invoice_items, notifications,
   auth_sessions, refresh_tokens, password_reset_tokens) has ENABLE + FORCE
   ROW LEVEL SECURITY with `USING` and `WITH CHECK` on
   `tenantId = NULLIF(current_setting('app.current_tenant_id', true), '')`.
   Missing/empty context ⇒ no rows visible, writes rejected (fail-closed).
4. **Composite foreign keys**: child rows reference `(tenantId, id)` pairs, so a
   cross-tenant association is rejected by the database even if the service
   layer has a bug.
5. **Role separation**: `rihal_app` (runtime) is not the table owner, not
   SUPERUSER/BYPASSRLS, is not a member of `rihal_migrator`, and has only
   SELECT/INSERT/UPDATE (no physical DELETE — archiving is the supported
   path). `rihal_migrator` owns the schema and runs migrations/seeds only.
   The app role can SELECT only `id/slug/status/archivedAt` from `tenants`.

Pre-authentication exception (documented, narrow): refresh-token and
password-reset lookups run under a hash-scoped GUC
(`app.refresh_token_hash` / `app.password_reset_token_hash`) that reveals at
most the single row whose SHA-256 hash the caller possesses; all writes still
require the normal tenant context (`WITH CHECK`).

## Trust boundary (must be stated honestly)

The `app.current_tenant_id` GUC is a trust boundary between API and database:
anyone holding `rihal_app` credentials can set it. RLS therefore protects
against incomplete application filters and cross-tenant bugs, **not** against
stolen runtime credentials or SQL injection. Injection prevention, secret
handling, and claim verification remain mandatory (see `docs/decisions.md`,
2026-10-29). This gap cannot be closed by RLS alone and is accepted with the
compensating controls above.

## Rules for all future code

- Every tenant-scoped read/write goes through `PrismaService.withTenant`
  (or the hash-lookup variants for pre-auth token flows). No bare client use.
- `tenantId` parameters on services must be derived from verified claims by
  the caller (controllers/guards), never from request bodies/query params.
- New tenant-scoped tables: `tenantId NOT NULL`, composite FKs, ENABLE+FORCE
  RLS policy, explicit grants to `rihal_app` in the same migration; update
  `packages/database/prisma/rls.sql` (reference script) in lockstep.
- New global (non-tenant) tables get no default app-role privileges; grants
  are deliberate per-migration (see `roles-bootstrap.sql`).
- Financial and document tables are tenant-scoped without exception.

## Phase 0 review checklist result

| Check | Result |
|---|---|
| RLS ENABLE + FORCE on all tenant tables | VERIFIED in `rls.sql` + migration `20261029100000_tenant_rls` |
| Fail-closed without tenant context | VERIFIED (NULLIF policy; `withTenant` throws on empty) |
| Cross-tenant read/write rejection | IMPLEMENTED; integration tests exist and were CI-green on PR #13; local re-run BLOCKED (no Postgres in sandbox) |
| `withTenant` mismatch rejection | VERIFIED + TESTED (`prisma.service.test.ts`) |
| Composite FK integrity | VERIFIED in schema/migrations |

Open hardening item for Phase 1: domain services accept a bare `tenantId`
string. Once HTTP controllers exist they must pass the claim-derived tenant
(and actor permissions) — never client input. A future refactor should make
"verified tenant + actor" a single context object so a controller cannot
accidentally pass the wrong thing.
