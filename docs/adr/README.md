# Architecture Decision Records

Numbered ADRs for Rihal. Numbering starts at 0001 with Phase 0 (2026-12-26):
no ADR directory existed on `main` before; historical decisions remain in
`docs/decisions.md` (Arabic log) and phase history in `docs/progress.md`.
Note: open PR #1 contains a separate `v2/` tree with its own ADR-0001 for
that experimental tree — different path and scope from `docs/adr/0001`.

Each ADR contains: Status · Context · Decision · Alternatives Considered ·
Consequences · Security Implications · Migration Implications.

| ADR | Title | Status |
|---|---|---|
| 0001 | Canonical mainline stack (PR #1/#14 are references, not merges) | Accepted (Phase 0) |
| 0002 | Manual exchange rates with immutable per-payment snapshots | Accepted (policy); persistence Phase 1 |
| 0003 | Permission-based authorization and the ACCOUNTANT role | Accepted (design); role Phase 1 |
| 0004 | Private Cloudflare R2 behind a storage abstraction | Accepted (design); provider Phase 1 |
| 0005 | Financial entities: introduce in Phase 1, modify Invoice | Accepted (plan) |
| 0006 | Responsive web first, Arabic RTL default + French LTR | Accepted (plan) |
| 0007 | Private Cloudflare R2 document storage implementation | Accepted (implemented; stacked on PR #15) |
