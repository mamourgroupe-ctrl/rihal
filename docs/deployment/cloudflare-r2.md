# Deployment guide — private Cloudflare R2 document storage

Implements ADR-0007 on top of the Phase 0 storage abstraction (PR #15).
Read this before touching production storage. Nothing here has been run
against production credentials, a production bucket, or a production
database by the development team.

## 1. Create the private bucket

1. In the Cloudflare dashboard (R2), create a bucket, e.g. `rihal-documents`.
2. Keep **public access off**. Do not attach a public domain/r2.dev URL.
   Clients only ever receive short-lived presigned URLs from the API.
3. Pick the bucket location deliberately: R2 storage location and
   cross-border data processing must be reviewed for Algerian privacy and
   data-transfer requirements before real pilgrim documents are stored.
   Record the chosen location in the deployment ticket.
4. Optional CORS (presigned PUT/GET from the browser): allow only the exact
   deployed frontend origin(s), methods `PUT`/`GET`/`HEAD`, and the
   `Content-Type` header. Never wildcard origins with credentials.

## 2. Create scoped credentials

1. Create an R object token (API token) limited to the single bucket
   (Object Read & Write on that bucket only). Do not use an account-global
   key.
2. Store the access key id / secret in the deployment secret manager —
   never in Git, `.env` committed files, tickets, or logs.
3. Rotation: create a new token, deploy it, verify upload/download, revoke
   the old token. Rotation needs no code change and no data migration.

## 3. Configure environment variables

Set in the API's runtime environment (see `.env.example`):

| Variable | Required | Notes |
|---|---|---|
| `R2_ACCESS_KEY_ID` | production | Scoped bucket token |
| `R2_SECRET_ACCESS_KEY` | production | Backend secret only |
| `R2_BUCKET_NAME` | production | Private bucket name (`R2_BUCKET` alias accepted) |
| `R2_ACCOUNT_ID` | if endpoint unset | Used to derive `https://<account>.r2.cloudflarestorage.com` |
| `R2_ENDPOINT` | if account unset | Explicit S3-compatible endpoint, HTTPS |
| `R2_REGION` | no | Must be `auto` if set |
| `R2_PRESIGNED_URL_TTL_SECONDS` | no | Download URL TTL, default 300, max 900 |
| `R2_UPLOAD_URL_TTL_SECONDS` | no | Upload URL TTL, default 900, max 3600 |
| `R2_REQUEST_TIMEOUT_MS` | no | Per-request timeout 100–60000, default 10000 |
| `DOCUMENT_MAX_FILE_SIZE_BYTES` | no | Max document size, default 10485760 (10 MiB) |

Startup fails closed: production without full R2 config refuses to boot,
and partial configuration fails in every environment. There is no silent
fallback to public/local storage in production.

## 4. Apply the database migration

```bash
pnpm --filter @rihal/database db:generate
pnpm --filter @rihal/database exec prisma migrate deploy   # preview/staging first
```

The migration (`20261228120000_document_storage_lifecycle`) is additive:
enum `DocumentStorageStatus` + `documents.storageStatus` defaulting to
`PENDING_UPLOAD`, with `verified=true` rows backfilled to `VERIFIED`.
Do not edit applied migrations; rollout order is migrate → deploy code.

## 5. Test upload/download (staging with a disposable bucket)

1. Authenticate as a user with `documents.write`.
2. `POST /api/documents` with metadata (`pilgrimId`, `type`, `fileName`,
   `fileSize`, `mimeType`) → `PENDING_UPLOAD` document.
3. `POST /api/documents/:id/upload-url` → presigned PUT URL.
4. PUT the bytes to that URL with the declared `Content-Type` header.
5. `POST /api/documents/:id/complete-upload` → `STORED` (server re-checks
   existence, size, content type, and file signature; mismatch deletes the
   object and records `FAILED_UPLOAD`).
6. `POST /api/documents/:id/verify` (requires `documents.download`)
   → `VERIFIED`.
7. `GET /api/documents/:id/download-url` → 5-minute presigned GET.
   Before step 6 the download endpoint must reject the document.

## 6. Lifecycle vocabulary — do not conflate

- **Upload completed**: the client finished the PUT. The API has proven
  nothing yet.
- **Stored (`STORED`)**: completion gate passed (exists, right size/type,
  signature matches declaration). Stored ≠ malware-free. Not downloadable.
- **Verified (`VERIFIED`)**: the privileged verification step ran.
  Verification is **not** set automatically by a successful upload.
- **Safe for download**: verified documents only — and even then "safe"
  means "authorized, intact, and type-consistent", never "antivirus
  scanned". There is no ClamAV integration in this release; do not claim
  otherwise to users or auditors.

## 7. Monitoring failures

Watch for: API 502s from the documents endpoints (storage provider
errors, generic message — check server logs, never client output),
`FAILED_UPLOAD` growth (client bugs or attack probing), presigned-URL
issuance spikes, and R2 dashboard request errors/latency. Never log
presigned URLs, credentials, document contents, or passport numbers.
No audit-log table exists yet; URL-issuance auditing is future work.

## 8. Backup and retention

- R2 object versioning/lifecycle rules are an operations decision: enable
  versioning if accidental deletion must be recoverable; lifecycle expiry
  must follow the approved retention table (`docs/data-retention.md`)
  before any automatic deletion is configured.
- `DELETE /documents/:id/object` removes bytes but retains the row;
  `archive` retains bytes and hides the row. Irreversible business-record
  deletion is out of scope and must be a separate approved process.
- Back up the database (rows/keys) and treat bucket contents as the
  system of record for bytes; rehearse restoring both together.

## 9. Safe local development

Leave all `R2_*` variables unset (non-production): the API binds the
in-memory mock provider, unit tests run with a mocked AWS SDK, and
PostgreSQL integration tests use the in-memory provider — no real R2
calls, credentials, or costs. Mock presigned URLs use the
`memory-object-storage://` scheme and do not transfer bytes; use a
disposable personal bucket + endpoint (HTTP localhost emulators are
accepted for endpoints) when you need real transfer testing.

## 10. Rollback

- **Code rollback:** redeploy the previous release. The additive column
  is harmless when unread; old code ignores `storageStatus` (but note old
  `verify()` semantics return — coordinate any rollback window).
- **Schema rollback (only if required):** `DROP COLUMN "storageStatus"`
  and `DROP TYPE "DocumentStorageStatus"` after reverting code, during a
  maintenance window. Prefer leaving the column in place.
- **Credential rollback:** revoke the scoped token; the API will fail
  storage operations closed (502) until a valid token is deployed.
