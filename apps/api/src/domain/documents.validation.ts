import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

/**
 * HTTP boundary validation for document creation. Schemas are strict: any
 * unexpected field — including a caller-supplied `tenantId`, `storageKey`,
 * `verified` or lifecycle state — rejects the request. The tenant always
 * comes from the authenticated JWT context, never from the request body,
 * query, or headers.
 */
export const createDocumentSchema = z
  .object({
    pilgrimId: z.string().trim().min(1).max(128),
    type: z.enum(['PASSPORT', 'VISA', 'PHOTO', 'VACCINATION', 'INSURANCE', 'OTHER']),
    fileName: z.string().trim().min(1).max(255),
    fileSize: z.number().int().min(1).max(1024 * 1024 * 1024),
    mimeType: z.string().trim().min(1).max(128),
  })
  .strict();

export type CreateDocumentBody = z.infer<typeof createDocumentSchema>;

export function parseDocumentsBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new BadRequestException('Invalid request body');
  }
  return result.data;
}
