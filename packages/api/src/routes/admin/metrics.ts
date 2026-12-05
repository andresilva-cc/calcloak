import { Hono } from 'hono';

import type { getDb } from '@calcloak/shared/db';

import { authMiddleware } from '../../middleware/auth.js';
import { requireAdmin } from '../../middleware/requireAdmin.js';
import { getSnapshot } from '../../lib/metrics.js';

type AppVariables = {
  db: ReturnType<typeof getDb>;
  user: { userId: string; role: string };
};

export const adminMetricsRouter = new Hono<{ Variables: AppVariables }>();

adminMetricsRouter.use('*', authMiddleware);
adminMetricsRouter.use('*', requireAdmin);

// GET /v1/admin/metrics
adminMetricsRouter.get('/', (c) => {
  const snapshot = getSnapshot();
  return c.json({ ...snapshot, capturedAt: new Date().toISOString() });
});
