# Rihal — System Overview (Phase 0 verified inventory)

Status meanings: VERIFIED = inspected in code on this branch · IMPLEMENTED = code exists ·
TESTED = executed tests in this environment · NOT IMPLEMENTED = designed only ·
BLOCKED = cannot verify here · REQUIRES APPROVAL = human/policy decision needed.

## Verified repository state (branch `arena/16e57ca6-rihal`, HEAD `02ff96b`)

HEAD is the merge of PR #13 (tenant RLS). The tree is a pnpm + Turborepo monorepo
(`pnpm@9.15.0` via `packageManager`, Node ≥22.13). CI (`.github/workflows/ci.yml`)
runs install → Prisma generate → role provisioning → migrate reset → seed → lint →
typecheck → build → test against PostgreSQL 16 → production audit.

| Area | Verified reality | Status |
|---|---|---|
| Backend | NestJS 11 (`apps/api`), global prefix `/api`, Zod-validated env (`AUTH_SECRET` ≥32 chars, production SMTP/HTTPS rules) | IMPLEMENTED, TESTED (unit) |
| Database | Prisma 6 schema, 12 models, 3 migrations; PostgreSQL on Neon in production docs, Postgres 16 in CI | IMPLEMENTED |
| Auth | JWT access (15 min, HS256, iss/aud pinned) + opaque rotating refresh tokens (SHA-256 hashes, HttpOnly `SameSite=Strict` cookie), bcrypt cost 12, password-recovery with AES-256-GCM outbox, throttler | IMPLEMENTED, TESTED (unit; DB integration BLOCKED locally) |
| Tenant isolation | AsyncLocalStorage context from JWT claims → `PrismaService.withTenant` (`set_config(..., true)`) → RLS ENABLE+FORCE on all 11 tenant tables, composite `(tenantId,id)` FKs, `rihal_app` non-owner without DELETE, `rihal_migrator` owner | IMPLEMENTED (CI-verified on PR #13); local re-run BLOCKED (no Postgres / Prisma binaries unreachable in this sandbox) |
| Domain services | `PilgrimsService`, `GroupsService`, `DocumentsService`, `InvoicesService` — **library services only; no HTTP controllers expose them yet** | IMPLEMENTED (service layer), VERIFIED |
| Financial domain | `Invoice` + `InvoiceItem` (`Decimal(10,2)`), BigInt cents in service. No `Payment`, `Booking`, `FxRate`, `Refund`, allocation or audit-log models | PARTIAL — see financial-domain.md |
| Exchange rates | Phase 0 pure conversion kernel in `apps/api/src/domain/money.ts` (supported currencies, manual-rate quotes, HALF_UP BigInt math) | IMPLEMENTED + TESTED (unit). Persistence NOT IMPLEMENTED |
| Authorization | Role guard (`ADMIN/OPERATOR/SUPERVISOR/VIEWER`) implemented; Phase 0 adds permission map + `PermissionsGuard` (no-op without `@Permissions()` metadata) | IMPLEMENTED + TESTED (unit). ACCOUNTANT NOT IMPLEMENTED (needs migration) |
| Document storage | `Document` row stores a private `storageKey` only. Phase 0 adds key-safety/MIME/size validation + signature detection + `ObjectStorageProvider` interface. **No R2/S3 client, no upload/download endpoints, no malware scanning** | PARTIAL — provider NOT IMPLEMENTED |
| Frontend | **No frontend app exists.** README's Next.js 15 row describes intent, not code. `apps/` contains only `apps/api` | NOT IMPLEMENTED — see frontend-strategy.md |
| Redis/BullMQ | README/env mentions exist; no code uses Redis. Rate limiting is in-memory per process (documented limitation in `docs/decisions.md`) | NOT IMPLEMENTED — do not add without a documented requirement |
| Tests | Vitest. Locally: 19 pre-existing unit tests pass, 12 DB-integration tests skip (no database). Phase 0 adds 46 unit tests (see phase-0-implementation-plan.md) | TESTED (unit), DB tests BLOCKED locally |

## Pull requests #1 and #14 (reference only — do not merge in Phase 0)

- **PR #1** (`feat(v2): hardened multi-tenant foundation`): a parallel `v2/` tree
  (33 files, its own schema/RLS/ADR). It is an alternative architecture, not the
  running mainline. Phase 0 locks the merged mainline instead (ADR-0001).
- **PR #14** (engine-less Prisma client + local-run page, 152 files): changes root
  runtime wiring and the `.env` loading path. Potentially useful, but it is a
  behavior-changing migration of the Prisma client setup; it needs its own review
  and CI evidence before any merge decision. REQUIRES APPROVAL.

## Known divergences between README/docs and code

1. README lists Next.js, Redis/BullMQ and Auth.js v5 as stack rows and leaves
   "RLS Policies" unchecked. Verified reality: no frontend, no Redis/BullMQ code,
   custom Nest JWT auth, RLS implemented and merged (PR #13). Phase 0 corrects the
   README table.
2. `Invoice.currency` database default is still `'SAR'` while the approved default
   agency currency is DZD. The service layer now falls back to DZD and validates
   against DZD/SAR/EUR; aligning the DB default is Phase 1 migration work.
3. `docs/decisions.md` remains the historical Arabic decision log;
   `docs/progress.md` tracks phase history. Numbered ADRs start at
   `docs/adr/0001` with Phase 0 (there was no ADR directory on main before).
