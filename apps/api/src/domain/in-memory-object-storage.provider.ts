import {
  isSafeStorageKey,
  MAX_UPLOAD_URL_TTL_SECONDS,
  ObjectStorageError,
  type ObjectHeadResult,
  type ObjectStorageProvider,
  type PresignedDownloadUrlInput,
  type PresignedUploadUrlInput,
} from './document-storage';

const MAX_EXPIRY_SECONDS = MAX_UPLOAD_URL_TTL_SECONDS;
const MAX_PREFIX_BYTES = 65_536;

interface StoredObject {
  body: Uint8Array;
  contentType: string;
}

function assertValidExpiry(expiresInSeconds: number): void {
  if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > MAX_EXPIRY_SECONDS) {
    throw new ObjectStorageError('Invalid presigned URL expiry.');
  }
}

function assertSafeKey(storageKey: string): void {
  if (!isSafeStorageKey(storageKey)) {
    throw new ObjectStorageError('Unsafe storage key.');
  }
}

/**
 * In-memory ObjectStorageProvider for local development and automated tests
 * ONLY. It is selected when no R2 configuration is present outside
 * production (see object-storage.config.ts); production startup fails
 * instead of falling back to this provider. Presigned URLs minted here use
 * a mock `memory-object-storage://` scheme and transfer no bytes over a
 * network — `putObject` simulates the client's presigned PUT in tests.
 * Objects live for the lifetime of the process and are never persisted.
 */
export class InMemoryObjectStorageProvider implements ObjectStorageProvider {
  private readonly objects = new Map<string, StoredObject>();

  async generatePresignedUploadUrl(input: PresignedUploadUrlInput): Promise<string> {
    assertSafeKey(input.storageKey);
    assertValidExpiry(input.expiresInSeconds);
    return (
      `memory-object-storage://upload/${input.storageKey}` +
      `?contentType=${encodeURIComponent(input.contentType)}&expiresInSeconds=${input.expiresInSeconds}`
    );
  }

  async generatePresignedDownloadUrl(input: PresignedDownloadUrlInput): Promise<string> {
    assertSafeKey(input.storageKey);
    assertValidExpiry(input.expiresInSeconds);
    const disposition = input.contentDisposition
      ? `&contentDisposition=${encodeURIComponent(input.contentDisposition)}`
      : '';
    return `memory-object-storage://download/${input.storageKey}?expiresInSeconds=${input.expiresInSeconds}${disposition}`;
  }

  async headObject(input: { storageKey: string }): Promise<ObjectHeadResult | null> {
    assertSafeKey(input.storageKey);
    const object = this.objects.get(input.storageKey);
    if (!object) {
      return null;
    }
    return { sizeBytes: object.body.byteLength, contentType: object.contentType };
  }

  async deleteObject(input: { storageKey: string }): Promise<void> {
    assertSafeKey(input.storageKey);
    this.objects.delete(input.storageKey);
  }

  async readObjectPrefix(input: { storageKey: string; maxBytes: number }): Promise<Uint8Array | null> {
    assertSafeKey(input.storageKey);
    if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1 || input.maxBytes > MAX_PREFIX_BYTES) {
      throw new ObjectStorageError('Invalid prefix read size.');
    }
    const object = this.objects.get(input.storageKey);
    if (!object) {
      return null;
    }
    return object.body.slice(0, input.maxBytes);
  }

  /**
   * Simulates the client-side PUT to a presigned upload URL. Exists so tests
   * (and local manual runs) can place bytes under a server-generated key.
   * Not part of the ObjectStorageProvider interface used by domain services.
   */
  putObject(input: { storageKey: string; body: Uint8Array; contentType: string }): void {
    assertSafeKey(input.storageKey);
    this.objects.set(input.storageKey, { body: new Uint8Array(input.body), contentType: input.contentType });
  }
}
