# Frontend Strategy (responsive web; Arabic-first)

Phase 0 creates **no frontend application** (none exists in the repo).
This document locks the target architecture so Phase 1 builds one coherent
thing instead of three.

## Surfaces (one Next.js app, three route groups, or three apps — decide Phase 1)

1. **Public agency websites** — one per tenant (subdomain/custom domain),
   program catalog, enquiry/booking intent. Tenant resolved from host by the
   backend, never from a client-supplied tenant id.
2. **Agency dashboard** — staff (`ADMIN/OPERATOR/SUPERVISOR/ACCOUNTANT`)
   operations + finance. Permission-aware UI mirrors backend `@Permissions`
   (UX only; backend enforces).
3. **Customer portal** — pilgrim-facing booking/document/payment status.
   Identity model REQUIRES APPROVAL (see authorization.md).

Recommendation (not yet approved): a single Next.js (App Router) application
with route groups `/ (public)`, `/app (dashboard)`, `/portal`, sharing the
design system and i18n setup. Split into separate deployables only if release
cadence/security review demands it.

## Backend separation

- Frontend calls only the NestJS API (`/api`) with the existing JWT access
  token + HttpOnly refresh cookie flow. No direct database access, no storage
  credentials, no presigned-URL minting in frontend code.
- API remains platform-neutral: versioned, bearer-token JSON over HTTPS, so a
  future Android app (post-Phase 0, explicitly out of scope now) consumes the
  same contracts. Do not build Capacitor/mobile pipelines in Phase 1 unless
  separately approved.

## Localization (locked)

- **Arabic default, RTL**: `lang="ar" dir="rtl"` is the default document.
  **French, LTR** as the second locale (`/fr`, `dir="ltr"`), e.g. via
  `[locale]` routing with `ar` unprefixed or prefixed — pick one in Phase 1
  and keep URLs shareable/stable.
- Dates/numbers via `Intl` (`ar-DZ`/`fr-DZ`); currency display via
  `Intl.NumberFormat(locale, { style: 'currency', currency })` with
  DZD/SAR/EUR only. Amounts travel as decimal **strings** end-to-end;
  the frontend never does float arithmetic on money (formatting only).
- UI strings live in locale files from day one; no hard-coded strings in
  components. Audited terms (invoice/payment/refund/exchange rate) must use
  the same Arabic/French vocabulary as printed documents.
- Agency branding (logo/colors) is tenant data served by the API; the shell
  must remain usable RTL-first with a tenant theme, never LTR-assuming CSS
  (use logical properties: `margin-inline-start`, `inset-inline-end`, etc.).

## Phase 1 frontend entry criteria

Auth integration against the real API (login/refresh/logout + 401/403 expiry
handling), tenant-from-host resolution, ar-RTL/fr-LTR shell, dashboard stubs
for pilgrims/groups/documents/invoices wired to the future controllers, and
money entered/displayed as strings with currency selectors limited to
DZD/SAR/EUR. No R2 presigned upload from the browser until the Phase 1
storage endpoints + integration tests exist.
