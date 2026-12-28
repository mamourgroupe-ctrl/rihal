# Document Storage — Cloudflare R2 (implemented, ADR-0007)

## Decision summary

Private Cloudflare R2 via an S3-compatible, provider-independent interface.
Phase 0 locked the contract; the implementation (this document's subject)
adds the concrete R2 provider, HTTP upload/download flows, the completion
verification gate, and the persisted lifecycle. It is built on PR #15 —
see ADR-0007's base note. Production use still requires a provisioned
private bucket, scoped credentials, the storage-location privacy review,
and a disposable-bucket smoke test (see `docs/deployment/cloudflare-r2.md`);
no such production claim is made by the code or tests alone.

## Abstraction (`apps/api/src/domain/document-storage.ts`)

```ts
interface ObjectStorageProvider {
  generatePresignedUploadUrl({ storageKey, contentType, expiresInSeconds }): Promise<string>
  generatePresignedDownloadUrl({ storageKey, expiresInSeconds, contentDisposition? }): Promise<string>
  headObject({ storageKey }): Promise<{ sizeBytes, contentType } | null>
  deleteObject({ storageKey }): Promise<void>
  readObjectPrefix({ storageKey, maxBytes }): Promise<Uint8Array | null>
}
```

The domain depends on this interface (Nest DI token
`DOCUMENT_STORAGE_PROVIDER`, bound in `DomainModule`), never on the AWS/R2
SDK directly. `CloudflareR2StorageProvider` is the production
implementation; `InMemoryObjectStorageProvider` is the non-production
mock selected when no R2 configuration is present (production refuses to
start unconfigured).

## Bucket and URL rules

- **Private bucket.** No public access, no permanent URLs, no
  `NEXT_PUBLIC_*` storage keys/credentials in any frontend code. Credentials
  (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`,
  `R2_BUCKET_NAME`, `R2_ENDPOINT`) live only in backend environment/secrets
  — never in Git, never logged.
- **Presigned URLs after backend authorization only.** The backend verifies
  tenant (from JWT claims), the caller's permissions (`documents.write` to
  upload/purge, `documents.download` to verify/download), the document
  row's lifecycle state, and issues a short-lived URL. TTLs: download
  default 5 min (`R2_PRESIGNED_URL_TTL_SECONDS`, hard max 15 min), upload
  default 15 min (`R2_UPLOAD_URL_TTL_SECONDS`, hard max 1 h). URLs are
  never stored in the database and responses are `Cache-Control: no-store`.
- **CORS:** allow only the exact deployed frontend origins, methods
  `PUT`/`GET`/`HEAD` as needed, and the `Content-Type` header. No wildcard
  origins with credentials.
- **Randomized keys:** `tenants/{tenantId}/documents/{uuid}` generated
  server-side (`buildStorageKey`); caller-supplied keys are never persisted
  and are rejected unless they already match the caller's tenant prefix
  exactly. The tenant prefix is defense-in-depth; authorization always
  comes from the `Document` row + RLS, never from parsing keys.

## HTTP endpoints (`apps/api/src/domain/documents.controller.ts`)

| Route | Permission | Effect |
|---|---|---|
| `POST /documents` | `documents.write` | Metadata → `PENDING_UPLOAD` |
| `POST /documents/:id/upload-url` | `documents.write` | Presigned PUT (pending/failed only) |
| `POST /documents/:id/complete-upload` | `documents.write` | Completion gate → `STORED` / `FAILED_UPLOAD` |
| `POST /documents/:id/verify` | `documents.download` | `STORED` → `VERIFIED` |
| `GET /documents/:id/download-url` | `documents.download` | Presigned GET (verified only) |
| `DELETE /documents/:id/object` | `documents.write` | Delete bytes → `OBJECT_DELETED` (row retained) |
| `POST /documents/:id/archive` | `documents.write` | Row soft-archive (bytes retained) |

Tenant context comes only from the JWT (`@CurrentTenantId`); request
bodies are strict schemas that reject `tenantId`/`storageKey` fields.
Cross-tenant and missing documents both return the same `NOT_FOUND`.

## Lifecycle (persisted `Document.storageStatus`, migration 20261228120000)

```
PENDING_UPLOAD ──► STORED ──► VERIFIED
      │                │
      └──► FAILED_UPLOAD (object removed)   any ──► OBJECT_DELETED (bytes purged, row kept)
```

Completion flow: client PUTs to the presigned URL → `complete-upload`
HEAD-verifies existence/size/content-type → bounded prefix read +
signature check `assertDetectedMimeMatchesDeclared` → `STORED`, or
object removal + `FAILED_UPLOAD` on mismatch. `STORED` does **not** mean
malware-free, and does **not** allow download. `VERIFIED` requires the
separate verify step (never automatic). There is **no malware scanning**
in this implementation; do not claim otherwise. If scanning is required
later it is a separate approved integration with its own tests.

## Validation layers

| Layer | Status |
|---|---|
| Declared MIME allowlist: `application/pdf`, `image/jpeg`, `image/png`, `image/webp` | IMPLEMENTED + TESTED; enforced in `DocumentsService.create` |
| Size ceiling (default 10 MiB, `DOCUMENT_MAX_FILE_SIZE_BYTES`) | IMPLEMENTED + TESTED; enforced at create and re-checked at completion |
| File-name safety + extension↔MIME consistency | IMPLEMENTED + TESTED; enforced in `DocumentsService.create` |
| Storage-key safety (no URLs, no `..` traversal, tenant prefix) | IMPLEMENTED + TESTED; enforced in `DocumentsService.create` |
| Detected file signature vs declared type | IMPLEMENTED + TESTED; wired into `completeUpload` |
| Tenant ownership (composite FK to pilgrim, RLS) | IMPLEMENTED (existing schema) |

## Audit and retention

Audit-logging of presigned-URL issuance/upload verification/download is
future work (no audit model exists yet). Retention: archiving a `Document`
row is not object deletion; purging bytes retains the row; final removal
follows the legal retention table (`docs/data-retention.md`) — implement
bucket lifecycle/deletion jobs only after that approval, with audited,
tenant-scoped deletes.

## Entry criteria status

Disposable-bucket integration tests were **not** run against real R2 (no
credentials in CI by design): the provider is unit-tested with a mocked
AWS SDK, and the full Nest/DB lifecycle is integration-tested against
PostgreSQL 16 with the in-memory provider. A staging smoke test against a
disposable bucket remains required before any production claim.
