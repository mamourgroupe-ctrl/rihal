# ADR-0001 — Canonical mainline stack; PR #1 and PR #14 stay unmerged references

Status: Accepted (Phase 0, 2026-12-26)

## Context
The repo diverged: `main` carries the merged PR #13 line (NestJS 11 + Prisma 6 +
PostgreSQL RLS, JWT auth, domain services). PR #1 proposes a parallel `v2/`
foundation with its own schema/RLS (33 files). PR #14 proposes changing the root
Prisma client to an engine-less (`client`/`queryCompiler`) setup plus local-run
tooling (152 files). Phase 0 must lock one architecture without merging either.

## Decision
The merged mainline at `02ff96b` is canonical. No major upgrades in Phase 0.
PR #1 and PR #14 are reference material only; neither is merged, closed, or
partially cherry-picked by Phase 0. Any future adoption needs its own ADR +
CI evidence (Postgres + Prisma generate) on its PR branch.

## Alternatives Considered
- Adopt PR #1 `v2/` as the new foundation — rejected for Phase 0: parallel
  schema/authz duplication, unmerged and separately scoped; adopting it is a
  product-level decision, not a Phase 0 hardening step.
- Adopt PR #14 now — rejected for Phase 0: it changes runtime client wiring and
  `.env` resolution for the whole repo; valuable for restricted-network local
  runs, but needs isolated review/CI, not a drive-by in an architecture lock.
- Upgrade NestJS/Prisma majors — rejected: explicitly out of Phase 0 scope.

## Consequences
One running architecture to secure and document; `v2/` and PR #14 ideas remain
available (e.g. PR #14's engine-less client may later solve sandboxed CI/local
generation). Contributors must not build on `v2/` expecting it to become main.

## Security Implications
Mainline RLS/role separation (PR #13) is the audited baseline. Divergent trees
would double the audit surface. PR #14's lazy client creation changes env
loading order — security-relevant, hence separate review.

## Migration Implications
None (no code/schema change). Revisit when PR #14 is reviewed: if adopted, the
migration is client-construction only, with `createPrismaClient` as the single
factory and full CI re-validation.
