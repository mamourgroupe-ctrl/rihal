import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseFilters,
} from '@nestjs/common';
import type { Document } from '@rihal/database';
import { CurrentTenantId, Permissions } from '../auth/auth.decorators';
import { DomainExceptionFilter } from './domain-exception.filter';
import { DocumentsService, type DocumentPresignedUrl } from './documents.service';
import { createDocumentSchema, parseDocumentsBody } from './documents.validation';

/**
 * HTTP entry points for private document storage (ADR-0007).
 *
 * Every route is authenticated by the global JwtAuthGuard and authorized by
 * PermissionsGuard metadata; the tenant ID is taken exclusively from the
 * JWT-authenticated context (@CurrentTenantId) — never from the body, query
 * string, or headers. Presigned URLs are minted only by DocumentsService
 * after tenant-scoped authorization, are short-lived, and are marked
 * no-store. The storage SDK/provider is never exposed here.
 */
/**
 * Client-safe document representation. The internal storage key and OCR
 * payload are deliberately omitted: clients interact with documents only
 * through backend-minted presigned URLs, never by addressing keys.
 */
export interface DocumentResponse {
  id: string;
  tenantId: string;
  pilgrimId: string;
  type: Document['type'];
  storageStatus: Document['storageStatus'];
  fileName: string;
  fileSize: number;
  mimeType: string;
  verified: boolean;
  createdAt: Date;
  archivedAt: Date | null;
}

function toDocumentResponse(document: Document): DocumentResponse {
  return {
    id: document.id,
    tenantId: document.tenantId,
    pilgrimId: document.pilgrimId,
    type: document.type,
    storageStatus: document.storageStatus,
    fileName: document.fileName,
    fileSize: document.fileSize,
    mimeType: document.mimeType,
    verified: document.verified,
    createdAt: document.createdAt,
    archivedAt: document.archivedAt,
  };
}

@Controller('documents')
@UseFilters(DomainExceptionFilter)
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Post()
  @Permissions('documents.write')
  async create(
    @CurrentTenantId() tenantId: string,
    @Body() body: unknown,
  ): Promise<DocumentResponse> {
    const input = parseDocumentsBody(createDocumentSchema, body);
    return toDocumentResponse(await this.documents.create(tenantId, input));
  }

  @Post(':documentId/upload-url')
  @Permissions('documents.write')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async createUploadUrl(
    @CurrentTenantId() tenantId: string,
    @Param('documentId') documentId: string,
  ): Promise<{ documentId: string; uploadUrl: string; expiresInSeconds: number }> {
    const { url, ...rest }: DocumentPresignedUrl = await this.documents.createUploadUrl(tenantId, documentId);
    return { ...rest, uploadUrl: url };
  }

  @Post(':documentId/complete-upload')
  @Permissions('documents.write')
  @HttpCode(HttpStatus.OK)
  async completeUpload(
    @CurrentTenantId() tenantId: string,
    @Param('documentId') documentId: string,
  ): Promise<DocumentResponse> {
    return toDocumentResponse(await this.documents.completeUpload(tenantId, documentId));
  }

  /**
   * Verification makes a document downloadable, so it requires the same
   * sensitive permission as downloading itself (documents.download), not
   * merely documents.write: an uploader cannot self-verify.
   */
  @Post(':documentId/verify')
  @Permissions('documents.download')
  @HttpCode(HttpStatus.OK)
  async verify(
    @CurrentTenantId() tenantId: string,
    @Param('documentId') documentId: string,
  ): Promise<DocumentResponse> {
    return toDocumentResponse(await this.documents.verify(tenantId, documentId));
  }

  @Get(':documentId/download-url')
  @Permissions('documents.download')
  @Header('Cache-Control', 'no-store')
  async getDownloadUrl(
    @CurrentTenantId() tenantId: string,
    @Param('documentId') documentId: string,
  ): Promise<{ documentId: string; downloadUrl: string; expiresInSeconds: number }> {
    const { url, ...rest }: DocumentPresignedUrl = await this.documents.getDownloadUrl(tenantId, documentId);
    return { ...rest, downloadUrl: url };
  }

  /**
   * Deletes only the underlying object (row retained as the business
   * record). Distinct from archive; see DocumentsService.purgeStoredObject.
   */
  @Delete(':documentId/object')
  @Permissions('documents.write')
  @HttpCode(HttpStatus.OK)
  async purgeStoredObject(
    @CurrentTenantId() tenantId: string,
    @Param('documentId') documentId: string,
  ): Promise<DocumentResponse> {
    return toDocumentResponse(await this.documents.purgeStoredObject(tenantId, documentId));
  }

  @Post(':documentId/archive')
  @Permissions('documents.write')
  @HttpCode(HttpStatus.NO_CONTENT)
  async archive(
    @CurrentTenantId() tenantId: string,
    @Param('documentId') documentId: string,
  ): Promise<void> {
    await this.documents.archive(tenantId, documentId);
  }
}
