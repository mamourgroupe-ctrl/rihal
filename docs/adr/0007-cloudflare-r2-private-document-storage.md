# ADR-0007 — Private Cloudflare R2 document storage implementation

Status: Accepted (implemented on the Phase 0 stack of PR #15; see Base note)
Supersedes: the "provider Phase 1" part of ADR-0004 (the abstraction itself stands)

## Base note (dependency resolution)

This implementation is based on PR #15 (`arena/16e57ca6-rihal`), **not** on
`main`: the `ObjectStorageProvider` abstraction, server-generated tenant
keys, MIME/signature validation helpers, and permission model it builds on
exist only in PR #15. `main` has only the pre-Phase-0 `DocumentsService`.
Branching from `main` would have meant duplicating PR #15's 31 files into a
competing PR, so this work is a stacked branch/PR on PR #15's reviewed head.
When PR #15 merges, this PR's base must be changed to `main` (a no-op diff
against the merged files) before it can merge. PR #15 must not be modified
by this work, and nothing here merges it.

## Context

Phase 0 (ADR-0004) locked the design: private Cloudflare R2 behind
`ObjectStorageProvider`, metadata-only document creation, randomized
tenant-prefixed keys (`tenants/{tenantId}/documents/{uuid}`), and pure
validation helpers. Missing were: a concrete provider, upload/download HTTP
flows, completion verification wiring, and any persisted lifecycle state.
The `Document` model had only `verified Boolean` + `archivedAt`, which
cannot distinguish "metadata recorded, object not yet uploaded" from
"object stored" from "upload failed verification" — yet the download gate
must distinguish exactly those states.

## Decision

- **Provider:** `CloudflareR2StorageProvider`
  (`apps/api/src/domain/cloudflare-r2-storage.provider.ts`) implements the
  existing `ObjectStorageProvider` interface with `@aws-sdk/client-s3` +
  `@aws-sdk/s3-request-presigner` (S3-compatible R2 API, region `auto`,
  explicit endpoint, configurable request timeout/retries, generic
  `ObjectStorageError` wrapping — no credentials, URLs, or provider bodies
  in messages or logs). Domain code never imports the SDK; Nest DI binds
  the `DOCUMENT_STORAGE_PROVIDER` token in `DomainModule`.
- **Local development:** with no R2 configuration outside production,
  `InMemoryObjectStorageProvider` is bound (process-local mock used by
  tests). Production startup fails fast when R2 is unconfigured or only
  partially configured; there is no silent fallback to public or local
  storage.
- **Upload flow (backend-authorized presigned PUT):** `POST /documents`
  records metadata under a server-generated key (`PENDING_UPLOAD`) and
  `POST /documents/:id/upload-url` mints a short-lived presigned PUT URL
  (default 15 min, max 1 h) bound to the declared content type. The client
  PUTs bytes directly to R2 — the only direct-to-storage transfer — under
  an authorization + integrity design: JWT tenant + `documents.write`
  permission + tenant-scoped row lookup before issuance, server-chosen key
  and expiry, and a mandatory completion gate before the document is
  usable (below). Bytes never pass through (or get buffered by) the API.
- **Completion gate:** `POST /documents/:id/complete-upload` re-checks the
  object server-side: HEAD exists, size equals the declared size and the
  configured ceiling, stored content type matches, and the detected file
  signature (bounded 512-byte prefix read) matches the declared MIME type.
  Success → `STORED`. Verification failure → object deleted best-effort,
  state `FAILED_UPLOAD`, request rejected. Missing object → stays
  `PENDING_UPLOAD` (retryable). "Stored" is **not** "malware-free" and
  makes nothing downloadable.
- **Verification & download:** `POST /documents/:id/verify` requires
  `STORED` and the sensitive `documents.download` permission (an uploader
  cannot self-verify), setting `verified = true` + state `VERIFIED`.
  `GET /documents/:id/download-url` requires `VERIFIED` + `verified`,
  re-checks object existence, and mints a presigned GET (default 5 min,
  configurable, hard max 15 min) with a safe `attachment` disposition.
  Presigned URLs are never persisted and responses are `no-store`.
- **Deletion:** `DELETE /documents/:id/object` (documents.write) deletes
  only the object (idempotent for missing objects), sets
  `OBJECT_DELETED`/`verified=false`, and retains the row. `archive()`
  (row soft-delete) is unchanged and distinct; retention/legal row
  deletion remains governed by `docs/data-retention.md`.
- **Schema:** one additive migration adds enum `DocumentStorageStatus`
  (`PENDING_UPLOAD`, `STORED`, `VERIFIED`, `FAILED_UPLOAD`,
  `OBJECT_DELETED`) and column `documents.storageStatus` (default
  `PENDING_UPLOAD`; pre-existing `verified=true` rows backfill to
  `VERIFIED`). No financial/unrelated models touched; RLS unchanged.

## Alternatives Considered

- **Backend-mediated multipart upload through the API** — rejected for
  this phase: forces all bytes through the API process (memory/bandwidth,
  timeouts, replica scaling) when the Phase 0 design already specifies
  presigned PUT + completion verification, which provides the same
  integrity gate without trusting client metadata.
- **Deriving lifecycle from `verified` + HEAD checks (no migration)** —
  rejected: cannot represent FAILED_UPLOAD, races between HEAD and
  download, and makes "verified" ambiguous for legacy rows.
- **Browser-to-R2 without a completion gate** — rejected: the API would
  have no trustworthy moment to validate size/type/signature.
- **Local disk / public URLs / SDK-coupled domain code** — rejected in
  ADR-0004 and unchanged here.

## Consequences

Operators must provision a private R2 bucket + scoped token and set the
`R2_*` variables (see `docs/deployment/cloudflare-r2.md`). The lifecycle
words in code/docs now mean: *upload completed* = client finished the PUT;
*stored* = completion gate passed; *verified* = a privileged human/system
step approved it; *safe for download* = verified (still not a malware
claim — see below). R2 bucket region/jurisdiction must be reviewed for
Algerian privacy and cross-border transfer requirements before production
use with real pilgrim documents. Audit logging of presigned-URL issuance
remains future work (no audit model exists yet).

## Security Implications

Private bucket only; no public URLs; credentials only in backend env;
tenant authorization always from JWT context + tenant-scoped row (RLS),
with the tenant-prefixed key as defense-in-depth; cross-tenant access
returns the same NOT_FOUND as missing documents; signature sniffing is
type-consistency checking, **not** antivirus scanning (ClamAV remains a
separate, unimplemented integration).

## Migration Implications

Additive only (enum + defaulted column + one UPDATE backfill). Rollout:
deploy code after `prisma migrate deploy`; rollback: revert code (column
is nullable-safe to leave in place), or drop column/enum if a full schema
rollback is required — details in `docs/deployment/cloudflare-r2.md`.
Never apply this migration to production as part of development/testing.
