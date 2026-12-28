# Document Storage — Cloudflare R2 (Phase 0 design lock)

## Decision summary

Private Cloudflare R2 via an S3-compatible, provider-independent interface.
Phase 0 implements the contract and validation helpers only;
**the R2 provider, upload/download endpoints and bucket provisioning are
NOT IMPLEMENTED** and must not be claimed production-ready without real
integration tests against a disposable bucket.

## Abstraction (`apps/api/src/domain/document-storage.ts`)

```ts
interface ObjectStorageProvider {
  generatePresignedUploadUrl({ storageKey, contentType, expiresInSeconds }): Promise<string>
  generatePresignedDownloadUrl({ storageKey, expiresInSeconds }): Promise<string>
  headObject({ storageKey }): Promise<{ sizeBytes, contentType } | null>
  deleteObject({ storageKey }): Promise<void>
}
```

The domain depends on this interface (Nest DI token in Phase 1), never on the
AWS/R2 SDK directly. Swapping providers later must not touch domain services.

## Bucket and URL rules

- **Private bucket.** No public access, no permanent URLs, no
  `NEXT_PUBLIC_*` storage keys/credentials in any frontend code. Credentials
  (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`,
  `R2_ENDPOINT`) live only in backend environment/secrets — never in Git.
- **Presigned URLs after backend authorization only.** The backend verifies
  tenant (from JWT claims), the caller's permissions
  (`documents.write` to upload, `documents.download` to fetch), the document
  row's lifecycle state, and issues a short-lived URL. Proposed TTLs
  (confirm at integration): upload 15 min, download 5 min.
- **CORS:** allow only the exact deployed frontend origins, methods
  `PUT`/`GET`/`HEAD` as needed, and the `Content-Type` header. No wildcard
  origins with credentials.
- **Randomized keys:** `tenants/{tenantId}/documents/{uuid}` via
  `buildStorageKey`. The tenant prefix is defense-in-depth; authorization
  always comes from the `Document` row + RLS, never from parsing keys.

## Lifecycle (vocabulary locked Phase 0; columns/endpoints Phase 1)

```
PENDING_UPLOAD ──► QUARANTINED ──► AVAILABLE
                      │                 │
                      └──► REJECTED     └──► (archived via Document.archivedAt)
```

Completion flow (Phase 1): client PUTs to the presigned URL →
backend `headObject` verifies existence/size/content-type →
signature check `assertDetectedMimeMatchesDeclared` →
AVAILABLE (or REJECTED on mismatch). There is **no malware scanning** in
Phase 0 or in this design; do not claim otherwise. If scanning is required
later it is a separate approved integration with its own tests.

## Validation layers

| Layer | Phase 0 status |
|---|---|
| Declared MIME allowlist: `application/pdf`, `image/jpeg`, `image/png`, `image/webp` | IMPLEMENTED + TESTED; enforced in `DocumentsService.create` |
| Size ceiling (proposed 10 MiB, confirm per document type) | IMPLEMENTED + TESTED (`MAX_DOCUMENT_FILE_SIZE_BYTES`) |
| Storage-key safety (no URLs, no `..` traversal, no absolute paths) | IMPLEMENTED + TESTED; enforced in `DocumentsService.create` |
| Detected file signature vs declared type | IMPLEMENTED + TESTED as pure helper; wiring at upload completion is Phase 1 |
| Tenant ownership (composite FK to pilgrim, RLS) | IMPLEMENTED (existing schema) |

## Audit and retention

Audit-log these Phase 1 operations in the tenant audit trail: presigned URL
issued (upload/download), upload verified/rejected, download accessed,
document archived, object deleted. Retention: archiving a `Document` row is
not object deletion; final removal follows the legal retention table still
to be approved (`docs/data-retention.md`) — implement bucket lifecycle /
deletion jobs only after that approval, with audited, tenant-scoped deletes.

## Phase 1 entry criteria

Disposable R2 (or S3-compatible) bucket + integration tests: presigned PUT→
complete→signature check→presigned GET happy path; wrong-tenant and
wrong-permission URL issuance denied; oversized/mismatched objects rejected;
expired URL rejected; no public URL reachable.
