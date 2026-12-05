import type { Context } from 'hono';

import { getConnInfo } from '@hono/node-server/conninfo';

/**
 * Trust model: TRUSTED_PROXY_COUNT reverse proxies sit in front of the API (default 1,
 * e.g. nginx or Caddy), and each APPENDS the address it saw to X-Forwarded-For.
 *
 * Result: X-Forwarded-For = "[client-controlled...,] <real-client-ip>[, <proxy-ip>...]"
 *
 * The entry at index (length - TRUSTED_PROXY_COUNT) was written by the outermost
 * trusted proxy, so the client can't forge it. Everything to its left can be forged.
 * With TRUSTED_PROXY_COUNT=0 (no proxy) the header is ignored and the socket
 * address is used. Getting the count wrong makes per-IP rate limits key on the
 * wrong address (too high: a proxy IP; too low: a client-forged value).
 */

function trustedProxyCount(): number {
  const n = Number.parseInt(process.env['TRUSTED_PROXY_COUNT'] ?? '', 10);
  return Number.isInteger(n) && n >= 0 ? n : 1;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function socketAddress(c: Context<any, any, any>): string | null {
  try {
    return getConnInfo(c as Context).remote.address ?? null;
  }
  catch {
    // Not running under @hono/node-server (e.g. app.request() in tests).
    return null;
  }
}

/**
 * Returns the client IP address, or `null` when it can't be determined.
 * Use this where a nullable IP is acceptable (e.g. audit logging).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getClientIpOrNull(c: Context<any, any, any>): string | null {
  const count = trustedProxyCount();
  if (count > 0) {
    const xff = c.req.header('X-Forwarded-For');
    if (xff) {
      const ips = xff.split(',').map(s => s.trim()).filter(Boolean);
      const ip = ips[ips.length - count];
      if (ip) return ip;
    }
  }
  return socketAddress(c);
}

/**
 * Returns the client IP address, or `'unknown'` when the header is absent.
 * Use this where a non-null key is required (e.g. rate-limit buckets).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getClientIp(c: Context<any, any, any>): string {
  return getClientIpOrNull(c) ?? 'unknown';
}
