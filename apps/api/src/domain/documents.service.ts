import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Document, DocumentStorageStatus, DocumentType, PilgrimStatus, Prisma } from '@rihal/database';
import { PrismaService } from '../database/prisma.service';
import {
  assertDetectedMimeMatchesDeclared,
  assertDocumentFileSize,
  assertFileNameMatchesMimeType,
  assertSafeDocumentFileName,
  buildDownloadContentDisposition,
  buildStorageKey,
  DEFAULT_DOWNLOAD_URL_TTL_SECONDS,
  DEFAULT_UPLOAD_URL_TTL_SECONDS,
  DOCUMENT_STORAGE_PROVIDER,
  isTenantDocumentStorageKey,
  MAX_DOWNLOAD_URL_TTL_SECONDS,
  MAX_UPLOAD_URL_TTL_SECONDS,
  normalizeAllowedDocumentMimeType,
  ObjectStorageError,
  type ObjectStorageProvider,
} from './document-storage';
import { resolveMaxDocumentFileSizeBytes } from './object-storage.config';
import { DomainRuleError } from './domain.errors';

export interface CreateDocumentInput {
  pilgrimId: string;
  type: DocumentType;
  /**
   * Untrusted and optional. Kept for existing callers/tests, but NEVER trusted
   * or persisted: the stored key is always generated server-side from the
   * authenticated tenant (see create()). When a caller does supply a value
   * it must already be exactly `tenants/{tenantId}/documents/{segment}` for
   * the call's tenant, otherwise creation is rejected before any DB access.
   */
  storageKey?: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  ocrData?: Prisma.InputJsonValue;
}

export interface DocumentPresignedUrl {
  documentId: string;
  url: string;
  expiresInSeconds: number;
}

const SIGNATURE_PREFIX_BYTES = 512;

@Injectable()
export class DocumentsService {
  constructor(
    private readonly prismaService: PrismaService,
    @Optional()
    @Inject(DOCUMENT_STORAGE_PROVIDER)
    private readonly storageProvider?: ObjectStorageProvider,
    @Optional()
    private readonly configService?: ConfigService,
  ) {}

  async create(tenantId: string, input: CreateDocumentInput): Promise<Document> {
    // Phase 0 lock (docs/architecture/document-storage.md): keys are private
    // object paths, never URLs, and must not traverse outside the tenant
    // prefix. MIME type and size are validated against the allowlist and
    // ceiling; the detected-signature check runs at upload completion (no
    // object exists at metadata-creation time).
    //
    // A caller-supplied storage key is never trusted or persisted. If one is
    // supplied, it must already be exactly tenants/{tenantId}/documents/...
    // for this authenticated tenant (missing/other-tenant prefixes, arbitrary
    // paths and traversal are rejected); the stored key is then always
    // generated server-side via buildStorageKey(tenantId).
    const suppliedStorageKey = input.storageKey?.trim();
    assertDocumentFileSize(input.fileSize, this.maxFileSizeBytes());
    const mimeType = normalizeAllowedDocumentMimeType(input.mimeType);
    const fileName = assertSafeDocumentFileName(input.fileName);
    assertFileNameMatchesMimeType(fileName, mimeType);
    if (
      !tenantId ||
      !input.pilgrimId ||
      (suppliedStorageKey !== undefined && !isTenantDocumentStorageKey(suppliedStorageKey, tenantId))
    ) {
      throw new DomainRuleError('INVALID_INPUT', 'A private storage key and valid document metadata are required.');
    }
    const storageKey = buildStorageKey(tenantId);

    return this.prismaService.withTenant(tenantId, async (tx) => {
      const pilgrim = await tx.pilgrim.findFirst({
        where: { id: input.pilgrimId, tenantId, archivedAt: null },
        select: { id: true, status: true },
      });
      if (!pilgrim) {
        throw new DomainRuleError('NOT_FOUND', 'Pilgrim not found.');
      }

      const document = await tx.document.create({
        data: {
          tenantId,
          pilgrimId: input.pilgrimId,
          type: input.type,
          storageKey,
          storageStatus: 'PENDING_UPLOAD' as DocumentStorageStatus,
          fileName,
          fileSize: input.fileSize,
          mimeType,
          ...(input.ocrData === undefined ? {} : { ocrData: input.ocrData }),
        },
      });

      if (pilgrim.status === ('REGISTERED' as PilgrimStatus)) {
        await tx.pilgrim.updateMany({
          where: {
            id: pilgrim.id,
            tenantId,
            status: 'REGISTERED' as PilgrimStatus,
            archivedAt: null,
          },
          data: { status: 'DOCUMENTS_UPLOADED' as PilgrimStatus },
        });
      }
      return document;
    });
  }

  /**
   * Mints a short-lived presigned PUT URL for a document in PENDING_UPLOAD
   * (or a retry from FAILED_UPLOAD). Authorization is the tenant-scoped row
   * lookup below plus the route's documents.write permission; the client
   * never chooses the key or the expiry. The URL is returned to the caller
   * only and is never stored.
   */
  async createUploadUrl(tenantId: string, documentId: string): Promise<DocumentPresignedUrl> {
    const provider = this.requireStorageProvider();
    const document = await this.findTenantDocument(tenantId, documentId);
    if (document.storageStatus === 'STORED' || document.storageStatus === 'VERIFIED') {
      throw new DomainRuleError('INVALID_STATE_TRANSITION', 'Upload has already been completed for this document.');
    }
    if (document.storageStatus === 'OBJECT_DELETED') {
      throw new DomainRuleError('INVALID_STATE_TRANSITION', 'The stored object for this document was deleted.');
    }
    const expiresInSeconds = this.uploadUrlTtlSeconds();
    const url = await provider.generatePresignedUploadUrl({
      storageKey: document.storageKey,
      contentType: normalizeAllowedDocumentMimeType(document.mimeType),
      expiresInSeconds,
    });
    return { documentId: document.id, url, expiresInSeconds };
  }

  /**
   * Upload-completion gate. The object the client PUT to the presigned URL
   * must exist at the server-generated key, match the declared size and
   * content type, and its detected signature must match the declared MIME
   * type. Success moves the document to STORED (still not downloadable and
   * not "verified"). Verification failure removes the object best-effort,
   * records FAILED_UPLOAD, and rejects — a falsely completed record is
   * never left behind. A missing object leaves the document retryable in
   * PENDING_UPLOAD.
   */
  async completeUpload(tenantId: string, documentId: string): Promise<Document> {
    const provider = this.requireStorageProvider();
    const document = await this.findTenantDocument(tenantId, documentId);
    if (document.storageStatus === 'STORED' || document.storageStatus === 'VERIFIED') {
      return document;
    }
    if (document.storageStatus === 'OBJECT_DELETED') {
      throw new DomainRuleError('INVALID_STATE_TRANSITION', 'The stored object for this document was deleted.');
    }

    const head = await provider.headObject({ storageKey: document.storageKey });
    if (!head) {
      throw new DomainRuleError('INVALID_INPUT', 'Uploaded object was not found. Complete the upload before confirming it.');
    }

    try {
      if (head.sizeBytes !== document.fileSize) {
        throw new DomainRuleError('INVALID_INPUT', 'Uploaded object size does not match the declared document size.');
      }
      assertDocumentFileSize(head.sizeBytes, this.maxFileSizeBytes());
      if (head.contentType !== null && head.contentType !== document.mimeType) {
        throw new DomainRuleError('INVALID_INPUT', 'Uploaded object content type does not match the declared document type.');
      }
      const prefix = await provider.readObjectPrefix({
        storageKey: document.storageKey,
        maxBytes: SIGNATURE_PREFIX_BYTES,
      });
      if (!prefix || prefix.length === 0) {
        throw new DomainRuleError('INVALID_INPUT', 'Uploaded object is empty.');
      }
      assertDetectedMimeMatchesDeclared(document.mimeType, prefix);
    } catch (error) {
      if (error instanceof DomainRuleError) {
        await this.discardObjectAndMarkFailed(tenantId, document, provider);
      }
      throw error;
    }

    return this.prismaService.withTenant(tenantId, async (tx) => {
      const result = await tx.document.updateMany({
        where: { id: document.id, tenantId, archivedAt: null },
        data: { storageStatus: 'STORED' as DocumentStorageStatus },
      });
      if (result.count !== 1) {
        throw new DomainRuleError('NOT_FOUND', 'Document not found.');
      }
      return tx.document.findFirstOrThrow({
        where: { id: document.id, tenantId, archivedAt: null },
      });
    });
  }

  /**
   * Mints a short-lived presigned download URL. Only VERIFIED documents
   * (storageStatus VERIFIED with verified === true, object present) can be
   * downloaded through this path; unverified documents are rejected without
   * revealing anything about stored bytes. The URL is never persisted.
   */
  async getDownloadUrl(tenantId: string, documentId: string): Promise<DocumentPresignedUrl> {
    const provider = this.requireStorageProvider();
    const document = await this.findTenantDocument(tenantId, documentId);
    if (document.storageStatus !== 'VERIFIED' || !document.verified) {
      throw new DomainRuleError('INVALID_STATE_TRANSITION', 'Only verified documents can be downloaded.');
    }
    const head = await provider.headObject({ storageKey: document.storageKey });
    if (!head) {
      throw new DomainRuleError('INVALID_STATE_TRANSITION', 'Verified document object is missing.');
    }
    const expiresInSeconds = this.downloadUrlTtlSeconds();
    const url = await provider.generatePresignedDownloadUrl({
      storageKey: document.storageKey,
      expiresInSeconds,
      contentDisposition: buildDownloadContentDisposition(document.fileName),
    });
    return { documentId: document.id, url, expiresInSeconds };
  }

  /**
   * Explicitly deletes the underlying stored object (idempotent for an
   * already-missing object) while retaining the Document row as the
   * business record. This does not archive the row and is distinct from
   * archive(): retention/legal deletion of rows remains a separate,
   * approved process. Afterwards the document can never be downloaded.
   */
  async purgeStoredObject(tenantId: string, documentId: string): Promise<Document> {
    const provider = this.requireStorageProvider();
    const document = await this.prismaService.withTenant(tenantId, async (tx) => {
      const found = await tx.document.findFirst({
        where: { id: documentId, tenantId },
      });
      if (!found) {
        throw new DomainRuleError('NOT_FOUND', 'Document not found.');
      }
      return found;
    });
    if (document.storageStatus !== 'OBJECT_DELETED') {
      await provider.deleteObject({ storageKey: document.storageKey });
    }
    return this.prismaService.withTenant(tenantId, async (tx) => {
      const result = await tx.document.updateMany({
        where: { id: document.id, tenantId },
        data: {
          storageStatus: 'OBJECT_DELETED' as DocumentStorageStatus,
          verified: false,
        },
      });
      if (result.count !== 1) {
        throw new DomainRuleError('NOT_FOUND', 'Document not found.');
      }
      return tx.document.findFirstOrThrow({
        where: { id: document.id, tenantId },
      });
    });
  }

  async verify(tenantId: string, documentId: string): Promise<Document> {
    return this.prismaService.withTenant(tenantId, async (tx) => {
      const document = await tx.document.findFirst({
        where: { id: documentId, tenantId, archivedAt: null },
      });
      if (!document) {
        throw new DomainRuleError('NOT_FOUND', 'Document not found.');
      }
      if (document.storageStatus === 'VERIFIED' && document.verified) {
        return document;
      }
      if (document.storageStatus !== 'STORED') {
        throw new DomainRuleError(
          'INVALID_STATE_TRANSITION',
          'Only a stored document whose upload completed can be verified.',
        );
      }
      const result = await tx.document.updateMany({
        where: { id: documentId, tenantId, archivedAt: null },
        data: { verified: true, storageStatus: 'VERIFIED' as DocumentStorageStatus },
      });
      if (result.count !== 1) {
        throw new DomainRuleError('NOT_FOUND', 'Document not found.');
      }
      return tx.document.findFirstOrThrow({
        where: { id: documentId, tenantId, archivedAt: null },
      });
    });
  }

  async archive(tenantId: string, documentId: string): Promise<void> {
    await this.prismaService.withTenant(tenantId, async (tx) => {
      const result = await tx.document.updateMany({
        where: { id: documentId, tenantId, archivedAt: null },
        data: { archivedAt: new Date() },
      });
      if (result.count !== 1) {
        throw new DomainRuleError('NOT_FOUND', 'Document not found.');
      }
    });
  }

  private requireStorageProvider(): ObjectStorageProvider {
    if (!this.storageProvider) {
      throw new ObjectStorageError('Document storage is not configured.');
    }
    return this.storageProvider;
  }

  private async findTenantDocument(tenantId: string, documentId: string): Promise<Document> {
    return this.prismaService.withTenant(tenantId, async (tx) => {
      const document = await tx.document.findFirst({
        where: { id: documentId, tenantId, archivedAt: null },
      });
      if (!document) {
        // Identical response for missing and cross-tenant documents: never
        // disclose whether another tenant's document exists.
        throw new DomainRuleError('NOT_FOUND', 'Document not found.');
      }
      return document;
    });
  }

  private async discardObjectAndMarkFailed(
    tenantId: string,
    document: Document,
    provider: ObjectStorageProvider,
  ): Promise<void> {
    try {
      await provider.deleteObject({ storageKey: document.storageKey });
    } catch {
      // Best effort: a failed cleanup must not mask the verification error
      // already being returned to the caller. The FAILED_UPLOAD state keeps
      // the document undownloadable regardless.
    }
    try {
      await this.prismaService.withTenant(tenantId, async (tx) => {
        await tx.document.updateMany({
          where: { id: document.id, tenantId, archivedAt: null },
          data: { storageStatus: 'FAILED_UPLOAD' as DocumentStorageStatus },
        });
      });
    } catch {
      // Best effort status recording; see above.
    }
  }

  private maxFileSizeBytes(): number {
    return resolveMaxDocumentFileSizeBytes((key) => this.configService?.get<string | number>(key));
  }

  private downloadUrlTtlSeconds(): number {
    const configured = Number(this.configService?.get<string | number>('R2_PRESIGNED_URL_TTL_SECONDS'));
    if (!Number.isSafeInteger(configured) || configured < 1) {
      return DEFAULT_DOWNLOAD_URL_TTL_SECONDS;
    }
    return Math.min(configured, MAX_DOWNLOAD_URL_TTL_SECONDS);
  }

  private uploadUrlTtlSeconds(): number {
    const configured = Number(this.configService?.get<string | number>('R2_UPLOAD_URL_TTL_SECONDS'));
    if (!Number.isSafeInteger(configured) || configured < 1) {
      return DEFAULT_UPLOAD_URL_TTL_SECONDS;
    }
    return Math.min(configured, MAX_UPLOAD_URL_TTL_SECONDS);
  }
}
