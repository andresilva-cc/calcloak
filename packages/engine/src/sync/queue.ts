import { Queue } from 'bullmq';
import { isTransientNetworkError } from '@calcloak/shared/errorCode';
import { getBullmqConnection } from '@calcloak/shared/redis';
import { crc32 } from '../lib/crc32.js';
import logger from '../lib/logger.js';
import { recordTransientNetworkError } from '../observability/transientErrorEscalation.js';

// Attaches a generic 'error' listener to a BullMQ Queue. Without one, a transient Redis
// reconnect (e.g. connect ETIMEDOUT) forwarded through the Queue's internal connection has
// no listener to catch it, and BullMQ's EventEmitter throws — surfacing as an unhandled
// promise rejection that can crash the whole process.
//
// This is the DOMINANT channel a sustained Redis outage surfaces through (one blip forwards
// to every Queue's 'error' listener at once), so a transient error here also feeds the
// sustained-outage escalation signal — see observability/transientErrorEscalation.ts.
export function withErrorHandler<T extends Queue>(queue: T, name: string): T {
  queue.on('error', (err: Error) => {
    logger.error({ err, queue: name }, 'BullMQ queue error');
    if (isTransientNetworkError(err)) {
      recordTransientNetworkError();
    }
  });
  return queue;
}

// Single source of truth for per-user sync scheduling constants.
// Used by both the API (mapping-create path) and the engine boot-time rebuild.
export const SYNC_POLL_INTERVAL_MS = Number(process.env['SYNC_POLL_INTERVAL_MS']) || 15 * 60 * 1000;

/** Hourly poll interval for subscribed/read-only source calendars (Q6). */
export const SUBSCRIBED_POLL_INTERVAL_MS = Number(process.env['SUBSCRIBED_POLL_INTERVAL_MS']) || 60 * 60 * 1000;

/**
 * Returns the minute-of-day slot (0–1439) for this user's daily window-refresh,
 * derived deterministically from crc32(userId) % 1440.
 */
export function windowRefreshSlotMinute(userId: string): number {
  return crc32(userId) % 1440;
}

/**
 * Returns ms from `now` until the next wall-clock occurrence of this user's
 * hash-staggered minute-of-day slot. If the slot is still in the future today,
 * returns the ms until that time today; otherwise returns ms until the same
 * minute tomorrow.
 *
 * Pass `now` explicitly for deterministic tests; defaults to new Date().
 */
export function windowRefreshStaggerMs(userId: string, now: Date = new Date()): number {
  const slotMinute = windowRefreshSlotMinute(userId);
  const slotMs = slotMinute * 60 * 1000;

  // ms elapsed since midnight UTC today
  const msToday = (now.getUTCHours() * 60 + now.getUTCMinutes()) * 60 * 1000
    + now.getUTCSeconds() * 1000
    + now.getUTCMilliseconds();

  const msUntilSlot = slotMs - msToday;
  return msUntilSlot > 0 ? msUntilSlot : msUntilSlot + 24 * 60 * 60 * 1000;
}

export type SyncQueue = Queue<{ userId: string; trigger?: 'poll' | 'webhook' | 'manual'; requestId?: string }>;
export type WindowRefreshQueue = Queue<{ userId: string }>;
export type CleanupSyncHistoryQueue = Queue<Record<string, never>>;
export type CleanupNotificationsQueue = Queue<Record<string, never>>;
export type CleanupAuditEventsQueue = Queue<Record<string, never>>;
export type WebhookRenewalQueue = Queue<Record<string, never>>;
export type WebhookSubscribeQueue = Queue<{ sourceCalendarId: string; force?: boolean }>;
export type CleanupMappingQueue = Queue<{ syncMappingId: string; userId: string }>;
export type ResetMappingQueue = Queue<{ syncMappingId: string; userId: string }>;
export type RepointMappingQueue = Queue<{
  syncMappingId: string;
  userId: string;
  oldSourceCalendarId: string;
  oldDestinationCalendarId: string;
  oldBidirectional: boolean;
  newSourceCalendarId: string;
  newDestinationCalendarId: string;
  newBidirectional: boolean;
}>;
export type CleanupAccountQueue = Queue<{ accountId: string; userId: string }>;
export type WebhookReauthorizeQueue = Queue<{ subscriptionId: string }>;
export type CalendarRefreshQueue = Queue<{ accountId: string }>;
export type NeedsReauthGaugeQueue = Queue<Record<string, never>>;
export type SubscribedSyncQueue = Queue<{ userId: string }>;

/**
 * Canonical list of all BullMQ queue names used by the engine.
 * Used by the queue-depth emitter and admin endpoint to enumerate queues consistently.
 */
export const ALL_QUEUE_NAMES = [
  'sync',
  'window-refresh',
  'subscribed-sync',
  'cleanup-sync-history',
  'cleanup-notifications',
  'cleanup-audit-events',
  'webhook-renew',
  'webhook-subscribe',
  'cleanup-mapping',
  'reset-mapping',
  'repoint-mapping',
  'cleanup-account',
  'webhook-reauthorize',
  'calendar-refresh',
  'needs-reauth-gauge',
] as const;

export type QueueName = (typeof ALL_QUEUE_NAMES)[number];

const DEFAULT_JOB_OPTIONS = {
  removeOnComplete: { age: 86400, count: 1000 },
  removeOnFail: { age: 604800, count: 5000 },
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
} as const;

// Longer retention for deletion/cleanup queues — aids post-incident debugging of deletion ops.
// The audit_events table remains the authoritative accountability record; these job
// logs are supplementary. Low-volume queues so 200-job cap is sufficient headroom.
const CLEANUP_RETENTION_DAYS = 30;
const CLEANUP_JOB_OPTIONS = {
  removeOnComplete: { age: CLEANUP_RETENTION_DAYS * 24 * 60 * 60, count: 200 },
  removeOnFail: { age: CLEANUP_RETENTION_DAYS * 24 * 60 * 60, count: 200 },
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
} as const;

// Sync jobs must NOT auto-retry — the scheduler naturally retries on the next poll cycle.
// Auto-retry would cause duplicate concurrent syncs for the same user.
const SYNC_JOB_OPTIONS = {
  removeOnComplete: { age: 86400, count: 1000 },
  removeOnFail: { age: 604800, count: 5000 },
  attempts: 1,
} as const;

let _queue: SyncQueue | null = null;
let _windowRefreshQueue: WindowRefreshQueue | null = null;
let _subscribedSyncQueue: SubscribedSyncQueue | null = null;
let _cleanupSyncHistoryQueue: CleanupSyncHistoryQueue | null = null;
let _cleanupNotificationsQueue: CleanupNotificationsQueue | null = null;
let _cleanupAuditEventsQueue: CleanupAuditEventsQueue | null = null;
let _webhookRenewalQueue: WebhookRenewalQueue | null = null;
let _webhookSubscribeQueue: WebhookSubscribeQueue | null = null;
let _cleanupMappingQueue: CleanupMappingQueue | null = null;
let _resetMappingQueue: ResetMappingQueue | null = null;
let _repointMappingQueue: RepointMappingQueue | null = null;
let _cleanupAccountQueue: CleanupAccountQueue | null = null;
let _webhookReauthorizeQueue: WebhookReauthorizeQueue | null = null;
let _calendarRefreshQueue: CalendarRefreshQueue | null = null;
let _needsReauthGaugeQueue: NeedsReauthGaugeQueue | null = null;

export function getSyncQueue(redisUrl: string): SyncQueue {
  if (_queue !== null) {
    return _queue;
  }
  _queue = withErrorHandler(new Queue<{ userId: string }>('sync', { connection: getBullmqConnection(redisUrl), defaultJobOptions: SYNC_JOB_OPTIONS }), 'sync');
  return _queue;
}

export function getWindowRefreshQueue(redisUrl: string): WindowRefreshQueue {
  if (_windowRefreshQueue !== null) {
    return _windowRefreshQueue;
  }
  _windowRefreshQueue = withErrorHandler(new Queue<{ userId: string }>('window-refresh', { connection: getBullmqConnection(redisUrl), defaultJobOptions: DEFAULT_JOB_OPTIONS }), 'window-refresh');
  return _windowRefreshQueue;
}

export async function scheduleUserSync(queue: SyncQueue, userId: string, intervalMs: number): Promise<void> {
  // Scheduler-path concurrent-run protection: lockDuration (LOCK_5MIN) combined with the
  // poll interval (default 15 min) ensures scheduler ticks don't overlap. The scheduler
  // template opts type (JobSchedulerTemplateOptions) explicitly omits jobId/deduplication,
  // so per-job dedup on this path is not possible via BullMQ — interval design covers it.
  await queue.upsertJobScheduler(
    `sync:${userId}`,
    { every: intervalMs },
    { data: { userId } },
  );
}

export async function removeUserSync(queue: SyncQueue, userId: string): Promise<void> {
  await queue.removeJobScheduler(`sync:${userId}`);
}

export async function scheduleUserWindowRefresh(
  queue: WindowRefreshQueue,
  userId: string,
  staggerOffsetMs: number,
): Promise<void> {
  await queue.upsertJobScheduler(
    `window-refresh:${userId}`,
    { every: 24 * 60 * 60 * 1000, startDate: new Date(Date.now() + staggerOffsetMs) },
    { data: { userId } },
  );
}

export async function removeUserWindowRefresh(
  queue: WindowRefreshQueue,
  userId: string,
): Promise<void> {
  await queue.removeJobScheduler(`window-refresh:${userId}`);
}

/**
 * Enqueue a one-shot window-refresh job for a user (boot-time catch-up).
 * Uses TTL-based deduplication so restart loops don't pile up duplicates, but a
 * legitimate re-catchup is allowed after WINDOW_REFRESH_CATCHUP_DEDUP_TTL_MS.
 */
export async function enqueueWindowRefreshOnce(queue: WindowRefreshQueue, userId: string): Promise<void> {
  await queue.add('window-refresh', { userId }, { deduplication: { id: `window-refresh-catchup-${userId}`, ttl: WINDOW_REFRESH_CATCHUP_DEDUP_TTL_MS } });
}

export function getCleanupSyncHistoryQueue(redisUrl: string): CleanupSyncHistoryQueue {
  if (_cleanupSyncHistoryQueue !== null) {
    return _cleanupSyncHistoryQueue;
  }
  _cleanupSyncHistoryQueue = withErrorHandler(new Queue<Record<string, never>>('cleanup-sync-history', { connection: getBullmqConnection(redisUrl), defaultJobOptions: CLEANUP_JOB_OPTIONS }), 'cleanup-sync-history');
  return _cleanupSyncHistoryQueue;
}

export async function scheduleCleanupSyncHistory(queue: CleanupSyncHistoryQueue): Promise<void> {
  await queue.upsertJobScheduler(
    'cleanup-sync-history',
    { every: 24 * 60 * 60 * 1000 },
    { data: {} },
  );
}

// TTL for the BullMQ deduplication key used in enqueueCalendarSync.
// Webhook fan-out (Google sends 3–5 POSTs per recurring edit, MS may send multiple POSTs)
// is absorbed within this window. After TTL, a new webhook can trigger a fresh sync.
export const WEBHOOK_DEDUP_TTL_MS = 30_000;

// TTL for the BullMQ deduplication key used in enqueueWindowRefreshOnce.
// Absorbs crash-restart loops within this window while allowing a legitimate re-catchup
// once the TTL expires. Window-refresh is idempotent, so a short TTL is safe.
export const WINDOW_REFRESH_CATCHUP_DEDUP_TTL_MS = 10 * 60 * 1000;

export async function enqueueCalendarSync(
  queue: SyncQueue,
  userId: string,
  opts: { trigger: 'webhook' | 'poll' | 'manual'; priority: number; requestId?: string },
): Promise<void> {
  // TTL-based dedup via BullMQ's deduplication option: deduplicates rapid fan-out
  // (multiple webhook POSTs for the same user within WEBHOOK_DEDUP_TTL_MS) without
  // the 24h over-dedup that jobId causes once a completed job's hash is still retained.
  // The dedup key expires after WEBHOOK_DEDUP_TTL_MS, so a new webhook after the window
  // always creates a fresh job. No colon in the id.
  await queue.add(
    'calendar-sync',
    { userId, trigger: opts.trigger, requestId: opts.requestId },
    { priority: opts.priority, deduplication: { id: `sync-${userId}`, ttl: WEBHOOK_DEDUP_TTL_MS } },
  );
}

export function _resetQueue(): void {
  _queue = null;
}

export function _resetWindowRefreshQueue(): void {
  _windowRefreshQueue = null;
}

export function _resetCleanupSyncHistoryQueue(): void {
  _cleanupSyncHistoryQueue = null;
}

export function getCleanupNotificationsQueue(redisUrl: string): CleanupNotificationsQueue {
  if (_cleanupNotificationsQueue !== null) {
    return _cleanupNotificationsQueue;
  }
  _cleanupNotificationsQueue = withErrorHandler(new Queue<Record<string, never>>('cleanup-notifications', { connection: getBullmqConnection(redisUrl), defaultJobOptions: CLEANUP_JOB_OPTIONS }), 'cleanup-notifications');
  return _cleanupNotificationsQueue;
}

export async function scheduleCleanupNotifications(queue: CleanupNotificationsQueue): Promise<void> {
  await queue.upsertJobScheduler(
    'cleanup-notifications',
    { every: 24 * 60 * 60 * 1000 },
    { data: {} },
  );
}

export function _resetCleanupNotificationsQueue(): void {
  _cleanupNotificationsQueue = null;
}

export function getCleanupAuditEventsQueue(redisUrl: string): CleanupAuditEventsQueue {
  if (_cleanupAuditEventsQueue !== null) {
    return _cleanupAuditEventsQueue;
  }
  _cleanupAuditEventsQueue = withErrorHandler(new Queue<Record<string, never>>('cleanup-audit-events', { connection: getBullmqConnection(redisUrl), defaultJobOptions: CLEANUP_JOB_OPTIONS }), 'cleanup-audit-events');
  return _cleanupAuditEventsQueue;
}

export async function scheduleCleanupAuditEvents(queue: CleanupAuditEventsQueue): Promise<void> {
  await queue.upsertJobScheduler(
    'cleanup-audit-events',
    { every: 24 * 60 * 60 * 1000 },
    { data: {} },
  );
}

export function _resetCleanupAuditEventsQueue(): void {
  _cleanupAuditEventsQueue = null;
}

export function getWebhookRenewalQueue(redisUrl: string): WebhookRenewalQueue {
  if (_webhookRenewalQueue !== null) {
    return _webhookRenewalQueue;
  }
  _webhookRenewalQueue = withErrorHandler(new Queue<Record<string, never>>('webhook-renew', { connection: getBullmqConnection(redisUrl), defaultJobOptions: DEFAULT_JOB_OPTIONS }), 'webhook-renew');
  return _webhookRenewalQueue;
}

export async function scheduleWebhookRenewal(queue: WebhookRenewalQueue): Promise<void> {
  await queue.upsertJobScheduler(
    'webhook-renew',
    { every: 6 * 60 * 60 * 1000 },
    { data: {}, opts: { removeOnComplete: true } },
  );
}

export function _resetWebhookRenewalQueue(): void {
  _webhookRenewalQueue = null;
}

export function getWebhookSubscribeQueue(redisUrl: string): WebhookSubscribeQueue {
  if (_webhookSubscribeQueue !== null) {
    return _webhookSubscribeQueue;
  }
  _webhookSubscribeQueue = withErrorHandler(new Queue<{ sourceCalendarId: string; force?: boolean }>('webhook-subscribe', { connection: getBullmqConnection(redisUrl), defaultJobOptions: DEFAULT_JOB_OPTIONS }), 'webhook-subscribe');
  return _webhookSubscribeQueue;
}

export async function enqueueWebhookSubscribe(queue: WebhookSubscribeQueue, sourceCalendarId: string, force = false): Promise<void> {
  // When force=true, skip the BullMQ jobId dedup so the job always lands even if one is pending.
  const jobOptions = force ? {} : { jobId: `webhook-subscribe-${sourceCalendarId}` };
  await queue.add('webhook-subscribe', { sourceCalendarId, force }, jobOptions);
}

export function _resetWebhookSubscribeQueue(): void {
  _webhookSubscribeQueue = null;
}

export function getCleanupMappingQueue(redisUrl: string): CleanupMappingQueue {
  if (_cleanupMappingQueue !== null) {
    return _cleanupMappingQueue;
  }
  _cleanupMappingQueue = withErrorHandler(new Queue<{ syncMappingId: string; userId: string }>('cleanup-mapping', { connection: getBullmqConnection(redisUrl), defaultJobOptions: CLEANUP_JOB_OPTIONS }), 'cleanup-mapping');
  return _cleanupMappingQueue;
}

export async function enqueueCleanupMapping(
  queue: CleanupMappingQueue,
  syncMappingId: string,
  userId: string,
): Promise<void> {
  // Deterministic jobId dedups duplicate submits. Re-submitting the same id within the
  // removeOnComplete window (CLEANUP_RETENTION_DAYS / 30 days) is silently dropped — safe
  // because the mapping is hard-deleted on cleanup completion and its id is never reused.
  await queue.add('cleanup-mapping', { syncMappingId, userId }, { jobId: `cleanup-mapping-${syncMappingId}` });
}

export function _resetCleanupMappingQueue(): void {
  _cleanupMappingQueue = null;
}

export function getResetMappingQueue(redisUrl: string): ResetMappingQueue {
  if (_resetMappingQueue !== null) {
    return _resetMappingQueue;
  }
  _resetMappingQueue = withErrorHandler(new Queue<{ syncMappingId: string; userId: string }>('reset-mapping', { connection: getBullmqConnection(redisUrl), defaultJobOptions: CLEANUP_JOB_OPTIONS }), 'reset-mapping');
  return _resetMappingQueue;
}

export async function enqueueResetMapping(
  queue: ResetMappingQueue,
  syncMappingId: string,
  userId: string,
): Promise<void> {
  // Deterministic jobId deduplicates duplicate submits within the retention window.
  // Unlike cleanup, the mapping is NOT deleted after reset — so a second reset on the
  // same mapping is theoretically valid. However, dedup is still correct: if a reset
  // job is already pending/active, a second one would race and is redundant.
  await queue.add('reset-mapping', { syncMappingId, userId }, { jobId: `reset-mapping-${syncMappingId}` });
}

export function _resetResetMappingQueue(): void {
  _resetMappingQueue = null;
}

export function getRepointMappingQueue(redisUrl: string): RepointMappingQueue {
  if (_repointMappingQueue !== null) {
    return _repointMappingQueue;
  }
  _repointMappingQueue = withErrorHandler(new Queue('repoint-mapping', { connection: getBullmqConnection(redisUrl), defaultJobOptions: CLEANUP_JOB_OPTIONS }), 'repoint-mapping');
  return _repointMappingQueue;
}

export async function enqueueRepointMapping(
  queue: RepointMappingQueue,
  params: {
    syncMappingId: string;
    userId: string;
    oldSourceCalendarId: string;
    oldDestinationCalendarId: string;
    oldBidirectional: boolean;
    newSourceCalendarId: string;
    newDestinationCalendarId: string;
    newBidirectional: boolean;
  },
): Promise<void> {
  // Full-ID jobId dedup: prevents a duplicate submit for the exact same triple within the
  // BullMQ retention window, while still allowing a later repoint with different calendars
  // to enqueue a new job. UUIDs are ~36 chars each; total ~120 chars — well within limits.
  const jobId = `repoint-${params.syncMappingId}-${params.newSourceCalendarId}-${params.newDestinationCalendarId}-${String(params.newBidirectional)}`;
  await queue.add('repoint-mapping', params, { jobId });
}

export function _resetRepointMappingQueue(): void {
  _repointMappingQueue = null;
}

export function getCleanupAccountQueue(redisUrl: string): CleanupAccountQueue {
  if (_cleanupAccountQueue !== null) {
    return _cleanupAccountQueue;
  }
  _cleanupAccountQueue = withErrorHandler(new Queue<{ accountId: string; userId: string }>('cleanup-account', { connection: getBullmqConnection(redisUrl), defaultJobOptions: CLEANUP_JOB_OPTIONS }), 'cleanup-account');
  return _cleanupAccountQueue;
}

export async function enqueueCleanupAccount(
  queue: CleanupAccountQueue,
  accountId: string,
  userId: string,
): Promise<void> {
  // Deterministic jobId dedups duplicate submits. Re-submitting the same id within the
  // removeOnComplete window (CLEANUP_RETENTION_DAYS / 30 days) is silently dropped — safe
  // because the account is hard-deleted on cleanup completion and its id is never reused.
  await queue.add('cleanup-account', { accountId, userId }, { jobId: `cleanup-account-${accountId}` });
}

export function _resetCleanupAccountQueue(): void {
  _cleanupAccountQueue = null;
}

export function getWebhookReauthorizeQueue(redisUrl: string): WebhookReauthorizeQueue {
  if (_webhookReauthorizeQueue !== null) {
    return _webhookReauthorizeQueue;
  }
  _webhookReauthorizeQueue = withErrorHandler(new Queue<{ subscriptionId: string }>('webhook-reauthorize', { connection: getBullmqConnection(redisUrl), defaultJobOptions: DEFAULT_JOB_OPTIONS }), 'webhook-reauthorize');
  return _webhookReauthorizeQueue;
}

export async function enqueueWebhookReauthorize(queue: WebhookReauthorizeQueue, subscriptionId: string): Promise<void> {
  await queue.add('webhook-reauthorize', { subscriptionId });
}

export function _resetWebhookReauthorizeQueue(): void {
  _webhookReauthorizeQueue = null;
}

export function getCalendarRefreshQueue(redisUrl: string): CalendarRefreshQueue {
  if (_calendarRefreshQueue !== null) {
    return _calendarRefreshQueue;
  }
  _calendarRefreshQueue = withErrorHandler(new Queue<{ accountId: string }>('calendar-refresh', { connection: getBullmqConnection(redisUrl), defaultJobOptions: DEFAULT_JOB_OPTIONS }), 'calendar-refresh');
  return _calendarRefreshQueue;
}

export async function scheduleAccountCalendarRefresh(
  queue: CalendarRefreshQueue,
  accountId: string,
  staggerOffsetMs: number,
): Promise<void> {
  await queue.upsertJobScheduler(
    `calendar-refresh:${accountId}`,
    { every: 24 * 60 * 60 * 1000, startDate: new Date(Date.now() + staggerOffsetMs) },
    { data: { accountId } },
  );
}

export async function removeAccountCalendarRefresh(
  queue: CalendarRefreshQueue,
  accountId: string,
): Promise<void> {
  await queue.removeJobScheduler(`calendar-refresh:${accountId}`);
}

export async function enqueueCalendarRefresh(
  queue: CalendarRefreshQueue,
  accountId: string,
  opts?: { priority?: number },
): Promise<void> {
  await queue.add('calendar-refresh', { accountId }, {
    priority: opts?.priority,
    deduplication: { id: `calendar-refresh-${accountId}`, ttl: 30_000 },
  });
}

export function _resetCalendarRefreshQueue(): void {
  _calendarRefreshQueue = null;
}

export function getNeedsReauthGaugeQueue(redisUrl: string): NeedsReauthGaugeQueue {
  if (_needsReauthGaugeQueue !== null) {
    return _needsReauthGaugeQueue;
  }
  _needsReauthGaugeQueue = withErrorHandler(new Queue<Record<string, never>>('needs-reauth-gauge', { connection: getBullmqConnection(redisUrl), defaultJobOptions: DEFAULT_JOB_OPTIONS }), 'needs-reauth-gauge');
  return _needsReauthGaugeQueue;
}

export async function scheduleNeedsReauthGauge(queue: NeedsReauthGaugeQueue): Promise<void> {
  await queue.upsertJobScheduler(
    'needs-reauth-gauge',
    { every: 15 * 60 * 1000 },
    { data: {} },
  );
}

export function _resetNeedsReauthGaugeQueue(): void {
  _needsReauthGaugeQueue = null;
}

export function getSubscribedSyncQueue(redisUrl: string): SubscribedSyncQueue {
  if (_subscribedSyncQueue !== null) {
    return _subscribedSyncQueue;
  }
  _subscribedSyncQueue = withErrorHandler(new Queue<{ userId: string }>('subscribed-sync', { connection: getBullmqConnection(redisUrl), defaultJobOptions: SYNC_JOB_OPTIONS }), 'subscribed-sync');
  return _subscribedSyncQueue;
}

export async function scheduleUserSubscribedSync(
  queue: SubscribedSyncQueue,
  userId: string,
  intervalMs: number,
): Promise<void> {
  await queue.upsertJobScheduler(
    `subscribed-sync:${userId}`,
    { every: intervalMs, startDate: new Date(Date.now() + windowRefreshStaggerMs(userId)) },
    { data: { userId } },
  );
}

export async function removeUserSubscribedSync(
  queue: SubscribedSyncQueue,
  userId: string,
): Promise<void> {
  await queue.removeJobScheduler(`subscribed-sync:${userId}`);
}

export function _resetSubscribedSyncQueue(): void {
  _subscribedSyncQueue = null;
}
