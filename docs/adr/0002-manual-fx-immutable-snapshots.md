# ADR-0002 — Manual exchange rates with immutable per-payment snapshots

Status: Accepted (policy in Phase 0; persistence in Phase 1)

## Context
Algerian agencies receive payments in DZD/SAR/EUR for bookings priced possibly
in another currency. External rate feeds are not approved: the agency sets the
rate when recording payment, and finance must later prove which rate was used.

## Decision
Rates are manual entries with explicit direction `1 BASE = rate QUOTE`,
captured on every cross-currency payment as an immutable snapshot (rate,
base/quote, direction, original + converted amounts/currencies, entered-by,
approver-if-any, timestamp). Same-currency payments carry no rate. Arithmetic
is decimal-string/BigInt minor-unit with HALF_UP result rounding; rates ≤6dp,
amounts ≤2dp, excess precision rejected. Implemented as a pure kernel in
`apps/api/src/domain/money.ts` (Phase 0); DB columns in Phase 1 (ADR-0005).

## Alternatives Considered
- External rate API (central bank/ECB feed) — rejected: brief forbids silently
  applying external rates; manual entry is the approved policy.
- Single "current rate" table always applied at read time — rejected: rewrites
  history whenever the rate changes.
- Float arithmetic — rejected: money requires exact decimal behavior.
- Inverse-or-direct ambiguity (rate without direction) — rejected: direction
  is stored (MULTIPLY/DIVIDE) so snapshots are unambiguous forever.

## Consequences
Clerks must enter a rate for every cross-currency payment (one extra field,
full auditability). Reports must sum converted snapshots, never re-convert
historical rows. Rounding residuals exist per payment and need an accounting
policy (open decision, not auto revenue/loss).

## Security Implications
Rate entry is a privileged financial act (`fxRates.enter` permission,
ACCOUNTANT/ADMIN). Snapshots + append-only audit make rate tampering visible;
in Phase 1, payment UPDATE grants must exclude FX/amount columns.

## Migration Implications
Phase 1: add FX snapshot columns (nullable iff same-currency, CHECK-enforced),
`fxRate DECIMAL(12,6)`, entered/approved-by user FKs (composite tenant FKs),
backfill = none (new table). Existing invoices have no payments, so no data
migration is needed.
