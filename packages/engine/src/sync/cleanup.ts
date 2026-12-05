import { randomUUID } from 'node:crypto';

import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Redis } from 'ioredis';

import { createRepository } from '../db/repository.js';
import logger from '../lib/logger.js';
import { GoogleCalendarProvider } from '../providers/google.js';
import { MicrosoftCalendarProvider } from '../providers/microsoft.js';
import type { CalendarProvider } from '../providers/types.js';
import { NeedsReauthError, ensureValidToken, makeTokensRefreshedCallback } from '../auth/tokenManager.js';
import { isPollOnlySource, shouldSubscribeWebhook } from '@calcloak/shared/calendarHelpers';
import { createNotification } from './notifications.js';
import { SUBSCRIBED_POLL_INTERVAL_MS, enqueueCalendarSync, enqueueWebhookSubscribe, getSubscribedSyncQueue, getSyncQueue, getWebhookSubscribeQueue, getWindowRefreshQueue, removeUserSubscribedSync, removeUserSync, removeUserWindowRefresh, scheduleUserSubscribedSync } from './queue.js';
import type * as schema from '../db/schema.js';

type Db = PostgresJsDatabase<typeof schema>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

// Must match scheduler.ts SYNC_CYCLE_LOCK_MS (5 min) so the repoint holds the
// lock for at most the same duration a sync cycle would.
const REPOINT_CYCLE_LOCK_MS = 300_000;
const SYNC_CYCLE_LOCK_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

// includeDisconnected: delete paths may use a disconnected account's tokens; reset/repoint may not.
async function buildProvider(accountId: string, repo: ReturnType<typeof createRepository>, db: Db, redis: Redis | null, includeDisconnected = false): Promise<CalendarProvider | null> {
  const account = includeDisconnected
    ? await repo.getAccountByIdIncludingDisconnected(accountId)
    : await repo.getAccountById(accountId);
  if (!account) {
    logger.error({ accountId }, 'Account not found; cannot build provider for cleanup');
    return null;
  }

  try {
    const validToken = await ensureValidToken(account, repo, db, redis, { includeDisconnected });
    if (validToken.provider === 'google') {
      return new GoogleCalendarProvider(
        validToken.client,
        makeTokensRefreshedCallback(repo, account.id, account.email, 'cleanup'),
      );
    }
    return new MicrosoftCalendarProvider(validToken.accessToken);
  }
  catch (err) {
    if (err instanceof NeedsReauthError) {
      logger.warn({ accountId }, 'Account needs re-authentication; cannot clean up its event links');
    }
    else {
      logger.error({ accountId, err }, 'Unexpected error during token validation for cleanup');
    }
    return null;
  }
}

/**
 * Deletes all destination busy blocks for a mapping's event links via the
 * calendar provider API (both forward and reverse directions).
 *
 * - 404 responses are silently skipped (event already gone).
 * - Other errors are logged at WARN and deletion continues.
 * - Throttled to ~10 deletes/second.
 *
 * Does NOT delete event links, write history, or modify the mapping row.
 * Callers are responsible for those steps.
 */
export async function removeBusyBlocksForMapping(
  syncMappingId: string,
  db: Db,
  redis: Redis | null,
  includeDisconnected = false,
): Promise<{ deletedCount: number; failedCount: number }> {
  const repo = createRepository(db);

  const mapping = await repo.getSyncMappingById(syncMappingId);
  if (!mapping) {
    logger.error({ syncMappingId }, 'Sync mapping not found during busy-block removal');
    return { deletedCount: 0, failedCount: 0 };
  }

  const dstCal = await repo.getCalendarById(mapping.destinationCalendarId);
  if (!dstCal) {
    logger.error({ syncMappingId, destinationCalendarId: mapping.destinationCalendarId }, 'Destination calendar not found during busy-block removal');
    return { deletedCount: 0, failedCount: 0 };
  }

  const srcCal = await repo.getCalendarById(mapping.sourceCalendarId);

  const dstProvider = await buildProvider(dstCal.accountId, repo, db, redis, includeDisconnected);
  const srcProvider = srcCal ? await buildProvider(srcCal.accountId, repo, db, redis, includeDisconnected) : null;

  const links = await repo.getEventLinksByMappingId(syncMappingId);

  let failedCount = 0;
  let deletedCount = 0;

  for (const link of links) {
    const isReverse = link.direction === 'reverse';
    const provider = isReverse ? srcProvider : dstProvider;
    const calendarExternalId = isReverse ? srcCal?.externalId : dstCal.externalId;

    if (!provider || !calendarExternalId) {
      logger.warn(
        { syncMappingId, eventLinkId: link.id, direction: link.direction },
        'No provider available for busy-block removal; skipping API delete',
      );
      continue;
    }

    try {
      await provider.deleteBusyBlock({ calendarId: calendarExternalId, eventId: link.destinationEventId });
      deletedCount++;
    }
    catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 404) {
        deletedCount++;
      }
      else {
        logger.warn(
          { syncMappingId, eventLinkId: link.id, eventId: link.destinationEventId, err },
          'Failed to delete busy block during removal; continuing',
        );
        failedCount++;
      }
    }

    // Throttle to ~10 deletes/second to avoid Google Calendar API 403 rate-limit errors
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100);
    });
  }

  return { deletedCount, failedCount };
}

/**
 * Runs cleanup for a single sync mapping:
 * 1. Fetches all EVENT_LINK rows for the mapping (both directions).
 * 2. For each link, calls deleteBusyBlock on the destination calendar provider.
 *    - 404 errors are silently skipped (event already gone).
 *    - Other errors are logged at WARN and cleanup continues.
 * 3. Deletes all EVENT_LINK rows for the mapping from the database.
 * 4. If any deletions failed and suppressNotification is false, inserts a partial-failure NOTIFICATION.
 * 5. Writes a SYNC_HISTORY row with trigger='manual'.
 *
 * Returns `{ failedCount: number }` — 0 means full success.
 *
 * @param suppressNotification - When true, skip per-mapping partial-failure notification.
 *   Used by runCleanupForAccount which emits one consolidated notification instead.
 */
export async function runCleanupForMapping(
  syncMappingId: string,
  db: Db,
  userId: string,
  suppressNotification = false,
  redis: Redis | null = null,
): Promise<{ failedCount: number }> {
  const repo = createRepository(db);
  const startedAt = new Date();

  const mapping = await repo.getSyncMappingById(syncMappingId);
  if (!mapping) {
    logger.error({ syncMappingId }, 'Sync mapping not found during cleanup');
    return { failedCount: 0 };
  }

  const dstCal = await repo.getCalendarById(mapping.destinationCalendarId);
  if (!dstCal) {
    logger.error({ syncMappingId, destinationCalendarId: mapping.destinationCalendarId }, 'Destination calendar not found during cleanup');
    return { failedCount: 0 };
  }

  const { deletedCount, failedCount } = await removeBusyBlocksForMapping(syncMappingId, db, redis, true);

  // Delete all EVENT_LINK rows for this mapping from the database
  await repo.deleteEventLinksForMapping(syncMappingId);

  const total = deletedCount + failedCount;
  logger.info(
    { syncMappingId, total, deletedCount, failedCount },
    'Cleanup for mapping complete',
  );

  const completedAt = new Date();

  // Write SYNC_HISTORY row BEFORE hard-deleting the mapping.
  // The sync_history table has a FK on sync_mapping_id — writing after deletion
  // would violate the FK constraint and crash.
  const historyDirection = 'forward';
  try {
    await repo.insertSyncHistory({
      syncMappingId,
      direction: historyDirection,
      trigger: 'manual',
      eventsProcessed: total,
      eventsCreated: 0,
      eventsUpdated: 0,
      eventsDeleted: deletedCount,
      outcome: failedCount === 0 ? 'success' : 'failed',
      errorSummary: failedCount > 0 ? 'cleanup_partial_failure' : null,
      startedAt,
      completedAt,
    });
  }
  catch (histErr) {
    logger.error({ syncMappingId, err: histErr }, 'Failed to record sync history for cleanup; non-fatal');
  }

  // Hard-delete the SYNC_MAPPING row itself after all dependent rows have been written
  await repo.hardDeleteSyncMapping(syncMappingId);
  logger.debug({ syncMappingId }, 'Sync mapping hard-deleted after cleanup');

  // Remove BullMQ schedulers when this was the user's last mapping.
  // Also remove the subscribed-sync scheduler when the user's last poll-only-source
  // mapping is gone, even if other (writable) mappings remain — the hourly poll
  // would otherwise idle pointlessly on every tick.
  try {
    const remainingMappings = await repo.getMappingsByUserId(userId);
    const hasMore = remainingMappings.length > 0;
    const hasPollOnly = remainingMappings.some(m => isPollOnlySource(m.sourceCalendar));
    const redisUrl = process.env['REDIS_URL'] ?? '';

    if (!hasMore) {
      const syncQueue = getSyncQueue(redisUrl);
      await removeUserSync(syncQueue, userId);
      const windowRefreshQueue = getWindowRefreshQueue(redisUrl);
      await removeUserWindowRefresh(windowRefreshQueue, userId);
      const subscribedSyncQueue = getSubscribedSyncQueue(redisUrl);
      await removeUserSubscribedSync(subscribedSyncQueue, userId);
      logger.info({ userId }, 'Removed BullMQ schedulers — user has no remaining sync mappings');
    }
    else if (!hasPollOnly) {
      // User still has writable mappings but no poll-only ones — remove the stale hourly scheduler
      const subscribedSyncQueue = getSubscribedSyncQueue(redisUrl);
      await removeUserSubscribedSync(subscribedSyncQueue, userId);
      logger.info({ userId }, 'Removed subscribed-sync scheduler — user has no remaining poll-only-source mappings');
    }
  }
  catch (schedulerErr) {
    logger.error({ syncMappingId, userId, err: schedulerErr }, 'Failed to remove BullMQ schedulers after cleanup; non-fatal');
  }

  // If any deletions failed, create a partial-failure notification (unless suppressed by caller)
  if (failedCount > 0 && !suppressNotification) {
    try {
      const dstAccount = await repo.getAccountById(dstCal.accountId);
      await createNotification(db, {
        userId,
        severity: 'warning',
        title: 'notifications.cleanup_partial_title',
        description: 'notifications.cleanup_partial_body',
        params: { email: dstAccount?.email ?? dstCal.name },
        actionLabel: 'notifications.action_view_mappings',
        actionUrl: '/mappings',
      });
    }
    catch (notifErr) {
      logger.error({ syncMappingId, userId, err: notifErr }, 'Failed to create cleanup partial-failure notification; non-fatal');
    }
  }

  return { failedCount };
}

/**
 * Resets a sync mapping to a clean initial-sync state:
 * 1. Removes all destination busy blocks via the provider API (404-tolerant, throttled).
 * 2. In a single transaction: deletes EVENT_LINK rows, clears syncTokens, clears pause state.
 * 3. Re-enqueues a calendar sync so the initial sync runs promptly.
 *
 * The mapping row itself is NOT deleted and user schedulers are NOT removed.
 */
export async function runResetForMapping(
  syncMappingId: string,
  db: Db,
  userId: string,
  redis: Redis | null = null,
): Promise<void> {
  const repo = createRepository(db);

  const mapping = await repo.getSyncMappingById(syncMappingId);
  if (!mapping) {
    logger.error({ syncMappingId }, 'Sync mapping not found during reset; nothing to do');
    return;
  }

  // Soft-delete guard: if the mapping is being deleted, do not remove blocks or clear tokens.
  // A /reset racing a /cleanup must not clobber the source calendar's shared syncToken.
  if (mapping.deletedAt) {
    logger.info({ syncMappingId }, 'Sync mapping is soft-deleted; skipping reset');
    return;
  }

  const srcCal = await repo.getCalendarById(mapping.sourceCalendarId);

  // 1. Remove busy blocks from the destination calendar (needs event links — must run before DB mutations)
  const { deletedCount, failedCount } = await removeBusyBlocksForMapping(syncMappingId, db, redis);
  logger.info({ syncMappingId, deletedCount, failedCount }, 'Busy blocks removed for reset');

  // 2. Atomically clear all DB state — if this throws, the BullMQ worker retries the whole job;
  //    removeBusyBlocksForMapping is 404-tolerant on retry so partial block removal is safe.
  await db.transaction(async (tx: Tx) => {
    const txRepo = createRepository(tx);
    await txRepo.deleteEventLinksForMapping(syncMappingId);
    if (srcCal) {
      // Source calendar syncToken is shared by all mappings on the same source calendar.
      // Clearing it forces sibling mappings to re-scan on their next cycle; the EventLink /
      // reconnect-dedup check prevents duplicate busy blocks from being created.
      await txRepo.updateCalendarSyncToken(srcCal.id, null);
    }
    await txRepo.updateSyncMappingReverseSyncToken(syncMappingId, null);
    await txRepo.clearPauseStateForReset(syncMappingId);
  });

  // 3. Enqueue an immediate sync — non-fatal: next poll will pick it up if this fails
  try {
    const redisUrl = process.env['REDIS_URL'] ?? '';
    const syncQueue = getSyncQueue(redisUrl);
    await enqueueCalendarSync(syncQueue, userId, { trigger: 'manual', priority: 1 });
    logger.info({ syncMappingId, userId }, 'Re-enqueued calendar sync after reset');
  }
  catch (enqueueErr) {
    logger.error({ syncMappingId, userId, err: enqueueErr }, 'Failed to enqueue sync after reset; next poll will pick it up');
  }

  logger.info({ syncMappingId, userId }, 'Reset for mapping complete');
}

export interface RepointParams {
  syncMappingId: string;
  userId: string;
  oldSourceCalendarId: string;
  oldDestinationCalendarId: string;
  oldBidirectional: boolean;
  newSourceCalendarId: string;
  newDestinationCalendarId: string;
  newBidirectional: boolean;
}

/**
 * Re-points a sync mapping to a new source/destination/bidirectional triple.
 *
 * Ordering guarantee (critical for correctness):
 * 1. Guard: skip if mapping is soft-deleted.
 * 2. Teardown against OLD config: removeBusyBlocksForMapping reads the STILL-OLD
 *    destinationCalendarId/sourceCalendarId from the row plus existing EventLinks.
 *    The row MUST NOT be flipped before this step.
 * 3. Atomic DB transaction:
 *    - deleteEventLinksForMapping
 *    - updateCalendarSyncToken(oldSource, null) — forces sibling mappings to re-scan
 *    - updateSyncMappingReverseSyncToken(id, null)
 *    - repointSyncMapping (flips src/dst/bidi, clears pause state)
 *    - updateCalendarSyncToken(newSource, null) — forces full initial scan on new source
 * 4. Best-effort webhook/subscribed-sync enqueue for the new source.
 * 5. Enqueue immediate sync.
 */
export async function runRepointForMapping(
  params: RepointParams,
  db: Db,
  redis: Redis | null = null,
): Promise<void> {
  const {
    syncMappingId,
    userId,
    oldSourceCalendarId,
    newSourceCalendarId,
    newDestinationCalendarId,
    newBidirectional,
  } = params;
  const repo = createRepository(db);

  const mapping = await repo.getSyncMappingById(syncMappingId);
  if (!mapping) {
    logger.error({ syncMappingId }, 'Sync mapping not found during repoint; nothing to do');
    return;
  }

  // Guard: if the mapping has been soft-deleted (e.g. concurrent cleanup), skip.
  if (mapping.deletedAt) {
    logger.info({ syncMappingId }, 'Sync mapping is soft-deleted; skipping repoint');
    return;
  }

  // Acquire the same per-user cycle lock the sync scheduler uses. This serializes teardown +
  // transaction against any running sync cycle, closing the window where a cycle started before
  // the API pause could recreate old-destination blocks concurrently.
  // Unlike withUserCycleLock in scheduler.ts, we THROW here instead of skipping —
  // BullMQ will retry the job shortly, after the cycle completes and releases the lock.
  const lockKey = `lock:sync-cycle:${userId}`;
  const lockToken = randomUUID();
  let lockAcquired = false;

  if (redis !== null) {
    const result = await redis.set(lockKey, lockToken, 'PX', REPOINT_CYCLE_LOCK_MS, 'NX');
    if (result === null) {
      throw new Error(`repoint cycle lock contention for user ${userId}: sync cycle is running; will retry`);
    }
    lockAcquired = true;
    logger.debug({ syncMappingId, userId }, 'Acquired cycle lock for repoint teardown');
  }
  else {
    logger.warn({ syncMappingId, userId }, 'Redis unavailable for repoint cycle lock; proceeding without lock');
  }

  try {
    // 1. Teardown against OLD config — must run BEFORE the row is flipped.
    //    removeBusyBlocksForMapping reads destinationCalendarId/sourceCalendarId from the DB row,
    //    which still points at the old calendars at this point.
    const { deletedCount, failedCount } = await removeBusyBlocksForMapping(syncMappingId, db, redis);
    logger.info({ syncMappingId, deletedCount, failedCount }, 'Busy blocks removed for repoint (old config)');

    // 2. Atomic DB transaction: delete links, null old+new syncTokens, flip the row.
    await db.transaction(async (tx: Tx) => {
      const txRepo = createRepository(tx);
      await txRepo.deleteEventLinksForMapping(syncMappingId);
      // Null old source syncToken — forces any sibling mapping on old source to re-scan.
      if (oldSourceCalendarId !== newSourceCalendarId) {
        await txRepo.updateCalendarSyncToken(oldSourceCalendarId, null);
      }
      await txRepo.updateSyncMappingReverseSyncToken(syncMappingId, null);
      // Flip the row (also clears pause state — the API paused it before enqueueing).
      await txRepo.repointSyncMapping(syncMappingId, newSourceCalendarId, newDestinationCalendarId, newBidirectional);
      // Null new source syncToken — forces full initial scan on the new source calendar.
      await txRepo.updateCalendarSyncToken(newSourceCalendarId, null);
    });
  }
  finally {
    if (lockAcquired && redis !== null) {
      await redis.eval(SYNC_CYCLE_LOCK_LUA, 1, lockKey, lockToken);
      logger.debug({ syncMappingId, userId }, 'Released cycle lock after repoint teardown');
    }
  }

  // 3. Best-effort: webhook / subscribed-sync scheduler for the new source calendar.
  try {
    const newSrcCal = await repo.getCalendarById(newSourceCalendarId);
    if (newSrcCal) {
      const redisUrl = process.env['REDIS_URL'] ?? '';
      const calendarInfo = { isWritable: newSrcCal.isWritable, calendarKind: newSrcCal.calendarKind };
      if (shouldSubscribeWebhook(calendarInfo)) {
        const webhookQueue = getWebhookSubscribeQueue(redisUrl);
        await enqueueWebhookSubscribe(webhookQueue, newSourceCalendarId);
      }
      else if (isPollOnlySource(calendarInfo)) {
        const subscribedQueue = getSubscribedSyncQueue(redisUrl);
        await scheduleUserSubscribedSync(subscribedQueue, userId, SUBSCRIBED_POLL_INTERVAL_MS);
      }
    }
  }
  catch (webhookErr) {
    logger.warn({ syncMappingId, newSourceCalendarId, err: webhookErr }, 'Failed to enqueue webhook/subscribed-sync for new source after repoint; renewal will recover');
  }

  // 4. Enqueue an immediate sync — non-fatal: next poll will pick it up if this fails.
  try {
    const redisUrl = process.env['REDIS_URL'] ?? '';
    const syncQueue = getSyncQueue(redisUrl);
    await enqueueCalendarSync(syncQueue, userId, { trigger: 'manual', priority: 1 });
    logger.info({ syncMappingId, userId }, 'Re-enqueued calendar sync after repoint');
  }
  catch (enqueueErr) {
    logger.error({ syncMappingId, userId, err: enqueueErr }, 'Failed to enqueue sync after repoint; next poll will pick it up');
  }

  logger.info({ syncMappingId, userId }, 'Repoint for mapping complete');
}

/**
 * Runs cleanup for all sync mappings belonging to an account.
 * Per-mapping partial-failure notifications are suppressed; a single consolidated
 * notification is emitted at the end if any mapping had partial failures.
 */
export async function runCleanupForAccount(accountId: string, userId: string, db: Db, redis: Redis | null): Promise<void> {
  const repo = createRepository(db);
  const mappings = await repo.getSyncMappingsByAccountId(accountId);

  logger.info({ accountId, mappingCount: mappings.length }, 'Starting cleanup for account');

  let totalFailed = 0;

  for (const mapping of mappings) {
    try {
      // Suppress per-mapping notifications — we emit one consolidated notification below
      const result = await runCleanupForMapping(mapping.id, db, userId, true, redis);
      totalFailed += result.failedCount;
    }
    catch (err) {
      logger.error({ accountId, mappingId: mapping.id, err }, 'Cleanup for mapping threw unexpectedly; continuing');
      totalFailed++;
    }
  }

  logger.info({ accountId, mappingCount: mappings.length, totalFailed }, 'Cleanup for account complete');

  if (totalFailed > 0) {
    try {
      const account = await repo.getAccountById(accountId);
      await createNotification(db, {
        userId,
        severity: 'warning',
        title: 'notifications.cleanup_partial_title',
        description: 'notifications.cleanup_partial_body',
        params: { email: account?.email ?? accountId },
        actionLabel: 'notifications.action_view_mappings',
        actionUrl: '/mappings',
      });
    }
    catch (notifErr) {
      logger.error({ accountId, userId, err: notifErr }, 'Failed to create account cleanup partial-failure notification; non-fatal');
    }
  }

  // Cancel provider-side webhook subscriptions before hard-deleting the account.
  // Best-effort: a single failure must not block deletion.
  const provider = await buildProvider(accountId, repo, db, redis, true);
  if (provider !== null) {
    const calendars = await repo.getCalendarsByAccountId(accountId);
    const calendarIds = calendars.map(c => c.id);
    const subscriptions = await repo.getWebhookSubscriptionsByCalendarIds(calendarIds);
    let unsubscribedCount = 0;
    for (const sub of subscriptions) {
      try {
        await provider.unsubscribeWebhook({
          externalSubscriptionId: sub.externalSubscriptionId,
          resourceId: sub.resourceId,
        });
        unsubscribedCount++;
      }
      catch (unsubErr) {
        logger.warn(
          { accountId, calendarId: sub.calendarId, externalSubscriptionId: sub.externalSubscriptionId, err: unsubErr },
          'Failed to cancel webhook subscription during account cleanup; continuing',
        );
      }
    }
    logger.info({ accountId, unsubscribedCount }, 'Webhook subscription cancellation complete');
  }
  else {
    logger.warn({ accountId }, 'Provider unavailable for webhook cancellation; subscriptions will expire naturally');
  }

  // Hard-delete the ACCOUNT row (and any remaining cascading rows) after cleanup
  await repo.hardDeleteAccount(accountId);
  logger.debug({ accountId }, 'Account hard-deleted after cleanup');
}

/** Finishes DELETE /v1/users/me after the user's last cleanup-account job; no-op otherwise. */
export async function finalizeUserDeletionIfComplete(userId: string, db: Db): Promise<boolean> {
  const repo = createRepository(db);
  const deleted = await repo.finalizeUserDeletion(userId);
  if (deleted) {
    logger.info({ userId }, 'User deletion complete: all accounts cleaned up and user row removed');
  }
  return deleted;
}
