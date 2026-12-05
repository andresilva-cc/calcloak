import { fileURLToPath } from 'node:url';

import * as Sentry from '@sentry/node';
import { isTransientNetworkError } from '@calcloak/shared/errorCode';
import { parseSampleRate, scrubSentryEvent } from '@calcloak/shared/observability/sentry-scrub';

import { getRedis } from '@calcloak/shared/redis';

import { db } from './db/index.js';
import { createRepository } from './db/repository.js';
import logger from './lib/logger.js';
import { startQueueDepthEmitter } from './observability/queue-depth.js';
import { recordTransientNetworkError } from './observability/transientErrorEscalation.js';
import { startWebhookZeroDeliveryChecker } from './observability/webhook-zero-delivery.js';
import { rebuildUserSchedulers, resumePendingUserDeletions } from './sync/bootstrap.js';
import { reconcileReauthNotifications } from './sync/notifications.js';
import { getCleanupAccountQueue, getCleanupAuditEventsQueue, getCleanupNotificationsQueue, getCleanupSessionsQueue, getCleanupSyncHistoryQueue, getNeedsReauthGaugeQueue, getSubscribedSyncQueue, getSyncQueue, getWebhookRenewalQueue, getWindowRefreshQueue, scheduleCleanupAuditEvents, scheduleCleanupNotifications, scheduleCleanupSessions, scheduleCleanupSyncHistory, scheduleNeedsReauthGauge, scheduleWebhookRenewal } from './sync/queue.js';
import { createCalendarRefreshWorker, createCleanupAccountWorker, createCleanupAuditEventsWorker, createCleanupMappingWorker, createCleanupNotificationsWorker, createCleanupSessionsWorker, createCleanupSyncHistoryWorker, createNeedsReauthGaugeWorker, createRepointMappingWorker, createResetMappingWorker, createSubscribedSyncWorker, createSyncWorker, createWebhookReauthorizeWorker, createWebhookRenewalWorker, createWebhookSubscribeWorker, createWindowRefreshWorker } from './sync/worker.js';

if (process.env['SENTRY_DSN']) {
  Sentry.init({
    dsn: process.env['SENTRY_DSN'],
    environment: process.env['NODE_ENV'],
    serverName: 'engine',
    debug: process.env['NODE_ENV'] !== 'production',
    release: process.env['RELEASE_SHA'] ?? process.env['RAILWAY_GIT_COMMIT_SHA'] ?? 'dev',
    // Non-prod envs with a DSN (staging) must capture errors too; 0.0 would drop
    // everything. parseSampleRate defaults to 0.25 when the var is unset, which is
    // safe for both staging and production. Dev never has a DSN so this block never runs.
    sampleRate: parseSampleRate(process.env['SENTRY_SAMPLE_RATE']),
    beforeSend: scrubSentryEvent,
  });
}

export function warnIfWebhookCallbackUnset(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env['WEBHOOK_CALLBACK_BASE_URL']) {
    Sentry.captureMessage(
      'WEBHOOK_CALLBACK_BASE_URL not set — real-time webhook delivery disabled; relying on 15-minute polling',
      'warning',
    );
    logger.warn('WEBHOOK_CALLBACK_BASE_URL not set — real-time webhook delivery disabled; relying on 15-minute polling');
    return true;
  }
  return false;
}

// Sentinel value used to detect a timeout in Promise.race
const TIMEOUT = Symbol('timeout');

const HEARTBEAT_INTERVAL_MS = 30_000;

let isShuttingDown = false;

export async function writeHeartbeat(): Promise<void> {
  try {
    const repo = createRepository(db);
    await repo.upsertHeartbeat({
      service: 'engine',
      lastHeartbeatAt: new Date(),
      pid: process.pid,
      commitSha: process.env['RELEASE_SHA'] ?? process.env['RAILWAY_GIT_COMMIT_SHA'] ?? 'dev',
    });
  }
  catch (err) {
    logger.warn({ err }, 'Heartbeat write failed (best-effort)');
  }
}

/**
 * Builds the process-level `unhandledRejection` handler. Extracted (and exported) so it can
 * be unit-tested without spinning up main()'s full worker set.
 *
 * A transient network error (see isTransientNetworkError — matches known-transient errno codes
 * and ioredis's "Connection is closed." message; NOT proof the error came from Redis) is logged
 * and reported to Sentry as a warning but must NOT drain workers or exit — ioredis/BullMQ
 * already reconnect on their own. Any other rejection (including real programming errors) is
 * still fatal: fail fast, drain workers, and exit(1).
 *
 * recordTransientNetworkError() also feeds this occurrence into the sustained-outage
 * escalation signal (see observability/transientErrorEscalation.ts) — note that in
 * practice a sustained Redis outage more often surfaces via the BullMQ Queue/Worker
 * 'error' listeners (sync/queue.ts, sync/worker.ts), which absorb it locally before it
 * ever reaches this process-level handler; this call is defense-in-depth.
 */
export function createUnhandledRejectionHandler(
  drainWorkers: (timeoutMs: number) => Promise<boolean>,
): (reason: unknown) => void {
  return (reason: unknown): void => {
    if (isShuttingDown) {
      return;
    }
    const err = reason instanceof Error ? reason : new Error(String(reason));

    if (isTransientNetworkError(err)) {
      logger.warn({ err }, 'Unhandled rejection from a transient network error; ioredis/BullMQ will auto-reconnect — not treating as fatal');
      Sentry.captureException(err, { level: 'warning' });
      recordTransientNetworkError();
      return;
    }

    isShuttingDown = true;
    logger.fatal({ err }, 'Unhandled promise rejection');
    Sentry.captureException(err);
    void drainWorkers(5_000).then(() => Sentry.close(2000)).then(() => {
      process.exit(1);
    });
  };
}

/**
 * Builds the process-level `uncaughtException` handler. Extracted (and exported), mirroring
 * createUnhandledRejectionHandler, so it can be unit-tested without spinning up main()'s full
 * worker set.
 *
 * Same transient-network-error carve-out as the rejection handler (see isTransientNetworkError):
 * logged and reported to Sentry as a warning but must NOT drain workers or exit. Any other
 * exception is still fatal: fail fast, drain workers, and exit(1).
 */
export function createUncaughtExceptionHandler(
  drainWorkers: (timeoutMs: number) => Promise<boolean>,
): (err: Error) => void {
  return (err: Error): void => {
    if (isShuttingDown) {
      return;
    }

    if (isTransientNetworkError(err)) {
      logger.warn({ err }, 'Uncaught exception from a transient network error; ioredis/BullMQ will auto-reconnect — not treating as fatal');
      Sentry.captureException(err, { level: 'warning' });
      recordTransientNetworkError();
      return;
    }

    isShuttingDown = true;
    logger.fatal({ err }, 'Uncaught exception');
    Sentry.captureException(err);
    void drainWorkers(5_000).then(() => Sentry.close(2000)).then(() => {
      process.exit(1);
    });
  };
}

// Derive a credentials-free host[:port] for logging. WHATWG URL keeps userinfo
// out of .host/.hostname; schemeless inputs (e.g. "localhost:6379") parse to an
// empty host, so fall back to 'unknown'.
function safeHost(connectionUrl: string, hostnameOnly: boolean): string {
  try {
    const parsed = new URL(connectionUrl);
    const host = hostnameOnly ? parsed.hostname : parsed.host;
    return host.length > 0 ? host : 'unknown';
  }
  catch {
    return 'unknown';
  }
}

function main(): void {
  const REDIS_URL = process.env['REDIS_URL'];
  if (!REDIS_URL) {
    logger.error('REDIS_URL environment variable is required');
    process.exitCode = 1;
    return;
  }

  const redisHost = safeHost(REDIS_URL, false);
  const dbHost = safeHost(process.env['DATABASE_URL'] ?? '', true);
  logger.info(
    {
      nodeEnv: process.env['NODE_ENV'],
      logLevel: process.env['LOG_LEVEL'] ?? 'info',
      redisHost,
      dbHost,
      sentryEnabled: !!process.env['SENTRY_DSN'],
      syncWorkerConcurrency: 1,
    },
    'Calcloak starting — BullMQ sync worker',
  );
  warnIfWebhookCallbackUnset();

  const worker = createSyncWorker(REDIS_URL);
  const windowRefreshWorker = createWindowRefreshWorker(REDIS_URL);
  const cleanupSyncHistoryWorker = createCleanupSyncHistoryWorker(REDIS_URL);
  const cleanupNotificationsWorker = createCleanupNotificationsWorker(REDIS_URL);
  const webhookRenewalWorker = createWebhookRenewalWorker(REDIS_URL);
  const webhookSubscribeWorker = createWebhookSubscribeWorker(REDIS_URL);
  const webhookReauthorizeWorker = createWebhookReauthorizeWorker(REDIS_URL);
  const cleanupMappingWorker = createCleanupMappingWorker(REDIS_URL);
  const resetMappingWorker = createResetMappingWorker(REDIS_URL);
  const repointMappingWorker = createRepointMappingWorker(REDIS_URL);
  const cleanupAccountWorker = createCleanupAccountWorker(REDIS_URL);
  const calendarRefreshWorker = createCalendarRefreshWorker(REDIS_URL);
  const needsReauthGaugeWorker = createNeedsReauthGaugeWorker(REDIS_URL);
  const cleanupAuditEventsWorker = createCleanupAuditEventsWorker(REDIS_URL);
  const cleanupSessionsWorker = createCleanupSessionsWorker(REDIS_URL);
  const subscribedSyncWorker = createSubscribedSyncWorker(REDIS_URL);

  // Schedule repeatable jobs (idempotent — upsertJobScheduler is safe to call on every restart)
  const cleanupQueue = getCleanupSyncHistoryQueue(REDIS_URL);
  scheduleCleanupSyncHistory(cleanupQueue).catch((err: unknown) => {
    logger.error({ err }, 'Failed to schedule cleanup-sync-history job');
  });

  const cleanupNotificationsQueue = getCleanupNotificationsQueue(REDIS_URL);
  scheduleCleanupNotifications(cleanupNotificationsQueue).catch((err: unknown) => {
    logger.error({ err }, 'Failed to schedule cleanup-notifications job');
  });

  const webhookRenewalQueue = getWebhookRenewalQueue(REDIS_URL);
  scheduleWebhookRenewal(webhookRenewalQueue).catch((err: unknown) => {
    logger.error({ err }, 'Failed to schedule webhook-renew job');
  });

  const needsReauthGaugeQueue = getNeedsReauthGaugeQueue(REDIS_URL);
  scheduleNeedsReauthGauge(needsReauthGaugeQueue).catch((err: unknown) => {
    logger.error({ err }, 'Failed to schedule needs-reauth-gauge job');
  });

  const cleanupAuditEventsQueue = getCleanupAuditEventsQueue(REDIS_URL);
  scheduleCleanupAuditEvents(cleanupAuditEventsQueue).catch((err: unknown) => {
    logger.error({ err }, 'Failed to schedule cleanup-audit-events job');
  });

  const cleanupSessionsQueue = getCleanupSessionsQueue(REDIS_URL);
  scheduleCleanupSessions(cleanupSessionsQueue).catch((err: unknown) => {
    logger.error({ err }, 'Failed to schedule cleanup-sessions job');
  });

  // rebuild per-user schedulers after a Redis wipe (best-effort)
  const syncQueueForRebuild = getSyncQueue(REDIS_URL);
  const windowRefreshQueueForRebuild = getWindowRefreshQueue(REDIS_URL);
  const subscribedSyncQueueForRebuild = getSubscribedSyncQueue(REDIS_URL);
  rebuildUserSchedulers(createRepository(db), syncQueueForRebuild, windowRefreshQueueForRebuild, subscribedSyncQueueForRebuild)
    .then((count) => {
      logger.info({ count }, 'Rebuilt per-user schedulers on boot');
    })
    .catch((err: unknown) => {
      logger.error({ err }, 'Failed to rebuild per-user schedulers on boot (non-fatal)');
    });

  resumePendingUserDeletions(createRepository(db), getCleanupAccountQueue(REDIS_URL))
    .then((count) => {
      logger.info({ count }, 'Resumed pending account deletions on boot');
    })
    .catch((err: unknown) => {
      logger.error({ err }, 'Failed to resume pending account deletions on boot (non-fatal)');
    });

  const workers = [
    worker,
    windowRefreshWorker,
    cleanupSyncHistoryWorker,
    cleanupNotificationsWorker,
    webhookRenewalWorker,
    webhookSubscribeWorker,
    webhookReauthorizeWorker,
    cleanupMappingWorker,
    resetMappingWorker,
    repointMappingWorker,
    cleanupAccountWorker,
    calendarRefreshWorker,
    needsReauthGaugeWorker,
    cleanupAuditEventsWorker,
    cleanupSessionsWorker,
    subscribedSyncWorker,
  ];

  // reconcile reauth notifications once at boot (best-effort, never crashes) so a
  // restart catches up any account whose flip→notify path was interrupted by a crash. The
  // needs-reauth-gauge job repeats this every 15 min during normal operation; the sweep's own
  // Redis lock (see notifications.ts) keeps this boot-time call and the job tick from racing.
  void reconcileReauthNotifications(db, getRedis(REDIS_URL));

  // Fire one heartbeat immediately on startup, then every 30 s (best-effort, never crashes)
  void writeHeartbeat();
  const heartbeatInterval = setInterval(() => {
    void writeHeartbeat();
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatInterval.unref();

  // Queue-depth observability: emit structured logs every 60 s and alert on threshold breaches
  const queueDepthInterval = startQueueDepthEmitter(REDIS_URL);

  // Webhook zero-delivery observability: warn + Sentry when no arrivals despite active subs
  const webhookZeroDeliveryInterval = startWebhookZeroDeliveryChecker(getRedis(REDIS_URL));

  const drainWorkers = async (timeoutMs: number): Promise<boolean> => {
    const timeoutPromise = new Promise<typeof TIMEOUT>((r) => {
      const timer = setTimeout(() => {
        r(TIMEOUT);
      }, timeoutMs);
      timer.unref();
    });
    const result = await Promise.race([
      Promise.all(workers.map(w => w.close())),
      timeoutPromise,
    ]);
    return result !== TIMEOUT;
  };

  const shutdown = async (signal: string): Promise<void> => {
    isShuttingDown = true;
    logger.info(`Received ${signal}; shutting down gracefully...`);
    process.off('SIGINT', sigintHandler);
    process.off('SIGTERM', sigtermHandler);
    clearInterval(heartbeatInterval);
    clearInterval(queueDepthInterval);
    clearInterval(webhookZeroDeliveryInterval);

    const drained = await drainWorkers(60_000);
    if (!drained) {
      logger.warn('Worker close timed out after 60 s; forcing exit');
    }

    await Sentry.close(2000);
    process.exit(drained ? 0 : 1);
  };

  const sigintHandler = (): void => {
    void shutdown('SIGINT');
  };
  const sigtermHandler = (): void => {
    void shutdown('SIGTERM');
  };

  process.once('SIGINT', sigintHandler);
  process.once('SIGTERM', sigtermHandler);

  // Both use `.on` (not `.once`) — a transient Redis error must not consume the listener,
  // since the process keeps running and a later, genuinely fatal error still needs to be caught.
  process.on('unhandledRejection', createUnhandledRejectionHandler(drainWorkers));
  process.on('uncaughtException', createUncaughtExceptionHandler(drainWorkers));

  logger.info('Sync, window-refresh, subscribed-sync, cleanup-sync-history, cleanup-notifications, cleanup-audit-events, cleanup-sessions, webhook-renew, webhook-subscribe, webhook-reauthorize, cleanup-mapping, reset-mapping, repoint-mapping, cleanup-account, calendar-refresh, and needs-reauth-gauge workers started; waiting for jobs from Redis queue');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
