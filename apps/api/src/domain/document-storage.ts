import { randomUUID } from 'node:crypto';
import { DomainRuleError } from './domain.errors';

/**
 * Document-storage contract (Phase 0 lock, Phase 1 implementation — ADR-0007).
 *
 * The approved production provider is Cloudflare R2 (private, S3-compatible),
 * accessed only through the ObjectStorageProvider interface below so the
 * application is never coupled to a vendor SDK. The concrete provider lives
 * in cloudflare-r2-storage.provider.ts (Nest DI token
 * DOCUMENT_STORAGE_PROVIDER); this file keeps the provider-independent
 * interface plus the pure validation helpers. No malware scanning exists or
 * is claimed — see docs/architecture/document-storage.md.
 *
 * Lifecycle persisted on the Document row (schema enum
 * DocumentStorageStatus, migration 20261228120000):
 *
 *   PENDING_UPLOAD ──► STORED ──► VERIFIED
 *        │                │
 *        └──► FAILED_UPLOAD ◄──┘   (completion verification failed; object removed)
 *   any state ──► OBJECT_DELETED  (explicit object purge; row retained)
 *
 * STORED means "bytes landed and passed the completion checks" — it does NOT
 * mean malware-free, and does NOT make the document downloadable. Only a
 * separately verified document (VERIFIED, `verified === true`) may be
 * downloaded through the normal endpoints.
 */
export const DOCUMENT_STORAGE_LIFECYCLE_STATES = [
  'PENDING_UPLOAD',
  'STORED',
  'VERIFIED',
  'FAILED_UPLOAD',
  'OBJECT_DELETED',
] as const;

export type DocumentLifecycleState = (typeof DOCUMENT_STORAGE_LIFECYCLE_STATES)[number];

/** Short-lived URL bounds. Download TTL is configurable below this ceiling. */
export const DEFAULT_DOWNLOAD_URL_TTL_SECONDS = 300;
export const MAX_DOWNLOAD_URL_TTL_SECONDS = 900;
export const DEFAULT_UPLOAD_URL_TTL_SECONDS = 900;
export const MAX_UPLOAD_URL_TTL_SECONDS = 3600;

/** Nest DI token for the configured ObjectStorageProvider implementation. */
export const DOCUMENT_STORAGE_PROVIDER = Symbol('DOCUMENT_STORAGE_PROVIDER');
export const ALLOWED_DOCUMENT_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export type AllowedDocumentMimeType = (typeof ALLOWED_DOCUMENT_MIME_TYPES)[number];

/**
 * Phase 0 ceiling for a single document upload. Marked PROPOSED in the
 * architecture docs: confirm per document type (passport scans vs photos)
 * during Phase 1 upload-endpoint work.
 */
export const MAX_DOCUMENT_FILE_SIZE_BYTES = 10 * 1024 * 1024;

const MAX_STORAGE_KEY_LENGTH = 512;
const SAFE_STORAGE_KEY_PATTERN = /^[A-Za-z0-9._\-/]+$/;

export interface PresignedUploadUrlInput {
  storageKey: string;
  contentType: AllowedDocumentMimeType;
  /** Seconds until the URL expires; the backend picks this, never the client. */
  expiresInSeconds: number;
}

export interface PresignedDownloadUrlInput {
  storageKey: string;
  expiresInSeconds: number;
  /** Optional ResponseContentDisposition value (e.g. attachment filename). */
  contentDisposition?: string;
}

/**
 * Provider failure with a client-safe message. Messages never contain
 * credentials, presigned URLs, or provider response bodies; the underlying
 * SDK error is retained as `cause` for server-side diagnostics only and
 * must never be serialized into an API response or a log line with secrets.
 */
export class ObjectStorageError extends Error {
  readonly code = 'STORAGE_PROVIDER_ERROR' as const;

  constructor(
    message = 'Object storage operation failed.',
    options?: { cause?: unknown },
  ) {
    super(message);
    this.name = 'ObjectStorageError';
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export interface ObjectHeadResult {
  sizeBytes: number;
  contentType: string | null;
}

/**
 * Provider-independent storage operations. Implementations must issue only
 * short-lived presigned URLs after backend authorization; permanent public
 * URLs are forbidden for private customer documents.
 */
export interface ObjectStorageProvider {
  generatePresignedUploadUrl(input: PresignedUploadUrlInput): Promise<string>;
  generatePresignedDownloadUrl(input: PresignedDownloadUrlInput): Promise<string>;
  headObject(input: { storageKey: string }): Promise<ObjectHeadResult | null>;
  deleteObject(input: { storageKey: string }): Promise<void>;
  /**
   * Reads at most `maxBytes` leading bytes of the object for server-side
   * signature verification at upload completion. Returns null when the
   * object does not exist. Implementations must bound the read (range
   * request / prefix), never stream the whole object for sniffing.
   */
  readObjectPrefix(input: { storageKey: string; maxBytes: number }): Promise<Uint8Array | null>;
}

/** Task-facing alias: the same provider-independent storage abstraction. */
export type DocumentStorageProvider = ObjectStorageProvider;

/**
 * A storage key is a private object path, never a URL. Rejects http(s) URLs
 * (the pre-Phase-0 rule), absolute paths, backslashes, empty segments and
 * "." / ".." traversal segments so a client can never address another
 * tenant's prefix or escape the bucket layout.
 */
export function isSafeStorageKey(storageKey: string): boolean {
  const key = storageKey.trim();
  if (key.length === 0 || key.length > MAX_STORAGE_KEY_LENGTH) {
    return false;
  }
  if (/^https?:\/\//i.test(key) || key.startsWith('/') || key.includes('\\')) {
    return false;
  }
  if (!SAFE_STORAGE_KEY_PATTERN.test(key)) {
    return false;
  }
  return key.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/**
 * Builds the randomized, tenant-prefixed key for a new document:
 * tenants/{tenantId}/documents/{uuid}. The tenant segment is defense in
 * depth only — authorization still comes from the Document row and RLS,
 * never from parsing the key.
 */
export function buildStorageKey(tenantId: string, documentId: string = randomUUID()): string {
  if (!/^[A-Za-z0-9_-]+$/.test(tenantId) || !/^[A-Za-z0-9_-]+$/.test(documentId)) {
    throw new DomainRuleError('INVALID_INPUT', 'Storage keys require a safe tenant prefix and document identifier.');
  }
  return `tenants/${tenantId}/documents/${documentId}`;
}

/**
 * Strict shape check for a caller-claimed storage key: exactly
 * `tenants/{tenantId}/documents/{documentSegment}` — four segments, no
 * traversal, and the tenant segment must equal the authenticated tenant.
 * The segment charset mirrors buildStorageKey's own validation, so every
 * key the server can build for a tenant passes here and nothing else does;
 * server-generated keys use a random UUID as the final segment.
 * isSafeStorageKey alone is NOT sufficient for authorization decisions: it
 * accepts any safe-looking path (e.g. another tenant's prefix).
 */
export function isTenantDocumentStorageKey(storageKey: string, tenantId: string): boolean {
  if (!isSafeStorageKey(storageKey)) {
    return false;
  }
  const segments = storageKey.trim().split('/');
  if (segments.length !== 4) {
    return false;
  }
  const [prefix, keyTenantId, collection, documentSegment] = segments;
  return (
    prefix === 'tenants' &&
    keyTenantId === tenantId &&
    collection === 'documents' &&
    /^[A-Za-z0-9_-]+$/.test(documentSegment)
  );
}

/**
 * Normalizes a client-declared MIME type and enforces the Phase 0 allowlist
 * and size ceiling. This validates the *declaration*; Phase 1 upload
 * completion must additionally compare it with the detected signature via
 * assertDetectedMimeMatchesDeclared before a document becomes AVAILABLE.
 */
export function normalizeAllowedDocumentMimeType(mimeType: string): AllowedDocumentMimeType {
  const normalized = mimeType.trim().toLowerCase();
  if (!(ALLOWED_DOCUMENT_MIME_TYPES as readonly string[]).includes(normalized)) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      `Document type "${mimeType}" is not allowed. Allowed types are ${ALLOWED_DOCUMENT_MIME_TYPES.join(', ')}.`,
    );
  }
  return normalized as AllowedDocumentMimeType;
}

export function assertDocumentFileSize(fileSize: number, maxFileSizeBytes: number = MAX_DOCUMENT_FILE_SIZE_BYTES): void {
  if (!Number.isSafeInteger(maxFileSizeBytes) || maxFileSizeBytes < 1) {
    throw new DomainRuleError('INVALID_INPUT', 'Document size limit is not configured correctly.');
  }
  if (!Number.isSafeInteger(fileSize) || fileSize < 1 || fileSize > maxFileSizeBytes) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      `Document size must be between 1 and ${maxFileSizeBytes} bytes.`,
    );
  }
}

/** File extensions accepted for each allowlisted MIME type (lowercase, no dot). */
export const DOCUMENT_MIME_TYPE_EXTENSIONS: Record<AllowedDocumentMimeType, readonly string[]> = {
  'application/pdf': ['pdf'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/webp': ['webp'],
};

/**
 * Validates and normalizes a client-supplied display file name. The name is
 * metadata only (never used as a storage key), but it is still rejected when
 * it contains path separators, control characters, or reserved segments so
 * it can never be reinterpreted as a path by a client, proxy, or download.
 * Returns the trimmed name.
 */
export function assertSafeDocumentFileName(fileName: string): string {
  const trimmed = fileName.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 255 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.startsWith('.') ||
    /[/\\\u0000-\u001f\u007f<>:"|?*]/.test(trimmed)
  ) {
    throw new DomainRuleError('INVALID_INPUT', 'Document file name is not valid.');
  }
  return trimmed;
}

/**
 * The file-name extension must agree with the declared MIME type. This is a
 * consistency check on declarations only — the authoritative type check is
 * the detected file signature at upload completion.
 */
export function assertFileNameMatchesMimeType(fileName: string, mimeType: AllowedDocumentMimeType): void {
  const dotIndex = fileName.lastIndexOf('.');
  const extension = dotIndex > 0 ? fileName.slice(dotIndex + 1).toLowerCase() : '';
  if (!DOCUMENT_MIME_TYPE_EXTENSIONS[mimeType].includes(extension)) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      `Document file name extension does not match the declared type "${mimeType}".`,
    );
  }
}

/** Builds a safe `attachment` Content-Disposition value for downloads. */
export function buildDownloadContentDisposition(fileName: string): string {
  const safe = fileName
    .split('')
    .map((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 || character === '"' || character === '\\' ? '_' : character;
    })
    .join('')
    .trim();
  return `attachment; filename="${safe.length > 0 ? safe : 'document'}"`;
}

/**
 * Detects the real MIME type from the leading bytes (file signature) of an
 * uploaded object. Returns null when the signature is not one of the
 * allowed types. This is signature sniffing, not malware scanning.
 */
export function detectMimeTypeFromSignature(bytes: Uint8Array): AllowedDocumentMimeType | null {
  if (bytes.length >= 5 && ascii(bytes, 0, 5) === '%PDF-') {
    return 'application/pdf';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 12 &&
    ascii(bytes, 0, 4) === 'RIFF' &&
    ascii(bytes, 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * Phase 1 upload-completion gate: the detected signature must exist and
 * match the declared type. A mismatch (e.g. an executable renamed to .pdf)
 * must reject the document instead of trusting fileName/mimeType metadata.
 */
export function assertDetectedMimeMatchesDeclared(declaredMimeType: string, bytes: Uint8Array): void {
  const declared = normalizeAllowedDocumentMimeType(declaredMimeType);
  const detected = detectMimeTypeFromSignature(bytes);
  if (detected === null || detected !== declared) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'The uploaded file signature does not match the declared document type.',
    );
  }
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}
