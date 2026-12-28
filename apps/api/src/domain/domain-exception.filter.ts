import { Catch, HttpStatus, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { ObjectStorageError } from './document-storage';
import { DomainRuleError, type DomainErrorCode } from './domain.errors';

const DOMAIN_ERROR_STATUS: Record<DomainErrorCode, HttpStatus> = {
  NOT_FOUND: HttpStatus.NOT_FOUND,
  INVALID_INPUT: HttpStatus.BAD_REQUEST,
  INVALID_STATE_TRANSITION: HttpStatus.CONFLICT,
  CONFLICT: HttpStatus.CONFLICT,
  GROUP_FULL: HttpStatus.CONFLICT,
  LEADER_ALREADY_ASSIGNED: HttpStatus.CONFLICT,
  INVALID_ASSOCIATION: HttpStatus.CONFLICT,
  INVOICE_NOT_DUE: HttpStatus.CONFLICT,
};

/**
 * Maps domain/storage errors raised by the documents controller to safe
 * HTTP responses. Storage failures surface as a generic 502 — provider
 * errors, presigned URLs and credentials are never echoed to clients.
 * Applied to DocumentsController only, to avoid changing the behavior of
 * existing routes.
 */
@Catch(DomainRuleError, ObjectStorageError)
export class DomainExceptionFilter implements ExceptionFilter {
  catch(exception: DomainRuleError | ObjectStorageError, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    if (exception instanceof ObjectStorageError) {
      response.status(HttpStatus.BAD_GATEWAY).json({
        statusCode: HttpStatus.BAD_GATEWAY,
        code: exception.code,
        message: 'Object storage operation failed.',
      });
      return;
    }
    const status = DOMAIN_ERROR_STATUS[exception.code] ?? HttpStatus.BAD_REQUEST;
    response.status(status).json({
      statusCode: status,
      code: exception.code,
      message: exception.message,
    });
  }
}
