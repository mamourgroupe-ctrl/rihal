import { beforeEach, describe, expect, it, vi } from 'vitest';

interface CapturedCommand {
  name: string;
  input: Record<string, unknown>;
}

interface CapturedClientConfig {
  region?: unknown;
  endpoint?: unknown;
  credentials?: unknown;
  maxAttempts?: unknown;
  requestHandler?: unknown;
}

const hoisted = vi.hoisted(() => ({
  clientConfig: undefined as CapturedClientConfig | undefined,
  commands: [] as CapturedCommand[],
  send: vi.fn(),
  signed: [] as Array<{ commandName: string; input: Record<string, unknown>; expiresIn: number }>,
}));

vi.mock('@aws-sdk/client-s3', () => {
  class FakeCommand {
    readonly input: Record<string, unknown>;

    constructor(input: Record<string, unknown>) {
      this.input = input;
      hoisted.commands.push({ name: this.constructor.name, input });
    }
  }
  class PutObjectCommand extends FakeCommand {}
  class GetObjectCommand extends FakeCommand {}
  class HeadObjectCommand extends FakeCommand {}
  class DeleteObjectCommand extends FakeCommand {}
  class S3Client {
    readonly send = hoisted.send;

    constructor(config: CapturedClientConfig) {
      hoisted.clientConfig = config;
    }
  }
  return { PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand, S3Client };
});

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(
    async (
      _client: unknown,
      command: { input: Record<string, unknown>; constructor: { name: string } },
      options: { expiresIn: number },
    ) => {
      hoisted.signed.push({ commandName: command.constructor.name, input: command.input, expiresIn: options.expiresIn });
      return `https://signed.example.invalid/${String(command.input.Key)}?expires=${options.expiresIn}`;
    },
  ),
}));

import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { CloudflareR2StorageProvider } from '../src/domain/cloudflare-r2-storage.provider';
import { ObjectStorageError } from '../src/domain/document-storage';
import { DomainRuleError } from '../src/domain/domain.errors';
import { InMemoryObjectStorageProvider } from '../src/domain/in-memory-object-storage.provider';
import {
  createConfiguredObjectStorageProvider,
  parseObjectStorageConfig,
  type StorageEnvReader,
} from '../src/domain/object-storage.config';
const baseConfig = {
  accessKeyId: 'AKTESTEXAMPLE',
  secretAccessKey: 'secret-test-value',
  bucket: 'rihal-test-bucket',
  endpoint: 'https://acct123.r2.cloudflarestorage.com',
};

const tenantKey = 'tenants/tenant-test/documents/doc-1';

function envReader(record: Record<string, string>): StorageEnvReader {
  return (key) => record[key];
}

function notFoundError(): Error {
  return Object.assign(new Error('Not Found'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
}

beforeEach(() => {
  hoisted.send.mockReset();
  hoisted.commands.length = 0;
  hoisted.signed.length = 0;
  hoisted.clientConfig = undefined;
  vi.mocked(getSignedUrl).mockClear();
});

describe('CloudflareR2StorageProvider initialization', () => {
  it('builds an S3 client for the explicit R2 endpoint with region auto', () => {
    const provider = new CloudflareR2StorageProvider(baseConfig);

    expect(provider.bucket).toBe('rihal-test-bucket');
    expect(hoisted.clientConfig).toMatchObject({
      region: 'auto',
      endpoint: 'https://acct123.r2.cloudflarestorage.com',
      credentials: { accessKeyId: 'AKTESTEXAMPLE', secretAccessKey: 'secret-test-value' },
      maxAttempts: 3,
      requestHandler: { requestTimeout: 10_000, connectionTimeout: 10_000 },
    });
  });

  it('applies the configured request timeout', () => {
    new CloudflareR2StorageProvider({ ...baseConfig, requestTimeoutMs: 2500 });
    expect(hoisted.clientConfig?.requestHandler).toEqual({ requestTimeout: 2500, connectionTimeout: 2500 });
  });

  it('rejects missing credentials, bucket or endpoint', () => {
    expect(() => new CloudflareR2StorageProvider({ ...baseConfig, bucket: '' })).toThrow(ObjectStorageError);
    expect(() => new CloudflareR2StorageProvider({ ...baseConfig, accessKeyId: '  ' })).toThrow(ObjectStorageError);
    expect(() => new CloudflareR2StorageProvider({ ...baseConfig, secretAccessKey: '' })).toThrow(ObjectStorageError);
  });

  it('rejects non-HTTPS endpoints (except localhost) and non-auto regions', () => {
    expect(() => new CloudflareR2StorageProvider({ ...baseConfig, endpoint: 'http://storage.example.invalid' })).toThrow(
      ObjectStorageError,
    );
    expect(() => new CloudflareR2StorageProvider({ ...baseConfig, region: 'eu-west-1' })).toThrow(ObjectStorageError);
    expect(
      () => new CloudflareR2StorageProvider({ ...baseConfig, endpoint: 'http://localhost:9000' }),
    ).not.toThrow();
  });
});

describe('CloudflareR2StorageProvider presigned URLs', () => {
  it('signs a PUT for upload with the configured expiry and bucket/key/content-type', async () => {
    const provider = new CloudflareR2StorageProvider(baseConfig);

    const url = await provider.generatePresignedUploadUrl({
      storageKey: tenantKey,
      contentType: 'application/pdf',
      expiresInSeconds: 900,
    });

    expect(url).toContain(tenantKey);
    expect(url).toContain('expires=900');
    expect(hoisted.signed).toHaveLength(1);
    expect(hoisted.signed[0]?.commandName).toBe('PutObjectCommand');
    expect(hoisted.signed[0]?.input).toMatchObject({
      Bucket: 'rihal-test-bucket',
      Key: tenantKey,
      ContentType: 'application/pdf',
    });
    expect(hoisted.signed[0]?.expiresIn).toBe(900);
  });

  it('signs a GET for download with a safe content disposition', async () => {
    const provider = new CloudflareR2StorageProvider(baseConfig);

    await provider.generatePresignedDownloadUrl({
      storageKey: tenantKey,
      expiresInSeconds: 300,
      contentDisposition: 'attachment; filename="passport.pdf"',
    });

    expect(hoisted.signed[0]?.commandName).toBe('GetObjectCommand');
    expect(hoisted.signed[0]?.input).toMatchObject({
      Bucket: 'rihal-test-bucket',
      Key: tenantKey,
      ResponseContentDisposition: 'attachment; filename="passport.pdf"',
    });
    expect(hoisted.signed[0]?.expiresIn).toBe(300);
  });

  it('rejects invalid expiries and unsafe keys without signing', async () => {
    const provider = new CloudflareR2StorageProvider(baseConfig);

    await expect(
      provider.generatePresignedDownloadUrl({ storageKey: tenantKey, expiresInSeconds: 0 }),
    ).rejects.toBeInstanceOf(ObjectStorageError);
    await expect(
      provider.generatePresignedDownloadUrl({ storageKey: tenantKey, expiresInSeconds: 7200 }),
    ).rejects.toBeInstanceOf(ObjectStorageError);
    await expect(
      provider.generatePresignedDownloadUrl({ storageKey: '../escape', expiresInSeconds: 60 }),
    ).rejects.toBeInstanceOf(ObjectStorageError);
    expect(vi.mocked(getSignedUrl)).not.toHaveBeenCalled();
  });
});

describe('CloudflareR2StorageProvider object operations', () => {
  it('maps HEAD results and returns null for missing objects', async () => {
    const provider = new CloudflareR2StorageProvider(baseConfig);
    hoisted.send.mockResolvedValueOnce({ ContentLength: 123, ContentType: 'image/png' });
    await expect(provider.headObject({ storageKey: tenantKey })).resolves.toEqual({
      sizeBytes: 123,
      contentType: 'image/png',
    });
    expect(hoisted.commands.at(-1)?.name).toBe('HeadObjectCommand');

    hoisted.send.mockRejectedValueOnce(notFoundError());
    await expect(provider.headObject({ storageKey: tenantKey })).resolves.toBeNull();
  });

  it('wraps provider failures without leaking secrets or provider messages', async () => {
    const provider = new CloudflareR2StorageProvider(baseConfig);
    hoisted.send.mockRejectedValueOnce(new Error('boom secretAccessKey=should-never-surface'));

    const failure = await provider.headObject({ storageKey: tenantKey }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ObjectStorageError);
    expect((failure as Error).message).not.toContain('boom');
    expect((failure as Error).message).not.toContain('secretAccessKey');
    expect((failure as ObjectStorageError).code).toBe('STORAGE_PROVIDER_ERROR');
  });

  it('deletes objects idempotently, including already-missing ones', async () => {
    const provider = new CloudflareR2StorageProvider(baseConfig);
    hoisted.send.mockResolvedValueOnce({});
    await expect(provider.deleteObject({ storageKey: tenantKey })).resolves.toBeUndefined();
    expect(hoisted.commands.at(-1)).toMatchObject({ name: 'DeleteObjectCommand', input: { Key: tenantKey } });

    hoisted.send.mockRejectedValueOnce(notFoundError());
    await expect(provider.deleteObject({ storageKey: tenantKey })).resolves.toBeUndefined();
  });

  it('reads a bounded prefix via a Range request for signature checks', async () => {
    const provider = new CloudflareR2StorageProvider(baseConfig);
    const pdfPrefix = new TextEncoder().encode('%PDF-1.7');
    hoisted.send.mockResolvedValueOnce({
      Body: { transformToByteArray: async () => pdfPrefix },
    });

    await expect(provider.readObjectPrefix({ storageKey: tenantKey, maxBytes: 512 })).resolves.toEqual(pdfPrefix);
    expect(hoisted.commands.at(-1)?.input).toMatchObject({ Key: tenantKey, Range: 'bytes=0-511' });

    hoisted.send.mockRejectedValueOnce(notFoundError());
    await expect(provider.readObjectPrefix({ storageKey: tenantKey, maxBytes: 512 })).resolves.toBeNull();
    await expect(provider.readObjectPrefix({ storageKey: tenantKey, maxBytes: 0 })).rejects.toBeInstanceOf(
      ObjectStorageError,
    );
  });
});

describe('object storage environment configuration', () => {
  it('returns null when storage is not configured at all', () => {
    expect(parseObjectStorageConfig(envReader({}))).toBeNull();
  });

  it('derives the endpoint from the account id and applies documented defaults', () => {
    const config = parseObjectStorageConfig(
      envReader({
        R2_ACCOUNT_ID: 'acct123',
        R2_ACCESS_KEY_ID: 'AKTESTEXAMPLE',
        R2_SECRET_ACCESS_KEY: 'secret-test-value',
        R2_BUCKET_NAME: 'rihal-documents',
      }),
    );
    expect(config).toMatchObject({
      endpoint: 'https://acct123.r2.cloudflarestorage.com',
      region: 'auto',
      bucket: 'rihal-documents',
      downloadUrlTtlSeconds: 300,
      uploadUrlTtlSeconds: 900,
      maxFileSizeBytes: 10 * 1024 * 1024,
    });
  });

  it('accepts the legacy R2_BUCKET alias', () => {
    const config = parseObjectStorageConfig(
      envReader({
        R2_ACCESS_KEY_ID: 'AKTESTEXAMPLE',
        R2_SECRET_ACCESS_KEY: 'secret-test-value',
        R2_BUCKET: 'legacy-bucket',
        R2_ENDPOINT: 'https://acct123.r2.cloudflarestorage.com',
      }),
    );
    expect(config?.bucket).toBe('legacy-bucket');
  });

  it('fails on partial configuration instead of silently downgrading', () => {
    expect(() => parseObjectStorageConfig(envReader({ R2_BUCKET_NAME: 'only-bucket' }))).toThrow(DomainRuleError);
    expect(() =>
      parseObjectStorageConfig(
        envReader({ R2_ACCESS_KEY_ID: 'AK', R2_SECRET_ACCESS_KEY: 'SK', R2_BUCKET_NAME: 'b' }),
      ),
    ).toThrow(DomainRuleError); // no endpoint and no account id
    expect(() =>
      parseObjectStorageConfig(
        envReader({
          R2_ACCESS_KEY_ID: 'AK',
          R2_SECRET_ACCESS_KEY: 'SK',
          R2_BUCKET_NAME: 'b',
          R2_ENDPOINT: 'http://storage.example.invalid',
        }),
      ),
    ).toThrow(DomainRuleError);
  });

  it('fails on out-of-range numeric configuration', () => {
    expect(() => parseObjectStorageConfig(envReader({ DOCUMENT_MAX_FILE_SIZE_BYTES: '0' }))).toThrow(DomainRuleError);
    expect(() =>
      parseObjectStorageConfig(
        envReader({
          R2_ACCESS_KEY_ID: 'AK',
          R2_SECRET_ACCESS_KEY: 'SK',
          R2_BUCKET_NAME: 'b',
          R2_ENDPOINT: 'https://acct123.r2.cloudflarestorage.com',
          R2_PRESIGNED_URL_TTL_SECONDS: '99999',
        }),
      ),
    ).toThrow(DomainRuleError);
  });

  it('selects the in-memory mock outside production and refuses production without R2', () => {
    expect(createConfiguredObjectStorageProvider(envReader({}), 'test')).toBeInstanceOf(InMemoryObjectStorageProvider);
    expect(createConfiguredObjectStorageProvider(envReader({}), 'development')).toBeInstanceOf(
      InMemoryObjectStorageProvider,
    );
    expect(() => createConfiguredObjectStorageProvider(envReader({}), 'production')).toThrow(DomainRuleError);
    expect(
      createConfiguredObjectStorageProvider(
        envReader({
          R2_ACCESS_KEY_ID: 'AK',
          R2_SECRET_ACCESS_KEY: 'SK',
          R2_BUCKET_NAME: 'b',
          R2_ENDPOINT: 'https://acct123.r2.cloudflarestorage.com',
        }),
        'production',
      ),
    ).toBeInstanceOf(CloudflareR2StorageProvider);
  });
});
