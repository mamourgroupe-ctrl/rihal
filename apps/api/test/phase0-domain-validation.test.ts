import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sharedPrisma } = vi.hoisted(() => ({
  sharedPrisma: { $disconnect: vi.fn(), $transaction: vi.fn() },
}));

vi.mock('@rihal/database', () => ({ prisma: sharedPrisma }));

import { DocumentsService } from '../src/domain/documents.service';
import { DomainRuleError } from '../src/domain/domain.errors';
import { InvoicesService } from '../src/domain/invoices.service';
import { MAX_DOCUMENT_FILE_SIZE_BYTES } from '../src/domain/document-storage';
import type { PrismaService } from '../src/database/prisma.service';

const SENTINEL = new Error('validation passed; database stub reached');

function stubPrismaService(): PrismaService {
  return {
    withTenant: vi.fn().mockRejectedValue(SENTINEL),
  } as unknown as PrismaService;
}

/** Runs the withTenant callback against a tx stub and captures what create() persists. */
function capturingPrismaService() {
  const captured: { storageKey: string | undefined; tenantId: string | undefined } = {
    storageKey: undefined,
    tenantId: undefined,
  };
  const tx = {
    pilgrim: {
      findFirst: vi.fn().mockResolvedValue({ id: 'pilgrim-test', status: 'DOCUMENTS_UPLOADED' }),
    },
    document: {
      create: vi.fn().mockImplementation(async ({ data }: { data: { storageKey: string; tenantId: string } }) => {
        captured.storageKey = data.storageKey;
        captured.tenantId = data.tenantId;
        return { id: 'document-generated', ...data };
      }),
    },
  };
  const prismaService = {
    withTenant: vi
      .fn()
      .mockImplementation(async (_tenantId: string, callback: (client: typeof tx) => Promise<unknown>) =>
        callback(tx),
      ),
  } as unknown as PrismaService;
  return { prismaService, captured };
}

describe('Phase 0 invoice currency validation (before any database access)', () => {
  let prismaService: PrismaService;
  let invoices: InvoicesService;

  beforeEach(() => {
    prismaService = stubPrismaService();
    invoices = new InvoicesService(prismaService);
  });

  it('rejects unsupported currencies without touching the database', async () => {
    await expect(
      invoices.create('tenant-test', {
        invoiceNumber: 'INV-1',
        customerName: 'Synthetic customer',
        currency: 'USD',
        items: [{ description: 'Service', quantity: 1, unitPrice: '10.00' }],
      }),
    ).rejects.toBeInstanceOf(DomainRuleError);
    expect(prismaService.withTenant).not.toHaveBeenCalled();
  });

  it('accepts DZD/SAR/EUR through validation to the database layer', async () => {
    for (const currency of ['DZD', 'SAR', 'EUR', undefined]) {
      await expect(
        invoices.create('tenant-test', {
          invoiceNumber: 'INV-1',
          customerName: 'Synthetic customer',
          currency,
          items: [{ description: 'Service', quantity: 1, unitPrice: '10.00' }],
        }),
      ).rejects.toBe(SENTINEL);
    }
    expect(prismaService.withTenant).toHaveBeenCalledTimes(4);
  });
});

describe('Phase 0 document metadata validation (before any database access)', () => {
  let prismaService: PrismaService;
  let documents: DocumentsService;

  const validInput = {
    pilgrimId: 'pilgrim-test',
    type: 'PASSPORT' as const,
    storageKey: 'tenants/tenant-test/documents/doc-1',
    fileName: 'passport.jpg',
    fileSize: 1024,
    mimeType: 'image/jpeg',
  };

  beforeEach(() => {
    prismaService = stubPrismaService();
    documents = new DocumentsService(prismaService);
  });

  it('rejects public URLs and traversal storage keys', async () => {
    for (const storageKey of ['https://files.example.invalid/passport.jpg', '../other-tenant/passport.jpg']) {
      await expect(documents.create('tenant-test', { ...validInput, storageKey })).rejects.toBeInstanceOf(DomainRuleError);
    }
    expect(prismaService.withTenant).not.toHaveBeenCalled();
  });

  it('rejects non-allowlisted MIME types and oversized files', async () => {
    await expect(
      documents.create('tenant-test', { ...validInput, mimeType: 'application/x-msdownload' }),
    ).rejects.toBeInstanceOf(DomainRuleError);
    await expect(
      documents.create('tenant-test', { ...validInput, fileSize: MAX_DOCUMENT_FILE_SIZE_BYTES + 1 }),
    ).rejects.toBeInstanceOf(DomainRuleError);
    expect(prismaService.withTenant).not.toHaveBeenCalled();
  });

  it('passes valid metadata through to the tenant-scoped database layer', async () => {
    await expect(documents.create('tenant-test', validInput)).rejects.toBe(SENTINEL);
    expect(prismaService.withTenant).toHaveBeenCalledOnce();
  });

  it('rejects storage keys outside the current tenant namespace before any database access', async () => {
    for (const storageKey of [
      // Another tenant's prefix (including a prefix-trick tenant id).
      'tenants/other-tenant/documents/doc-1',
      'tenants/tenant-test-evil/documents/doc-1',
      // Missing tenant prefix.
      'documents/doc-1',
      'doc-1',
      // Arbitrary paths outside the tenant documents layout.
      'avatars/me',
      'private-test/domain/passport-object',
      // Path traversal attempts.
      '../other-tenant/passport.jpg',
      'tenants/tenant-test/documents/../../secret',
      'tenants/../secret',
      // Empty and malformed keys.
      '',
      '   ',
      'tenants/tenant-test/documents/',
      'tenants/tenant-test/documents/doc-1/extra',
    ]) {
      await expect(
        documents.create('tenant-test', { ...validInput, storageKey }),
        storageKey,
      ).rejects.toBeInstanceOf(DomainRuleError);
    }
    expect(prismaService.withTenant).not.toHaveBeenCalled();
  });

  it('generates the storage key server-side and never persists the caller-supplied key', async () => {
    const { prismaService: capturingService, captured } = capturingPrismaService();
    const capturingDocuments = new DocumentsService(capturingService);

    await capturingDocuments.create('tenant-test', validInput);

    expect(captured.tenantId).toBe('tenant-test');
    // Server-generated: tenants/{tenantId}/documents/{uuid}, never the caller's value.
    expect(captured.storageKey).toMatch(
      /^tenants\/tenant-test\/documents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(captured.storageKey).not.toBe(validInput.storageKey);
  });

  it('generates a tenant-prefixed storage key when the caller supplies none', async () => {
    const { prismaService: capturingService, captured } = capturingPrismaService();
    const capturingDocuments = new DocumentsService(capturingService);

    await capturingDocuments.create('tenant-test', {
      pilgrimId: validInput.pilgrimId,
      type: validInput.type,
      fileName: validInput.fileName,
      fileSize: validInput.fileSize,
      mimeType: validInput.mimeType,
    });

    expect(captured.storageKey).toMatch(/^tenants\/tenant-test\/documents\//);
  });
});
