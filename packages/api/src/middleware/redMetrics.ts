import type { MiddlewareHandler } from 'hono';

import { incrementCounter, recordDuration } from '../lib/metrics.js';

/**
 * RED metrics middleware (Rate / Errors / Duration).
 *
 * Records per-request counters and duration histograms using the matched route
 * PATTERN (c.req.routePath) rather than the raw path, so parameterised routes
 * like /v1/users/:id do not create unbounded label cardinality.
 */
export const redMetricsMiddleware: MiddlewareHandler = async (c, next) => {
  const start = Date.now();
  await next();
  const durationMs = Date.now() - start;

  // c.req.routePath is the matched route PATTERN (e.g. /v1/users/:id).
  // On unmatched routes Hono returns the catch-all '/*' (verified against
  // Hono source). Older versions may return '*' or throw. All three cases
  // must be collapsed to a fixed label to prevent raw paths (which contain
  // user-supplied ids) from leaking into metric labels.
  let rp: string;
  try {
    rp = c.req.routePath;
  }
  catch {
    rp = '';
  }
  const route = (rp && rp !== '*' && rp !== '/*') ? rp : 'UNMATCHED';
  const method = c.req.method;
  const status = c.res.status;

  incrementCounter(route, method, status);
  recordDuration(route, method, durationMs);
};
