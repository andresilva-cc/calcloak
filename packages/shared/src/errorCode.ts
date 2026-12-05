// ioredis's own exported constant (not hardcoded). The import path is an internal-looking
// subpath, but it is stable; the test suite also re-imports it live as a drift canary, so a
// future ioredis wording/path change fails typecheck/tests instead of silently going stale.
import { CONNECTION_CLOSED_ERROR_MSG } from 'ioredis/built/utils/index.js';

interface CodeCarrier {
  code?: unknown;
}

interface CauseCarrier {
  cause?: unknown;
}

interface AggregateCarrier {
  errors?: unknown;
}

function codeOf(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  const code = (value as CodeCarrier).code;
  return typeof code === 'string' ? code : undefined;
}

function causeOf(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  return (value as CauseCarrier).cause;
}

function firstAggregateErrorCode(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  const errors = (value as AggregateCarrier).errors;
  if (!Array.isArray(errors)) {
    return undefined;
  }
  for (const entry of errors) {
    const code = codeOf(entry);
    if (code) {
      return code;
    }
  }
  return undefined;
}

function codeFromCauseChain(candidate: unknown): string | undefined {
  const direct = codeOf(candidate);
  if (direct) {
    return direct;
  }
  const cause = causeOf(candidate);
  return codeOf(cause) ?? firstAggregateErrorCode(cause);
}

/**
 * Extracts a Node.js errno-like `.code` (e.g. ECONNRESET) from an error, checking
 * two fixed locations: the error itself, and its `.error` property (GaxiosError's
 * raw-wrapped-error field). At each location it looks at `.code`, `.cause.code`,
 * and — if `.cause` is an `AggregateError` — `.cause.errors[*].code` (the first
 * entry that has one, not just `errors[0]`). This is a bounded shape check, not
 * a recursive walk.
 *
 * Native fetch (undici) throws `TypeError('fetch failed', { cause })` instead of
 * surfacing the errno at the top level, and gaxios wraps that TypeError under
 * `GaxiosError.error` rather than copying it to `.code` — the real errno ends up
 * at `err.error.cause.code`. DNS/happy-eyeballs failures across multiple addresses
 * surface as an `AggregateError` cause, with the errno on one of `cause.errors[*]`.
 */
export function getErrorCode(err: unknown): string | undefined {
  if (err === null || typeof err !== 'object') {
    return undefined;
  }
  return codeFromCauseChain(err) ?? codeFromCauseChain((err as { error?: unknown }).error);
}

const TRANSIENT_NETWORK_CODE_PATTERN = /^(ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EPIPE|EAI_AGAIN|EHOSTUNREACH)$/;

/**
 * True when `err` (or its `.cause`) is an Error whose message is exactly
 * ioredis's "Connection is closed." string — the one case ioredis throws with
 * no errno at all (e.g. a queued command rejected while the connection is
 * down). Imported from ioredis's own constant rather than hardcoded, so a
 * future wording change fails typecheck/tests instead of silently going stale.
 */
function isConnectionClosedMessage(err: unknown): boolean {
  if (err instanceof Error && err.message === CONNECTION_CLOSED_ERROR_MSG) {
    return true;
  }
  const cause = causeOf(err);
  return cause instanceof Error && cause.message === CONNECTION_CLOSED_ERROR_MSG;
}

/**
 * Returns true when an error looks like a transient network/connection
 * failure: either a known-transient errno — ECONNRESET, ETIMEDOUT,
 * ECONNREFUSED, ENOTFOUND, EPIPE, EAI_AGAIN, EHOSTUNREACH, found via
 * `getErrorCode()`'s cause-chain walk — or ioredis's exact
 * "Connection is closed." message.
 *
 * This is NOT proof that the error originated from Redis, or from any other
 * specific provider — it is a shared "safe to treat as transient, not a
 * programming bug" classifier used across the codebase (BullMQ/ioredis
 * reconnects, OAuth token refresh, sync retries). A real bug (TypeError,
 * assertion failure, etc.) carries neither an errno nor this message, so it
 * still returns false and stays fatal/non-retryable for callers that rely on
 * that distinction.
 */
export function isTransientNetworkError(err: unknown): boolean {
  const code = getErrorCode(err);
  if (typeof code === 'string' && TRANSIENT_NETWORK_CODE_PATTERN.test(code)) {
    return true;
  }
  return isConnectionClosedMessage(err);
}
