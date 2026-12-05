import type { MiddlewareHandler } from 'hono';
import * as Sentry from '@sentry/node';

import { verifyAccessToken } from '../auth/jwt.js';
import { logger } from '../lib/logger.js';
import { ErrorCode } from './errorHandler.js';

export const authMiddleware: MiddlewareHandler = async (c, next) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: 'Missing or invalid Authorization header', status: 401 } },
      401,
    );
  }

  const token = authHeader.slice(7);
  let payload: Awaited<ReturnType<typeof verifyAccessToken>>;
  try {
    payload = await verifyAccessToken(token);
  }
  catch (err) {
    logger.warn({ err }, 'JWT verification failed');
    return c.json(
      { error: { code: ErrorCode.UNAUTHORIZED, message: 'Invalid or expired token', status: 401 } },
      401,
    );
  }

  Sentry.getCurrentScope().setUser({ id: payload.userId });
  c.set('user', payload);
  await next();
};
