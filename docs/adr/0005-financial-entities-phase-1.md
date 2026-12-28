# ADR-0005 — Financial entities: introduce Payment/Booking/Refund/AuditLog in Phase 1; modify Invoice

Status: Accepted (plan, Phase 0)

## Context
Inspection found `Invoice`/`InvoiceItem` only: no Booking (pilgrim status flag
instead), no Payment (invoice `PAID` transition records no money movement), no
allocations, refunds, FX snapshots, tenant currency defaults, or audit log.
Creating all models blindly in Phase 0 — without controllers, permissions
wiring, or a database to test migrations against — would be unverifiable.

## Decision
Phase 0 locks the entity verdicts and invariants in
`docs/architecture/financial-domain.md` and ships only the pure money/FX kernel
plus currency validation on invoices. Phase 1 introduces, in one migration
series with RLS + composite FKs + grants per table: tenant currency settings,
`Booking` + `BookingPriceSnapshot`, `Payment` (with FX snapshot columns per
ADR-0002), `PaymentAllocation`, `Refund`, `FinancialAuditLog`; and modifies
`Invoice` (booking link, DB currency default aligned to tenant default,
archive guard for issued/paid invoices, confirm ZATCA fields' fate).

## Alternatives Considered
- Create all tables now as empty schema — rejected: untestable here (Prisma
  binaries/Postgres unavailable), and empty tables without services invite
  misuse. Schema without behavior is not a foundation.
- Model payments as invoice status only (current) — rejected: cannot express
  partial/multiple-currency payments, allocations, refunds, or snapshots.
- Store FX only on a rate table referenced by payments — rejected as sole
  mechanism: FK targets can be edited/revalued; the snapshot must be copied
  onto the payment (a rate-entry log may exist additionally).
- Wide refactor to a generic ledger now — rejected: over-engineering before
  the first payment workflow exists; allocations + refunds cover the need.

## Consequences
Phase 1 is a substantial but well-scoped migration + service build. Until then
the platform must not process real payments (no Payment path exists) — the
current invoice `PAID` transition is an internal state marker only.

## Security Implications
Every new table: tenantId NOT NULL, ENABLE+FORCE RLS, app-role grants without
DELETE, composite FKs incl. entered/approved-by users. FinancialAuditLog is
append-only by grant design (INSERT/SELECT only for `rihal_app`).

## Migration Implications
Additive migrations only; no existing table drops. Currency `CHECK` on
invoice/payment currency columns (DZD/SAR/EUR). Seed + RLS integration tests
extend the existing per-table harness (`rls.integration.test.ts` pattern).
