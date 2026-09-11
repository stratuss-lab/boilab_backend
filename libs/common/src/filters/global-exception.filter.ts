import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ApiException } from '../exceptions/api.exception';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request & { requestId?: string }>();

    const status = exception instanceof HttpException
      ? exception.getStatus()
      : HttpStatus.INTERNAL_SERVER_ERROR;

    response.setHeader(
      'Cache-Control',
      'no-store',
    );

    const raw = exception instanceof HttpException ? exception.getResponse() : null;
    const explicitCode = exception instanceof ApiException ? exception.code : undefined;
    const explicitDetails = exception instanceof ApiException ? exception.details : undefined;

    let message = status === 500 ? 'An unexpected server error occurred.' : 'Request failed.';
    let details: unknown[] = explicitDetails ?? [];

    if (typeof raw === 'string') {
      message = raw;
    } else if (raw && typeof raw === 'object') {
      const body = raw as Record<string, unknown>;
      if (typeof body.message === 'string') message = body.message;
      if (Array.isArray(body.message)) {
        message = 'Request validation failed.';
        details = body.message;
      }
    }

    if (status >= 500) {
      this.logger.error({ requestId: request.requestId, method: request.method, path: request.path });
    }

    response.status(status).json({
      error: {
        code: explicitCode ?? this.codeFor(status),
        message,
        details,
        requestId: request.requestId,
      },
    });
  }

  private codeFor(status: number): string {
    const map: Record<number, string> = {
      400: 'BAD_REQUEST',
      401: 'INVALID_TOKEN',
      403: 'FORBIDDEN',
      404: 'NOT_FOUND',
      409: 'CONFLICT',
      412: 'STALE_RESOURCE_VERSION',
      413: 'PAYLOAD_TOO_LARGE',
      422: 'VALIDATION_FAILED',
      428: 'PRECONDITION_REQUIRED',
      429: 'RATE_LIMITED',
      503: 'SERVICE_UNAVAILABLE',
    };
    return map[status] ?? 'INTERNAL_ERROR';
  }
}
