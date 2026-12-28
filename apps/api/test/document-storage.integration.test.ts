import { randomUUID } from 'node:crypto';
import type { DocumentType, Prisma, PrismaClient } from '@rihal/database';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DocumentsService } from '../src/domain/documents.service';
import type { InMemoryObjectStorageProvider } from '../src/domain/in-memory-object-storage.provider';
import type { PrismaService } from '../src/database/prisma.service';

const integrationDatabaseUrl = process.env.TEST_DATABASE_URL ??
  (process.env.CI === 'true' ? process.env.DATABASE_URL : undefined);
const integrationAdminDatabaseUrl = process.env.TEST_ADMIN_DATABASE_URL ??
  (process.env.CI === 'true' ? process.env.ADMIN_DATABASE_URL : undefined);
const canRunIntegrationTests = Boolean(integrationDatabaseUrl && integrationAdminDatabaseUrl);

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7 synthetic passport scan bytes');

let prisma: PrismaClient | undefined;
let adminPrisma: PrismaClient | undefined;
let documentsService: DocumentsService;
let storageProvider: InMemoryObjectStorageProvider;
const testTenantIds: string[] = [];

function db(): PrismaClient {
  if (!prisma) {
    throw new Error('The PostgreSQL integration client is not initialized.');
  }
  return prisma;
}

function adminDb(): PrismaClient {
  if (!adminPrisma) {
    throw new Error('The PostgreSQL fixture client is not initialized.');
  }
  return adminPrisma;
}

async function withTenant<T>(
  tenantId: string,
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db().$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
    return operation(transaction);
  });
}

async function createTenant(label: string): Promise<{ id: string }> {
  const slug = `r2-${label}-${randomUUID()}`;
  const tenant = await adminDb().tenant.create({
    data: { name: `Test tenant ${label}`, slug },
    select: { id: true },
  });
  testTenantIds.push(tenant.id);
  return tenant;
}

async function createPilgrim(tenantId: string, label: string): Promise<{ id: string }> {
  return withTenant(tenantId, (tx) => tx.pilgrim.create({
    data: {
      tenantId,
      fullNameAr: `اسم تجريبي ${label}`,
      fullNameEn: `Synthetic R2 Test Pilgrim ${label}`,
      passportNumber: `TEST-R2-${label}-${randomUUID()}`,
      passportExpiry: new Date('2035-01-01T00:00:00.000Z'),
      nationality: 'DZ',
    },
    select: { id: true },
  }));
}

async function archiveTestRows(): Promise<void> {
  for (const tenantId of testTenantIds.splice(0)) {
    const archivedAt = new Date();
    await adminDb().$transaction(async (tx) => {
      await tx.document.updateMany({ where: { tenantId, archivedAt: null }, data: { archivedAt } });
      await tx.pilgrim.updateMany({ where: { tenantId, archivedAt: null }, data: { archivedAt } });
      await tx.tenant.updateMany({ where: { id: tenantId, archivedAt: null }, data: { archivedAt } });
    });
  }
}

describe.skipIf(!canRunIntegrationTests)('Cloudflare R2 document storage lifecycle (PostgreSQL + provider)', () => {
  beforeAll(async () => {
    const [database, documents, storage] = await Promise.all([
      import('@rihal/database'),
      import('../src/domain/documents.service'),
      import('../src/domain/in-memory-object-storage.provider'),
    ]);
    prisma = new database.PrismaClient({
      datasources: { db: { url: integrationDatabaseUrl! } },
      log: ['error'],
    });
    adminPrisma = new database.PrismaClient({
      datasources: { db: { url: integrationAdminDatabaseUrl! } },
      log: ['error'],
    });
    await Promise.all([prisma.$connect(), adminPrisma.$connect()]);
    const prismaService = { client: prisma, withTenant } as unknown as PrismaService;
    storageProvider = new storage.InMemoryObjectStorageProvider();
    documentsService = new documents.DocumentsService(prismaService, storageProvider);
  });

  afterEach(async () => {
    await archiveTestRows();
  });

  afterAll(async () => {
    await Promise.all([prisma?.$disconnect(), adminPrisma?.$disconnect()]);
  });

  it('enforces pending → stored → verified and tenant isolation end to end', async () => {
    const tenantA = await createTenant('owner-a');
    const tenantB = await createTenant('owner-b');
    const pilgrimA = await createPilgrim(tenantA.id, 'storage-a');

    const document = await documentsService.create(tenantA.id, {
      pilgrimId: pilgrimA.id,
      type: 'PASSPORT' as DocumentType,
      fileName: 'passport.pdf',
      fileSize: PDF_BYTES.length,
      mimeType: 'application/pdf',
    });
    expect(document.storageStatus).toBe('PENDING_UPLOAD');
    expect(document.storageKey).toMatch(new RegExp(`^tenants/${tenantA.id}/documents/`));

    // Unverified documents cannot be downloaded at any earlier stage.
    await expect(documentsService.getDownloadUrl(tenantA.id, document.id)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });

    const upload = await documentsService.createUploadUrl(tenantA.id, document.id);
    expect(upload.url).toContain(document.storageKey);
    expect(upload.expiresInSeconds).toBe(900);

    // Simulate the client PUT to the presigned URL, then run the completion gate.
    storageProvider.putObject({
      storageKey: document.storageKey,
      body: PDF_BYTES,
      contentType: 'application/pdf',
    });
    const stored = await documentsService.completeUpload(tenantA.id, document.id);
    expect(stored.storageStatus).toBe('STORED');
    expect(stored.verified).toBe(false);
    await expect(documentsService.getDownloadUrl(tenantA.id, document.id)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });

    const verified = await documentsService.verify(tenantA.id, document.id);
    expect(verified.storageStatus).toBe('VERIFIED');
    expect(verified.verified).toBe(true);

    const download = await documentsService.getDownloadUrl(tenantA.id, document.id);
    expect(download.url).toContain('memory-object-storage://download/');
    expect(download.expiresInSeconds).toBe(300);

    // Tenant B gets the same NOT_FOUND for every operation and cannot affect the object.
    await expect(documentsService.createUploadUrl(tenantB.id, document.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(documentsService.completeUpload(tenantB.id, document.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(documentsService.getDownloadUrl(tenantB.id, document.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(documentsService.purgeStoredObject(tenantB.id, document.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(storageProvider.headObject({ storageKey: document.storageKey })).resolves.not.toBeNull();

    // Explicit object purge retains the row and blocks any future download.
    const purged = await documentsService.purgeStoredObject(tenantA.id, document.id);
    expect(purged.storageStatus).toBe('OBJECT_DELETED');
    expect(purged.verified).toBe(false);
    await expect(storageProvider.headObject({ storageKey: document.storageKey })).resolves.toBeNull();
    await expect(documentsService.getDownloadUrl(tenantA.id, document.id)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });
  });

  it('records FAILED_UPLOAD and removes the object when the signature does not match', async () => {
    const tenant = await createTenant('failed-upload');
    const pilgrim = await createPilgrim(tenant.id, 'storage-failure');

    const document = await documentsService.create(tenant.id, {
      pilgrimId: pilgrim.id,
      type: 'PASSPORT' as DocumentType,
      fileName: 'passport.pdf',
      fileSize: PDF_BYTES.length,
      mimeType: 'application/pdf',
    });
    const executable = new Uint8Array(PDF_BYTES.length).fill(0x41);
    executable[0] = 0x4d;
    executable[1] = 0x5a;
    storageProvider.putObject({
      storageKey: document.storageKey,
      body: executable,
      contentType: 'application/pdf',
    });

    await expect(documentsService.completeUpload(tenant.id, document.id)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });

    const persisted = await withTenant(tenant.id, (tx) => tx.document.findFirstOrThrow({ where: { id: document.id } }));
    expect(persisted.storageStatus).toBe('FAILED_UPLOAD');
    expect(persisted.verified).toBe(false);
    await expect(storageProvider.headObject({ storageKey: document.storageKey })).resolves.toBeNull();
    await expect(documentsService.verify(tenant.id, document.id)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });
  });
});
