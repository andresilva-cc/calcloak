import type { MiddlewareHandler } from 'hono';
import * as Sentry from '@sentry/node';

import { logger } from '../lib/logger.js';

// UUID v4 regex — used to validate an inbound X-Request-Id before honoring it.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const requestIdMiddleware: MiddlewareHandler = async (c, next) => {
  const inbound = c.req.header('X-Request-Id');
  const requestId
    = inbound && UUID_RE.test(inbound)
      ? inbound
      : crypto.randomUUID();

  c.set('requestId', requestId);
  c.header('X-Request-Id', requestId);

  const childLogger = logger.child({ requestId });
  c.set('logger', childLogger);

  Sentry.addBreadcrumb({
    category: 'http',
    data: { requestId, method: c.req.method, path: c.req.path },
  });

  await next();
};
