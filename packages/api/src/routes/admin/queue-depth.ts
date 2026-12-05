import { Queue } from 'bullmq';
import { Hono } from 'hono';

import type { getDb } from '@calcloak/shared/db';
import { getBullmqConnection } from '@calcloak/shared/redis';
import { ALL_QUEUE_NAMES, withErrorHandler } from '@calcloak/engine/sync/queue';

import { authMiddleware } from '../../middleware/auth.js';
import { ErrorCode } from '../../middleware/errorHandler.js';
import { requireAdmin } from '../../middleware/requireAdmin.js';

type AppVariables = {
  db: ReturnType<typeof getDb>;
  user: { userId: string; role: string };
};

export const adminQueueDepthRouter = new Hono<{ Variables: AppVariables }>();

adminQueueDepthRouter.use('*', authMiddleware);
adminQueueDepthRouter.use('*', requireAdmin);

// Cache Queue handles module-level — avoids creating a new Redis connection per request.
let _cachedQueues: Queue[] | null = null;

function getQueueHandles(redisUrl: string): Queue[] {
  if (_cachedQueues !== null) {
    return _cachedQueues;
  }
  _cachedQueues = ALL_QUEUE_NAMES.map(name => withErrorHandler(new Queue(name, { connection: getBullmqConnection(redisUrl) }), name));
  return _cachedQueues;
}

// For test isolation only — reset the module-level cache between tests.
export function _resetQueueHandles(): void {
  _cachedQueues = null;
}

// GET /v1/admin/queue-depth
adminQueueDepthRouter.get('/', async (c) => {
  const redisUrl = process.env['REDIS_URL'] ?? '';
  const queues = getQueueHandles(redisUrl);

  let results: Array<{ name: string; waiting: number; active: number; delayed: number; failed: number; completed: number }>;
  try {
    results = await Promise.all(
      queues.map(async (q, i) => {
        const counts = await q.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed');
        return {
          name: ALL_QUEUE_NAMES[i] as string,
          waiting: counts['waiting'] ?? 0,
          active: counts['active'] ?? 0,
          delayed: counts['delayed'] ?? 0,
          failed: counts['failed'] ?? 0,
          completed: counts['completed'] ?? 0,
        };
      }),
    );
  }
  catch {
    return c.json(
      { error: { code: ErrorCode.INTERNAL_ERROR, message: 'Failed to retrieve queue depths', status: 503 } },
      503,
    );
  }

  return c.json({ queues: results, capturedAt: new Date().toISOString() });
});
