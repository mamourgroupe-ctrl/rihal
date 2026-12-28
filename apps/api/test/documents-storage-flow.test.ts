import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Document } from '@rihal/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sharedPrisma } = vi.hoisted(() => ({
  sharedPrisma: { $disconnect: vi.fn(), $transaction: vi.fn() },
}));

vi.mock('@rihal/database', () => ({ prisma: sharedPrisma }));

import type { PrismaService } from '../src/database/prisma.service';
import { DocumentsController } from '../src/domain/documents.controller';
import { DocumentsService } from '../src/domain/documents.service';
import { DomainRuleError } from '../src/domain/domain.errors';
import { InMemoryObjectStorageProvider } from '../src/domain/in-memory-object-storage.provider';

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7 synthetic passport scan bytes');

type FakeDocument = {
  id: string;
  tenantId: string;
  pilgrimId: string;
  type: string;
  storageKey: string;
  storageStatus: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  verified: boolean;
  archivedAt: Date | null;
};

const validCreateInput = {
  pilgrimId: 'pilgrim-test',
  type: 'PASSPORT' as const,
  fileName: 'passport.pdf',
  fileSize: PDF_BYTES.length,
  mimeType: 'application/pdf',
};

function createHarness(configValues?: Record<string, string | number>) {
  const state: { document: FakeDocument | undefined } = { document: undefined };

  const matches = (where: Record<string, unknown>): boolean => {
    const document = state.document;
    if (!document) {
      return false;
    }
    if (where.id !== undefined && where.id !== document.id) {
      return false;
    }
    if (where.tenantId !== undefined && where.tenantId !== document.tenantId) {
      return false;
    }
    if (where.archivedAt === null && document.archivedAt !== null) {
      return false;
    }
    return true;
  };

  const tx = {
    pilgrim: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; tenantId: string } }) =>
        where.id === 'pilgrim-test' && where.tenantId === 'tenant-test'
          ? { id: 'pilgrim-test', status: 'REGISTERED' }
          : null,
      ),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    document: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.document = {
          id: 'document-generated',
          tenantId: String(data.tenantId),
          pilgrimId: String(data.pilgrimId),
          type: String(data.type),
          storageKey: String(data.storageKey),
          storageStatus: String(data.storageStatus ?? 'PENDING_UPLOAD'),
          fileName: String(data.fileName),
          fileSize: Number(data.fileSize),
          mimeType: String(data.mimeType),
          verified: false,
          archivedAt: null,
        };
        return state.document as unknown as Document;
      }),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        matches(where) ? (state.document as unknown as Document) : null,
      ),
      findFirstOrThrow: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        if (!matches(where)) {
          throw new Error('Document not found.');
        }
        return state.document as unknown as Document;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (!matches(where) || !state.document) {
          return { count: 0 };
        }
        Object.assign(state.document, data);
        return { count: 1 };
      }),
    },
  };

  const prismaService = {
    withTenant: vi.fn(async (_tenantId: string, operation: (client: typeof tx) => Promise<unknown>) =>
      operation(tx),
    ),
  } as unknown as PrismaService;

  const provider = new InMemoryObjectStorageProvider();
  const configService = configValues
    ? ({ get: (key: string) => configValues[key] } as unknown as ConfigService)
    : undefined;
  const service = new DocumentsService(prismaService, provider, configService);

  return { state, provider, service, tx };
}

async function createAndSeed(harness: ReturnType<typeof createHarness>): Promise<FakeDocument> {
  const document = await harness.service.create('tenant-test', validCreateInput);
  harness.provider.putObject({
    storageKey: document.storageKey,
    body: PDF_BYTES,
    contentType: 'application/pdf',
  });
  return harness.state.document as FakeDocument;
}

describe('document storage lifecycle (service level, in-memory provider)', () => {
  let harness: ReturnType<typeof createHarness>;

  beforeEach(() => {
    harness = createHarness();
  });

  it('creates a PENDING_UPLOAD document under a server-generated tenant key', async () => {
    const document = await harness.service.create('tenant-test', validCreateInput);
    expect(document.storageKey).toMatch(/^tenants\/tenant-test\/documents\/[0-9a-f-]{36}$/);
    expect(document.storageStatus).toBe('PENDING_UPLOAD');
    expect(document.verified).toBe(false);
  });

  it('rejects traversal file names and extension/MIME mismatches at creation', async () => {
    await expect(
      harness.service.create('tenant-test', { ...validCreateInput, fileName: '../passport.pdf' }),
    ).rejects.toBeInstanceOf(DomainRuleError);
    await expect(
      harness.service.create('tenant-test', { ...validCreateInput, fileName: '/etc/passwd.pdf' }),
    ).rejects.toBeInstanceOf(DomainRuleError);
    await expect(
      harness.service.create('tenant-test', { ...validCreateInput, fileName: 'passport.jpg' }),
    ).rejects.toBeInstanceOf(DomainRuleError);
    await expect(
      harness.service.create('tenant-test', { ...validCreateInput, fileName: 'passport.pdf', mimeType: 'image/png' }),
    ).rejects.toBeInstanceOf(DomainRuleError);
    expect(harness.tx.document.create).not.toHaveBeenCalled();
  });

  it('mints an upload URL only for the owning tenant', async () => {
    const document = await createAndSeed(harness);
    const uploadSpy = vi.spyOn(harness.provider, 'generatePresignedUploadUrl');

    const issued = await harness.service.createUploadUrl('tenant-test', document.id);
    expect(issued.url).toContain('memory-object-storage://upload/');
    expect(issued.url).toContain(document.storageKey);
    expect(issued.expiresInSeconds).toBe(900);

    uploadSpy.mockClear();
    await expect(harness.service.createUploadUrl('tenant-other', document.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(uploadSpy).not.toHaveBeenCalled();
  });

  it('moves PENDING_UPLOAD to STORED on completion without verifying', async () => {
    const document = await createAndSeed(harness);

    const completed = await harness.service.completeUpload('tenant-test', document.id);
    expect(completed.storageStatus).toBe('STORED');
    expect(completed.verified).toBe(false);

    // Idempotent: completing again returns the same STORED document.
    await expect(harness.service.completeUpload('tenant-test', document.id)).resolves.toMatchObject({
      storageStatus: 'STORED',
    });
    await expect(harness.service.createUploadUrl('tenant-test', document.id)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });
  });

  it('keeps the document retryable when no object exists yet', async () => {
    const document = await harness.service.create('tenant-test', validCreateInput);
    await expect(harness.service.completeUpload('tenant-test', document.id)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    expect(harness.state.document?.storageStatus).toBe('PENDING_UPLOAD');
  });

  it('marks FAILED_UPLOAD and deletes the object on signature mismatch', async () => {
    const document = await harness.service.create('tenant-test', validCreateInput);
    const executable = new Uint8Array(PDF_BYTES.length).fill(0x41);
    executable[0] = 0x4d; // 'M'
    executable[1] = 0x5a; // 'Z'
    harness.provider.putObject({ storageKey: document.storageKey, body: executable, contentType: 'application/pdf' });

    await expect(harness.service.completeUpload('tenant-test', document.id)).rejects.toBeInstanceOf(DomainRuleError);
    expect(harness.state.document?.storageStatus).toBe('FAILED_UPLOAD');
    await expect(harness.provider.headObject({ storageKey: document.storageKey })).resolves.toBeNull();
  });

  it('marks FAILED_UPLOAD and deletes the object on declared-size mismatch', async () => {
    const document = await harness.service.create('tenant-test', validCreateInput);
    harness.provider.putObject({
      storageKey: document.storageKey,
      body: new Uint8Array([...PDF_BYTES, 0x20]),
      contentType: 'application/pdf',
    });

    await expect(harness.service.completeUpload('tenant-test', document.id)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    expect(harness.state.document?.storageStatus).toBe('FAILED_UPLOAD');
    await expect(harness.provider.headObject({ storageKey: document.storageKey })).resolves.toBeNull();
  });

  it('refuses verification before storage and download before verification', async () => {
    const document = await createAndSeed(harness);
    await expect(harness.service.verify('tenant-test', document.id)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });

    await harness.service.completeUpload('tenant-test', document.id);
    const downloadSpy = vi.spyOn(harness.provider, 'generatePresignedDownloadUrl');
    await expect(harness.service.getDownloadUrl('tenant-test', document.id)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it('allows download only after verification, with a safe disposition and bounded TTL', async () => {
    const document = await createAndSeed(harness);
    await harness.service.completeUpload('tenant-test', document.id);
    const verified = await harness.service.verify('tenant-test', document.id);
    expect(verified.storageStatus).toBe('VERIFIED');
    expect(verified.verified).toBe(true);

    const downloadSpy = vi.spyOn(harness.provider, 'generatePresignedDownloadUrl');
    const issued = await harness.service.getDownloadUrl('tenant-test', document.id);
    expect(issued.expiresInSeconds).toBe(300);
    expect(issued.url).toContain('memory-object-storage://download/');
    expect(downloadSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        storageKey: document.storageKey,
        expiresInSeconds: 300,
        contentDisposition: 'attachment; filename="passport.pdf"',
      }),
    );
  });

  it('honours a configured download TTL within the safe maximum', async () => {
    const configured = createHarness({ R2_PRESIGNED_URL_TTL_SECONDS: 120 });
    const document = await createAndSeed(configured);
    await configured.service.completeUpload('tenant-test', document.id);
    await configured.service.verify('tenant-test', document.id);
    await expect(configured.service.getDownloadUrl('tenant-test', document.id)).resolves.toMatchObject({
      expiresInSeconds: 120,
    });
  });

  it('purges only the owning tenant object, retains the row, and is idempotent', async () => {
    const document = await createAndSeed(harness);
    await harness.service.completeUpload('tenant-test', document.id);
    await harness.service.verify('tenant-test', document.id);
    const deleteSpy = vi.spyOn(harness.provider, 'deleteObject');

    await expect(harness.service.purgeStoredObject('tenant-other', document.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(deleteSpy).not.toHaveBeenCalled();
    await expect(harness.provider.headObject({ storageKey: document.storageKey })).resolves.not.toBeNull();

    const purged = await harness.service.purgeStoredObject('tenant-test', document.id);
    expect(purged.storageStatus).toBe('OBJECT_DELETED');
    expect(purged.verified).toBe(false);
    expect(harness.state.document).toBeDefined();
    await expect(harness.provider.headObject({ storageKey: document.storageKey })).resolves.toBeNull();

    await expect(harness.service.purgeStoredObject('tenant-test', document.id)).resolves.toMatchObject({
      storageStatus: 'OBJECT_DELETED',
    });
    await expect(harness.service.getDownloadUrl('tenant-test', document.id)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });
  });
});

describe('DocumentsController tenant-context enforcement', () => {
  it('rejects a tenantId supplied in the request body (JWT tenant is authoritative)', async () => {
    const harness = createHarness();
    const controller = new DocumentsController(harness.service);

    await expect(
      controller.create('tenant-test', { ...validCreateInput, tenantId: 'tenant-other' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.create('tenant-test', { ...validCreateInput, storageKey: 'tenants/tenant-other/documents/x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(harness.tx.document.create).not.toHaveBeenCalled();
  });

  it('creates documents under the JWT tenant from a clean body', async () => {
    const harness = createHarness();
    const controller = new DocumentsController(harness.service);

    const document = await controller.create('tenant-test', validCreateInput);
    expect(document.tenantId).toBe('tenant-test');
    expect(document.storageStatus).toBe('PENDING_UPLOAD');
    // The internal storage key is never exposed in API responses.
    expect('storageKey' in document).toBe(false);
    expect('ocrData' in document).toBe(false);
  });
});
