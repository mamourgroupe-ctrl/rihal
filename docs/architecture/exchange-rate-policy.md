# Exchange-Rate Policy (binding Phase 0 lock)

## Rules

R1. **Manual only.** The agency determines the rate when a payment is recorded.
    No external rate source is consulted, cached, or silently applied.
R2. **Explicit direction.** Every rate is captured and stored as
    `1 BASE = rate QUOTE` (e.g. `1 SAR = 36.50 DZD`). A conversion records
    whether it MULTIPLIEd base→quote or DIVIDEd quote→base.
R3. **Immutable snapshot.** Each recorded payment preserves the rate value,
    base/quote currencies, direction, original amount + currency, converted
    amount + target currency, who entered it, who approved it (when approval
    applies), and the exact date/time. Later rates never rewrite it.
R4. **Currencies are independent.** Booking, payment, invoice and reporting
    currencies are stored separately; equality is never assumed.
R5. **Same-currency = no rate.** Equal from/to currencies carry no rate
    snapshot at all (a fake `1.0` entry is rejected).
R6. **Supported set:** `DZD` (agency default), `SAR`, `EUR`. Anything else is
    rejected. The tenant-level default/reporting currency becomes a Phase 1
    tenant setting; DZD is the locked fallback.
R7. **Exact arithmetic.** Decimal strings + BigInt minor units; rates carry at
    most 6 decimal places, amounts at most 2. Inputs exceeding the precision
    are rejected, never silently rounded. Conversion results round HALF_UP to
    the target minor unit and the rounded result is what is stored.
R8. **No float, no recalculation.** Historical payments are never recomputed.
R9. **Rounding/exchange differences are not auto-classified** as revenue or
    loss. Accounting treatment requires an approved policy (REQUIRES APPROVAL).
R10. **Corrections are new records.** Wrong rate/amount on a confirmed payment
    is fixed by reversal + re-recording (linked, audited), not by editing.

## Validation (implemented and unit-tested in `apps/api/src/domain/money.ts`)

| Case | Behavior |
|---|---|
| Rate = 0, negative, non-decimal (`1e2`, `abc`) | Reject |
| Rate with >6 decimal places | Reject |
| Amount = 0 or negative (payments) | Reject |
| Amount with >2 decimal places | Reject |
| Currency outside {DZD, SAR, EUR} | Reject |
| Cross-currency without a rate | Reject |
| Same-currency with a rate | Reject |
| Quote pair doesn't cover the conversion | Reject |
| Converted amount rounds to zero | Reject |
| Rate quote base = quote | Reject |

## Quote orientation and rounding residuals (review clarifications)

- **Orientation matters at 6 decimal places.** The same economic rate entered
  inverted quantizes differently: `1 SAR = 36.50 DZD` converts 100.00 SAR to
  exactly 3650.00 DZD, while the inverse quote `1 DZD = 0.027397 SAR`
  (6dp-truncated 1/36.50) gives 3650.03 DZD. **Agency convention: quote as
  `1 foreign currency = X DZD`** (base = the received foreign currency,
  quote = DZD) so the digits the clerk enters are the digits stored.
  Whichever orientation is entered, the stored snapshot (base, quote, rate,
  direction) fully determines later recomputation — but two clerks using
  opposite orientations produce slightly different conversions, so the
  convention above is the locked default.
- **Round-trips are not identities.** Each conversion rounds HALF_UP once,
  independently: 100.00 DZD → 2.74 SAR → 100.01 DZD. The ±0.01 residual is
  expected, is part of the two recorded conversions, and is never "corrected"
  by re-converting history (R3/R8). Its accounting treatment stays an open
  policy decision (R9).
- **Ranges.** Input amounts carry at most 16 integer digits; conversion
  outputs are capped at the Phase 1 storage range `Decimal(19,2)` max
  (99,999,999,999,999,999.99) and rejected beyond it (`money.ts`).

## Worked examples (illustrative rates only — never defaults)

- Receive 100.00 SAR for a DZD-priced booking; clerk enters `1 SAR = 36.50 DZD`.
  Stored: amount 100.00 SAR, snapshot (SAR/DZD, 36.50, MULTIPLY), converted
  3650.00 DZD. Next month's rate `40.00` does not change this payment.
- Receive 3,650.00 DZD; clerk enters the same quote direction
  `1 SAR = 36.50 DZD`. Stored direction is DIVIDE; converted 100.00 SAR.
- 0.05 SAR at 36.50 ⇒ 1.825 ⇒ stored 1.83 DZD (HALF_UP).

## Phase 1 persistence contract (from ADR-0002/0005)

`Payment.fxRate DECIMAL(12,6)`, `fxBaseCurrency`, `fxQuoteCurrency`,
`fxDirection`, `convertedAmount DECIMAL(19,2)`, `convertedCurrency`,
`fxEnteredByUserId`, `fxApprovedByUserId NULL`, `recordedAt`. Same-currency
rows store NULLs for all FX columns (enforced by CHECK constraint).

## Open policy decisions (REQUIRE APPROVAL before Phase 1 payment build)

1. Approval workflow: is entered-by = approved-by allowed? Any amount threshold
   requiring a second person? (Relates to `fxRates.enter` permission.)
2. Overpayments: allowed as credit, or rejected at recording time?
3. Refund FX: proposed — reuse the original payment's snapshot (never today's
   rate). Confirm cash-refund currency rules with the agency accountant.
4. Rounding-difference accounting treatment (R9).
