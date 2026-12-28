import {
  DEFAULT_DOWNLOAD_URL_TTL_SECONDS,
  DEFAULT_UPLOAD_URL_TTL_SECONDS,
  MAX_DOCUMENT_FILE_SIZE_BYTES,
  MAX_DOWNLOAD_URL_TTL_SECONDS,
  MAX_UPLOAD_URL_TTL_SECONDS,
  type ObjectStorageProvider,
} from './document-storage';
import { DomainRuleError } from './domain.errors';
import { CloudflareR2StorageProvider } from './cloudflare-r2-storage.provider';
import { InMemoryObjectStorageProvider } from './in-memory-object-storage.provider';

/**
 * Environment configuration for private Cloudflare R2 document storage.
 *
 * Rules (fail safely, never silently downgrade):
 * - No credential variables set at all  -> "not configured" (null). The Nest
 *   factory then binds the in-memory mock provider for local development and
 *   tests only. Production startup refuses to run unconfigured.
 * - Any credential variable set        -> ALL of access key id, secret access
 *   key and bucket are required, plus an endpoint (explicit, or derived from
 *   the account id). Partial configuration throws at startup.
 * - The endpoint must be HTTPS (plain HTTP allowed only for localhost
 *   endpoints used against local S3-compatible emulators).
 * - Region is always Cloudflare R2's `auto`.
 */

export interface ObjectStorageEnvConfig {
  accountId?: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint: string;
  region: 'auto';
  downloadUrlTtlSeconds: number;
  uploadUrlTtlSeconds: number;
  requestTimeoutMs: number;
  maxFileSizeBytes: number;
}

export type StorageEnvReader = (key: string) => string | number | undefined;

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_REQUEST_TIMEOUT_MS = 60_000;
const MAX_CONFIGURABLE_FILE_SIZE_BYTES = 1024 * 1024 * 1024;

function readTrimmed(read: StorageEnvReader, key: string): string | undefined {
  const value = read(key);
  if (value === undefined || value === null) {
    return undefined;
  }
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseBoundedInt(
  read: StorageEnvReader,
  key: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = readTrimmed(read, key);
  if (raw === undefined) {
    return defaultValue;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      `Object storage configuration "${key}" must be an integer between ${min} and ${max}.`,
    );
  }
  return parsed;
}

function isLocalHttpEndpoint(endpoint: URL): boolean {
  return endpoint.protocol === 'http:' && (endpoint.hostname === 'localhost' || endpoint.hostname === '127.0.0.1');
}

/**
 * Parses storage environment configuration. Returns null when storage is not
 * configured at all; throws DomainRuleError on partial/invalid configuration
 * so application startup fails closed instead of half-configured.
 */
export function parseObjectStorageConfig(read: StorageEnvReader): ObjectStorageEnvConfig | null {
  const accountId = readTrimmed(read, 'R2_ACCOUNT_ID');
  const accessKeyId = readTrimmed(read, 'R2_ACCESS_KEY_ID');
  const secretAccessKey = readTrimmed(read, 'R2_SECRET_ACCESS_KEY');
  // R2_BUCKET_NAME is the canonical name; R2_BUCKET (Phase 0 docs) is accepted as an alias.
  const bucket = readTrimmed(read, 'R2_BUCKET_NAME') ?? readTrimmed(read, 'R2_BUCKET');
  const endpointValue = readTrimmed(read, 'R2_ENDPOINT');
  const regionValue = readTrimmed(read, 'R2_REGION');

  const downloadUrlTtlSeconds = parseBoundedInt(
    read,
    'R2_PRESIGNED_URL_TTL_SECONDS',
    DEFAULT_DOWNLOAD_URL_TTL_SECONDS,
    1,
    MAX_DOWNLOAD_URL_TTL_SECONDS,
  );
  const uploadUrlTtlSeconds = parseBoundedInt(
    read,
    'R2_UPLOAD_URL_TTL_SECONDS',
    DEFAULT_UPLOAD_URL_TTL_SECONDS,
    1,
    MAX_UPLOAD_URL_TTL_SECONDS,
  );
  const requestTimeoutMs = parseBoundedInt(read, 'R2_REQUEST_TIMEOUT_MS', DEFAULT_REQUEST_TIMEOUT_MS, 100, MAX_REQUEST_TIMEOUT_MS);
  const maxFileSizeBytes = parseBoundedInt(
    read,
    'DOCUMENT_MAX_FILE_SIZE_BYTES',
    MAX_DOCUMENT_FILE_SIZE_BYTES,
    1,
    MAX_CONFIGURABLE_FILE_SIZE_BYTES,
  );

  const anyCredentialConfigured = Boolean(accessKeyId || secretAccessKey || bucket || endpointValue || accountId);
  if (!anyCredentialConfigured) {
    return null;
  }
  if (!accessKeyId || !secretAccessKey || !bucket) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'Object storage is partially configured: R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET_NAME are all required.',
    );
  }
  if (regionValue !== undefined && regionValue !== 'auto') {
    throw new DomainRuleError('INVALID_INPUT', 'Object storage region must be "auto" for Cloudflare R2.');
  }

  let endpoint: string;
  if (endpointValue) {
    let parsed: URL;
    try {
      parsed = new URL(endpointValue);
    } catch {
      throw new DomainRuleError('INVALID_INPUT', 'Object storage endpoint is not a valid URL.');
    }
    if (parsed.protocol !== 'https:' && !isLocalHttpEndpoint(parsed)) {
      throw new DomainRuleError('INVALID_INPUT', 'Object storage endpoint must use HTTPS.');
    }
    endpoint = endpointValue.replace(/\/+$/, '');
  } else if (accountId) {
    endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  } else {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'Object storage is partially configured: set R2_ENDPOINT or R2_ACCOUNT_ID so the endpoint can be derived.',
    );
  }

  return {
    ...(accountId ? { accountId } : {}),
    accessKeyId,
    secretAccessKey,
    bucket,
    endpoint,
    region: 'auto',
    downloadUrlTtlSeconds,
    uploadUrlTtlSeconds,
    requestTimeoutMs,
    maxFileSizeBytes,
  };
}

/**
 * Returns the configured max document size from the environment record, or
 * the Phase 0 default when unset/invalid. Startup validation (AppModule env
 * schema + parseObjectStorageConfig) rejects invalid values before service
 * code runs; this reader is the defensive runtime fallback.
 */
export function resolveMaxDocumentFileSizeBytes(read: StorageEnvReader): number {
  try {
    return parseBoundedInt(read, 'DOCUMENT_MAX_FILE_SIZE_BYTES', MAX_DOCUMENT_FILE_SIZE_BYTES, 1, MAX_CONFIGURABLE_FILE_SIZE_BYTES);
  } catch {
    return MAX_DOCUMENT_FILE_SIZE_BYTES;
  }
}

/**
 * Selects the storage provider for the current environment:
 * - configured              -> CloudflareR2StorageProvider (private bucket)
 * - unconfigured + production -> throw (fail startup; never fall back silently)
 * - unconfigured otherwise  -> InMemoryObjectStorageProvider (local dev/tests)
 */
export function createConfiguredObjectStorageProvider(
  read: StorageEnvReader,
  nodeEnv: string | undefined,
): ObjectStorageProvider {
  const config = parseObjectStorageConfig(read);
  if (config) {
    return new CloudflareR2StorageProvider(config);
  }
  if (nodeEnv === 'production') {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'Cloudflare R2 document storage is required in production but is not configured.',
    );
  }
  return new InMemoryObjectStorageProvider();
}
