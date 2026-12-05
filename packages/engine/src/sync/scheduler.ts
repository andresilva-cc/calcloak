import { randomUUID } from 'node:crypto';

import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Redis } from 'ioredis';

import * as Sentry from '@sentry/node';

import type * as schema from '../db/schema.js';
import { createRepository } from '../db/repository.js';
import logger from '../lib/logger.js';
import { GoogleCalendarProvider } from '../providers/google.js';
import { MicrosoftCalendarProvider } from '../providers/microsoft.js';
import type { CalendarProvider } from '../providers/types.js';
import { NeedsReauthError, ensureValidToken, makeTokensRefreshedCallback } from '../auth/tokenManager.js';
import { DeltaSyncFailedError, NotFoundError, PermissionError, SyncTokenExpiredError } from '../providers/errors.js';
import { runInitialSync, runSyncMapping } from './engine.js';
import type { SyncConfig, SyncMappingResult } from './engine.js';
import type { SyncMappingWithCalendars, SyncResult } from './types.js';
import { isPollOnlySource } from '@calcloak/shared/calendarHelpers';
import { classifyError } from './errorCodes.js';
import { createNotification, notifySafetyThresholdTripped, notifySourcePermissionLost } from './notifications.js';
import {
  getProviderQuotaCount,
  incrementProviderQuota,
  isQuotaTripped,
  tryTripQuotaBreaker,
  type QuotaProvider,
} from '@calcloak/shared/observability/provider-quota';

type Db = PostgresJsDatabase<typeof schema>;
type Repo = ReturnType<typeof createRepository>;

/**
 * Fires the 3-consecutive-failure notification for a specific mapping+direction.
 * Deduplicates via the existing unread-notification guard (same actionUrl covers both
 * directions for the same mapping, so only one unread notification is ever outstanding).
 * Non-fatal — all errors are caught internally.
 */
async function maybeNotifyConsecutiveFailures(
  repo: Repo,
  db: Db,
  mapping: Awaited<ReturnType<Repo['getMappingsByUserId']>>[number],
  userId: string,
  direction: 'forward' | 'reverse',
): Promise<void> {
  try {
    const recentHistory = await repo.getRecentSyncHistoryByMappingAndDirection(mapping.id, direction, 3);
    const allFailed = recentHistory.length === 3 && recentHistory.every(h => h.outcome === 'failed');
    if (allFailed) {
      const mappingActionUrl = `/mappings?highlight=${mapping.id}`;
      const existingNotif = await repo.getUnreadNotificationForUser(userId, mappingActionUrl);
      if (!existingNotif) {
        await createNotification(db, {
          userId,
          severity: 'error',
          title: 'notifications.sync_failed_title',
          description: 'notifications.sync_failed_body',
          params: { mappingName: mapping.sourceCalendar.name },
          actionLabel: 'notifications.action_view_mappings',
          actionUrl: mappingActionUrl,
        });
      }
    }
  }
  catch (notifErr) {
    logger.error({ mappingId: mapping.id, direction, err: notifErr }, 'Failed to create consecutive-failure notification; non-fatal');
  }
}

// System defaults; no per-user configuration yet.
const DEFAULT_SYNC_CONFIG: SyncConfig = {
  window_days: 90,
  max_events_per_cycle: 50,
  // Heap-safety ceiling on the Pass-1 incremental buffer, NOT the mass-create breaker.
  max_buffered_events: 10000,
  sync_free_events: false,
};

/**
 * For each unique account referenced by the given mappings, validates the
 * stored token and constructs a CalendarProvider. Accounts that need
 * re-authentication or fail unexpectedly are logged and skipped.
 *
 * Also returns `accountProviders`: maps accountId → provider name for quota tracking.
 */
async function buildProviderMap(
  mappings: Awaited<ReturnType<Repo['getMappingsByUserId']>>,
  repo: Repo,
  db: Db,
  redis: Redis | null,
): Promise<{ providerByAccountId: Map<string, CalendarProvider>; accountProviders: Map<string, QuotaProvider> }> {
  const accountIds = [
    ...new Set([
      ...mappings.map(m => m.sourceCalendar.accountId),
      ...mappings.map(m => m.destinationCalendar.accountId),
    ]),
  ];

  const providerByAccountId = new Map<string, CalendarProvider>();
  const accountProviders = new Map<string, QuotaProvider>();

  for (const accountId of accountIds) {
    const account = await repo.getAccountById(accountId);
    if (!account) {
      logger.error({ accountId }, 'Account not found in database; skipping');
      continue;
    }

    try {
      const validToken = await ensureValidToken(account, repo, db, redis);
      let provider: CalendarProvider;
      if (validToken.provider === 'google') {
        provider = new GoogleCalendarProvider(
          validToken.client,
          makeTokensRefreshedCallback(repo, account.id, account.email, 'scheduler'),
        );
      }
      else {
        provider = new MicrosoftCalendarProvider(validToken.accessToken);
      }
      providerByAccountId.set(accountId, provider);
      accountProviders.set(accountId, validToken.provider);
    }
    catch (err) {
      if (err instanceof NeedsReauthError) {
        logger.warn({ accountId, email: account.email }, 'Account needs re-authentication; skipping all its mappings');
      }
      else {
        logger.error({ accountId, err }, 'Unexpected error during token validation; skipping account');
      }
    }
  }

  return { providerByAccountId, accountProviders };
}

/**
 * Returns a Set of providers used by the given mappings, based on which account
 * providers have active (non-skipped) providers in the map.
 */
function getActiveProviders(
  mappings: Awaited<ReturnType<Repo['getMappingsByUserId']>>,
  providerByAccountId: Map<string, CalendarProvider>,
  accountProviders: Map<string, QuotaProvider>,
): Set<QuotaProvider> {
  const active = new Set<QuotaProvider>();
  for (const mapping of mappings) {
    if (providerByAccountId.has(mapping.sourceCalendar.accountId)) {
      const p = accountProviders.get(mapping.sourceCalendar.accountId);
      if (p) active.add(p);
    }
    if (providerByAccountId.has(mapping.destinationCalendar.accountId)) {
      const p = accountProviders.get(mapping.destinationCalendar.accountId);
      if (p) active.add(p);
    }
  }
  return active;
}

/**
 * Checks per-provider quota at cycle start.
 * Returns a Set of providers whose quota is tripped — mappings for those providers
 * should be skipped this cycle. Fires Sentry warning once per day per provider (NX gate).
 * Fails open: if Redis throws, returns an empty set (no providers skipped).
 */
async function checkQuotaBreakers(
  redis: Redis | null,
  providers: Set<QuotaProvider>,
): Promise<Set<QuotaProvider>> {
  if (!redis) return new Set();
  const tripped = new Set<QuotaProvider>();
  for (const provider of providers) {
    try {
      const count = await getProviderQuotaCount(redis, provider);
      if (isQuotaTripped(count, provider)) {
        tripped.add(provider);
        logger.warn({ provider, count }, 'provider_quota_breaker_skip');
        const firstTrip = await tryTripQuotaBreaker(redis, provider);
        if (firstTrip) {
          Sentry.captureMessage(`provider quota breaker tripped: ${provider}`, 'warning');
          logger.warn({ provider }, 'provider quota breaker tripped — Sentry alert fired');
        }
      }
    }
    catch (err) {
      // Fail open: Redis error must never block sync
      logger.debug({ err, provider }, 'provider_quota_check_failed');
    }
  }
  return tripped;
}

/**
 * Increments per-provider quota counters at cycle end.
 * tally maps provider → estimated API call count.
 * Fails open (errors are caught inside incrementProviderQuota).
 */
async function flushQuotaTally(
  redis: Redis | null,
  tally: Map<QuotaProvider, number>,
): Promise<void> {
  if (!redis) return;
  for (const [provider, count] of tally) {
    if (count > 0) {
      await incrementProviderQuota(redis, provider, count);
    }
  }
}

// 5-minute TTL — must exceed worst-case cycle runtime to prevent auto-expiry mid-cycle.
// Independent of BullMQ's job lockDuration (which controls worker job ownership, not this).
const SYNC_CYCLE_LOCK_MS = 300_000;
const SYNC_CYCLE_LOCK_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

/**
 * Acquires `lock:sync-cycle:<userId>` (NX, 5-min TTL) and runs `fn`.
 * If the lock is already held, logs info and returns undefined (skip — acceptable since
 * the next scheduled tick plus the boot-time catch-up for window-refresh cover it; do NOT requeue).
 * If redis is null, logs error + Sentry warning and runs fn without a lock (fail-open).
 * Always releases the lock in finally via compare-and-del Lua (only if the token still matches).
 */
async function withUserCycleLock<T>(redis: Redis | null, userId: string, fn: () => Promise<T>): Promise<T | undefined> {
  const lockKey = `lock:sync-cycle:${userId}`;
  const lockToken = randomUUID();
  let lockAcquired = false;

  if (redis === null) {
    logger.error({ userId }, 'sync cycle lock unavailable: redis null — proceeding without lock');
    Sentry.captureMessage('sync cycle lock unavailable: redis null', 'warning');
  }
  else {
    const result = await redis.set(lockKey, lockToken, 'PX', SYNC_CYCLE_LOCK_MS, 'NX');
    if (result === null) {
      logger.info({ userId }, 'cycle skipped: another cycle holds the lock');
      return undefined;
    }
    lockAcquired = true;
  }

  try {
    return await fn();
  }
  finally {
    if (lockAcquired && redis !== null) {
      await redis.eval(SYNC_CYCLE_LOCK_LUA, 1, lockKey, lockToken);
    }
  }
}

export async function runSyncCycle(userId: string, db: Db, trigger: 'poll' | 'webhook' | 'manual' = 'poll', redis: Redis | null): Promise<void> {
  await withUserCycleLock(redis, userId, async () => {
    return syncCycleBody(userId, db, trigger, redis);
  });
}

async function syncCycleBody(userId: string, db: Db, trigger: 'poll' | 'webhook' | 'manual', redis: Redis | null): Promise<void> {
  const cycleStart = new Date();
  logger.info({ userId, timestamp: cycleStart.toISOString() }, 'Starting sync cycle');

  const repo = createRepository(db);
  const mappings = await repo.getMappingsByUserId(userId);

  const { providerByAccountId, accountProviders } = await buildProviderMap(mappings, repo, db, redis);

  // ── Quota circuit-breaker check ──────────────────────────────────────────
  // Determine which providers will be touched by this cycle, check their daily quota.
  // Skip mappings whose src OR dst account provider is tripped.
  const activeProviders = getActiveProviders(mappings, providerByAccountId, accountProviders);
  const trippedProviders = await checkQuotaBreakers(redis, activeProviders);

  // Accumulate estimated API calls per provider for end-of-cycle increment.
  // Estimate: eventsProcessed (sync result) + 2 per mapping (list + watch/delta call).
  const quotaTally = new Map<QuotaProvider, number>();

  let totalCreated = 0;
  let totalUpdated = 0;
  let totalDeleted = 0;
  let totalSkipped = 0;
  let totalErrors = 0;
  let mappingsRan = 0;
  let mappingsSkipped = 0;

  for (const mapping of mappings) {
    // Q6: poll-only-source mappings are served by runSubscribedSyncCycle (hourly windowed poll).
    // Skip forward processing here to avoid double-sync. Bidirectional reverse is allowed.
    if (isPollOnlySource(mapping.sourceCalendar)) {
      logger.info({ mappingId: mapping.id, calendarKind: mapping.sourceCalendar.calendarKind }, 'runSyncCycle: skipping poll-only-source mapping (handled by subscribed-sync)');
      mappingsSkipped++;
      continue;
    }

    const srcProvider = providerByAccountId.get(mapping.sourceCalendar.accountId);
    const destProvider = providerByAccountId.get(mapping.destinationCalendar.accountId);
    if (!srcProvider || !destProvider) {
      mappingsSkipped++;
      continue;
    }

    // Skip mappings whose provider quota is tripped this cycle
    const srcProviderName = accountProviders.get(mapping.sourceCalendar.accountId);
    const dstProviderName = accountProviders.get(mapping.destinationCalendar.accountId);
    if (
      (srcProviderName && trippedProviders.has(srcProviderName))
      || (dstProviderName && trippedProviders.has(dstProviderName))
    ) {
      logger.info(
        { mappingId: mapping.id, srcProvider: srcProviderName, dstProvider: dstProviderName },
        'provider_quota_breaker_skip: mapping skipped due to quota circuit breaker',
      );
      mappingsSkipped++;
      continue;
    }

    mappingsRan++;

    const mappingStartedAt = new Date();

    try {
      const result: SyncMappingResult = await runSyncMapping(mapping, srcProvider, destProvider, repo, DEFAULT_SYNC_CONFIG, db, userId);
      const mappingCompletedAt = new Date();

      // Q8: emit safety-threshold notification when mapping was auto-paused
      if (result.safetyTripped) {
        try {
          await notifySafetyThresholdTripped(db, userId, mapping.id, result.safetyTripped.deltaDeletes);
        }
        catch (notifErr) {
          logger.error({ mappingId: mapping.id, err: notifErr }, 'Failed to send safety-threshold notification; non-fatal');
        }
      }

      logger.info(
        {
          mappingId: mapping.id,
          sourceCalendarId: mapping.sourceCalendar.id,
          created: result.created,
          updated: result.updated,
          deleted: result.deleted,
          skipped: result.skipped,
          errors: result.errors,
          bidirectional: mapping.bidirectional,
          safetyTripped: !!result.safetyTripped,
        },
        'Mapping sync complete',
      );
      totalCreated += result.created;
      totalUpdated += result.updated;
      totalDeleted += result.deleted;
      totalSkipped += result.skipped;
      totalErrors += result.errors;

      // Quota tally: eventsProcessed + 2 fixed overhead (list + watch/delta call) per direction.
      // Attributed to the provider of the read side: forward → source, reverse → destination.
      // This is an estimate; the important property is per-provider isolation.
      if (srcProviderName) {
        const fwdProcessed = result.forwardResult.created + result.forwardResult.updated
          + result.forwardResult.deleted + result.forwardResult.skipped + result.forwardResult.errors;
        quotaTally.set(srcProviderName, (quotaTally.get(srcProviderName) ?? 0) + fwdProcessed + 2);
      }
      if (mapping.bidirectional && dstProviderName) {
        const revProcessed = result.reverseResult.created + result.reverseResult.updated
          + result.reverseResult.deleted + result.reverseResult.skipped + result.reverseResult.errors;
        quotaTally.set(dstProviderName, (quotaTally.get(dstProviderName) ?? 0) + revProcessed + 2);
      }

      // Reset source failure counters on success
      try {
        await repo.resetCalendarListFailures(mapping.sourceCalendar.id);
      }
      catch (resetErr) {
        logger.error({ calendarId: mapping.sourceCalendar.id, err: resetErr }, 'poll: failed to reset consecutive_list_failures; non-fatal');
      }
      try {
        await repo.resetCalendar403Failures(mapping.sourceCalendar.id);
      }
      catch (resetErr) {
        logger.error({ calendarId: mapping.sourceCalendar.id, err: resetErr }, 'poll: failed to reset consecutive_403_failures; non-fatal');
      }
      try {
        await repo.resetCalendarDeltaFailures(mapping.sourceCalendar.id);
      }
      catch (resetErr) {
        logger.error({ calendarId: mapping.sourceCalendar.id, err: resetErr }, 'poll: failed to reset consecutive_delta_failures; non-fatal');
      }
      if (mapping.bidirectional) {
        try {
          await repo.resetCalendarDeltaFailures(mapping.destinationCalendar.id);
        }
        catch (resetErr) {
          logger.error({ calendarId: mapping.destinationCalendar.id, err: resetErr }, 'poll: failed to reset consecutive_delta_failures (reverse); non-fatal');
        }
      }

      try {
        const fwd = result.forwardResult;
        const fwdOutcome = fwd.errors > 0 ? 'failed' : 'success';
        const fwdErrorSummary = fwd.errors > 0 ? `${String(fwd.errors)} event(s) failed during forward sync` : null;
        // restored counts as created; reverted counts as updated in sync history
        await repo.insertSyncHistory({
          syncMappingId: mapping.id,
          direction: 'forward',
          trigger,
          eventsProcessed: fwd.created + fwd.updated + fwd.deleted + fwd.skipped + fwd.errors + fwd.restored + fwd.reverted,
          eventsCreated: fwd.created + fwd.restored,
          eventsUpdated: fwd.updated + fwd.reverted,
          eventsDeleted: fwd.deleted,
          outcome: fwdOutcome,
          errorSummary: fwdErrorSummary,
          startedAt: mappingStartedAt,
          completedAt: mappingCompletedAt,
        });

        // Write a separate SYNC_HISTORY row for the reverse direction when bidirectional
        if (mapping.bidirectional) {
          const rev = result.reverseResult;
          const revOutcome = rev.errors > 0 ? 'failed' : 'success';
          const revErrorSummary = rev.errors > 0 ? `${String(rev.errors)} event(s) failed during reverse sync` : null;
          await repo.insertSyncHistory({
            syncMappingId: mapping.id,
            direction: 'reverse',
            trigger,
            eventsProcessed: rev.created + rev.updated + rev.deleted + rev.skipped + rev.errors + rev.restored + rev.reverted,
            eventsCreated: rev.created + rev.restored,
            eventsUpdated: rev.updated + rev.reverted,
            eventsDeleted: rev.deleted,
            outcome: revOutcome,
            errorSummary: revErrorSummary,
            startedAt: mappingStartedAt,
            completedAt: mappingCompletedAt,
          });
        }

        // Check per-direction consecutive failures and notify if warranted
        await maybeNotifyConsecutiveFailures(repo, db, mapping, userId, 'forward');
        if (mapping.bidirectional) {
          await maybeNotifyConsecutiveFailures(repo, db, mapping, userId, 'reverse');
        }
      }
      catch (histErr) {
        logger.error({ mappingId: mapping.id, err: histErr }, 'Failed to record sync history (success); non-fatal');
      }
    }
    catch (err) {
      const mappingCompletedAt = new Date();

      // Source-calendar 404/403: apply strike counter logic
      const handled = await handleSourceListFailure(err, {
        mapping,
        userId,
        trigger,
        startedAt: mappingStartedAt,
        completedAt: mappingCompletedAt,
        repo,
        db,
      });
      if (handled) {
        totalErrors++;
        continue;
      }

      // Delta path retryable provider error (5xx / network): increment counter, self-heal at threshold
      const deltaHandled = await handleDeltaSyncFailure(err, {
        mapping,
        userId,
        trigger,
        startedAt: mappingStartedAt,
        completedAt: mappingCompletedAt,
        repo,
        db,
      });
      if (deltaHandled) {
        totalErrors++;
        continue;
      }

      logger.error(
        { mappingId: mapping.id, sourceCalendarId: mapping.sourceCalendar.id, err },
        'Unhandled error syncing mapping; continuing to next mapping',
      );

      try {
        const errorSummary = classifyError(err);
        await repo.insertSyncHistory({
          syncMappingId: mapping.id,
          direction: 'forward',
          trigger,
          eventsProcessed: 0,
          eventsCreated: 0,
          eventsUpdated: 0,
          eventsDeleted: 0,
          outcome: 'failed',
          errorSummary,
          startedAt: mappingStartedAt,
          completedAt: mappingCompletedAt,
        });

        // Check per-direction consecutive failures and notify if warranted
        await maybeNotifyConsecutiveFailures(repo, db, mapping, userId, 'forward');
      }
      catch (histErr) {
        logger.error({ mappingId: mapping.id, err: histErr }, 'Failed to record sync history (failure); non-fatal');
      }
    }
  }

  const durationMs = Date.now() - cycleStart.getTime();
  logger.info(
    { userId, trigger, mappingsConsidered: mappings.length, mappingsRan, mappingsSkipped, created: totalCreated, updated: totalUpdated, deleted: totalDeleted, skipped: totalSkipped, errors: totalErrors, durationMs },
    `Sync cycle complete: ${String(totalCreated)} created, ${String(totalUpdated)} updated, ${String(totalDeleted)} deleted, ${String(totalSkipped)} skipped, ${String(totalErrors)} errors`,
  );

  // Flush accumulated quota estimates — fail open (errors caught inside flushQuotaTally)
  await flushQuotaTally(redis, quotaTally);
}

type MappingRow = Awaited<ReturnType<Repo['getMappingsByUserId']>>[number];

/**
 * Run one direction of a window-refresh pass for a single mapping.
 * Calls runInitialSync, writes a sync_history row (success and failure paths),
 * and fires the consecutive-failure notification check.
 * Returns the created/skipped/errors counts for accumulation into cycle totals.
 * Errors from runInitialSync are caught here so one direction's failure does
 * not abort the other direction or any other mapping.
 */
async function refreshMappingDirection(
  mapping: MappingRow,
  direction: 'forward' | 'reverse',
  srcProvider: CalendarProvider,
  destProvider: CalendarProvider,
  repo: Repo,
  db: Db,
  userId: string,
  cycleStart: Date,
  startedAt: Date,
): Promise<{ created: number; skipped: number; errors: number; eventsProcessed: number }> {
  const logCalendarId
    = direction === 'forward' ? mapping.sourceCalendar.id : mapping.destinationCalendar.id;
  const logField
    = direction === 'forward' ? 'sourceCalendarId' : 'destinationCalendarId';
  const errSuffix = direction === 'forward' ? 'window-refresh' : 'window-refresh reverse';

  try {
    const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
    await runInitialSync(mapping, srcProvider, destProvider, repo, result, DEFAULT_SYNC_CONFIG, cycleStart, direction, db, userId);
    const completedAt = new Date();
    logger.info(
      {
        mappingId: mapping.id,
        [logField]: logCalendarId,
        created: result.created,
        restored: result.restored,
        reverted: result.reverted,
        skipped: result.skipped,
        errors: result.errors,
      },
      `Window-refresh ${direction} mapping complete`,
    );

    // Reset source failure counters on success.
    // Forward reads sourceCalendar; reverse reads destinationCalendar (it is the reverse source).
    const successCalId = direction === 'forward' ? mapping.sourceCalendar.id : mapping.destinationCalendar.id;
    try {
      await repo.resetCalendarListFailures(successCalId);
    }
    catch (resetErr) {
      logger.error({ calendarId: successCalId, err: resetErr }, 'window_refresh: failed to reset consecutive_list_failures; non-fatal');
    }
    try {
      await repo.resetCalendar403Failures(successCalId);
    }
    catch (resetErr) {
      logger.error({ calendarId: successCalId, err: resetErr }, 'window_refresh: failed to reset consecutive_403_failures; non-fatal');
    }
    try {
      await repo.resetCalendarDeltaFailures(successCalId);
    }
    catch (resetErr) {
      logger.error({ calendarId: successCalId, err: resetErr }, 'window_refresh: failed to reset consecutive_delta_failures; non-fatal');
    }

    try {
      const outcome = result.errors > 0 ? 'failed' : 'success';
      const errorSummary = result.errors > 0 ? `${String(result.errors)} event(s) failed during ${errSuffix}` : null;
      // restored counts as created; reverted counts as updated in sync history
      await repo.insertSyncHistory({
        syncMappingId: mapping.id,
        direction,
        trigger: 'window_refresh',
        eventsProcessed: result.created + result.updated + result.deleted + result.skipped + result.errors + result.restored + result.reverted,
        eventsCreated: result.created + result.restored,
        eventsUpdated: result.updated + result.reverted,
        eventsDeleted: result.deleted,
        outcome,
        errorSummary,
        startedAt,
        completedAt,
      });

      await maybeNotifyConsecutiveFailures(repo, db, mapping, userId, direction);
    }
    catch (histErr) {
      logger.error({ mappingId: mapping.id, err: histErr }, `Failed to record ${direction} sync history (window_refresh success); non-fatal`);
    }

    const eventsProcessed = result.created + result.updated + result.deleted + result.skipped + result.errors + result.restored + result.reverted;
    return { created: result.created, skipped: result.skipped, errors: result.errors, eventsProcessed };
  }
  catch (err) {
    const completedAt = new Date();

    // Source-calendar 404/403: apply strike counter logic.
    // handleSourceListFailure identifies the failing calendar by err.resourceId, so it
    // correctly attributes reverse-direction failures to destinationCalendar.
    const handled = await handleSourceListFailure(err, {
      mapping,
      userId,
      trigger: 'window_refresh',
      startedAt,
      completedAt,
      repo,
      db,
    });
    if (handled) {
      return { created: 0, skipped: 0, errors: 1, eventsProcessed: 0 };
    }

    // Delta path retryable provider error (5xx / network): increment counter, self-heal at threshold.
    // window_refresh uses initial scan so won't normally originate a delta error, but harmless + future-proof.
    const deltaHandled = await handleDeltaSyncFailure(err, {
      mapping,
      userId,
      trigger: 'window_refresh',
      startedAt,
      completedAt,
      repo,
      db,
    });
    if (deltaHandled) {
      return { created: 0, skipped: 0, errors: 1, eventsProcessed: 0 };
    }

    logger.error(
      { mappingId: mapping.id, [logField]: logCalendarId, err },
      `Unhandled error during ${errSuffix} for mapping; continuing`,
    );

    try {
      const errorSummary = classifyError(err);
      await repo.insertSyncHistory({
        syncMappingId: mapping.id,
        direction,
        trigger: 'window_refresh',
        eventsProcessed: 0,
        eventsCreated: 0,
        eventsDeleted: 0,
        eventsUpdated: 0,
        outcome: 'failed',
        errorSummary,
        startedAt,
        completedAt,
      });
    }
    catch (histErr) {
      logger.error({ mappingId: mapping.id, err: histErr }, `Failed to record ${direction} sync history (window_refresh failure); non-fatal`);
    }

    return { created: 0, skipped: 0, errors: 1, eventsProcessed: 0 };
  }
}

/**
 * Runs a full-window re-scan for every sync mapping belonging to the user.
 *
 * This fixes the recurring-event window-expiry gap: indefinitely recurring events
 * stop producing busy blocks after the original 90-day window elapses, because the
 * incremental syncToken / deltaToken path never reports auto-generated future instances.
 *
 * By calling runInitialSync for each mapping once per day, we obtain a fresh
 * nextSyncToken anchored to the new `now → now+window_days` window. Incremental sync
 * then resumes from this token and correctly covers the updated window.
 *
 * Note: the isStaleEvent filter inside processInitialSyncEvents is technically a no-op
 * during a window-refresh pass — timeMin=now already excludes past events from the
 * listEvents response. It is kept for consistency and defensive correctness.
 *
 * The idempotency guard in processInitialSyncEvents (getEventLinkBySourceIdAndDirection check)
 * ensures existing busy blocks are not duplicated on re-scan.
 */
export async function runWindowRefreshCycle(userId: string, db: Db, redis: Redis | null): Promise<void> {
  // Skipping a window-refresh on rare lock contention is acceptable — the next scheduled tick
  // plus the boot-time catch-up covers it; do NOT requeue-storm.
  await withUserCycleLock(redis, userId, async () => {
    return windowRefreshCycleBody(userId, db, redis);
  });
}

async function windowRefreshCycleBody(userId: string, db: Db, redis: Redis | null): Promise<void> {
  const cycleStart = new Date();
  logger.info({ userId, timestamp: cycleStart.toISOString() }, 'Starting window-refresh cycle');

  const repo = createRepository(db);
  const mappings = await repo.getMappingsByUserId(userId);

  const { providerByAccountId, accountProviders } = await buildProviderMap(mappings, repo, db, redis);

  // Quota circuit-breaker check
  const activeProviders = getActiveProviders(mappings, providerByAccountId, accountProviders);
  const trippedProviders = await checkQuotaBreakers(redis, activeProviders);
  const quotaTally = new Map<QuotaProvider, number>();

  let totalCreated = 0;
  let totalSkipped = 0;
  let totalErrors = 0;

  for (const mapping of mappings) {
    // Q6: poll-only-source mappings have their window maintained by runSubscribedSyncCycle
    // (hourly windowed poll). Running runInitialSync here too would interleave an
    // unbudgeted full scan with the hourly poll, potentially clobbering the persisted
    // pollPageToken and contending on updateCalendarSyncToken. Poll-only sources are
    // read-only and never bidirectional, so skipping them here is safe.
    if (isPollOnlySource(mapping.sourceCalendar)) {
      logger.info(
        { mappingId: mapping.id, calendarKind: mapping.sourceCalendar.calendarKind },
        'runWindowRefreshCycle: skipping poll-only-source mapping (handled by subscribed-sync)',
      );
      continue;
    }

    const srcProvider = providerByAccountId.get(mapping.sourceCalendar.accountId);
    const destProvider = providerByAccountId.get(mapping.destinationCalendar.accountId);
    if (!srcProvider || !destProvider) {
      continue;
    }

    const srcProviderName = accountProviders.get(mapping.sourceCalendar.accountId);
    const dstProviderName = accountProviders.get(mapping.destinationCalendar.accountId);
    if (
      (srcProviderName && trippedProviders.has(srcProviderName))
      || (dstProviderName && trippedProviders.has(dstProviderName))
    ) {
      logger.info(
        { mappingId: mapping.id, srcProvider: srcProviderName, dstProvider: dstProviderName },
        'provider_quota_breaker_skip: window-refresh mapping skipped',
      );
      continue;
    }

    const fwdCounts = await refreshMappingDirection(
      mapping, 'forward', srcProvider, destProvider, repo, db, userId, cycleStart, new Date(),
    );
    totalCreated += fwdCounts.created;
    totalSkipped += fwdCounts.skipped;
    totalErrors += fwdCounts.errors;

    // Quota tally: full eventsProcessed + 2 overhead (list + delta call).
    // Forward reads source provider; reverse reads destination provider.
    if (srcProviderName) {
      quotaTally.set(srcProviderName, (quotaTally.get(srcProviderName) ?? 0) + fwdCounts.eventsProcessed + 2);
    }

    // For bidirectional mappings, also refresh the reverse direction window
    if (mapping.bidirectional) {
      const revCounts = await refreshMappingDirection(
        mapping, 'reverse', srcProvider, destProvider, repo, db, userId, cycleStart, new Date(),
      );
      totalCreated += revCounts.created;
      totalSkipped += revCounts.skipped;
      totalErrors += revCounts.errors;

      if (dstProviderName) {
        quotaTally.set(dstProviderName, (quotaTally.get(dstProviderName) ?? 0) + revCounts.eventsProcessed + 2);
      }
    }
  }

  const completedAt = new Date();
  const durationMs = completedAt.getTime() - cycleStart.getTime();
  logger.info(
    { userId, created: totalCreated, skipped: totalSkipped, errors: totalErrors, durationMs },
    `Window-refresh cycle complete: ${String(totalCreated)} created, ${String(totalSkipped)} skipped, ${String(totalErrors)} errors`,
  );

  try {
    await repo.updateUserLastWindowRefresh(userId, completedAt.toISOString());
  }
  catch (tsErr) {
    logger.error({ userId, err: tsErr }, 'Failed to update last_window_refresh_at; non-fatal');
  }

  await flushQuotaTally(redis, quotaTally);
}

const SUBSCRIBED_POLL_MAX_EVENTS = 500;
const SUBSCRIBED_POLL_FAILURE_THRESHOLD = 3;
const SOURCE_PERMISSION_FAILURE_THRESHOLD = 3;
const DELTA_FAILURE_SELF_HEAL_THRESHOLD = 3;

type MappingForSourceFailure = {
  id: string;
  sourceCalendar: { id: string; name: string };
  destinationCalendar: { id: string; name: string };
};

/**
 * Shared handler for source-calendar list failures (404 and 403).
 *
 * - NotFoundError (404): increments consecutiveListFailures on the FAILING calendar;
 *   at SUBSCRIBED_POLL_FAILURE_THRESHOLD → soft-deletes it + pauses mapping('source_deleted')
 *   + notifies user + writes failed history.
 * - PermissionError (403): increments consecutive403Failures on the FAILING calendar;
 *   at SOURCE_PERMISSION_FAILURE_THRESHOLD → pauses mapping('permission_lost') + notifies
 *   user + writes failed history. No soft-delete.
 *
 * The failing calendar is identified by err.resourceId matched against both mapping calendars.
 * This is critical for bidirectional mappings: the reverse direction's listEvents source
 * is destinationCalendar, so the strike must target destinationCalendar, not sourceCalendar.
 * If resourceId matches neither calendar, returns false (unhandled) — do NOT strike.
 *
 * On success the caller must call resetCalendarListFailures + resetCalendar403Failures (not done here).
 * Returns true if the error was handled; false otherwise (caller should handle generically).
 * All inner operations are non-fatal (wrapped in try/catch) to match the existing pattern.
 */
async function handleSourceListFailure(
  err: unknown,
  context: {
    mapping: MappingForSourceFailure;
    userId: string;
    trigger: 'poll' | 'manual' | 'webhook' | 'subscribed_poll' | 'window_refresh';
    startedAt: Date;
    completedAt: Date;
    repo: Repo;
    db: Db;
  },
): Promise<boolean> {
  const { mapping, userId, trigger, startedAt, completedAt, repo, db } = context;

  // Determine which calendar failed by matching err.resourceId against both sides.
  // For forward direction: source calendar listEvents throws → resourceId = sourceCalendar.id.
  // For reverse direction: destinationCalendar listEvents throws → resourceId = destinationCalendar.id.
  let failingCal: { id: string; name: string } | null = null;
  if (err instanceof NotFoundError || err instanceof PermissionError) {
    if (err.resourceId === mapping.sourceCalendar.id) {
      failingCal = mapping.sourceCalendar;
    }
    else if (err.resourceId === mapping.destinationCalendar.id) {
      failingCal = mapping.destinationCalendar;
    }
    else {
      // resourceId matches neither calendar — stray error (e.g. a destination-event id that
      // somehow escaped); return false so the caller logs and handles it generically.
      return false;
    }
  }

  // failingCal is guaranteed non-null here: the early return above handles the null case.
  // Not renamed to srcCal — for reverse-direction failures this is the destination calendar.
  const cal = failingCal!;

  if (err instanceof NotFoundError) {
    logger.warn({ mappingId: mapping.id, calendarId: cal.id }, `${trigger}: source calendar not found (404)`);
    try {
      const failureCount = await repo.incrementCalendarListFailures(cal.id);
      if (failureCount >= SUBSCRIBED_POLL_FAILURE_THRESHOLD) {
        logger.error(
          { mappingId: mapping.id, calendarId: cal.id, failureCount },
          `${trigger}: consecutive 404 threshold reached; soft-deleting calendar and pausing mapping`,
        );
        try {
          await repo.softDeleteCalendar(cal.id);
        }
        catch (delErr) {
          logger.error({ calendarId: cal.id, err: delErr }, `${trigger}: failed to soft-delete calendar`);
        }
        try {
          await repo.pauseSyncMapping(mapping.id, 'source_deleted');
        }
        catch (pauseErr) {
          logger.error({ mappingId: mapping.id, err: pauseErr }, `${trigger}: failed to pause mapping after source_deleted`);
        }
        try {
          const actionUrl = `/mappings?highlight=${mapping.id}`;
          const existingNotif = await repo.getUnreadNotificationForUser(userId, actionUrl);
          if (!existingNotif) {
            await createNotification(db, {
              userId,
              severity: 'error',
              title: 'notifications.source_calendar_deleted_title',
              description: 'notifications.source_calendar_deleted_body',
              params: { calendarName: cal.name },
              actionLabel: 'notifications.action_view_mappings',
              actionUrl,
            });
          }
        }
        catch (notifErr) {
          logger.error({ userId, mappingId: mapping.id, err: notifErr }, `${trigger}: failed to send source_deleted notification; non-fatal`);
        }
      }
    }
    catch (incErr) {
      logger.error({ calendarId: cal.id, err: incErr }, `${trigger}: failed to increment list failures; non-fatal`);
    }

    try {
      await repo.insertSyncHistory({
        syncMappingId: mapping.id,
        direction: 'forward',
        trigger,
        eventsProcessed: 0,
        eventsCreated: 0,
        eventsUpdated: 0,
        eventsDeleted: 0,
        outcome: 'failed',
        errorSummary: 'source calendar not found (404)',
        startedAt,
        completedAt,
      });
    }
    catch (histErr) {
      logger.error({ mappingId: mapping.id, err: histErr }, `${trigger}: failed to record sync history (404); non-fatal`);
    }
    return true;
  }

  if (err instanceof PermissionError) {
    logger.warn({ mappingId: mapping.id, calendarId: cal.id }, `${trigger}: source calendar permission denied (403)`);
    try {
      const failureCount = await repo.incrementCalendar403Failures(cal.id);
      if (failureCount >= SOURCE_PERMISSION_FAILURE_THRESHOLD) {
        logger.error(
          { mappingId: mapping.id, calendarId: cal.id, failureCount },
          `${trigger}: consecutive 403 threshold reached; pausing mapping with permission_lost`,
        );
        try {
          await repo.pauseSyncMapping(mapping.id, 'permission_lost');
        }
        catch (pauseErr) {
          logger.error({ mappingId: mapping.id, err: pauseErr }, `${trigger}: failed to pause mapping after permission_lost`);
        }
        try {
          await notifySourcePermissionLost(db, userId, mapping.id, cal.name);
        }
        catch (notifErr) {
          logger.error({ userId, mappingId: mapping.id, err: notifErr }, `${trigger}: failed to send permission_lost notification; non-fatal`);
        }
      }
    }
    catch (incErr) {
      logger.error({ calendarId: cal.id, err: incErr }, `${trigger}: failed to increment 403 failures; non-fatal`);
    }

    try {
      await repo.insertSyncHistory({
        syncMappingId: mapping.id,
        direction: 'forward',
        trigger,
        eventsProcessed: 0,
        eventsCreated: 0,
        eventsUpdated: 0,
        eventsDeleted: 0,
        outcome: 'failed',
        errorSummary: 'source calendar permission denied (403)',
        startedAt,
        completedAt,
      });
    }
    catch (histErr) {
      logger.error({ mappingId: mapping.id, err: histErr }, `${trigger}: failed to record sync history (403); non-fatal`);
    }
    return true;
  }

  return false;
}

type MappingForDeltaFailure = {
  id: string;
  sourceCalendar: { id: string; name: string };
  destinationCalendar: { id: string; name: string };
};

/**
 * Handles DeltaSyncFailedError: increment the per-calendar delta-failure counter;
 * at DELTA_FAILURE_SELF_HEAL_THRESHOLD clear the deltaLink (syncToken or
 * reverseSyncToken + pollPageToken) and reset the counter so the next cycle
 * runs a clean full/windowed rescan. Does NOT pause the mapping.
 *
 * Returns true if the error was handled; false otherwise.
 * All inner operations are non-fatal.
 */
async function handleDeltaSyncFailure(
  err: unknown,
  context: {
    mapping: MappingForDeltaFailure;
    userId: string;
    trigger: 'poll' | 'manual' | 'webhook' | 'window_refresh';
    startedAt: Date;
    completedAt: Date;
    repo: Repo;
    db: Db;
  },
): Promise<boolean> {
  if (!(err instanceof DeltaSyncFailedError)) return false;

  const { mapping, userId, trigger, startedAt, completedAt, repo, db } = context;
  const calId = err.calendarId;

  // Guard: err.calendarId must belong to this mapping (defense in depth, mirrors handleSourceListFailure)
  if (calId !== mapping.sourceCalendar.id && calId !== mapping.destinationCalendar.id) {
    logger.warn(
      { mappingId: mapping.id, calendarId: calId },
      `${trigger}: DeltaSyncFailedError.calendarId does not belong to this mapping; ignoring`,
    );
    return false;
  }

  try {
    const failureCount = await repo.incrementCalendarDeltaFailures(calId);

    if (failureCount >= DELTA_FAILURE_SELF_HEAL_THRESHOLD) {
      logger.warn(
        { mappingId: mapping.id, calendarId: calId, direction: err.direction, failureCount },
        `${trigger}: consecutive delta failures reached threshold; clearing deltaLink for self-heal`,
      );

      // Clear the appropriate delta token based on direction.
      // Only reset the counter if the token-clear write(s) confirmed success.
      let clearSucceeded = false;
      if (err.direction === 'reverse') {
        try {
          await repo.updateSyncMappingReverseSyncToken(mapping.id, null);
          clearSucceeded = true;
        }
        catch (clearErr) {
          logger.error({ mappingId: mapping.id, err: clearErr }, `${trigger}: failed to clear reverseSyncToken; non-fatal`);
        }
      }
      else {
        try {
          await repo.updateCalendarSyncToken(calId, null);
          clearSucceeded = true;
        }
        catch (clearErr) {
          logger.error({ calendarId: calId, err: clearErr }, `${trigger}: failed to clear syncToken; non-fatal`);
        }
      }

      // Always clear pollPageToken (best-effort; does not gate the counter reset)
      try {
        await repo.updateCalendarPollPageToken(calId, null);
      }
      catch (clearErr) {
        logger.error({ calendarId: calId, err: clearErr }, `${trigger}: failed to clear pollPageToken; non-fatal`);
      }

      // Only reset the counter if the primary token-clear succeeded so that a failed
      // clear does not leave a poisoned deltaLink that loops forever at threshold.
      if (clearSucceeded) {
        try {
          await repo.resetCalendarDeltaFailures(calId);
        }
        catch (resetErr) {
          logger.error({ calendarId: calId, err: resetErr }, `${trigger}: failed to reset delta failures counter; non-fatal`);
        }

        // One-time Sentry alert
        Sentry.captureMessage(
          `Delta self-heal triggered for calendar ${calId} (${err.direction}) after ${String(failureCount)} consecutive failures`,
          { level: 'warning', extra: { mappingId: mapping.id, calendarId: calId, direction: err.direction, cause: String(err.cause) } },
        );
      }
    }
  }
  catch (incErr) {
    logger.error({ calendarId: calId, err: incErr }, `${trigger}: failed to increment delta failures; non-fatal`);
  }

  try {
    await repo.insertSyncHistory({
      syncMappingId: mapping.id,
      direction: err.direction,
      trigger,
      eventsProcessed: 0,
      eventsCreated: 0,
      eventsUpdated: 0,
      eventsDeleted: 0,
      outcome: 'failed',
      errorSummary: classifyError(err.cause),
      startedAt,
      completedAt,
    });

    await maybeNotifyConsecutiveFailures(repo, db, mapping as Awaited<ReturnType<Repo['getMappingsByUserId']>>[number], userId, err.direction);
  }
  catch (histErr) {
    logger.error({ mappingId: mapping.id, err: histErr }, `${trigger}: failed to record sync history (delta failure); non-fatal`);
  }

  return true;
}

/** Shared success path for both the MS date-chunk and Google pageToken branches. */
async function recordSubscribedPollSuccess(
  mapping: SyncMappingWithCalendars,
  srcCalId: string,
  result: SyncResult,
  startedAt: Date,
  completedAt: Date,
  repo: Repo,
): Promise<void> {
  try {
    await repo.resetCalendarListFailures(srcCalId);
  }
  catch (resetErr) {
    logger.error({ calendarId: srcCalId, err: resetErr }, 'subscribed-sync: failed to reset consecutive_list_failures; non-fatal');
  }
  try {
    await repo.resetCalendar403Failures(srcCalId);
  }
  catch (resetErr) {
    logger.error({ calendarId: srcCalId, err: resetErr }, 'subscribed-sync: failed to reset consecutive_403_failures; non-fatal');
  }
  try {
    await repo.resetCalendarDeltaFailures(srcCalId);
  }
  catch (resetErr) {
    logger.error({ calendarId: srcCalId, err: resetErr }, 'subscribed-sync: failed to reset consecutive_delta_failures; non-fatal');
  }

  const histOutcome = result.errors > 0 ? 'failed' : 'success';
  const histErrorSummary = result.errors > 0 ? `${String(result.errors)} event(s) failed during subscribed_poll` : null;
  try {
    await repo.insertSyncHistory({
      syncMappingId: mapping.id,
      direction: 'forward',
      trigger: 'subscribed_poll',
      eventsProcessed: result.created + result.updated + result.deleted + result.skipped + result.errors + result.restored + result.reverted,
      eventsCreated: result.created + result.restored,
      eventsUpdated: result.updated + result.reverted,
      eventsDeleted: result.deleted,
      outcome: histOutcome,
      errorSummary: histErrorSummary,
      startedAt,
      completedAt,
    });
  }
  catch (histErr) {
    logger.error({ mappingId: mapping.id, err: histErr }, 'subscribed-sync: failed to record sync history; non-fatal');
  }
}

/**
 * Number of days per date-chunk for Microsoft subscribed-source polling.
 * Each hourly poll processes at most this many days of the 90-day window at once,
 * giving the event-budget cap (500 events) a meaningful chance to fire. 7 days
 * balances API call count against budget granularity for typical calendar densities.
 */
const SUBSCRIBED_POLL_MS_CHUNK_DAYS = 7;

/**
 * Hourly windowed poll for subscribed/read-only source calendars (Q6).
 *
 * Processes only mappings whose sourceCalendar is poll-only (isPollOnlySource).
 *
 * Google sources use the existing pageToken-cursor path:
 *  - Calls runInitialSync with a 90-day window cap and a 500-event budget.
 *  - On partial run (eventBudget hit): persists the stoppedPageToken so the
 *    next poll resumes from the right page.
 *  - On exhausted run: clears the page token and runs reconciliation + advances syncToken.
 *
 * Microsoft sources use a date-chunk cursor path (MicrosoftCalendarProvider
 * always drains all internal pages in one call, so pageToken never fires):
 *  - poll_page_token stores an ISO-datetime date cursor (not a page cursor).
 *  - Each poll iterates 7-day chunks from the cursor to windowEnd.
 *  - When the 500-event budget is hit mid-window: persists chunkEnd as the date
 *    cursor so the next poll resumes from that date.
 *  - When all chunks reach windowEnd: clears the cursor and runs the normal
 *    success path (failure-counter reset, syncToken advanced by last chunk).
 *  - Only the window-completing chunk writes the syncToken, matching the
 *    pre-change single-call behaviour (intermediate deltaLinks are discarded).
 *
 * Both paths:
 *  - On NotFoundError (source calendar 404): increments consecutiveListFailures;
 *    after SUBSCRIBED_POLL_FAILURE_THRESHOLD failures: soft-deletes calendar,
 *    pauses mapping with reason 'source_deleted', notifies user.
 *  - On page-token expiry (SyncTokenExpiredError): clears pollPageToken without
 *    incrementing the 404 counter.
 */
export async function runSubscribedSyncCycle(userId: string, db: Db, redis: Redis | null): Promise<void> {
  // Skipping a subscribed-sync on rare lock contention is acceptable — the next hourly tick covers it.
  await withUserCycleLock(redis, userId, async () => {
    return subscribedSyncCycleBody(userId, db, redis);
  });
}

async function subscribedSyncCycleBody(userId: string, db: Db, redis: Redis | null): Promise<void> {
  const cycleStart = new Date();
  logger.info({ userId, timestamp: cycleStart.toISOString() }, 'Starting subscribed-sync cycle');

  const repo = createRepository(db);
  const allMappings = await repo.getMappingsByUserId(userId);
  const mappings = allMappings.filter(m => isPollOnlySource(m.sourceCalendar));

  if (mappings.length === 0) {
    logger.info({ userId }, 'subscribed-sync: no poll-only-source mappings; skipping');
    return;
  }

  const { providerByAccountId, accountProviders } = await buildProviderMap(mappings, repo, db, redis);

  // Quota circuit-breaker check
  const activeProviders = getActiveProviders(mappings, providerByAccountId, accountProviders);
  const trippedProviders = await checkQuotaBreakers(redis, activeProviders);
  const quotaTally = new Map<QuotaProvider, number>();

  let totalCreated = 0;
  let totalErrors = 0;

  for (const mapping of mappings) {
    const srcProvider = providerByAccountId.get(mapping.sourceCalendar.accountId);
    const destProvider = providerByAccountId.get(mapping.destinationCalendar.accountId);
    if (!srcProvider || !destProvider) {
      continue;
    }

    const srcProviderName = accountProviders.get(mapping.sourceCalendar.accountId);
    if (srcProviderName && trippedProviders.has(srcProviderName)) {
      logger.info(
        { mappingId: mapping.id, srcProvider: srcProviderName },
        'provider_quota_breaker_skip: subscribed-sync mapping skipped',
      );
      continue;
    }

    const srcCal = mapping.sourceCalendar;
    const pollConfig: SyncConfig = {
      window_days: Math.min(90, DEFAULT_SYNC_CONFIG.window_days),
      max_events_per_cycle: SUBSCRIBED_POLL_MAX_EVENTS,
      max_buffered_events: DEFAULT_SYNC_CONFIG.max_buffered_events,
      sync_free_events: DEFAULT_SYNC_CONFIG.sync_free_events,
    };

    const startedAt = new Date();

    if (srcProvider.pagesInternally) {
      // -----------------------------------------------------------------------
      // Microsoft date-chunk path
      // -----------------------------------------------------------------------
      // MicrosoftCalendarProvider.listEvents always drains internal @odata.nextLink
      // pages itself and returns nextPageToken: null — so the standard page-cursor
      // budget cap in runInitialSync never fires. Instead, we slice the 90-day
      // window into SUBSCRIBED_POLL_MS_CHUNK_DAYS chunks and stop when the cumulative
      // event count across chunks reaches SUBSCRIBED_POLL_MAX_EVENTS.
      //
      // poll_page_token stores an ISO-datetime date cursor (repurposed: no migration).
      // Null/empty cursor → start from cycleStart.
      // Non-null cursor → resume from that date (skip earlier chunks this poll).
      //
      // syncToken: only the window-completing chunk writes the syncToken to the DB.
      // Intermediate deltaLinks are discarded to match the pre-change single-call
      // behaviour (one deltaLink for the full 90-day window on completion).
      const windowEndMs = cycleStart.getTime() + pollConfig.window_days * 24 * 60 * 60 * 1000;
      const windowEnd = new Date(windowEndMs).toISOString();

      // Parse the stored date cursor or default to cycleStart.
      // Validate the cursor: a non-ISO or out-of-range cursor would cause
      // new Date(bad).toISOString() to throw a RangeError in the loop body,
      // leaving the mapping permanently broken. Recover gracefully instead.
      const rawCursor = srcCal.pollPageToken;
      let chunkStart: string;
      if (rawCursor && rawCursor.length > 0) {
        if (isNaN(new Date(rawCursor).getTime())) {
          logger.warn(
            { mappingId: mapping.id, calendarId: srcCal.id, cursor: rawCursor },
            'subscribed-sync MS: stored date cursor is invalid ISO; resetting to cycleStart',
          );
          try {
            await repo.updateCalendarPollPageToken(srcCal.id, null);
          }
          catch (clearErr) {
            logger.error({ calendarId: srcCal.id, err: clearErr }, 'subscribed-sync MS: failed to clear invalid cursor; non-fatal');
          }
          chunkStart = cycleStart.toISOString();
        }
        else if (rawCursor >= windowEnd) {
          // Cursor is at or past windowEnd: the window was already fully processed.
          // Treat as window-complete so the next poll starts fresh from cycleStart.
          logger.info(
            { mappingId: mapping.id, calendarId: srcCal.id, cursor: rawCursor, windowEnd },
            'subscribed-sync MS: stored cursor past windowEnd; clearing for fresh start',
          );
          try {
            await repo.updateCalendarPollPageToken(srcCal.id, null);
          }
          catch (clearErr) {
            logger.error({ calendarId: srcCal.id, err: clearErr }, 'subscribed-sync MS: failed to clear stale cursor; non-fatal');
          }
          chunkStart = windowEnd; // will skip the while loop below
        }
        else {
          chunkStart = rawCursor;
        }
      }
      else {
        chunkStart = cycleStart.toISOString();
      }

      const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
      let windowComplete = false;
      let didPollAnyChunk = false;
      let encounteredError: unknown = undefined;

      try {
        while (chunkStart < windowEnd) {
          didPollAnyChunk = true;
          const chunkEndMs = Math.min(
            new Date(chunkStart).getTime() + SUBSCRIBED_POLL_MS_CHUNK_DAYS * 24 * 60 * 60 * 1000,
            windowEndMs,
          );
          const chunkEnd = new Date(chunkEndMs).toISOString();
          const isLastChunk = chunkEnd >= windowEnd;

          logger.info(
            { mappingId: mapping.id, calendarId: srcCal.id, chunkStart, chunkEnd, isLastChunk },
            'subscribed-sync MS: processing date chunk',
          );

          await runInitialSync(
            mapping,
            srcProvider,
            destProvider,
            repo,
            result,
            pollConfig,
            cycleStart,
            'forward',
            db,
            userId,
            {
              windowOverride: { timeMin: chunkStart, timeMax: chunkEnd },
              // Only the window-completing chunk writes the syncToken
              skipSyncTokenWrite: !isLastChunk,
            },
          );

          chunkStart = chunkEnd;

          // Volume cap: stop if 500 events created and window is not yet complete
          if (result.created >= SUBSCRIBED_POLL_MAX_EVENTS && chunkStart < windowEnd) {
            logger.info(
              { mappingId: mapping.id, calendarId: srcCal.id, created: result.created, cursor: chunkStart },
              'subscribed-sync MS: event budget reached; persisting date cursor for next poll',
            );
            // Persist date cursor so next poll resumes from here
            try {
              await repo.updateCalendarPollPageToken(srcCal.id, chunkStart);
            }
            catch (tokenErr) {
              logger.error({ calendarId: srcCal.id, err: tokenErr }, 'subscribed-sync MS: failed to update poll_page_token; non-fatal');
            }
            break;
          }

          if (chunkStart >= windowEnd) {
            windowComplete = true;
          }
        }

        if (windowComplete) {
          // All chunks processed — clear date cursor
          try {
            await repo.updateCalendarPollPageToken(srcCal.id, null);
          }
          catch (tokenErr) {
            logger.error({ calendarId: srcCal.id, err: tokenErr }, 'subscribed-sync MS: failed to clear poll_page_token; non-fatal');
          }
        }

        const completedAt = new Date();
        totalCreated += result.created;
        if (srcProviderName) {
          // Estimate: full eventsProcessed + 2 overhead (list + delta/watch call).
          const eventsProc = result.created + result.updated + result.deleted + result.skipped + result.errors + result.restored + result.reverted;
          quotaTally.set(srcProviderName, (quotaTally.get(srcProviderName) ?? 0) + eventsProc + 2);
        }

        if (didPollAnyChunk) {
          await recordSubscribedPollSuccess(mapping, srcCal.id, result, startedAt, completedAt, repo);
        }

        logger.info(
          { mappingId: mapping.id, calendarId: srcCal.id, windowComplete, didPollAnyChunk, created: result.created },
          'subscribed-sync MS mapping complete',
        );
      }
      catch (err) {
        encounteredError = err;
      }

      if (encounteredError !== undefined) {
        totalErrors++;
        const completedAt = new Date();

        // Page-token expiry: stale cursor — clear it, do NOT increment 404 counter
        if (encounteredError instanceof SyncTokenExpiredError) {
          logger.warn({ mappingId: mapping.id, calendarId: srcCal.id }, 'subscribed-sync: page token expired; clearing cursor for next poll');
          try {
            await repo.updateCalendarPollPageToken(srcCal.id, null);
          }
          catch (clearErr) {
            logger.error({ calendarId: srcCal.id, err: clearErr }, 'subscribed-sync: failed to clear stale page token; non-fatal');
          }
          continue;
        }

        // Source calendar 404/403: apply strike counter logic via shared helper
        const handled = await handleSourceListFailure(encounteredError, {
          mapping,
          userId,
          trigger: 'subscribed_poll',
          startedAt,
          completedAt,
          repo,
          db,
        });
        if (handled) {
          continue;
        }

        // Generic error
        logger.error(
          { mappingId: mapping.id, calendarId: srcCal.id, err: encounteredError },
          'subscribed-sync MS: unhandled error syncing mapping; continuing to next',
        );

        try {
          await repo.insertSyncHistory({
            syncMappingId: mapping.id,
            direction: 'forward',
            trigger: 'subscribed_poll',
            eventsProcessed: 0,
            eventsCreated: 0,
            eventsUpdated: 0,
            eventsDeleted: 0,
            outcome: 'failed',
            errorSummary: classifyError(encounteredError),
            startedAt,
            completedAt,
          });
        }
        catch (histErr) {
          logger.error({ mappingId: mapping.id, err: histErr }, 'subscribed-sync: failed to record sync history (error); non-fatal');
        }
      }
    }
    else {
      // -----------------------------------------------------------------------
      // Google (and all non-Microsoft) pageToken-cursor path — unchanged
      // -----------------------------------------------------------------------
      try {
        const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
        const outcome = await runInitialSync(
          mapping,
          srcProvider,
          destProvider,
          repo,
          result,
          pollConfig,
          cycleStart,
          'forward',
          db,
          userId,
          {
            initialPageToken: srcCal.pollPageToken ?? undefined,
            eventBudget: SUBSCRIBED_POLL_MAX_EVENTS,
          },
        );

        const completedAt = new Date();
        totalCreated += result.created;
        if (srcProviderName) {
          // Estimate: full eventsProcessed + 2 overhead (list + delta/watch call).
          const eventsProc = result.created + result.updated + result.deleted + result.skipped + result.errors + result.restored + result.reverted;
          quotaTally.set(srcProviderName, (quotaTally.get(srcProviderName) ?? 0) + eventsProc + 2);
        }

        // Persist page cursor or clear it depending on exhaustion
        try {
          await repo.updateCalendarPollPageToken(srcCal.id, outcome.stoppedPageToken);
        }
        catch (tokenErr) {
          logger.error({ calendarId: srcCal.id, err: tokenErr }, 'subscribed-sync: failed to update poll_page_token; non-fatal');
        }

        await recordSubscribedPollSuccess(mapping, srcCal.id, result, startedAt, completedAt, repo);

        logger.info(
          { mappingId: mapping.id, calendarId: srcCal.id, exhausted: outcome.exhausted, created: result.created },
          'subscribed-sync mapping complete',
        );
      }
      catch (err) {
        totalErrors++;
        const completedAt = new Date();

        // Page-token expiry: stale cursor — clear it, do NOT increment 404 counter
        if (err instanceof SyncTokenExpiredError) {
          logger.warn({ mappingId: mapping.id, calendarId: srcCal.id }, 'subscribed-sync: page token expired; clearing cursor for next poll');
          try {
            await repo.updateCalendarPollPageToken(srcCal.id, null);
          }
          catch (clearErr) {
            logger.error({ calendarId: srcCal.id, err: clearErr }, 'subscribed-sync: failed to clear stale page token; non-fatal');
          }
          continue;
        }

        // Source calendar 404/403: apply strike counter logic via shared helper
        const handled = await handleSourceListFailure(err, {
          mapping,
          userId,
          trigger: 'subscribed_poll',
          startedAt,
          completedAt,
          repo,
          db,
        });
        if (handled) {
          continue;
        }

        // Generic error
        logger.error(
          { mappingId: mapping.id, calendarId: srcCal.id, err },
          'subscribed-sync: unhandled error syncing mapping; continuing to next',
        );

        try {
          await repo.insertSyncHistory({
            syncMappingId: mapping.id,
            direction: 'forward',
            trigger: 'subscribed_poll',
            eventsProcessed: 0,
            eventsCreated: 0,
            eventsUpdated: 0,
            eventsDeleted: 0,
            outcome: 'failed',
            errorSummary: classifyError(err),
            startedAt,
            completedAt,
          });
        }
        catch (histErr) {
          logger.error({ mappingId: mapping.id, err: histErr }, 'subscribed-sync: failed to record sync history (error); non-fatal');
        }
      }
    }
  }

  const durationMs = Date.now() - cycleStart.getTime();
  logger.info(
    { userId, created: totalCreated, errors: totalErrors, durationMs },
    `Subscribed-sync cycle complete: ${String(totalCreated)} created, ${String(totalErrors)} errors`,
  );

  await flushQuotaTally(redis, quotaTally);
}
