import { randomUUID } from 'node:crypto';
import { DomainRuleError } from './domain.errors';

/**
 * Phase 0 document-storage contract.
 *
 * The approved production provider is Cloudflare R2 (private, S3-compatible),
 * accessed only through the ObjectStorageProvider interface below so the
 * application is never coupled to a vendor SDK. NO concrete provider exists
 * yet: this file intentionally contains an interface plus the pure
 * validation helpers that Phase 1 upload completion will use. Nothing here
 * talks to a network, and no malware scanning exists or is claimed — see
 * docs/architecture/document-storage.md.
 */
export const DOCUMENT_STORAGE_LIFECYCLE_STATES = [
  'PENDING_UPLOAD',
  'QUARANTINED',
  'AVAILABLE',
  'REJECTED',
] as const;

export type DocumentLifecycleState = (typeof DOCUMENT_STORAGE_LIFECYCLE_STATES)[number];

/** Migrations/DB columns for the lifecycle are Phase 1 work; the vocabulary is locked now. */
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
}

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

export function assertDocumentFileSize(fileSize: number): void {
  if (!Number.isSafeInteger(fileSize) || fileSize < 1 || fileSize > MAX_DOCUMENT_FILE_SIZE_BYTES) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      `Document size must be between 1 and ${MAX_DOCUMENT_FILE_SIZE_BYTES} bytes.`,
    );
  }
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
