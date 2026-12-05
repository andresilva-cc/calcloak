import type { MiddlewareHandler } from 'hono';

import { ErrorCode } from './errorHandler.js';

type Variables = { user: { userId: string; role: string } };

export const requireAdmin: MiddlewareHandler<{ Variables: Variables }> = async (c, next) => {
  const { role } = c.get('user');
  if (role !== 'admin') {
    return c.json(
      { error: { code: ErrorCode.FORBIDDEN, message: 'Forbidden', status: 403 } },
      403,
    );
  }
  await next();
};
