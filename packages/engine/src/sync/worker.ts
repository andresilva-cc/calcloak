import { Worker } from 'bullmq';
import * as Sentry from '@sentry/node';
import { isTransientNetworkError } from '@calcloak/shared/errorCode';

import { db } from '../db/index.js';
import { createRepository } from '../db/repository.js';
import { getBullmqConnection, getRedis } from '@calcloak/shared/redis';
import logger from '../lib/logger.js';
import { recordTransientNetworkError } from '../observability/transientErrorEscalation.js';
import { runSyncCycle, runSubscribedSyncCycle, runWindowRefreshCycle } from './scheduler.js';
import { runWebhookRenewal, ensureSubscriptionForCalendar, reauthorizeSubscriptionForId } from './webhooks.js';
import { finalizeUserDeletionIfComplete, runCleanupForMapping, runCleanupForAccount, runResetForMapping, runRepointForMapping } from './cleanup.js';
import { runCalendarRefresh } from './calendarRefresh.js';
import { NeedsReauthError } from '../auth/tokenManager.js';
import { emitNeedsReauthGauge } from './gauge.js';
import { reconcileReauthNotifications } from './notifications.js';

// deploy migration-window race; self-heals next daily run.
function isUndefinedTableError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '42P01';
}

// Lock duration constants — BullMQ default is 30 s, too short for long-running jobs.
// Stale lock → double-run risk, so set these conservatively based on expected job duration.
const LOCK_5MIN = 5 * 60 * 1000;
const LOCK_2MIN = 2 * 60 * 1000;
const LOCK_10MIN = 10 * 60 * 1000;

// Per-user cycle lock in runSyncCycle guards per-user serialization, so it is safe to
// run multiple jobs concurrently across different users. Configurable for operational tuning.
const _rawConcurrency = Number(process.env['SYNC_WORKER_CONCURRENCY']);
const SYNC_WORKER_CONCURRENCY = Number.isInteger(_rawConcurrency) && _rawConcurrency > 0 ? _rawConcurrency : 10;

export function createSyncWorker(redisUrl: string): Worker {
  const redis = getRedis(redisUrl);
  const worker = new Worker<{ userId: string; trigger?: 'poll' | 'webhook' | 'manual'; requestId?: string }>(
    'sync',
    async (job) => {
      const { userId, trigger, requestId } = job.data;
      // When the job was enqueued from a request context, build a child logger with the
      // originating requestId so all log lines for this job share the trace. Other job
      // types can adopt the same optional field later.
      const jobLogger = requestId ? logger.child({ requestId }) : logger;
      jobLogger.info({ userId, jobId: job.id }, 'Processing sync job');
      try {
        await runSyncCycle(userId, db, trigger ?? 'poll', redis);
      }
      catch (err) {
        jobLogger.error({ userId, jobId: job.id, err }, 'Sync job failed');
        throw err;
      }
    },
    { connection: getBullmqConnection(redisUrl), concurrency: SYNC_WORKER_CONCURRENCY, lockDuration: LOCK_5MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, userId: job?.data.userId, err }, 'Sync job marked as failed');
    Sentry.withScope((scope) => {
      scope.setUser({ id: job?.data.userId });
      Sentry.captureException(err);
    });
  });

  return worker;
}

export function createWindowRefreshWorker(redisUrl: string): Worker {
  const redis = getRedis(redisUrl);
  const worker = new Worker<{ userId: string }>(
    'window-refresh',
    async (job) => {
      const { userId } = job.data;
      logger.info({ userId, jobId: job.id }, 'Processing window-refresh job');
      try {
        await runWindowRefreshCycle(userId, db, redis);
      }
      catch (err) {
        logger.error({ userId, jobId: job.id, err }, 'Window-refresh job failed');
        throw err;
      }
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 5, lockDuration: LOCK_5MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ window-refresh worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error(
      { jobId: job?.id, userId: job?.data.userId, err },
      'Window-refresh job marked as failed',
    );
    Sentry.withScope((scope) => {
      scope.setUser({ id: job?.data.userId });
      Sentry.captureException(err);
    });
  });

  return worker;
}

const SYNC_HISTORY_MAX_ROWS = 200;
const SYNC_HISTORY_RETENTION_DAYS = 14;
const NOTIFICATIONS_MAX_AGE_DAYS = 90;
// Audit events are kept for exactly 1 year (setFullYear avoids month-end overflow)
const AUDIT_EVENTS_RETENTION_YEARS = 1;

export function createCleanupNotificationsWorker(redisUrl: string): Worker {
  const worker = new Worker<Record<string, never>>(
    'cleanup-notifications',
    async (job) => {
      logger.info({ jobId: job.id }, 'Processing cleanup-notifications job');
      try {
        const repo = createRepository(db);
        const threshold = new Date(Date.now() - NOTIFICATIONS_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
        await repo.pruneNotifications(threshold);
        logger.info({ jobId: job.id }, 'cleanup-notifications job complete');
      }
      catch (err) {
        logger.error({ jobId: job.id, err }, 'cleanup-notifications job failed');
        throw err;
      }
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 1, lockDuration: LOCK_2MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ cleanup-notifications worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err }, 'cleanup-notifications job marked as failed');
    Sentry.captureException(err);
  });

  return worker;
}

export function createCleanupAuditEventsWorker(redisUrl: string): Worker {
  const worker = new Worker<Record<string, never>>(
    'cleanup-audit-events',
    async (job) => {
      logger.info({ jobId: job.id }, 'Processing cleanup-audit-events job');
      try {
        const repo = createRepository(db);
        const threshold = new Date();
        threshold.setFullYear(threshold.getFullYear() - AUDIT_EVENTS_RETENTION_YEARS);
        await repo.pruneAuditEvents(threshold);
        logger.info({ jobId: job.id }, 'cleanup-audit-events job complete');
      }
      catch (err) {
        if (isUndefinedTableError(err)) {
          logger.warn({ jobId: job.id }, 'cleanup-audit-events: audit_events table not present yet (migration window); skipping');
          return;
        }
        logger.error({ jobId: job.id, err }, 'cleanup-audit-events job failed');
        throw err;
      }
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 1, lockDuration: LOCK_10MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ cleanup-audit-events worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err }, 'cleanup-audit-events job marked as failed');
    Sentry.captureException(err);
  });

  return worker;
}

export function createCleanupSessionsWorker(redisUrl: string): Worker {
  const worker = new Worker<Record<string, never>>(
    'cleanup-sessions',
    async (job) => {
      logger.info({ jobId: job.id }, 'Processing cleanup-sessions job');
      try {
        const repo = createRepository(db);
        await repo.pruneExpiredSessions(new Date());
        logger.info({ jobId: job.id }, 'cleanup-sessions job complete');
      }
      catch (err) {
        logger.error({ jobId: job.id, err }, 'cleanup-sessions job failed');
        throw err;
      }
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 1, lockDuration: LOCK_2MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ cleanup-sessions worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err }, 'cleanup-sessions job marked as failed');
    Sentry.captureException(err);
  });

  return worker;
}

export function createWebhookRenewalWorker(redisUrl: string): Worker {
  const redis = getRedis(redisUrl);
  const worker = new Worker<Record<string, never>>(
    'webhook-renew',
    async (job) => {
      logger.info({ jobId: job.id }, 'Processing webhook-renew job');
      try {
        await runWebhookRenewal(db, redis);
      }
      catch (err) {
        logger.error({ jobId: job.id, err }, 'Webhook renewal job failed');
        throw err;
      }
      logger.info({ jobId: job.id }, 'Webhook renewal job complete');
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 10, lockDuration: LOCK_10MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ webhook-renew worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err }, 'webhook-renew job marked as failed');
    Sentry.captureException(err);
  });

  return worker;
}

export function createWebhookSubscribeWorker(redisUrl: string): Worker {
  const redis = getRedis(redisUrl);
  const worker = new Worker<{ sourceCalendarId: string; force?: boolean }>(
    'webhook-subscribe',
    async (job) => {
      const { sourceCalendarId, force } = job.data;
      logger.info({ jobId: job.id, sourceCalendarId, force }, 'Processing webhook-subscribe job');
      try {
        await ensureSubscriptionForCalendar(sourceCalendarId, db, redis, force);
      }
      catch (err) {
        logger.error({ jobId: job.id, sourceCalendarId, err }, 'Webhook subscribe job failed');
        throw err;
      }
      logger.info({ jobId: job.id, sourceCalendarId }, 'Webhook subscribe job complete');
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 10, lockDuration: LOCK_2MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ webhook-subscribe worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err }, 'webhook-subscribe job marked as failed');
    Sentry.captureException(err);
  });

  return worker;
}

export function createCleanupMappingWorker(redisUrl: string): Worker {
  const redis = getRedis(redisUrl);
  const worker = new Worker<{ syncMappingId: string; userId: string }>(
    'cleanup-mapping',
    async (job) => {
      const { syncMappingId, userId } = job.data;
      logger.info({ mappingId: syncMappingId, userId, jobId: job.id }, 'Processing cleanup-mapping job');
      try {
        await runCleanupForMapping(syncMappingId, db, userId, false, redis);
      }
      catch (err) {
        logger.error({ mappingId: syncMappingId, userId, jobId: job.id, err }, 'cleanup-mapping job failed');
        throw err;
      }
      logger.info({ mappingId: syncMappingId, userId, jobId: job.id }, 'cleanup-mapping job complete');
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 1, lockDuration: LOCK_10MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ cleanup-mapping worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    // Log key is `mappingId` (standardized across all workers); the value comes from
    // `job.data.syncMappingId` — the unchanged BullMQ payload field name.
    logger.error({ jobId: job?.id, mappingId: job?.data.syncMappingId, err }, 'cleanup-mapping job marked as failed');
    Sentry.withScope((scope) => {
      scope.setUser({ id: job?.data.userId });
      Sentry.captureException(err);
    });
  });

  return worker;
}

export function createResetMappingWorker(redisUrl: string): Worker {
  const redis = getRedis(redisUrl);
  const worker = new Worker<{ syncMappingId: string; userId: string }>(
    'reset-mapping',
    async (job) => {
      const { syncMappingId, userId } = job.data;
      logger.info({ mappingId: syncMappingId, userId, jobId: job.id }, 'Processing reset-mapping job');
      try {
        await runResetForMapping(syncMappingId, db, userId, redis);
      }
      catch (err) {
        logger.error({ mappingId: syncMappingId, userId, jobId: job.id, err }, 'reset-mapping job failed');
        throw err;
      }
      logger.info({ mappingId: syncMappingId, userId, jobId: job.id }, 'reset-mapping job complete');
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 1, lockDuration: LOCK_10MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ reset-mapping worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, mappingId: job?.data.syncMappingId, err }, 'reset-mapping job marked as failed');
    Sentry.withScope((scope) => {
      scope.setUser({ id: job?.data.userId });
      Sentry.captureException(err);
    });
  });

  return worker;
}

export function createRepointMappingWorker(redisUrl: string): Worker {
  const redis = getRedis(redisUrl);
  const worker = new Worker<{
    syncMappingId: string;
    userId: string;
    oldSourceCalendarId: string;
    oldDestinationCalendarId: string;
    oldBidirectional: boolean;
    newSourceCalendarId: string;
    newDestinationCalendarId: string;
    newBidirectional: boolean;
  }>(
    'repoint-mapping',
    async (job) => {
      const { syncMappingId, userId, ...rest } = job.data;
      logger.info({ mappingId: syncMappingId, userId, jobId: job.id }, 'Processing repoint-mapping job');
      try {
        await runRepointForMapping({ syncMappingId, userId, ...rest }, db, redis);
      }
      catch (err) {
        logger.error({ mappingId: syncMappingId, userId, jobId: job.id, err }, 'repoint-mapping job failed');
        throw err;
      }
      logger.info({ mappingId: syncMappingId, userId, jobId: job.id }, 'repoint-mapping job complete');
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 1, lockDuration: LOCK_10MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ repoint-mapping worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, mappingId: job?.data.syncMappingId, err }, 'repoint-mapping job marked as failed');
    Sentry.withScope((scope) => {
      scope.setUser({ id: job?.data.userId });
      Sentry.captureException(err);
    });
  });

  return worker;
}

export function createCleanupAccountWorker(redisUrl: string): Worker {
  const redis = getRedis(redisUrl);
  const worker = new Worker<{ accountId: string; userId: string }>(
    'cleanup-account',
    async (job) => {
      const { accountId, userId } = job.data;
      logger.info({ accountId, userId, jobId: job.id }, 'Processing cleanup-account job');
      try {
        await runCleanupForAccount(accountId, userId, db, redis);
      }
      catch (err) {
        const isFinalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
        const repo = createRepository(db);
        if (!isFinalAttempt || (await repo.getUserStatus(userId)) !== 'deleting') {
          logger.error({ accountId, userId, jobId: job.id, err }, 'cleanup-account job failed');
          throw err;
        }
        // Account deletion must finish even if block removal keeps failing: drop the data anyway.
        logger.error({ accountId, userId, jobId: job.id, err }, 'cleanup-account failed on final attempt during user deletion; deleting account data without removing remaining busy blocks');
        Sentry.captureException(err);
        await repo.hardDeleteAccount(accountId);
      }
      await finalizeUserDeletionIfComplete(userId, db);
      logger.info({ accountId, userId, jobId: job.id }, 'cleanup-account job complete');
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 1, lockDuration: LOCK_10MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ cleanup-account worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, accountId: job?.data.accountId, err }, 'cleanup-account job marked as failed');
    Sentry.withScope((scope) => {
      scope.setUser({ id: job?.data.userId });
      Sentry.captureException(err);
    });
  });

  return worker;
}

export function createWebhookReauthorizeWorker(redisUrl: string): Worker {
  const redis = getRedis(redisUrl);
  const worker = new Worker<{ subscriptionId: string }>(
    'webhook-reauthorize',
    async (job) => {
      const { subscriptionId } = job.data;
      logger.info({ jobId: job.id, subscriptionId }, 'Processing webhook-reauthorize job');
      try {
        await reauthorizeSubscriptionForId(subscriptionId, db, redis);
      }
      catch (err) {
        logger.error({ jobId: job.id, subscriptionId, err }, 'webhook-reauthorize job failed');
        throw err;
      }
      logger.info({ jobId: job.id, subscriptionId }, 'webhook-reauthorize job complete');
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 10, lockDuration: LOCK_2MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ webhook-reauthorize worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, subscriptionId: job?.data.subscriptionId, err }, 'webhook-reauthorize job marked as failed');
    Sentry.captureException(err);
  });

  return worker;
}

export function createCalendarRefreshWorker(redisUrl: string): Worker {
  const redis = getRedis(redisUrl);
  const worker = new Worker<{ accountId: string }>(
    'calendar-refresh',
    async (job) => {
      const { accountId } = job.data;
      logger.info({ accountId, jobId: job.id }, 'Processing calendar-refresh job');
      try {
        await runCalendarRefresh(accountId, db, redis);
      }
      catch (err) {
        if (err instanceof NeedsReauthError) {
          // Expected terminal state — account already marked needs_reauth. Log and complete normally.
          logger.warn({ accountId, jobId: job.id }, 'calendar-refresh: account needs re-auth; completing job without retry');
          return;
        }
        logger.error({ accountId, jobId: job.id, err }, 'calendar-refresh job failed');
        throw err;
      }
      logger.info({ accountId, jobId: job.id }, 'calendar-refresh job complete');
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 10, lockDuration: LOCK_2MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ calendar-refresh worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, accountId: job?.data.accountId, err }, 'calendar-refresh job marked as failed');
    Sentry.captureException(err);
  });

  return worker;
}

export function createNeedsReauthGaugeWorker(redisUrl: string): Worker {
  const redis = getRedis(redisUrl);
  const worker = new Worker<Record<string, never>>(
    'needs-reauth-gauge',
    async (job) => {
      logger.info({ jobId: job.id }, 'Processing needs-reauth-gauge job');
      try {
        await emitNeedsReauthGauge(db);
        // piggy-back the reauth-notification reconciliation sweep on this existing
        // 15-min needs_reauth job; reconcileReauthNotifications fails open internally so it
        // can never turn this job "failed" on its own. Its own Redis lock guards against
        // overlapping with the boot-time call in index.ts (or another engine instance).
        await reconcileReauthNotifications(db, redis);
        logger.info({ jobId: job.id }, 'needs-reauth-gauge job complete');
      }
      catch (err) {
        logger.error({ jobId: job.id, err }, 'needs-reauth-gauge job failed');
        throw err;
      }
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 1, lockDuration: LOCK_2MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ needs-reauth-gauge worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err }, 'needs-reauth-gauge job marked as failed');
    Sentry.captureException(err);
  });

  return worker;
}

export function createSubscribedSyncWorker(redisUrl: string): Worker {
  const redis = getRedis(redisUrl);
  const worker = new Worker<{ userId: string }>(
    'subscribed-sync',
    async (job) => {
      const { userId } = job.data;
      logger.info({ userId, jobId: job.id }, 'Processing subscribed-sync job');
      try {
        await runSubscribedSyncCycle(userId, db, redis);
      }
      catch (err) {
        logger.error({ userId, jobId: job.id, err }, 'Subscribed-sync job failed');
        throw err;
      }
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 5, lockDuration: LOCK_10MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ subscribed-sync worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error(
      { jobId: job?.id, userId: job?.data.userId, err },
      'Subscribed-sync job marked as failed',
    );
    Sentry.withScope((scope) => {
      scope.setUser({ id: job?.data.userId });
      Sentry.captureException(err);
    });
  });

  return worker;
}

export function createCleanupSyncHistoryWorker(redisUrl: string): Worker {
  const worker = new Worker<Record<string, never>>(
    'cleanup-sync-history',
    async (job) => {
      logger.info({ jobId: job.id }, 'Processing cleanup-sync-history job');
      const repo = createRepository(db);
      const allMappings = await repo.getAllSyncMappings();
      const ageCutoff = new Date(Date.now() - SYNC_HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000);
      let pruned = 0;
      for (const mapping of allMappings) {
        try {
          await repo.pruneSyncHistoryOlderThan(mapping.id, ageCutoff);
          await repo.pruneSyncHistory(mapping.id, SYNC_HISTORY_MAX_ROWS);
          pruned++;
        }
        catch (err) {
          logger.error({ mappingId: mapping.id, err }, 'Failed to prune sync history for mapping; continuing');
        }
      }
      logger.info({ jobId: job.id, mappingsPruned: pruned }, 'cleanup-sync-history job complete');
    },
    { connection: getBullmqConnection(redisUrl), concurrency: 1, lockDuration: LOCK_10MIN },
  );

  worker.on('error', (err) => {
    logger.error({ err }, 'BullMQ cleanup-sync-history worker error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err }, 'cleanup-sync-history job marked as failed');
    Sentry.captureException(err);
  });

  return worker;
}
