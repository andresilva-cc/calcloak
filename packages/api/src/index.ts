import { fileURLToPath } from 'node:url';

import { serve } from '@hono/node-server';
import * as Sentry from '@sentry/node';
import { getDb } from '@calcloak/shared/db';
import { sql } from 'drizzle-orm';
import { parseSampleRate, scrubSentryEvent } from '@calcloak/shared/observability/sentry-scrub';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';

import { ErrorCode, errorHandler } from './middleware/errorHandler.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { securityHeaders } from './middleware/security.js';
import type { AppVariables } from './types.js';
import { logger } from './lib/logger.js';
import { getRedis } from '@calcloak/shared/redis';
import { requireRedisUrl } from './lib/redis.js';
import { createHealthRouter } from './routes/health.js';
import { accountsRouter } from './routes/accounts.js';
import { authRouter } from './routes/auth.js';
import { calendarsRouter } from './routes/calendars.js';
import { notificationsRouter } from './routes/notifications.js';
import { syncMappingsRouter, syncRouter } from './routes/syncMappings.js';
import { usersRouter } from './routes/users.js';
import { createWebhooksRouter } from './routes/webhooks.js';
import { inviteRouter } from './routes/invite.js';
import { adminAuditRouter } from './routes/admin/audit.js';
import { adminEngineHeartbeatRouter } from './routes/admin/engine-heartbeat.js';
import { adminMetricsRouter } from './routes/admin/metrics.js';
import { adminQueueDepthRouter } from './routes/admin/queue-depth.js';
import { adminUsersRouter } from './routes/admin/users.js';
import { redMetricsMiddleware } from './middleware/redMetrics.js';

if (process.env['SENTRY_DSN']) {
  Sentry.init({
    dsn: process.env['SENTRY_DSN'],
    environment: process.env['NODE_ENV'],
    serverName: 'api',
    debug: process.env['NODE_ENV'] !== 'production',
    release: process.env['RELEASE_SHA'] ?? process.env['RAILWAY_GIT_COMMIT_SHA'] ?? 'dev',
    // Non-prod envs with a DSN (staging) must capture errors too; 0.0 would drop
    // everything. parseSampleRate defaults to 0.25 when the var is unset, which is
    // safe for both staging and production. Dev never has a DSN so this block never runs.
    sampleRate: parseSampleRate(process.env['SENTRY_SAMPLE_RATE']),
    beforeSend: scrubSentryEvent,
  });
}

function validateEnv(): { databaseUrl: string; port: number; webBaseUrl: string } {
  const databaseUrl = process.env['DATABASE_URL'];
  if (!databaseUrl) {
    throw new Error('Missing required environment variable: DATABASE_URL');
  }

  const jwtSecret = process.env['JWT_SECRET'];
  if (!jwtSecret) {
    throw new Error('Missing required environment variable: JWT_SECRET');
  }

  const encryptionKey = process.env['ENCRYPTION_KEY'];
  if (!encryptionKey) {
    throw new Error('Missing required environment variable: ENCRYPTION_KEY');
  }

  const redisUrl = process.env['REDIS_URL'];
  if (!redisUrl) {
    throw new Error('Missing required environment variable: REDIS_URL');
  }

  const webBaseUrl = process.env['WEB_BASE_URL'];
  if (!webBaseUrl) {
    throw new Error('Missing required environment variable: WEB_BASE_URL');
  }
  try {
    new URL(webBaseUrl);
  }
  catch {
    throw new Error(`Invalid WEB_BASE_URL: must be a well-formed URL, got: ${webBaseUrl}`);
  }
  if (process.env['NODE_ENV'] === 'production' && !webBaseUrl.startsWith('https://')) {
    throw new Error('WEB_BASE_URL must use https:// in production');
  }

  const port = parseInt(process.env['PORT'] ?? '3000', 10);
  return { databaseUrl, port, webBaseUrl };
}

export function createApp() {
  const { databaseUrl, webBaseUrl } = validateEnv();

  // Call getDb exactly once; pass the instance to routes/handlers as needed
  const db = getDb(databaseUrl);
  // Best-effort pool warm-up — opens TCP+TLS before the first real request.
  void db.execute(sql`SELECT 1`).catch(err => logger.warn({ err }, 'db warm-up query failed'));

  const app = new Hono<{
    Variables: AppVariables & { user: { userId: string; role: string } };
  }>();

  app.use('*', requestIdMiddleware);
  app.use('*', redMetricsMiddleware);
  app.use('*', cors({
    origin: webBaseUrl,
    credentials: true,
    maxAge: 86400,
  }));
  app.use('*', bodyLimit({
    maxSize: 1024 * 1024, // 1MB global default
    onError: c =>
      c.json(
        { error: { code: ErrorCode.PAYLOAD_TOO_LARGE, message: 'Request body too large', status: 413 } },
        413,
      ),
  }));
  app.use('*', securityHeaders);
  // Skip global rate limiter for webhook paths — they have their own 500 req/min limiter
  const redis = getRedis(requireRedisUrl());
  const globalRateLimiter = createRateLimiter(redis);
  app.use('*', async (c, next) => {
    if (c.req.path.startsWith('/v1/webhooks')) {
      return next();
    }
    return globalRateLimiter(c as never, next);
  });
  // Attach db to app for use by route handlers (future tasks)
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.onError(errorHandler);
  app.notFound(c => c.json({ error: { code: ErrorCode.NOT_FOUND, message: 'Not Found', status: 404 } }, 404));

  app.route('/health', createHealthRouter(db, redis));
  app.route('/v1/auth', authRouter);
  // Webhook routes are public (no auth) — registered before auth middleware takes effect per-route
  app.route('/v1/webhooks', createWebhooksRouter(redis));
  app.route('/v1/invite', inviteRouter);
  app.route('/v1/users', usersRouter);
  app.route('/v1/accounts', accountsRouter);
  app.route('/v1/calendars', calendarsRouter);
  app.route('/v1/notifications', notificationsRouter);
  app.route('/v1/sync-mappings', syncMappingsRouter);
  app.route('/v1/sync', syncRouter);
  app.route('/v1/admin/audit', adminAuditRouter);
  app.route('/v1/admin/engine-heartbeat', adminEngineHeartbeatRouter);
  app.route('/v1/admin/metrics', adminMetricsRouter);
  app.route('/v1/admin/queue-depth', adminQueueDepthRouter);
  app.route('/v1/admin/users', adminUsersRouter);

  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { port } = validateEnv();
  const app = createApp();
  serve({ fetch: app.fetch, port }, (info) => {
    logger.info({ port: info.port }, 'Server listening');
  });
}
