import { getErrorCode } from '@calcloak/shared/errorCode';

import logger from './logger.js';

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 503]);

/** Maximum Retry-After delay we will ever honour (60 s) — prevents a malicious/buggy server from stalling a worker indefinitely. */
export const RETRY_AFTER_MAX_MS = 60_000;

/**
 * Extracts the Retry-After value from common error shapes and returns it in
 * milliseconds, or null if absent / unparseable.
 *
 * Supported shapes:
 *   - GraphHttpError shape:  err.retryAfter  (string field, see microsoft.ts)
 *   - Gaxios / axios-style: err.response.headers['retry-after']
 *   - Bare headers map:      err.headers?.['retry-after']
 *
 * The value is interpreted as:
 *   - Integer string  → delta-seconds (multiplied by 1000)
 *   - HTTP-date string → absolute date, converted to ms from now (floored at 0)
 *
 * The result is capped at RETRY_AFTER_MAX_MS and floored at 0.
 */
export function getRetryAfterMs(err: unknown): number | null {
  if (err === null || typeof err !== 'object') {
    return null;
  }

  const asAny = err as Record<string, unknown>;

  // Resolve the raw header value from one of the supported shapes.
  // Header names are case-insensitive — check both variants.
  let raw: string | null | undefined;

  // 1. GraphHttpError: err.retryAfter (string | null | undefined)
  if (typeof asAny['retryAfter'] === 'string') {
    raw = asAny['retryAfter'];
  }

  // 2. Gaxios-style: err.response.headers['retry-after'] or ['Retry-After']
  if (raw == null) {
    const response = asAny['response'];
    if (response !== null && typeof response === 'object') {
      const headers = (response as Record<string, unknown>)['headers'];
      if (headers !== null && typeof headers === 'object') {
        const h = headers as Record<string, unknown>;
        const v = h['retry-after'] ?? h['Retry-After'];
        if (typeof v === 'string') {
          raw = v;
        }
      }
    }
  }

  // 3. Bare headers map: err.headers['retry-after'] or ['Retry-After']
  if (raw == null) {
    const headers = asAny['headers'];
    if (headers !== null && typeof headers === 'object') {
      const h = headers as Record<string, unknown>;
      const v = h['retry-after'] ?? h['Retry-After'];
      if (typeof v === 'string') {
        raw = v;
      }
    }
  }

  if (raw == null || raw.trim() === '') {
    return null;
  }

  // Attempt integer parse first (delta-seconds)
  const asInt = Number(raw.trim());
  if (Number.isInteger(asInt)) {
    const ms = asInt * 1000;
    return Math.min(Math.max(ms, 0), RETRY_AFTER_MAX_MS);
  }

  // Attempt HTTP-date parse
  const parsed = Date.parse(raw.trim());
  if (!Number.isNaN(parsed)) {
    const ms = parsed - Date.now();
    return Math.min(Math.max(ms, 0), RETRY_AFTER_MAX_MS);
  }

  return null;
}

/**
 * Returns true if the error is transient and should be retried:
 * - Network errors (non-HTTP errors with a `code` property, e.g. ECONNRESET)
 * - HTTP 429, 500, or 503 responses
 *
 * Returns false for permanent errors (HTTP 400, 401, 403, 404, etc.).
 */
function isRetryable(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }

  const asAny = err as unknown as Record<string, unknown>;

  // HTTP error with a status code — only retry specific transient codes
  if (typeof asAny['status'] === 'number') {
    return RETRYABLE_HTTP_STATUSES.has(asAny['status']);
  }

  // Network error: has a `code` string (e.g. ECONNRESET, ETIMEDOUT, ENOTFOUND).
  // getErrorCode() walks the `.cause` chain so undici-shaped errors (native fetch
  // wraps the errno as `TypeError('fetch failed', { cause }).cause.code`, and
  // gaxios re-wraps that under `.error`) are still detected.
  // Intentionally broader than @calcloak/shared/errorCode's isTransientNetworkError
  // allow-list: sync ops retry on ANY errno here, not just the known-transient set.
  if (getErrorCode(err) !== undefined) {
    return true;
  }

  return false;
}

/**
 * Wraps an async function with retry logic using exponential backoff.
 *
 * When the error carries a Retry-After header the server's requested wait is
 * used as a FLOOR over the exponential backoff — we never retry sooner than
 * the server asked, but still back off exponentially if that's longer.
 *
 * @param fn          - The async function to invoke.
 * @param maxAttempts - Maximum number of total attempts (including the first call).
 * @param backoffMs   - Base delay in milliseconds. Doubles on each retry: 1x, 2x, 4x, …
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  maxAttempts: number,
  backoffMs: number,
): Promise<T> {
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    }
    catch (err) {
      lastErr = err;

      if (!isRetryable(err) || attempt === maxAttempts) {
        throw err;
      }

      const exponentialDelay = backoffMs * Math.pow(2, attempt - 1);
      const retryAfterMs = getRetryAfterMs(err);
      const delay = Math.max(exponentialDelay, retryAfterMs ?? 0);
      logger.warn(
        { attempt, maxAttempts, delayMs: delay, retryAfterMs, err },
        'Retryable error — retrying after backoff',
      );

      await new Promise<void>(resolve => setTimeout(resolve, delay));
    }
  }

  throw lastErr;
}
