# Financial Domain

## Currency dimensions (never conflated)

| Dimension | Meaning | Where it lives |
|---|---|---|
| Program pricing currency | Currency a trip/program price is published in | Future `BookingPriceSnapshot` (Phase 1) |
| Booking currency | Currency frozen on a booking at confirmation | Future `Booking` (Phase 1) |
| Payment currency | Currency the pilgrim/agency actually paid in | Future `Payment` (Phase 1) |
| Invoice currency | Currency the invoice was issued in | Existing `Invoice.currency` |
| Reporting currency | Currency of agency financial reports | Future tenant setting (Phase 1); DZD is the agency default |

These five may all differ on one booking. No code path may assume equality.

## Entity evaluation (existing schema inspected; nothing created blindly)

| Entity | Verdict | Rationale |
|---|---|---|
| Currency | ADOPT as validated code list, not a table | `money.ts` locks `DZD \| SAR \| EUR`. A lookup table adds no integrity over the code-level guard + DB `CHECK` added in Phase 1. |
| FxRate | INTRODUCE (Phase 1) as recorded rate snapshots, plus an optional tenant rate-entry log | The durable requirement is the snapshot on each payment; a standalone rate table without workflow (approval, validity) is optional. Decide in Phase 1 with the approval question (§ Risks). |
| Booking | INTRODUCE (Phase 1) | Does not exist today; `PilgrimStatus.BOOKED` is only a pilgrim flag. Booking must own pilgrim/program/price snapshot/currency. |
| BookingPriceSnapshot | INTRODUCE (Phase 1) with Booking | Freezes program price + currency at confirmation so later price edits never rewrite history. |
| Payment | INTRODUCE (Phase 1) | Does not exist. `Invoice PAID` transition today records no money movement — unacceptable for production finance. |
| PaymentAllocation | INTRODUCE (Phase 1) | Needed for partial payments across invoices/bookings and overpayment credit. |
| Refund | INTRODUCE (Phase 1) as its own record referencing the original payment | Never edit/delete a confirmed payment; refunds/reversals are new records. |
| Invoice | EXISTS — modify in Phase 1 | Add links to booking/customer, reporting-currency equivalent snapshot if policy requires, and stop using `transitionStatus → PAID` as a money event. ZATCA fields: Saudi e-invoicing — confirm relevance for DZ agencies before keeping. |
| InvoiceItem | EXISTS — keep | Tenant-scoped, composite FK, Decimal(10,2). |
| FinancialAuditLog | INTRODUCE (Phase 1) | No audit log exists anywhere today. Append-only, tenant-scoped, actor + permission + before/after for financial events. |

## Invariants (Phase 0 lock)

1. Money is `Decimal` in PostgreSQL / Prisma Decimal; arithmetic in TypeScript
   uses decimal strings and BigInt minor units (`money.ts`). Floats are forbidden.
2. Confirmed financial records are immutable. Corrections happen via reversal,
   refund or a linked correction record — never `update`/`delete`, never
   un-archiving tricks. (DB grants already deny DELETE to `rihal_app`;
   `Invoice.archive()` on an issued/paid invoice is a known Phase 1 guard to add.)
3. Every cross-currency payment stores: original amount + currency, rate value +
   direction (`1 BASE = rate QUOTE`, MULTIPLY/DIVIDE), converted amount +
   reporting/booking currency, entered-by, approved-by (if approval is adopted),
   and exact timestamp. See exchange-rate-policy.md.
4. Historical payments are never recalculated with newer rates.
5. Partial payments and multiple payment currencies must be representable;
   overpayment becomes an explicit credit/allocation decision (policy-confirm
   whether it is allowed or rejected — Phase 1, REQUIRES APPROVAL).
6. Invoice total ranges: existing service caps at `Decimal(10,2)` max
   (99,999,999.99). Phase 1 payment amounts should use a wider decimal
   (proposed `Decimal(19,2)`) and keep the service-side range checks.

## Proposed Phase 1 shape (NOT IMPLEMENTED — sketch for migration planning)

`Payment`: id, tenantId, bookingId?, invoiceId?, payerName snapshot,
amount Decimal(19,2), currency, fxRate/base/quote/direction snapshots (nullable
iff same-currency), convertedAmount + convertedCurrency, method (CASH/TRANSFER/…),
reference, status (RECORDED/REVERSED), reversalOfId?, refundOfId?,
enteredByUserId, approvedByUserId?, recordedAt, createdAt. Composite FKs to
tenant, booking, invoice, users. RLS + SELECT/INSERT/UPDATE grant; UPDATE is
restricted by service policy to status/correction fields only, enforced by
review (a future hardening may revoke UPDATE on amount columns via grants).

`PaymentAllocation`: paymentId, invoiceId/bookingId, amount + currency
(allocated in payment currency with its own snapshot if it differs).

`Refund`: paymentId, amount + currency, fx snapshot copied from the original
payment (original rate, never today's), reason, requestedBy/approvedBy.

`BookingPriceSnapshot`: bookingId, program/trip reference, unit price lines,
pricing currency, capturedAt, capturedBy — frozen at confirmation.
