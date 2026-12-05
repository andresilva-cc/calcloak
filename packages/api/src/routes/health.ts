import { sql } from 'drizzle-orm';
import { Hono } from 'hono';

import type { Redis } from 'ioredis';

import type { getDb } from '@calcloak/shared/db';

type Db = ReturnType<typeof getDb>;

type DepStatus = 'ok' | 'fail';

const PROBE_TIMEOUT_MS = 1000;

async function checkDb(db: Db): Promise<DepStatus> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      db.execute(sql`SELECT 1`).then((r) => {
        clearTimeout(t);
        return r;
      }),
      new Promise<never>((_, reject) => {
        t = setTimeout(() => {
          reject(new Error('db timeout'));
        }, PROBE_TIMEOUT_MS);
        t.unref();
      }),
    ]);
    return 'ok';
  }
  catch {
    return 'fail';
  }
}

async function checkRedis(redis: Redis): Promise<DepStatus> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      redis.ping().then((r) => {
        clearTimeout(t);
        return r;
      }),
      new Promise<never>((_, reject) => {
        t = setTimeout(() => {
          reject(new Error('redis timeout'));
        }, PROBE_TIMEOUT_MS);
        t.unref();
      }),
    ]);
    return 'ok';
  }
  catch {
    return 'fail';
  }
}

export function createHealthRouter(db: Db, redis: Redis) {
  const health = new Hono();

  health.get('/', async (c) => {
    const [dbStatus, redisStatus] = await Promise.all([
      checkDb(db),
      checkRedis(redis),
    ]);

    const allOk = dbStatus === 'ok' && redisStatus === 'ok';
    const status = allOk ? 'ok' : 'error';
    const commit = process.env['RELEASE_SHA'] ?? process.env['RAILWAY_GIT_COMMIT_SHA'] ?? 'dev';

    c.header('Cache-Control', 'no-store');
    return c.json(
      { status, db: dbStatus, redis: redisStatus, timestamp: new Date().toISOString(), commit },
      allOk ? 200 : 503,
    );
  });

  health.get('/live', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  return health;
}
