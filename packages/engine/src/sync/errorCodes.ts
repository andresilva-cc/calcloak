import { CircuitBreakerError } from './errors.js';

/**
 * Structured error code constants for sync failures.
 *
 * These codes are stored in sync_history.errorSummary and mapped to
 * user-friendly messages on the frontend.
 */
export type SyncErrorCode =
  | 'auth_expired'
  | 'permission_denied'
  | 'calendar_not_found'
  | 'rate_limited'
  | 'provider_unreachable'
  | 'provider_error'
  | 'unknown_error'
  | 'cleanup_partial_failure'
  | 'circuit_breaker';

const NETWORK_ERROR_CODES = new Set(['ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EAI_AGAIN']);

/**
 * Maps a raw sync error to a structured error code string suitable for
 * storage in sync_history.errorSummary.
 *
 * The raw error is intentionally NOT stored — callers should log it separately
 * before calling this function so debugging context is preserved.
 */
export function classifyError(err: unknown): SyncErrorCode {
  if (!(err instanceof Error)) {
    return 'unknown_error';
  }

  if (err instanceof CircuitBreakerError) {
    return 'circuit_breaker';
  }

  const asRecord = err as unknown as Record<string, unknown>;
  const status = typeof asRecord['status'] === 'number' ? asRecord['status'] : undefined;
  const code = typeof asRecord['code'] === 'string' ? asRecord['code'] : undefined;
  const message = err.message.toLowerCase();

  // HTTP 401 / auth-related patterns
  if (
    status === 401
    || message.includes('token has been expired or revoked')
    || message.includes('invalid_grant')
    || message.includes('token expired')
    || message.includes('access token expired')
    || message.includes('microsoft access token expired')
  ) {
    return 'auth_expired';
  }

  // HTTP 403 / permission patterns
  if (
    status === 403
    || message.includes('forbidden')
    || message.includes('insufficient permissions')
    || message.includes('access denied')
  ) {
    return 'permission_denied';
  }

  // HTTP 404 / not found patterns
  if (
    status === 404
    || (status === undefined && (message.includes('not found') || message.includes('calendar not found')))
  ) {
    return 'calendar_not_found';
  }

  // HTTP 429 / rate limit patterns
  if (
    status === 429
    || message.includes('rate limit')
    || message.includes('too many requests')
    || message.includes('quota exceeded')
  ) {
    return 'rate_limited';
  }

  // Network errors (no HTTP status, but a Node.js error code)
  if (code !== undefined && NETWORK_ERROR_CODES.has(code)) {
    return 'provider_unreachable';
  }

  // HTTP 5xx / server errors
  if (status !== undefined && status >= 500 && status < 600) {
    return 'provider_error';
  }

  return 'unknown_error';
}
