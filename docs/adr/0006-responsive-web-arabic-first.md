# ADR-0006 — Responsive web first (Arabic RTL default, French LTR); Android later

Status: Accepted (plan, Phase 0)

## Context
The approved initial platform is a responsive web application serving public
agency sites, agency dashboards and customer portals. No frontend exists in
the repo today despite README aspirations. Android is a future phase; mobile
build pipelines are explicitly out of Phase 0/1 scope unless separately
approved.

## Decision
Target a Next.js responsive web app (surfaces and routing in
`docs/architecture/frontend-strategy.md`) consuming only the NestJS API.
Arabic is the default locale with RTL documents; French is LTR second locale.
Amounts cross the API as decimal strings; formatting uses `Intl` with
DZD/SAR/EUR. The API stays platform-neutral (versioned JSON + bearer tokens)
so a future Android client reuses the same contracts. No frontend code is
created in Phase 0.

## Alternatives Considered
- Separate frontend apps per surface now — deferred: one app with route
  groups shares i18n/design/auth plumbing; splitting is a deploy decision
  that can be revisited with evidence.
- Capacitor/mobile wrapper in Phase 1 — rejected for now: brief defers
  Android; wrapper would freeze a webview UX before the web UX is proven.
- LTR-first with Arabic as a translation — rejected: Arabic-first RTL is the
  market requirement; retrofitting RTL later is expensive and error-prone.
- Frontend money math in floats — rejected: formatting only; all arithmetic
  is server-side decimal.

## Consequences
Phase 1 frontend work starts with shell + i18n + auth integration, then
surfaces. Tenant resolution by host (public sites) must be designed with the
API (tenant → agency site config) so client-supplied tenant ids never appear.

## Security Implications
No storage credentials or tenant ids from client input in the frontend;
refresh-token cookie flow stays backend-controlled (HttpOnly, SameSite=Strict);
permission-aware UI is cosmetic — backend `@Permissions` enforces.

## Migration Implications
None for backend. New `apps/web` workspace package will join the pnpm/Turbo
workspace in Phase 1 with its own lint/typecheck/test tasks and CI steps.
