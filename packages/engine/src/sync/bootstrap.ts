// re-upsert per-user BullMQ schedulers on engine boot so a Redis
// wipe never silently stops sync for existing users.
import type { createRepository } from '../db/repository.js';
import { isPollOnlySource } from '@calcloak/shared/calendarHelpers';
import logger from '../lib/logger.js';
import type { CleanupAccountQueue, SubscribedSyncQueue, SyncQueue, WindowRefreshQueue } from './queue.js';
import {
  SUBSCRIBED_POLL_INTERVAL_MS,
  SYNC_POLL_INTERVAL_MS,
  enqueueCleanupAccount,
  enqueueWindowRefreshOnce,
  scheduleUserSubscribedSync,
  scheduleUserSync,
  scheduleUserWindowRefresh,
  windowRefreshStaggerMs,
} from './queue.js';

type Repo = ReturnType<typeof createRepository>;

/** Users whose last window-refresh is older than this threshold get a catch-up job on boot. */
const WINDOW_REFRESH_CATCHUP_THRESHOLD_MS = 36 * 60 * 60 * 1000;

/**
 * Re-upsert sync + window-refresh schedulers for every user that has at least
 * one active sync mapping. upsertJobScheduler is idempotent — safe on every
 * boot. Returns the number of users whose schedulers were (re)established.
 *
 * Also enqueues a one-shot catch-up window-refresh job for any user whose
 * last_window_refresh_at is null or older than 36 h, so a deploy gap never
 * leaves a user stale beyond ~36 h.
 *
 * Best-effort: a failure for one user is logged and skipped; it never aborts
 * the loop or crashes the boot sequence.
 */
export async function rebuildUserSchedulers(
  repo: Repo,
  syncQueue: SyncQueue,
  windowRefreshQueue: WindowRefreshQueue,
  subscribedSyncQueue?: SubscribedSyncQueue,
): Promise<number> {
  const users = await repo.getUsersWithActiveMappingsAndLastRefresh();
  let rebuilt = 0;
  const now = Date.now();
  for (const { userId, lastWindowRefreshAt } of users) {
    try {
      await scheduleUserSync(syncQueue, userId, SYNC_POLL_INTERVAL_MS);
      await scheduleUserWindowRefresh(windowRefreshQueue, userId, windowRefreshStaggerMs(userId));

      // Upsert subscribed-sync scheduler only when the user has at least one poll-only-source mapping
      if (subscribedSyncQueue) {
        const mappings = await repo.getMappingsByUserId(userId);
        const hasPollOnly = mappings.some(m => isPollOnlySource(m.sourceCalendar));
        if (hasPollOnly) {
          await scheduleUserSubscribedSync(subscribedSyncQueue, userId, SUBSCRIBED_POLL_INTERVAL_MS);
        }
      }

      const isStale = lastWindowRefreshAt === null
        || (now - new Date(lastWindowRefreshAt).getTime()) > WINDOW_REFRESH_CATCHUP_THRESHOLD_MS;
      if (isStale) {
        try {
          await enqueueWindowRefreshOnce(windowRefreshQueue, userId);
          logger.info({ userId, lastWindowRefreshAt }, 'rebuildUserSchedulers: enqueued catch-up window-refresh (stale)');
        }
        catch (catchUpErr) {
          logger.warn({ userId, err: catchUpErr }, 'rebuildUserSchedulers: failed to enqueue catch-up window-refresh (non-fatal)');
        }
      }

      rebuilt++;
    }
    catch (err) {
      logger.error({ err, userId }, 'rebuildUserSchedulers: failed to rebuild schedulers for user (skipping)');
    }
  }
  return rebuilt;
}

/** Re-queues unfinished user deletions on boot so a Redis wipe can't strand one. */
export async function resumePendingUserDeletions(repo: Repo, cleanupAccountQueue: CleanupAccountQueue): Promise<number> {
  const userIds = await repo.getUserIdsByStatus('deleting');
  for (const userId of userIds) {
    try {
      const accountIds = await repo.getAllAccountIdsByUserId(userId);
      if (accountIds.length === 0) {
        await repo.finalizeUserDeletion(userId);
        continue;
      }
      for (const accountId of accountIds) {
        await enqueueCleanupAccount(cleanupAccountQueue, accountId, userId);
      }
    }
    catch (err) {
      logger.error({ err, userId }, 'resumePendingUserDeletions: failed to resume deletion for user (skipping)');
    }
  }
  return userIds.length;
}
