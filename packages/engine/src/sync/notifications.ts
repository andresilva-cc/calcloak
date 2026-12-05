import { randomUUID } from 'node:crypto';

import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Redis } from 'ioredis';

import * as Sentry from '@sentry/node';

import { createRepository } from '../db/repository.js';
import { getCooldownSeconds, sendActionRequiredEmail } from '../email/notificationEmail.js';
import logger from '../lib/logger.js';
import type * as schema from '../db/schema.js';

type Db = PostgresJsDatabase<typeof schema>;

export interface NotificationParams {
  userId: string;
  severity: 'info' | 'warning' | 'error';
  title: string; // i18n key
  description: string; // i18n key
  params?: Record<string, string>; // interpolation values — serialized to JSON before INSERT
  actionLabel?: string; // i18n key
  actionUrl?: string;
}

export interface AccountNotificationContext {
  userId: string;
  accountId: string;
  provider: string;
  email: string;
}

/**
 * Inserts a NOTIFICATION row. No deduplication — the caller is responsible
 * for only calling this when a notification is warranted.
 */
export async function createNotification(db: Db, params: NotificationParams): Promise<void> {
  const repo = createRepository(db);
  await repo.insertNotification({
    userId: params.userId,
    severity: params.severity,
    title: params.title,
    description: params.description,
    actionLabel: params.actionLabel ?? null,
    actionUrl: params.actionUrl ?? null,
    params: params.params != null ? JSON.stringify(params.params) : null,
  });
}

/**
 * Trigger 2: Notify user when an account is set to needs_reauth due to a
 * failed token refresh. Deduplicates — skips if an unread /accounts
 * notification already exists for the user.
 *
 * Non-fatal: wraps in try/catch so failures do not crash the caller.
 */
export async function notifyTokenRefreshFailure(db: Db, ctx: AccountNotificationContext): Promise<void> {
  try {
    const repo = createRepository(db);
    const existing = await repo.getUnreadNotificationForUser(ctx.userId, '/accounts');
    if (existing) {
      return;
    }
    await repo.insertNotification({
      userId: ctx.userId,
      severity: 'error',
      title: 'notifications.token_refresh_failure_title',
      description: 'notifications.token_refresh_failure_body',
      params: JSON.stringify({ provider: ctx.provider, email: ctx.email, accountId: ctx.accountId }),
      actionLabel: 'notifications.action_reconnect_account',
      actionUrl: '/accounts',
    });
    await sendActionRequiredEmail(db, {
      userId: ctx.userId,
      type: 'account_disconnected',
      actionUrl: '/accounts',
      params: { provider: ctx.provider, email: ctx.email },
    });
  }
  catch (err) {
    logger.error({ userId: ctx.userId, accountId: ctx.accountId, err }, 'Failed to create token-refresh-failure notification; non-fatal');
  }
}

/**
 * Trigger Q8: Notify user when a sync mapping was auto-paused because too many
 * events would be deleted in a single cycle (bulk-delete safety threshold).
 *
 * Includes mappingId and delta counts in params for diagnostic display.
 * Non-fatal: wraps in try/catch so failures do not crash the caller.
 */
export async function notifySafetyThresholdTripped(
  db: Db,
  userId: string,
  mappingId: string,
  deltaDeletes: number,
): Promise<void> {
  try {
    const innerRepo = createRepository(db);
    const actionUrl = `/mappings?highlight=${mappingId}`;
    const existing = await innerRepo.getUnreadNotificationForUser(userId, actionUrl);
    if (existing) {
      return;
    }
    await innerRepo.insertNotification({
      userId,
      severity: 'warning',
      title: 'notifications.safety_threshold_title',
      description: 'notifications.safety_threshold_body',
      params: JSON.stringify({ mappingId, deltaDeletes: String(deltaDeletes) }),
      actionLabel: 'notifications.action_view_mappings',
      actionUrl,
    });
    await sendActionRequiredEmail(db, {
      userId,
      type: 'safety_threshold',
      actionUrl,
      params: { deltaDeletes: String(deltaDeletes) },
    });
  }
  catch (err) {
    logger.error({ userId, mappingId, err }, 'Failed to create safety-threshold notification; non-fatal');
  }
}

/**
 * Notify user when a sync mapping was auto-paused because the SOURCE calendar
 * returned HTTP 403 (read permission revoked / unshared) after repeated failures.
 *
 * Non-fatal: wraps in try/catch so failures do not crash the caller.
 */
export async function notifySourcePermissionLost(
  db: Db,
  userId: string,
  mappingId: string,
  calendarName: string,
): Promise<void> {
  try {
    const innerRepo = createRepository(db);
    const actionUrl = `/mappings?highlight=${mappingId}`;
    const existing = await innerRepo.getUnreadNotificationForUser(userId, actionUrl);
    if (existing) {
      return;
    }
    await innerRepo.insertNotification({
      userId,
      severity: 'error',
      title: 'notifications.source_permission_lost_title',
      description: 'notifications.source_permission_lost_body',
      params: JSON.stringify({ calendarName }),
      actionLabel: 'notifications.action_view_mappings',
      actionUrl,
    });
    await sendActionRequiredEmail(db, {
      userId,
      type: 'source_permission_lost',
      actionUrl,
      params: { calendarName },
    });
  }
  catch (err) {
    logger.error({ userId, mappingId, err }, 'Failed to create source-permission-lost notification; non-fatal');
  }
}

/**
 * Trigger Q6: Notify user when a sync mapping was auto-paused because a
 * calendar lost write access (permission downgrade detected during refresh).
 *
 * Non-fatal: wraps in try/catch so failures do not crash the caller.
 */
export async function notifyPermissionLost(
  db: Db,
  userId: string,
  mappingId: string,
): Promise<void> {
  try {
    const innerRepo = createRepository(db);
    const actionUrl = `/mappings?highlight=${mappingId}`;
    const existing = await innerRepo.getUnreadNotificationForUser(userId, actionUrl);
    if (existing) {
      return;
    }
    await innerRepo.insertNotification({
      userId,
      severity: 'warning',
      title: 'notifications.permission_lost_title',
      description: 'notifications.permission_lost_body',
      params: JSON.stringify({ mappingId }),
      actionLabel: 'notifications.action_view_mappings',
      actionUrl,
    });
    await sendActionRequiredEmail(db, {
      userId,
      type: 'permission_lost',
      actionUrl,
      params: {},
    });
  }
  catch (err) {
    logger.error({ userId, mappingId, err }, 'Failed to create permission-lost notification; non-fatal');
  }
}

/**
 * Trigger 3: Notify user when app access has been permanently revoked
 * (e.g. invalid_grant). Deduplicates — skips if an unread /accounts
 * notification already exists for the user.
 *
 * Non-fatal: wraps in try/catch so failures do not crash the caller.
 */
export async function notifyAccessRevoked(db: Db, ctx: AccountNotificationContext): Promise<void> {
  try {
    const repo = createRepository(db);
    const existing = await repo.getUnreadNotificationForUser(ctx.userId, '/accounts');
    if (existing) {
      return;
    }
    await repo.insertNotification({
      userId: ctx.userId,
      severity: 'error',
      title: 'notifications.access_revoked_title',
      description: 'notifications.access_revoked_body',
      params: JSON.stringify({ provider: ctx.provider, email: ctx.email, accountId: ctx.accountId }),
      actionLabel: 'notifications.action_reconnect_account',
      actionUrl: '/accounts',
    });
    await sendActionRequiredEmail(db, {
      userId: ctx.userId,
      type: 'access_revoked',
      actionUrl: '/accounts',
      params: { provider: ctx.provider, email: ctx.email },
    });
  }
  catch (err) {
    logger.error({ userId: ctx.userId, accountId: ctx.accountId, err }, 'Failed to create access-revoked notification; non-fatal');
  }
}

/**
 * Ensures a reauth notification+email exists for a user within the email cooldown
 * window. Used ONLY by the reconcile sweep (reconcileReauthNotifications), never by the real
 * flip-time event (notifyTokenRefreshFailure).
 *
 * Unlike notifyTokenRefreshFailure's unread-only dedup — correct for a one-shot event that
 * never repeats — the sweep runs every 15 min for as long as the account stays needs_reauth.
 * Gating on unread-only would re-notify (bell-badge spam) a user who already read the
 * notification but hasn't reconnected yet. Gating on ANY (read or unread) notification created
 * within the window instead makes this a true backstop: a genuinely missing notification still
 * gets created within one sweep tick, but an already-delivered one is not repeated more than
 * once per window.
 *
 * The window is derived from getCooldownSeconds() (NOTIFICATION_EMAIL_COOLDOWN_SECONDS, default
 * 24h) — the SAME source the email's Redis cooldown reads — so the in-app notification and the
 * email re-nag on the same cadence and cannot silently drift apart.
 *
 * Non-fatal: wraps in try/catch so failures do not abort the sweep for other accounts; reported
 * to Sentry as a warning (fail-open — never crashes the sweep or the caller).
 */
async function ensureReauthNotificationForReconcile(db: Db, ctx: AccountNotificationContext): Promise<void> {
  try {
    const repo = createRepository(db);
    const since = new Date(Date.now() - getCooldownSeconds() * 1000);
    const recent = await repo.getRecentNotificationForUser(ctx.userId, '/accounts', since);
    if (recent) {
      return;
    }
    await repo.insertNotification({
      userId: ctx.userId,
      severity: 'error',
      title: 'notifications.token_refresh_failure_title',
      description: 'notifications.token_refresh_failure_body',
      params: JSON.stringify({ provider: ctx.provider, email: ctx.email, accountId: ctx.accountId }),
      actionLabel: 'notifications.action_reconnect_account',
      actionUrl: '/accounts',
    });
    await sendActionRequiredEmail(db, {
      userId: ctx.userId,
      type: 'account_disconnected',
      actionUrl: '/accounts',
      params: { provider: ctx.provider, email: ctx.email },
    });
  }
  catch (err) {
    logger.error({ userId: ctx.userId, accountId: ctx.accountId, err }, 'Failed to ensure reauth notification during reconcile; non-fatal');
    Sentry.captureException(err, { level: 'warning' });
  }
}

// sweep-level lock: prevents the boot-time call (index.ts) and the 15-min
// needs-reauth-gauge job (worker.ts) — or a second engine instance under horizontal
// scale-out — from running the sweep concurrently. The per-account dedup above is a
// non-atomic SELECT-then-INSERT with no unique constraint, so two concurrent sweeps can both
// observe "no recent notification" and both insert. Mirrors withUserCycleLock in
// scheduler.ts: SET NX PX + a compare-and-del Lua release.
const REAUTH_RECONCILE_LOCK_KEY = 'lock:reauth-reconcile';
// Must exceed worst-case sweep runtime, same rationale as SYNC_CYCLE_LOCK_MS in scheduler.ts
// (300_000 there too). The sweep loop is currently unbounded — it sequentially processes every
// needs_reauth account (getAccountsNeedingReauth has no batch/limit) and may send an email per
// account — so a large mass-reauth event could in principle exceed even this TTL. If that
// becomes a real concern at scale, the fix is query-side (only fetch accounts actually lacking
// a recent notification, and/or batch) rather than a larger TTL.
// If the TTL is
// exceeded mid-sweep, impact is bounded: the lock auto-expires, a second invocation can start,
// and at worst one duplicate in-app notification row is inserted (the email stays deduped via
// its own separate Redis cooldown key) — not data loss or a crash.
const REAUTH_RECONCILE_LOCK_MS = 300_000;
const REAUTH_RECONCILE_LOCK_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

type ReconcileLockOutcome =
  | { status: 'acquired'; token: string }
  | { status: 'held-by-other' }
  | { status: 'error' };

async function tryAcquireReconcileLock(redis: Redis): Promise<ReconcileLockOutcome> {
  try {
    const token = randomUUID();
    const result = await redis.set(REAUTH_RECONCILE_LOCK_KEY, token, 'PX', REAUTH_RECONCILE_LOCK_MS, 'NX');
    return result === 'OK' ? { status: 'acquired', token } : { status: 'held-by-other' };
  }
  catch (err) {
    logger.error({ err }, 'reauth reconciliation lock acquisition failed; proceeding without lock (fail-open)');
    Sentry.captureException(err, { level: 'warning' });
    return { status: 'error' };
  }
}

async function releaseReconcileLock(redis: Redis, token: string): Promise<void> {
  try {
    await redis.eval(REAUTH_RECONCILE_LOCK_LUA, 1, REAUTH_RECONCILE_LOCK_KEY, token);
  }
  catch (err) {
    logger.error({ err }, 'reauth reconciliation lock release failed; lock will expire via its own TTL');
  }
}

/**
 * Reconciliation sweep: ensures every user with an account currently in needs_reauth
 * status has a reauth notification (dedup is per-user + actionUrl '/accounts', matching how
 * notifyTokenRefreshFailure already dedupes — a user with several needs_reauth accounts gets
 * one notification, not one per account). This is the self-healing backstop for
 * tokenManager.ts, where the status-flip (updateAccountStatus) and the notify call are two
 * separate, non-atomic steps — a crash or transient error between them can leave an account
 * flipped to needs_reauth with no notification and no email ever created.
 *
 * Idempotent: ensureReauthNotificationForReconcile's read-or-unread, cooldown-windowed dedup
 * prevents duplicate in-app notifications (and the Redis cooldown in sendActionRequiredEmail
 * prevents duplicate emails) on every 15-min sweep tick — see that function's docstring for why
 * this is a different (broader) dedup than the flip-time notifyTokenRefreshFailure uses.
 * Additionally wrapped in a Redis lock (see tryAcquireReconcileLock) so two concurrent
 * invocations of this sweep itself (boot call + job tick, or multiple engine instances) can't
 * race the per-user dedup check-then-insert and both write a duplicate notification.
 *
 * Fails open: never throws. A query failure (or an unexpected throw from the notify path) is
 * logged and reported to Sentry as a warning, never crashes the caller. If redis is unavailable
 * (null) or the lock itself errors, the sweep still runs WITHOUT the lock (best-effort) rather
 * than skipping reconciliation entirely.
 *
 * Called periodically from the needs-reauth-gauge job (worker.ts) and once at boot (index.ts)
 * so a restart also reconciles.
 */
export async function reconcileReauthNotifications(db: Db, redis: Redis | null): Promise<void> {
  let lockToken: string | null = null;

  if (redis === null) {
    logger.error('reauth reconciliation lock unavailable: redis null — proceeding without lock');
    Sentry.captureMessage('reauth reconciliation lock unavailable: redis null', 'warning');
  }
  else {
    const outcome = await tryAcquireReconcileLock(redis);
    if (outcome.status === 'held-by-other') {
      logger.info('reauth reconciliation sweep skipped: another invocation holds the lock');
      return;
    }
    if (outcome.status === 'acquired') {
      lockToken = outcome.token;
    }
    // status === 'error' → fail open, proceed without a lock (lockToken stays null)
  }

  try {
    const repo = createRepository(db);
    const accountsNeedingReauth = await repo.getAccountsNeedingReauth();

    for (const account of accountsNeedingReauth) {
      await ensureReauthNotificationForReconcile(db, {
        userId: account.userId,
        accountId: account.id,
        provider: account.provider,
        email: account.email,
      });
    }

    logger.info(
      { event: 'reauth_notification_reconciliation', accountCount: accountsNeedingReauth.length },
      'reauth notification reconciliation sweep complete',
    );
  }
  catch (err) {
    logger.error({ err }, 'reauth notification reconciliation sweep failed; non-fatal');
    Sentry.captureException(err, { level: 'warning' });
  }
  finally {
    if (redis !== null && lockToken !== null) {
      await releaseReconcileLock(redis, lockToken);
    }
  }
}
