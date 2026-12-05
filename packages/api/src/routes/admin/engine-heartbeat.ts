import { Hono } from 'hono';

import type { getDb } from '@calcloak/shared/db';
import { createRepository } from '@calcloak/engine/db/repository';

import { authMiddleware } from '../../middleware/auth.js';
import { requireAdmin } from '../../middleware/requireAdmin.js';

type Db = ReturnType<typeof getDb>;

type AppVariables = {
  db: Db;
  user: { userId: string; role: string };
};

const STALE_THRESHOLD_SECONDS = 300;

export const adminEngineHeartbeatRouter = new Hono<{ Variables: AppVariables }>();

adminEngineHeartbeatRouter.use('*', authMiddleware);
adminEngineHeartbeatRouter.use('*', requireAdmin);

// GET /v1/admin/engine-heartbeat
adminEngineHeartbeatRouter.get('/', async (c) => {
  const db = c.get('db');
  const repo = createRepository(db);
  const row = await repo.getHeartbeat('engine');

  if (!row) {
    return c.json(
      {
        service: 'engine',
        lastHeartbeatAt: null,
        staleSeconds: null,
        healthy: false,
      },
      404,
    );
  }

  const staleSeconds = Math.floor((Date.now() - new Date(row.lastHeartbeatAt).getTime()) / 1000);
  const healthy = staleSeconds < STALE_THRESHOLD_SECONDS;

  return c.json({
    service: row.service,
    lastHeartbeatAt: row.lastHeartbeatAt,
    staleSeconds,
    healthy,
  });
});
