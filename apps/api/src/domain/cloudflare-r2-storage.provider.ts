import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  isSafeStorageKey,
  MAX_UPLOAD_URL_TTL_SECONDS,
  ObjectStorageError,
  type ObjectHeadResult,
  type ObjectStorageProvider,
  type PresignedDownloadUrlInput,
  type PresignedUploadUrlInput,
} from './document-storage';

export interface CloudflareR2StorageProviderConfig {
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint: string;
  /** Cloudflare R2 always uses the literal region `auto`. Defaults to `auto`. */
  region?: string;
  /** Per-request timeout in milliseconds. Defaults to 10s; clamped to [100, 60000]. */
  requestTimeoutMs?: number;
  /** SDK retry attempts for transient failures. Defaults to 3. */
  maxAttempts?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MIN_REQUEST_TIMEOUT_MS = 100;
const MAX_REQUEST_TIMEOUT_MS = 60_000;
const MAX_PREFIX_BYTES = 65_536;

function assertSafeKey(storageKey: string): void {
  if (!isSafeStorageKey(storageKey)) {
    throw new ObjectStorageError('Unsafe storage key.');
  }
}

function assertValidExpiry(expiresInSeconds: number): void {
  if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > MAX_UPLOAD_URL_TTL_SECONDS) {
    throw new ObjectStorageError('Invalid presigned URL expiry.');
  }
}

function isNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const candidate = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return candidate.name === 'NotFound' || candidate.name === 'NoSuchKey' || candidate.$metadata?.httpStatusCode === 404;
}

function wrap(error: unknown): ObjectStorageError {
  if (error instanceof ObjectStorageError) {
    return error;
  }
  // The cause is kept for server-side diagnostics only. Error messages handed
  // to callers never include credentials, presigned URLs, or provider bodies,
  // and this provider logs nothing itself.
  return new ObjectStorageError('Object storage operation failed.', { cause: error });
}

/**
 * Concrete ObjectStorageProvider backed by a private Cloudflare R2 bucket
 * through its S3-compatible API (AWS SDK v3). The bucket is never public:
 * the only URLs produced are short-lived presigned URLs minted after
 * backend authorization in DocumentsService. Region is always `auto` and
 * the endpoint is always explicitly configured (never derived implicitly
 * from ambient SDK environment variables).
 */
export class CloudflareR2StorageProvider implements ObjectStorageProvider {
  readonly bucket: string;

  private readonly client: S3Client;

  constructor(config: CloudflareR2StorageProviderConfig) {
    const accessKeyId = config.accessKeyId?.trim();
    const secretAccessKey = config.secretAccessKey?.trim();
    const bucket = config.bucket?.trim();
    const endpoint = config.endpoint?.trim().replace(/\/+$/, '');
    if (!accessKeyId || !secretAccessKey || !bucket || !endpoint) {
      throw new ObjectStorageError(
        'Cloudflare R2 storage requires an access key id, secret access key, bucket and endpoint.',
      );
    }
    if (config.region !== undefined && config.region !== 'auto') {
      throw new ObjectStorageError('Cloudflare R2 storage region must be "auto".');
    }
    let parsedEndpoint: URL;
    try {
      parsedEndpoint = new URL(endpoint);
    } catch {
      throw new ObjectStorageError('Cloudflare R2 endpoint is not a valid URL.');
    }
    const isLocalHttp =
      parsedEndpoint.protocol === 'http:' &&
      (parsedEndpoint.hostname === 'localhost' || parsedEndpoint.hostname === '127.0.0.1');
    if (parsedEndpoint.protocol !== 'https:' && !isLocalHttp) {
      throw new ObjectStorageError('Cloudflare R2 endpoint must use HTTPS.');
    }
    const requestedTimeout = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const requestTimeoutMs = Math.min(
      MAX_REQUEST_TIMEOUT_MS,
      Math.max(MIN_REQUEST_TIMEOUT_MS, Math.trunc(requestTimeoutMsOrDefault(requestedTimeout))),
    );

    this.bucket = bucket;
    this.client = new S3Client({
      region: 'auto',
      endpoint,
      credentials: { accessKeyId, secretAccessKey },
      maxAttempts: config.maxAttempts ?? 3,
      requestHandler: {
        requestTimeout: requestTimeoutMs,
        connectionTimeout: requestTimeoutMs,
      },
    });
  }

  async generatePresignedUploadUrl(input: PresignedUploadUrlInput): Promise<string> {
    assertSafeKey(input.storageKey);
    assertValidExpiry(input.expiresInSeconds);
    try {
      const command = new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.storageKey,
        ContentType: input.contentType,
      });
      return await getSignedUrl(this.client, command, { expiresIn: input.expiresInSeconds });
    } catch (error) {
      throw wrap(error);
    }
  }

  async generatePresignedDownloadUrl(input: PresignedDownloadUrlInput): Promise<string> {
    assertSafeKey(input.storageKey);
    assertValidExpiry(input.expiresInSeconds);
    try {
      const command = new GetObjectCommand({
        Bucket: this.bucket,
        Key: input.storageKey,
        ...(input.contentDisposition ? { ResponseContentDisposition: input.contentDisposition } : {}),
      });
      return await getSignedUrl(this.client, command, { expiresIn: input.expiresInSeconds });
    } catch (error) {
      throw wrap(error);
    }
  }

  async headObject(input: { storageKey: string }): Promise<ObjectHeadResult | null> {
    assertSafeKey(input.storageKey);
    try {
      const result = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: input.storageKey }));
      return {
        sizeBytes: result.ContentLength ?? 0,
        contentType: result.ContentType ?? null,
      };
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw wrap(error);
    }
  }

  async deleteObject(input: { storageKey: string }): Promise<void> {
    assertSafeKey(input.storageKey);
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: input.storageKey }));
    } catch (error) {
      // Deleting an already-missing object is a successful no-op (idempotent).
      if (isNotFoundError(error)) {
        return;
      }
      throw wrap(error);
    }
  }

  async readObjectPrefix(input: { storageKey: string; maxBytes: number }): Promise<Uint8Array | null> {
    assertSafeKey(input.storageKey);
    if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1 || input.maxBytes > MAX_PREFIX_BYTES) {
      throw new ObjectStorageError('Invalid prefix read size.');
    }
    try {
      const result = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: input.storageKey,
          Range: `bytes=0-${input.maxBytes - 1}`,
        }),
      );
      if (!result.Body) {
        return null;
      }
      const bytes = await result.Body.transformToByteArray();
      return bytes.slice(0, input.maxBytes);
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw wrap(error);
    }
  }
}

function requestTimeoutMsOrDefault(value: number): number {
  return Number.isFinite(value) ? value : DEFAULT_REQUEST_TIMEOUT_MS;
}
