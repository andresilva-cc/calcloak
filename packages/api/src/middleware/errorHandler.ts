import type { Context, ErrorHandler } from 'hono';
import * as Sentry from '@sentry/node';
import { HTTPException } from 'hono/http-exception';

import { logger } from '../lib/logger.js';

export const ErrorCode = {
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  ACCOUNT_OWNED_BY_OTHER_USER: 'ACCOUNT_OWNED_BY_OTHER_USER',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INVALID_INVITE_CODE: 'INVALID_INVITE_CODE',
  INVITE_REQUIRED: 'INVITE_REQUIRED',
  RATE_LIMITED: 'RATE_LIMITED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  NEEDS_REAUTH: 'NEEDS_REAUTH',
  DESTINATION_CALENDAR_READ_ONLY: 'DESTINATION_CALENDAR_READ_ONLY',
  BIDIRECTIONAL_REQUIRES_WRITABLE_CALENDARS: 'BIDIRECTIONAL_REQUIRES_WRITABLE_CALENDARS',
  SOURCE_CALENDAR_NO_EVENT_ACCESS: 'SOURCE_CALENDAR_NO_EVENT_ACCESS',
  REVERSE_MAPPING_EXISTS: 'REVERSE_MAPPING_EXISTS',
  ACCOUNT_NEEDS_REAUTH: 'ACCOUNT_NEEDS_REAUTH',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  // Distinct from CONFLICT: a repoint/edit was rejected specifically because the mapping is
  // paused for a safety_threshold/permission_lost reason, not because of a duplicate
  // calendar pair (which also returns 409). Keeping this separate lets clients show an
  // accurate message for each cause instead of both mapping to the same generic conflict.
  MAPPING_PAUSED: 'MAPPING_PAUSED',
} as const;

export type ErrorCode = typeof ErrorCode[keyof typeof ErrorCode];

function errorResponse(c: Context, status: number, code: ErrorCode, message: string) {
  return c.json({ error: { code, message, status } }, status as never);
}

export const errorHandler: ErrorHandler = (err, c) => {
  if (err instanceof HTTPException) {
    const status = err.status;
    if (status === 401) {
      return errorResponse(c, 401, ErrorCode.UNAUTHORIZED, err.message || 'Unauthorized');
    }
    if (status === 403) {
      return errorResponse(c, 403, ErrorCode.FORBIDDEN, err.message || 'Forbidden');
    }
    if (status === 404) {
      return errorResponse(c, 404, ErrorCode.NOT_FOUND, err.message || 'Not Found');
    }
    if (status === 409) {
      return errorResponse(c, 409, ErrorCode.CONFLICT, err.message || 'Conflict');
    }
    if (status === 413) {
      return errorResponse(c, 413, ErrorCode.PAYLOAD_TOO_LARGE, err.message || 'Payload Too Large');
    }
    if (status === 429) {
      return errorResponse(c, 429, ErrorCode.RATE_LIMITED, err.message || 'Too Many Requests');
    }
  }

  // Use the request-scoped child logger (carries requestId) so 500 errors are correlated.
  const log = ((c as { get: (k: string) => unknown }).get('logger') ?? logger) as typeof logger;
  log.error({ err }, 'request error');
  Sentry.captureException(err);
  return errorResponse(c, 500, ErrorCode.INTERNAL_ERROR, 'An internal server error occurred');
};
