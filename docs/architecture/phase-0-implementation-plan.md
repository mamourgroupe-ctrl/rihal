# Phase 0 — Implementation Plan and Outcome

Phase 0 = architecture lock + low-risk foundation hardening on the existing
stack. No migrations, no dependency changes, no auth-behavior changes, no
frontend, no Android, no queue/cache services were introduced.

## Stage 1 — Read-only inspection (done before any edit)

Verified: branch `arena/16e57ca6-rihal` @ `02ff96b` (PR #13 merged); pnpm/
Turborepo monorepo; NestJS 11 API only (`apps/api`), Prisma 6 package
(`packages/database`); JWT + refresh rotation; AsyncLocalStorage tenant
context; RLS ENABLE+FORCE on 11 tenant tables; domain services without HTTP
controllers; **no** Payment/Booking/FxRate/Refund/AuditLog models, **no**
ACCOUNTANT role, **no** frontend, **no** storage provider, **no** ADR
directory (decisions logged in Arabic in `docs/decisions.md`).
PR #1 (parallel `v2/` tree) and PR #14 (engine-less Prisma client) inspected
as references only. Baseline test status recorded below.

## Stage 2 — Architecture lock (this directory + `docs/adr/`)

8 documents (this file plus system-overview, multi-tenancy, financial-domain,
exchange-rate-policy, document-storage, authorization, frontend-strategy) and
ADRs 0001–0006. Existing conventions respected: `docs/decisions.md` (Arabic
decision log) and `docs/progress.md` (phase ledger) remain the historical
record; numbered ADRs start here because no ADR directory existed on main.

## Stage 3 — Controlled implementation (exact files)

New pure/tested modules (no DB schema, no runtime behavior change to existing
flows beyond stricter validation):

| File | Purpose |
|---|---|
| `apps/api/src/domain/money.ts` | Supported currencies (DZD/SAR/EUR), positive-money parsing, manual-rate quotes, BigInt HALF_UP conversion with immutable snapshot type |
| `apps/api/src/domain/document-storage.ts` | `ObjectStorageProvider` interface, lifecycle vocabulary, key safety/builder, MIME allowlist + size ceiling, signature detection/matching |
| `apps/api/src/auth/permissions.ts` | Permission catalogue + bundles for the 4 existing roles |
| `apps/api/src/auth/permissions.guard.ts` | `PermissionsGuard` (no-op without `@Permissions()` metadata) |

Modified (surgical):

| File | Change |
|---|---|
| `apps/api/src/domain/invoices.service.ts` | Currency restricted to DZD/SAR/EUR via `assertSupportedCurrency`; fallback default SAR→DZD |
| `apps/api/src/domain/documents.service.ts` | Storage-key safety, MIME allowlist, size ceiling enforced before DB access |
| `apps/api/src/auth/auth.decorators.ts` | `@Permissions()` decorator + key |
| `apps/api/src/auth/auth.module.ts` | Registers `PermissionsGuard` after `RolesGuard` |
| `.env.example` | Commented Cloudflare R2 variable template (no secrets, no values) |
| `README.md` | Stack table corrected to verified reality (RLS done; no frontend/Redis/Auth.js claims) |
| `docs/progress.md` | Phase 0 architecture-lock entry |

Explicitly NOT done: schema/migrations (ACCOUNTANT enum, tenant currency
defaults, Payment/FxRate/Booking/Refund/AuditLog tables), R2 provider +
endpoints, HTTP controllers for domain services, any frontend, dependency
upgrades, Redis/BullMQ, Android/Capacitor, merging PR #1/#14, pushing to main.

## Stage 4 — Verification (actually executed in this sandbox)

| Command | Result |
|---|---|
| `pnpm install --frozen-lockfile --ignore-scripts` | PASS |
| Baseline unit tests (pre-change) | API 18 passed / 12 DB skipped; database pkg 1 passed |
| `pnpm --filter @rihal/database db:generate`, `prisma validate` | BLOCKED — `binaries.prisma.sh` unreachable from sandbox (not an allowlisted host); no generated client |
| `pnpm lint` (via Turbo with corepack shim on PATH) | PASS (before and after changes) |
| New tests: `money`, `document-storage`, `permissions`, `phase0-domain-validation` | PASS — 46 tests (41 Phase 0 + 5 added by the independent review) |
| Full API unit run after review fixes | PASS — 64 passed / 12 skipped (all 12 are PostgreSQL integration tests requiring TEST_DATABASE_URL) |
| `tsc -p tsconfig.test.json` (api) | 103 pre-existing errors caused solely by the missing generated Prisma client — identical count before/after Phase 0 changes (verified via stash); zero errors in Phase 0 files |
| PostgreSQL RLS integration tests | BLOCKED locally (no Postgres, no Prisma binaries); CI on PR #13 was green with Postgres 16 — re-run via CI on the Phase 0 PR |

Honesty rule applied: skipped/blocked tests are reported as such, never as passes.

## Acceptance mapping (brief §5/§6)

- RLS ENABLE/FORCE, fail-closed context, composite FKs: VERIFIED by inspection;
  TESTED in CI on PR #13; local re-run BLOCKED.
- Manual FX entry math, direction, precision, zero/negative rejection,
  unsupported currencies, historical-snapshot independence: IMPLEMENTED + TESTED
  (pure kernel). Persistence, partial/multiple payments, allocations, refunds,
  reversals, unauthorized-rate-modification audit: Phase 1 (NOT IMPLEMENTED).
- Cross-tenant financial rejection: enforced by the same RLS/FK mechanism;
  financial-table-specific integration tests arrive with the Phase 1 tables.

## Recommended Phase 1 scope (in order)

1. Schema migration: `ACCOUNTANT` role enum; tenant `defaultCurrency` +
   `reportingCurrency`; align `Invoice.currency` DB default; DB `CHECK`s for
   currency codes; new tables with RLS (Payment, PaymentAllocation, Refund,
   Booking + BookingPriceSnapshot, FinancialAuditLog) per ADR-0005.
2. HTTP controllers for existing domain services with `@Permissions()` +
   claim-derived tenant/actor context; user-administration endpoints
   (`users.manage`) so the ACCOUNTANT bundle is assignable.
3. Payments service on `money.ts`: record (manual rate + snapshot + enteredBy),
   allocate, refund/reverse; never edit confirmed rows; audit every mutation;
   guard invoice archiving for issued/paid states.
4. R2 provider implementation + upload/download endpoints + disposable-bucket
   integration tests (lifecycle QUARANTINED→AVAILABLE with signature check).
5. Frontend shell (Next.js): ar-RTL default, fr-LTR, tenant-from-host,
   dashboard + portal stubs against real APIs.
6. CI: run the same suite on GitHub Actions (Postgres + Prisma network) and
   attach evidence to the Phase 0/1 PRs; address PR #14 decision separately.
