import * as Sentry from '@sentry/node';

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Redis } from 'ioredis';

import { decrypt, timingSafeStringEq } from '@calcloak/shared/crypto';

import { createRepository } from '@calcloak/engine/db/repository';
import {
  enqueueCalendarSync,
  enqueueWebhookReauthorize,
  enqueueWebhookSubscribe,
  getSyncQueue,
  getWebhookReauthorizeQueue,
  getWebhookSubscribeQueue,
} from '@calcloak/engine/sync/queue';

import { getClientIp } from '../lib/clientIp.js';
import { ErrorCode } from '../middleware/errorHandler.js';
import { checkRedisRateLimit } from '../middleware/rateLimit.js';
import type { AppVariables as BaseAppVariables } from '../types.js';
import { logger } from '../lib/logger.js';
import { incrementWebhookArrival } from '../observability/webhook-metrics.js';
import { checkAndCountUserWebhook } from '../observability/webhook-user-cap.js';

// ─── Body size limits ─────────────────────────────────────────────────────────

const GOOGLE_BODY_LIMIT = 16 * 1024; // 16KB
const MICROSOFT_BODY_LIMIT = 64 * 1024; // 64KB
const MICROSOFT_MAX_NOTIFICATIONS = 50;

type AppVariables = BaseAppVariables;

// ─── Webhook-specific rate limiter (500 req/min per IP, Redis-backed) ─────────

export const WEBHOOK_LIMIT = 500;
const WEBHOOK_WINDOW_SECONDS = 60;

// ─── Router ───────────────────────────────────────────────────────────────────

export function createWebhooksRouter(redis: Redis): Hono<{ Variables: AppVariables }> {
  const webhooksRouter = new Hono<{ Variables: AppVariables }>();

  // Apply webhook-specific rate limiter to all routes in this router.
  // Fail-open on Redis error: dropping provider notifications is worse than a brief
  // limiter lapse — the gap-fill reconciler covers anything missed during an outage.
  // (This intentionally differs from auth throttles which fail-closed.)
  webhooksRouter.use('*', async (c, next) => {
    const ip = getClientIp(c);
    try {
      const allowed = await checkRedisRateLimit(redis, `webhook-ratelimit:${ip}`, WEBHOOK_LIMIT, WEBHOOK_WINDOW_SECONDS);
      if (!allowed) {
        c.header('Retry-After', '60');
        return c.json(
          { error: { code: ErrorCode.RATE_LIMITED, message: 'Too many requests', status: 429 } },
          429,
        );
      }
    }
    catch (err) {
      logger.warn({ err }, 'webhook rate limiter: Redis error, failing open');
    }
    return await next();
  });

  // ─── POST /v1/webhooks/google ─────────────────────────────────────────────────

  webhooksRouter.post(
    '/google',
    bodyLimit({
      maxSize: GOOGLE_BODY_LIMIT,
      onError: c =>
        c.json(
          { error: { code: ErrorCode.PAYLOAD_TOO_LARGE, message: 'Request body too large', status: 413 } },
          413,
        ),
    }),
    async (c) => {
      const channelId = c.req.header('X-Goog-Channel-Id');
      const resourceState = c.req.header('X-Goog-Resource-State');
      const incomingToken = c.req.header('X-Goog-Channel-Token');

      if (!channelId) {
        return c.json(
          { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Missing X-Goog-Channel-Id header', status: 400 } },
          400,
        );
      }

      const db = c.get('db');
      const repo = createRepository(db);

      // Look up subscription by external ID
      const sub = await repo.getWebhookSubscriptionByExternalId(channelId);

      // Unknown subscription — discard silently
      if (!sub) {
        logger.info({ channelId }, 'Google webhook: unknown channel ID, discarding');
        return c.body(null, 200);
      }

      // Initial handshake — no sync needed
      if (resourceState === 'sync') {
        logger.info({ channelId }, 'Google webhook: sync handshake received');
        return c.body(null, 200);
      }

      // Verify channel token
      if (sub.channelToken === null) {
        // Pre-migration subscription — skip verification but log a warning
        // TODO: these old subscriptions will be rotated by the next renewal cycle
        logger.warn({ channelId }, 'Google webhook: subscription missing channel token (pre-migration); skipping verification');
      }
      else {
        const storedToken = decrypt(sub.channelToken);
        if (!incomingToken || !timingSafeStringEq(incomingToken, storedToken)) {
          logger.warn({ channelId }, 'Google webhook: channel token mismatch; discarding');
          logger.info({ event: 'webhook_received', provider: 'google', outcome: 'rejected' }, 'Webhook rejected');
          return c.body(null, 200);
        }
      }

      // Look up calendar to find account (Google subscriptions always have calendarId set)
      if (!sub.calendarId) {
        logger.warn({ channelId }, 'Google webhook: subscription missing calendarId; skipping');
        return c.body(null, 200);
      }

      const cal = await repo.getCalendarById(sub.calendarId);
      if (!cal) {
        logger.warn({ channelId, calendarId: sub.calendarId }, 'Google webhook: calendar not found for subscription');
        return c.body(null, 200);
      }

      // Look up account to find userId
      const account = await repo.getAccountById(cal.accountId);
      if (!account) {
        logger.warn({ channelId, calendarId: sub.calendarId, accountId: cal.accountId }, 'Google webhook: account not found for calendar');
        return c.body(null, 200);
      }

      // Per-user rate cap + circuit breaker — fail open; skip enqueue on over-cap/paused
      const { allowed: userAllowed, tripped: userTripped } = await checkAndCountUserWebhook(redis, account.userId);
      if (userTripped) {
        Sentry.captureMessage('per-user webhook breaker tripped', 'warning');
      }
      if (!userAllowed) {
        logger.info({ channelId, userId: account.userId }, 'Google webhook: per-user cap exceeded; skipping enqueue');
        void incrementWebhookArrival(redis, 'google');
        return c.body(null, 200);
      }

      // Enqueue a high-priority calendar-sync job
      const redisUrl = process.env['REDIS_URL'] ?? '';
      const queue = getSyncQueue(redisUrl);
      await enqueueCalendarSync(queue, account.userId, { trigger: 'webhook', priority: 1, requestId: c.get('requestId') });

      logger.info({ channelId, userId: account.userId }, 'Google webhook: calendar-sync job enqueued');
      logger.info({ event: 'webhook_received', provider: 'google', outcome: 'accepted' }, 'Webhook accepted');
      void incrementWebhookArrival(redis, 'google');
      return c.body(null, 200);
    });

  // ─── POST /v1/webhooks/microsoft ─────────────────────────────────────────────

  webhooksRouter.post(
    '/microsoft',
    bodyLimit({
      maxSize: MICROSOFT_BODY_LIMIT,
      onError: c =>
        c.json(
          { error: { code: ErrorCode.PAYLOAD_TOO_LARGE, message: 'Request body too large', status: 413 } },
          413,
        ),
    }),
    async (c) => {
      // Microsoft subscription validation handshake.
      // Microsoft encodes the validationToken using application/x-www-form-urlencoded conventions:
      // '+' represents a space character, and '%XX' represents percent-encoded characters.
      // We must decode both: first replace '+' with '%20', then apply decodeURIComponent.
      // Using c.req.query() would also work since Hono follows the same spec, but we use raw
      // URL extraction to avoid any potential middleware interference.
      const rawSearch = new URL(c.req.url).search;
      const rawMatch = rawSearch.match(/[?&]validationToken=([^&]*)/);
      let validationToken: string | undefined;
      if (rawMatch?.[1] !== undefined) {
        try {
          // Replace '+' with '%20' before decoding so that '+' is treated as space,
          // matching Microsoft's application/x-www-form-urlencoded encoding of the token.
          validationToken = decodeURIComponent(rawMatch[1].replace(/\+/g, '%20'));
        }
        catch (err) {
          logger.warn({ err }, 'Microsoft webhook: failed to decode validationToken');
          return c.json(
            { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Invalid validationToken encoding', status: 400 } },
            400,
          );
        }
      }
      if (validationToken) {
        // Microsoft treats the validationToken as opaque — format can change without notice.
        // Only reject tokens that are clearly malicious (contain control chars or are absurdly long).
        // The original 512-char limit was too restrictive; real Graph tokens exceed it.
        if (validationToken.length > 4096 || /[\r\n\0]/.test(validationToken)) {
          return c.json(
            { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Invalid validationToken format', status: 400 } },
            400,
          );
        }
        logger.info('Microsoft webhook: validation handshake received');
        return c.text(validationToken, 200);
      }

      // Parse notification body
      let body: { value?: Array<{ subscriptionId?: string; clientState?: string; lifecycleEvent?: string }> };
      try {
        body = await c.req.json<{ value?: Array<{ subscriptionId?: string; clientState?: string; lifecycleEvent?: string }> }>();
      }
      catch (err) {
        logger.warn({ err }, 'Microsoft webhook: invalid JSON body');
        return c.json(
          { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Invalid JSON body', status: 400 } },
          400,
        );
      }

      const notifications = Array.isArray(body.value) ? body.value : [];

      if (notifications.length > MICROSOFT_MAX_NOTIFICATIONS) {
        return c.json(
          { error: { code: ErrorCode.VALIDATION_ERROR, message: 'Too many notifications in payload', status: 400 } },
          400,
        );
      }

      const redisUrl = process.env['REDIS_URL'] ?? '';
      const syncQueue = getSyncQueue(redisUrl);
      const db = c.get('db');
      const repo = createRepository(db);

      // ── Batch DB lookups: 3 queries instead of 3N ────────────────────────────

      // 1. Collect all subscription IDs that have a value and batch-fetch them.
      const externalIds = notifications
        .map(n => n.subscriptionId)
        .filter((id): id is string => id !== undefined && id !== '');

      if (externalIds.length === 0) {
        return c.body(null, 202);
      }

      const subRows = await repo.getWebhookSubscriptionsByExternalIds(externalIds);
      const subsByExternalId = new Map(subRows.map(s => [s.externalSubscriptionId, s]));

      // 2. Collect calendar IDs from found subscriptions and batch-fetch them.
      const calendarIds = [...new Set(
        subRows.map(s => s.calendarId).filter((id): id is string => id !== null && id !== undefined),
      )];
      const calRows = await repo.getCalendarsByIds(calendarIds);
      const calsById = new Map(calRows.map(cal => [cal.id, cal]));

      // 3. Collect account IDs from found calendars and batch-fetch them.
      const accountIds = [...new Set(calRows.map(cal => cal.accountId))];
      const accountRows = await repo.getAccountsByIds(accountIds);
      const accountsById = new Map(accountRows.map(acc => [acc.id, acc]));

      // ── Per-notification logic (identical to before, using maps) ─────────────

      // Deduplicates enqueueCalendarSync calls within this single POST request.
      // A Microsoft batch payload can contain multiple notifications for the same user
      // (one per calendar). Any branch below that calls enqueueCalendarSync must check
      // this Set first and add the userId after enqueueing, so only one job is created
      // per user per POST.
      const enqueuedUserIds = new Set<string>();

      for (const notification of notifications) {
        const subscriptionId = notification.subscriptionId;
        if (!subscriptionId) {
          continue;
        }

        // Look up subscription by external ID
        const sub = subsByExternalId.get(subscriptionId);
        if (!sub) {
          logger.info({ subscriptionId }, 'Microsoft webhook: unknown subscription ID, skipping');
          continue;
        }

        // Verify clientState
        if (sub.channelToken === null) {
          // Pre-migration subscription — skip verification but log a warning
          // TODO: these old subscriptions will be rotated by the next renewal cycle
          logger.warn({ subscriptionId }, 'Microsoft webhook: subscription missing channel token (pre-migration); skipping verification');
        }
        else {
          const storedClientState = decrypt(sub.channelToken);
          if (!notification.clientState || !timingSafeStringEq(notification.clientState, storedClientState)) {
            logger.warn({ subscriptionId }, 'Microsoft webhook: clientState mismatch; skipping notification');
            logger.info({ event: 'webhook_received', provider: 'microsoft', outcome: 'rejected' }, 'Webhook rejected');
            continue;
          }
        }

        // Look up account via calendar FK (Microsoft subscriptions are now calendar-level)
        if (!sub.calendarId) {
          logger.warn({ subscriptionId }, 'Microsoft webhook: subscription missing calendarId; skipping');
          continue;
        }
        const cal = calsById.get(sub.calendarId);
        if (!cal) {
          logger.warn({ subscriptionId, calendarId: sub.calendarId }, 'Microsoft webhook: calendar not found for subscription');
          continue;
        }
        const account = accountsById.get(cal.accountId);
        if (!account) {
          logger.warn({ subscriptionId, calendarId: sub.calendarId, accountId: cal.accountId }, 'Microsoft webhook: account not found for calendar');
          continue;
        }

        const lifecycleEvent = notification.lifecycleEvent;

        // Track true webhook volume regardless of cap decision (mirrors Google path)
        void incrementWebhookArrival(redis, 'microsoft');

        if (lifecycleEvent === 'reauthorizationRequired') {
          // Per-user rate cap + circuit breaker — same gate as other MS branches
          const { allowed: msUserAllowed, tripped: msUserTripped } = await checkAndCountUserWebhook(redis, account.userId);
          if (msUserTripped) {
            Sentry.captureMessage('per-user webhook breaker tripped', 'warning');
          }
          if (!msUserAllowed) {
            logger.info({ subscriptionId, userId: account.userId }, 'Microsoft webhook: per-user cap exceeded; skipping reauthorize enqueue');
            continue;
          }
          const reauthorizeQueue = getWebhookReauthorizeQueue(redisUrl);
          await enqueueWebhookReauthorize(reauthorizeQueue, subscriptionId);
          logger.info({ subscriptionId }, 'Microsoft webhook: webhook-reauthorize job enqueued');
          logger.info({ event: 'webhook_received', provider: 'microsoft', outcome: 'accepted' }, 'Webhook accepted');
        }
        else if (lifecycleEvent === 'subscriptionRemoved') {
          // Ownership check: only act if the linked account is still active.
          // A forged subscriptionRemoved with a leaked subscriptionId+clientState for
          // a deleted account would otherwise mutate DB rows for no valid user.
          if (account.status === 'deleted' || account.deletedAt != null) {
            logger.warn({ subscriptionId, accountId: account.id }, 'Microsoft webhook: subscriptionRemoved ignored — account is deleted');
            continue;
          }

          // WB2: single enqueue (no API-side DB write between two ops).
          // The worker handles force-delete-then-recreate atomically; BullMQ retries on failure.
          // ensureSubscriptionsForSourceCalendars remains the ultimate safety net.
          const subscribeQueue = getWebhookSubscribeQueue(redisUrl);
          await enqueueWebhookSubscribe(subscribeQueue, sub.calendarId, true);
          logger.info({ subscriptionId, calendarId: sub.calendarId }, 'Microsoft webhook: subscriptionRemoved — webhook-subscribe(force) job enqueued');
          logger.info({ event: 'webhook_received', provider: 'microsoft', outcome: 'accepted' }, 'Webhook accepted');
        }
        else if (lifecycleEvent === 'missed') {
          // WB1: notification gap — clear the calendar's syncToken to force a full resync on next sync cycle.
          // Still enqueue a calendar-sync (respecting per-user dedup) so recovery is immediate.
          await repo.updateCalendarSyncToken(sub.calendarId, null);
          logger.info({ subscriptionId, calendarId: sub.calendarId }, 'Microsoft webhook: missed lifecycle — syncToken cleared for full resync');
          if (enqueuedUserIds.has(account.userId)) {
            logger.info({ subscriptionId, userId: account.userId }, 'Microsoft webhook: skipping duplicate calendar-sync job for userId (missed)');
            continue;
          }
          // Per-user rate cap + circuit breaker — fail open; skip enqueue on over-cap/paused
          {
            const { allowed: msUserAllowed, tripped: msUserTripped } = await checkAndCountUserWebhook(redis, account.userId);
            if (msUserTripped) {
              Sentry.captureMessage('per-user webhook breaker tripped', 'warning');
            }
            if (!msUserAllowed) {
              logger.info({ subscriptionId, userId: account.userId }, 'Microsoft webhook: per-user cap exceeded; skipping enqueue (missed)');
              continue;
            }
          }
          await enqueueCalendarSync(syncQueue, account.userId, { trigger: 'webhook', priority: 1, requestId: c.get('requestId') });
          enqueuedUserIds.add(account.userId);
          logger.info({ subscriptionId, userId: account.userId }, 'Microsoft webhook: missed lifecycle — calendar-sync job enqueued');
          logger.info({ event: 'webhook_received', provider: 'microsoft', outcome: 'accepted' }, 'Webhook accepted');
        }
        else {
          // Regular change notification — enqueue a calendar-sync.
          // Deduplicate: when multiple per-calendar notifications arrive for the same user in one
          // POST, only enqueue a single sync job.
          if (enqueuedUserIds.has(account.userId)) {
            logger.info({ subscriptionId, userId: account.userId }, 'Microsoft webhook: skipping duplicate calendar-sync job for userId');
            continue;
          }
          // Per-user rate cap + circuit breaker — fail open; skip enqueue on over-cap/paused
          {
            const { allowed: msUserAllowed, tripped: msUserTripped } = await checkAndCountUserWebhook(redis, account.userId);
            if (msUserTripped) {
              Sentry.captureMessage('per-user webhook breaker tripped', 'warning');
            }
            if (!msUserAllowed) {
              logger.info({ subscriptionId, userId: account.userId }, 'Microsoft webhook: per-user cap exceeded; skipping enqueue');
              continue;
            }
          }
          await enqueueCalendarSync(syncQueue, account.userId, { trigger: 'webhook', priority: 1, requestId: c.get('requestId') });
          enqueuedUserIds.add(account.userId);
          logger.info({ subscriptionId, userId: account.userId, lifecycleEvent: lifecycleEvent ?? 'none' }, 'Microsoft webhook: calendar-sync job enqueued');
          logger.info({ event: 'webhook_received', provider: 'microsoft', outcome: 'accepted' }, 'Webhook accepted');
        }
      }

      return c.body(null, 202);
    });

  return webhooksRouter;
}
