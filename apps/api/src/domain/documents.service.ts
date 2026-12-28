import { Injectable } from '@nestjs/common';
import type { Document, DocumentType, PilgrimStatus, Prisma } from '@rihal/database';
import { PrismaService } from '../database/prisma.service';
import {
  assertDocumentFileSize,
  buildStorageKey,
  isTenantDocumentStorageKey,
  normalizeAllowedDocumentMimeType,
} from './document-storage';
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

@Injectable()
export class DocumentsService {
  constructor(private readonly prismaService: PrismaService) {}

  async create(tenantId: string, input: CreateDocumentInput): Promise<Document> {
    // Phase 0 lock (docs/architecture/document-storage.md): keys are private
    // object paths, never URLs, and must not traverse outside the tenant
    // prefix. MIME type and size are validated against the allowlist and
    // ceiling; the detected-signature check runs at upload completion in
    // Phase 1 (no object exists at metadata-creation time).
    //
    // A caller-supplied storage key is never trusted or persisted. If one is
    // supplied, it must already be exactly tenants/{tenantId}/documents/...
    // for this authenticated tenant (missing/other-tenant prefixes, arbitrary
    // paths and traversal are rejected); the stored key is then always
    // generated server-side via buildStorageKey(tenantId).
    const suppliedStorageKey = input.storageKey?.trim();
    assertDocumentFileSize(input.fileSize);
    const mimeType = normalizeAllowedDocumentMimeType(input.mimeType);
    if (
      !tenantId ||
      !input.pilgrimId ||
      (suppliedStorageKey !== undefined && !isTenantDocumentStorageKey(suppliedStorageKey, tenantId)) ||
      !input.fileName.trim()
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
          fileName: input.fileName.trim(),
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

  async verify(tenantId: string, documentId: string): Promise<Document> {
    return this.prismaService.withTenant(tenantId, async (tx) => {
      const result = await tx.document.updateMany({
        where: { id: documentId, tenantId, archivedAt: null },
        data: { verified: true },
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
}
