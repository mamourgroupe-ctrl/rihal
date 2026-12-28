# ADR-0004 — Private Cloudflare R2 behind a provider-independent abstraction

Status: Accepted (design Phase 0; provider implemented by ADR-0007)

## Context
Pilgrim documents (passport scans, photos, visas) are sensitive PII. The
current schema stores only a private `storageKey` (no URLs) and services
validate metadata, but there is no object storage, upload flow, or file
content validation. Approved provider: Cloudflare R2 (private, S3-compatible).

## Decision
Access storage only through `ObjectStorageProvider`
(presigned upload/download URL, head, delete) defined in
`apps/api/src/domain/document-storage.ts`. Buckets are private; URLs are
short-lived and minted only after backend tenant + permission authorization;
keys are randomized (`tenants/{tenantId}/documents/{uuid}`); lifecycle is
PENDING_UPLOAD → QUARANTINED → AVAILABLE / REJECTED (vocabulary locked Phase 0,
columns and endpoints Phase 1). Declared-MIME allowlist, size ceiling,
key-safety and signature detection are implemented and unit-tested in Phase 0.
No malware scanning is claimed anywhere.

## Alternatives Considered
- Local disk / `uploads/` volume — rejected: does not scale across replicas
  and complicates backup/tenancy; already gitignored as a dev artifact.
- Public or CDN URLs with unguessable names — rejected: security through
  obscurity for passport scans; brief forbids permanent public URLs.
- Couple domain code to the AWS SDK for R2 directly — rejected: the
  abstraction keeps provider swap (R2→any S3) a configuration change.
- Claim AV scanning via signature sniffing — rejected: signature detection
  only proves file-type consistency; AV is a separate future integration.

## Consequences
Phase 1 must build: R2 provider, Nest DI binding, upload/download endpoints,
completion verification (head + signature), lifecycle columns, audit events,
bucket/CORS provisioning, and disposable-bucket integration tests before any
production claim. Frontend never holds credentials or mints URLs.

## Security Implications
Backend authorization before every presigned URL; short TTLs; tenant-prefixed
keys as defense-in-depth (row+RLS remain the authority); credentials only in
backend secrets. Download permission (`documents.download`, ADMIN by default)
gates the most sensitive operation.

## Migration Implications
Phase 1 schema: add lifecycle state, detected MIME, byte-size (consider
BigInt if ceiling grows; current Int suffices ≤2GB−1, ceiling is 10MiB),
content hash, uploaded/verified timestamps to `documents`; RLS unchanged
(same tenant table). No existing rows exist in production yet, so defaults
can start at PENDING_UPLOAD safely.
