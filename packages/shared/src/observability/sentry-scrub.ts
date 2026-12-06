import type { ErrorEvent } from '@sentry/core';

import { isFailedQueryMessage, redactQueryParams } from './redact-query-params.js';

// Sentry dedup: drop repeated events within DEDUP_WINDOW_MS to protect quota.
export const DEDUP_WINDOW_MS = 60_000; // 1 minute
export const DEDUP_MAP_MAX_SIZE = 1_000;

// key → timestamp of last send (ms). Module-level so it persists across calls.
const dedupMap = new Map<string, number>();

/** Exported for tests only — resets dedup state between test runs. */
export function _resetDedupMap(): void {
  dedupMap.clear();
}

/** Exported for tests only — returns the current dedup map size. */
export function getDedupMapSize(): number {
  return dedupMap.size;
}

/**
 * Evicts entries older than DEDUP_WINDOW_MS from dedupMap.
 * Called opportunistically on every beforeSend invocation.
 */
function evictStale(now: number): void {
  for (const [key, ts] of dedupMap) {
    if (now - ts >= DEDUP_WINDOW_MS) {
      dedupMap.delete(key);
    }
  }
}

/**
 * Evicts the oldest entry when the map is at capacity.
 */
function evictOldest(): void {
  const oldest = dedupMap.keys().next();
  if (!oldest.done && oldest.value !== undefined) {
    dedupMap.delete(oldest.value);
  }
}

/**
 * Returns a stable dedup key for a Sentry event, or null if the event
 * should always pass through (no key derivable).
 */
function getDedupKey(event: ErrorEvent): string | null {
  const firstValue = event.exception?.values?.[0];
  if (firstValue) {
    return `${firstValue.type ?? ''}:${firstValue.value ?? ''}`;
  }
  if (event.message) {
    return event.message;
  }
  return null;
}

/**
 * Parses the SENTRY_SAMPLE_RATE env var. Falls back to 0.25 if the value is
 * absent, NaN, or outside [0, 1].
 */
export function parseSampleRate(raw: string | undefined): number {
  const s = (raw ?? '').trim();
  if (s === '') return 0.25;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0.25;
}

/**
 * Field names to redact (case-insensitive comparison).
 * Values are replaced with '[Redacted]' when found anywhere in the event graph.
 * Note: `code` is intentionally absent — bare `code` keys carry debug context
 * (e.g. Postgres error code '23505'). OAuth authorization codes are covered by
 * the URL/query-string scrubber below.
 */
const REDACTED_KEYS = new Set([
  'authorization',
  'cookie',
  'body',
  'client_secret',
  'refresh_token',
  'access_token',
  'password',
  'token',
  // DrizzleQueryError bound values (extraErrorData copies them into contexts)
  'params',
]);

/**
 * Query parameter names whose values must be redacted from URLs and query strings.
 * These appear in OAuth callback URLs and would be redeemable for tokens.
 */
const REDACTED_QUERY_PARAMS = new Set([
  'code',
  'state',
  'access_token',
  'refresh_token',
  'token',
  'client_secret',
  'id_token',
  'password',
]);

/**
 * Redacts sensitive query parameter values in a query string (e.g. "code=X&foo=bar").
 * Reconstructs the string by hand to avoid URLSearchParams percent-encoding `[` / `]`.
 * Falls back to the original string if parsing fails.
 */
function scrubQueryString(qs: string): string {
  try {
    const parts = qs.split('&');
    let changed = false;
    const result = parts.map((part) => {
      const eqIdx = part.indexOf('=');
      if (eqIdx === -1) return part;
      const key = part.slice(0, eqIdx);
      if (REDACTED_QUERY_PARAMS.has(key.toLowerCase())) {
        changed = true;
        return `${key}=[Redacted]`;
      }
      return part;
    });
    return changed ? result.join('&') : qs;
  }
  catch {
    return qs;
  }
}

/**
 * Redacts sensitive query parameter values in a URL string.
 * Preserves the rest of the URL unchanged. Falls back to the original string on error.
 */
function scrubUrl(url: string): string {
  const qIdx = url.indexOf('?');
  if (qIdx === -1) return url;
  const base = url.slice(0, qIdx + 1);
  const qs = url.slice(qIdx + 1);
  const scrubbedQs = scrubQueryString(qs);
  return scrubbedQs === qs ? url : base + scrubbedQs;
}

function scrub(obj: unknown, depth: number): void {
  // depth > 10: max depth is 10 (inclusive). Real Sentry payloads never approach this depth;
  // the cap prevents runaway recursion on adversarial or circular-like input.
  if (depth > 10 || !obj || typeof obj !== 'object') {
    return;
  }
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    if (REDACTED_KEYS.has(key.toLowerCase())) {
      (obj as Record<string, unknown>)[key] = '[Redacted]';
    }
    else {
      const val = (obj as Record<string, unknown>)[key];
      if (typeof val === 'string' && (val.includes('?') || val.includes('&'))) {
        // Scrub URL-like and bare query-string values encountered during recursion
        (obj as Record<string, unknown>)[key] = scrubUrl(val);
      }
      else {
        scrub(val, depth + 1);
      }
    }
  }
}

/**
 * Sentry `beforeSend` hook that:
 *   1. Deduplicates repeated events within DEDUP_WINDOW_MS (returns null to drop).
 *   2. Strips sensitive fields from every event that passes dedup.
 *
 * Scrubbing performs a depth-limited recursive walk (max depth 10, inclusive) and:
 *   - Redacts any key in REDACTED_KEYS regardless of where it appears in the payload.
 *   - Redacts sensitive OAuth query parameter values in event.request.url,
 *     event.request.query_string, and any string value containing query params
 *     encountered during the recursive walk.
 */
export function scrubSentryEvent(event: ErrorEvent): ErrorEvent | null {
  // Before dedup, so failures that differ only in bound values share a key.
  redactFailedQueryText(event);

  const now = Date.now();

  // Opportunistic eviction of stale entries to keep the map from growing
  evictStale(now);

  const key = getDedupKey(event);
  if (key !== null) {
    const lastSent = dedupMap.get(key);
    if (lastSent !== undefined && now - lastSent < DEDUP_WINDOW_MS) {
      // Duplicate within window — drop
      return null;
    }
    // Cap map size before inserting
    if (dedupMap.size >= DEDUP_MAP_MAX_SIZE) {
      evictOldest();
    }
    dedupMap.set(key, now);
  }

  // Scrub request.url and request.query_string explicitly before the general walk,
  // since the Sentry Node SDK's RequestData integration populates these as raw strings
  // and an OAuth callback URL would contain redeemable codes in plaintext.
  if (event.request) {
    const req = event.request as Record<string, unknown>;
    if (typeof req['url'] === 'string') {
      req['url'] = scrubUrl(req['url']);
    }
    if (typeof req['query_string'] === 'string') {
      req['query_string'] = scrubQueryString(req['query_string']);
    }
  }
  scrub(event, 0);
  return event;
}

/** Redacts DrizzleQueryError bound values ("Failed query: ...\nparams: ...") from event text. */
function redactFailedQueryText(event: ErrorEvent): void {
  for (const value of event.exception?.values ?? []) {
    if (isFailedQueryMessage(value.value)) {
      value.value = redactQueryParams(value.value);
    }
  }
  if (isFailedQueryMessage(event.message)) {
    event.message = redactQueryParams(event.message);
  }
}
