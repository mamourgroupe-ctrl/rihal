-- Cloudflare R2 private document storage lifecycle (ADR-0007).
-- Additive and backward-compatible: a new enum plus one NOT NULL column with
-- a server-side default. Existing rows become PENDING_UPLOAD, except rows
-- already marked verified=true, which backfill to VERIFIED to preserve their
-- current meaning. No columns are dropped or retyped, RLS policies are
-- unchanged (same tenant-owned table), and rolling back is dropping the
-- column/enum (see docs/deployment/cloudflare-r2.md).

CREATE TYPE "DocumentStorageStatus" AS ENUM (
  'PENDING_UPLOAD',
  'STORED',
  'VERIFIED',
  'FAILED_UPLOAD',
  'OBJECT_DELETED'
);

ALTER TABLE "documents"
  ADD COLUMN "storageStatus" "DocumentStorageStatus" NOT NULL DEFAULT 'PENDING_UPLOAD';

UPDATE "documents" SET "storageStatus" = 'VERIFIED' WHERE "verified" = true;
