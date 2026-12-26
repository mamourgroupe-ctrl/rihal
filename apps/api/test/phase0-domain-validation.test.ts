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
});
