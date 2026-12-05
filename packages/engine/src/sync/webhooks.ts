import { randomBytes, randomUUID } from 'node:crypto';

import * as Sentry from '@sentry/node';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { GaxiosError } from 'gaxios';

import type { Redis } from 'ioredis';

import { NeedsReauthError, ensureValidToken, makeTokensRefreshedCallback } from '../auth/tokenManager.js';
import { createRepository } from '../db/repository.js';
import type { WebhookSubscription } from '../db/schema.js';
import type * as schema from '../db/schema.js';
import { decrypt, encrypt } from '../lib/crypto.js';
import logger from '../lib/logger.js';
import { GoogleCalendarProvider } from '../providers/google.js';
import { MicrosoftCalendarProvider } from '../providers/microsoft.js';

type Db = PostgresJsDatabase<typeof schema>;

/** Google's hard max for events.watch() is 7 days; use 6.5 to ensure renewal before expiry. */
const GOOGLE_EXPIRY_MS = 6.5 * 24 * 60 * 60 * 1000;

/**
 * Microsoft's max for calendar change subscriptions is ~3 days; use 2.9 to ensure renewal.
 *
 * NOTE: During development without a public URL, Microsoft subscription creation will fail
 * because Graph performs a synchronous validation handshake against the notificationUrl
 * before confirming the subscription. Use an ngrok tunnel or another public HTTPS URL as
 * WEBHOOK_CALLBACK_BASE_URL in that case. The account connect flow is not blocked —
 * subscription creation failures are logged at WARN and polling covers the gap.
 */
const MICROSOFT_EXPIRY_MS = 2.9 * 24 * 60 * 60 * 1000;

export async function createGoogleSubscription(
  calendarId: string,
  calendarExternalId: string,
  provider: GoogleCalendarProvider,
  callbackUrl: string,
  db: Db,
): Promise<WebhookSubscription | undefined> {
  const repo = createRepository(db);
  const channelId = randomUUID();
  const expiration = Date.now() + GOOGLE_EXPIRY_MS;
  const channelToken = randomBytes(32).toString('hex');

  const result = await provider.watchCalendar({
    calendarId: calendarExternalId,
    channelId,
    callbackUrl,
    expiration,
    token: channelToken,
  });

  const expiresAt = new Date(Number(result.expiration ?? expiration));

  const inserted = await repo.insertWebhookSubscription({
    calendarId,
    provider: 'google',
    externalSubscriptionId: result.channelId,
    resourceId: result.resourceId,
    channelToken: encrypt(channelToken),
    expiresAt,
  });

  if (!inserted) {
    // Another concurrent operation already inserted a row — revoke our orphan channel
    logger.info({ calendarId }, 'Concurrent race: revoking orphan Google channel (DB row already exists)');
    try {
      await provider.stopChannel({ channelId: result.channelId, resourceId: result.resourceId });
    }
    catch (revokeErr) {
      logger.warn({ calendarId, channelId: result.channelId, err: revokeErr }, 'Failed to revoke orphan Google channel after race; subscription will expire naturally');
    }
  }

  return inserted;
}

export async function renewGoogleSubscription(
  sub: WebhookSubscription,
  provider: GoogleCalendarProvider,
  callbackUrl: string,
  db: Db,
): Promise<WebhookSubscription> {
  const repo = createRepository(db);

  // Stop the existing channel — 404 means it already expired, treat as no-op
  try {
    await provider.stopChannel({
      channelId: sub.externalSubscriptionId,
      resourceId: sub.resourceId,
    });
  }
  catch (err) {
    if (err instanceof GaxiosError && err.status === 404) {
      logger.info({ channelId: sub.externalSubscriptionId }, 'Google channel already expired; skipping stopChannel');
    }
    else {
      throw err;
    }
  }

  // Look up the calendar's external ID so we can register a new channel
  // Google subscriptions always have calendarId set
  if (!sub.calendarId) {
    throw new Error(`Google webhook subscription missing calendarId: ${sub.id}`);
  }
  const cal = await repo.getCalendarById(sub.calendarId);
  if (!cal) {
    throw new Error(`Calendar not found for webhook subscription renewal: ${sub.calendarId}`);
  }

  // Register a new channel
  const channelId = randomUUID();
  const expiration = Date.now() + GOOGLE_EXPIRY_MS;
  const channelToken = randomBytes(32).toString('hex');

  const result = await provider.watchCalendar({
    calendarId: cal.externalId,
    channelId,
    callbackUrl,
    expiration,
    token: channelToken,
  });

  const newExpiresAt = new Date(Number(result.expiration ?? expiration));

  return repo.updateWebhookSubscription(sub.id, {
    externalSubscriptionId: result.channelId,
    resourceId: result.resourceId,
    channelToken: encrypt(channelToken),
    expiresAt: newExpiresAt,
  });
}

export async function createMicrosoftSubscription(
  calendarId: string,
  calendarExternalId: string,
  provider: MicrosoftCalendarProvider,
  callbackUrl: string,
  db: Db,
): Promise<WebhookSubscription | undefined> {
  const repo = createRepository(db);
  const expirationDateTime = new Date(Date.now() + MICROSOFT_EXPIRY_MS).toISOString();
  const clientState = randomBytes(32).toString('hex');

  const result = await provider.createGraphSubscription({
    notificationUrl: callbackUrl,
    lifecycleNotificationUrl: callbackUrl,
    resource: `me/calendars/${calendarExternalId}/events`,
    expirationDateTime,
    clientState,
  });

  const expiresAt = new Date(result.expirationDateTime);

  const inserted = await repo.insertWebhookSubscription({
    calendarId,
    provider: 'microsoft',
    externalSubscriptionId: result.id,
    resourceId: null,
    channelToken: encrypt(clientState),
    expiresAt,
  });

  if (!inserted) {
    // Another concurrent operation already inserted a row — revoke our orphan subscription
    logger.info({ calendarId }, 'Concurrent race: revoking orphan Microsoft subscription (DB row already exists)');
    try {
      await provider.deleteGraphSubscription(result.id);
    }
    catch (revokeErr) {
      logger.warn({ calendarId, subscriptionId: result.id, err: revokeErr }, 'Failed to revoke orphan Microsoft subscription after race; subscription will expire naturally');
    }
  }

  return inserted;
}

export async function renewMicrosoftSubscription(
  sub: WebhookSubscription,
  provider: MicrosoftCalendarProvider,
  db: Db,
): Promise<WebhookSubscription> {
  const repo = createRepository(db);
  const expirationDateTime = new Date(Date.now() + MICROSOFT_EXPIRY_MS).toISOString();

  const clientState = sub.channelToken ? decrypt(sub.channelToken) : undefined;

  // Store the provider-confirmed expirationDateTime, not the locally-requested value.
  // Microsoft Graph can cap to a shorter expiry than requested.
  const response = await provider.renewGraphSubscription({
    subscriptionId: sub.externalSubscriptionId,
    expirationDateTime,
    ...(clientState ? { clientState } : {}),
  });

  const expiresAt = new Date(response.expirationDateTime);

  return repo.updateWebhookSubscription(sub.id, { expiresAt });
}

const WEBHOOK_RENEWAL_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Renew all webhook subscriptions expiring within the next 24 hours.
 * Called by the webhook-renew BullMQ job (runs every 6 hours).
 * Best-effort per-subscription: failures delete the row and log at WARN;
 * polling will cover the gap until the next subscription creation on reconnect.
 */
export async function runWebhookRenewal(db: Db, redis: Redis | null): Promise<void> {
  const repo = createRepository(db);
  const threshold = new Date(Date.now() + WEBHOOK_RENEWAL_WINDOW_MS);
  const expiring = await repo.getExpiringWebhookSubscriptions(threshold);

  const callbackBaseUrl = process.env['WEBHOOK_CALLBACK_BASE_URL'];
  if (!callbackBaseUrl) {
    logger.warn('WEBHOOK_CALLBACK_BASE_URL not set; skipping webhook renewal run');
    return;
  }

  if (expiring.length === 0) {
    await ensureSubscriptionsForSourceCalendars(db, redis);
    return;
  }

  logger.info({ count: expiring.length }, 'Starting webhook renewal for expiring subscriptions');

  for (const sub of expiring) {
    try {
      // All subscriptions (both Google and Microsoft) are now calendar-level.
      const cal = await repo.getCalendarById(sub.calendarId);
      if (!cal) {
        logger.warn({ subscriptionId: sub.id, calendarId: sub.calendarId }, 'Calendar not found for webhook subscription; skipping renewal');
        continue;
      }
      const account = await repo.getAccountById(cal.accountId);
      if (!account) {
        logger.warn({ subscriptionId: sub.id, calendarId: sub.calendarId, accountId: cal.accountId }, 'Account not found for webhook subscription; skipping renewal');
        continue;
      }

      if (account.status === 'needs_reauth') {
        logger.warn(
          { subscriptionId: sub.id, accountId: account.id, email: account.email },
          'Account needs_reauth; skipping webhook renewal',
        );
        continue;
      }

      const validToken = await ensureValidToken(account, repo, db, redis);

      if (validToken.provider === 'google') {
        const provider = new GoogleCalendarProvider(
          validToken.client,
          makeTokensRefreshedCallback(repo, account.id, account.email, 'webhook-renewal'),
        );
        const callbackUrl = `${callbackBaseUrl}/v1/webhooks/google`;
        await renewGoogleSubscription(sub, provider, callbackUrl, db);
      }
      else {
        const provider = new MicrosoftCalendarProvider(validToken.accessToken);
        await renewMicrosoftSubscription(sub, provider, db);
      }

      logger.info({ subscriptionId: sub.id, provider: sub.provider }, 'Webhook subscription renewed successfully');
    }
    catch (err) {
      if (err instanceof NeedsReauthError) {
        logger.warn({ subscriptionId: sub.id, err }, 'Account needs re-auth during webhook renewal; skipping');
        continue;
      }

      logger.warn(
        { subscriptionId: sub.id, provider: sub.provider, err },
        'Webhook subscription renewal failed; deleting subscription row (polling will cover the gap)',
      );
      Sentry.withScope((scope) => {
        scope.setTag('alert_class', 'renewal_failure');
        scope.setExtra('provider', sub.provider);
        scope.setExtra('subscriptionId', sub.id);
        Sentry.captureException(err, { fingerprint: ['webhook-renewal-failed'] });
      });
      try {
        await repo.deleteWebhookSubscription(sub.id);
      }
      catch (deleteErr) {
        logger.error({ subscriptionId: sub.id, err: deleteErr }, 'Failed to delete webhook subscription after renewal failure');
      }
    }
  }

  await ensureSubscriptionsForSourceCalendars(db, redis);
}

/**
 * Ensure every source calendar referenced in an active sync mapping has a webhook subscription.
 * Called at the end of runWebhookRenewal so that mappings created after account connect
 * (when no subscriptions existed yet) are picked up within 6 hours.
 * Best-effort: failures are logged at WARN and do not throw.
 */
export async function ensureSubscriptionsForSourceCalendars(db: Db, redis: Redis | null): Promise<void> {
  const callbackBaseUrl = process.env['WEBHOOK_CALLBACK_BASE_URL'];
  if (!callbackBaseUrl) {
    return;
  }

  const repo = createRepository(db);

  const allSourceIds = await repo.getSourceCalendarIdsWithMappings();

  if (allSourceIds.length === 0) {
    return;
  }

  // Both Google and Microsoft coverage is now checked per calendar_id.
  const coveredCalendarIdsList = await repo.getCalendarIdsWithWebhookSubscriptions();
  const coveredCalendarIds = new Set(coveredCalendarIdsList);

  const missingIds = allSourceIds.filter(id => !coveredCalendarIds.has(id));

  if (missingIds.length === 0) {
    return;
  }

  logger.info({ count: missingIds.length }, 'Creating missing webhook subscriptions for source calendars');

  for (const calendarId of missingIds) {
    try {
      const cal = await repo.getCalendarById(calendarId);
      if (!cal) {
        logger.warn({ calendarId }, 'Calendar not found for webhook subscription creation; skipping');
        continue;
      }

      const account = await repo.getAccountById(cal.accountId);
      if (!account) {
        logger.warn({ calendarId, accountId: cal.accountId }, 'Account not found for webhook subscription creation; skipping');
        continue;
      }

      if (account.status === 'needs_reauth') {
        logger.warn({ calendarId, accountId: account.id, email: account.email }, 'Account needs_reauth; skipping webhook subscription creation');
        continue;
      }

      const validToken = await ensureValidToken(account, repo, db, redis);

      if (validToken.provider === 'google') {
        const provider = new GoogleCalendarProvider(
          validToken.client,
          makeTokensRefreshedCallback(repo, account.id, account.email, 'webhook-ensure-subscriptions'),
        );
        const callbackUrl = `${callbackBaseUrl}/v1/webhooks/google`;
        await createGoogleSubscription(cal.id, cal.externalId, provider, callbackUrl, db);
      }
      else {
        const provider = new MicrosoftCalendarProvider(validToken.accessToken);
        const callbackUrl = `${callbackBaseUrl}/v1/webhooks/microsoft`;
        await createMicrosoftSubscription(cal.id, cal.externalId, provider, callbackUrl, db);
      }

      logger.info({ calendarId: cal.id, externalId: cal.externalId, provider: account.provider }, 'Webhook subscription created for source calendar');
    }
    catch (err) {
      if (err instanceof NeedsReauthError) {
        logger.warn({ calendarId, err }, 'Account needs re-auth during webhook subscription creation; skipping');
        continue;
      }

      logger.warn({ calendarId, err }, 'Failed to create webhook subscription for source calendar; polling will cover the gap');
    }
  }
}

/**
 * Create webhook subscriptions for all source calendars of the given account.
 * Called after account connect and calendar enumeration. Best-effort: failures
 * are logged at WARN level and do not block the connect flow (polling is the fallback).
 */
export async function createSubscriptionsForAccount(
  accountId: string,
  provider: 'google' | 'microsoft',
  providerInstance: GoogleCalendarProvider | MicrosoftCalendarProvider,
  db: Db,
): Promise<void> {
  const callbackBaseUrl = process.env['WEBHOOK_CALLBACK_BASE_URL'];
  if (!callbackBaseUrl) {
    logger.warn({ accountId }, 'WEBHOOK_CALLBACK_BASE_URL not set; skipping webhook subscription creation');
    return;
  }

  const repo = createRepository(db);

  const accountCalendars = await repo.getCalendarsByAccountId(accountId);

  if (accountCalendars.length === 0) {
    return;
  }

  const sourceCalendarIdsList = await repo.getSourceCalendarIdsForAccount(accountId);
  const sourceCalendarIds = new Set(sourceCalendarIdsList);

  if (sourceCalendarIds.size === 0) {
    return;
  }

  for (const cal of accountCalendars) {
    if (!sourceCalendarIds.has(cal.id)) {
      continue;
    }

    const existing = await repo.getWebhookSubscriptionByCalendarId(cal.id, provider);
    if (existing) {
      continue;
    }

    try {
      if (provider === 'google') {
        const callbackUrl = `${callbackBaseUrl}/v1/webhooks/google`;
        await createGoogleSubscription(cal.id, cal.externalId, providerInstance as GoogleCalendarProvider, callbackUrl, db);
        logger.info({ calendarId: cal.id, externalId: cal.externalId }, 'Google webhook subscription created');
      }
      else {
        const callbackUrl = `${callbackBaseUrl}/v1/webhooks/microsoft`;
        await createMicrosoftSubscription(cal.id, cal.externalId, providerInstance as MicrosoftCalendarProvider, callbackUrl, db);
        logger.info({ calendarId: cal.id, externalId: cal.externalId }, 'Microsoft webhook subscription created');
      }
    }
    catch (err) {
      logger.warn({ calendarId: cal.id, externalId: cal.externalId, err }, 'Failed to create webhook subscription; polling will cover the gap');
    }
  }
}

/**
 * Reauthorize a specific Microsoft Graph subscription by its internal row.
 * On failure, deletes the subscription row so polling covers the gap until
 * the next ensureSubscriptionsForSourceCalendars gap-fill pass.
 */
export async function reauthorizeMicrosoftSubscription(
  sub: WebhookSubscription,
  provider: MicrosoftCalendarProvider,
  db: Db,
): Promise<void> {
  try {
    await provider.reauthorizeSubscription(sub.externalSubscriptionId);
    logger.info({ subscriptionId: sub.id }, 'Microsoft subscription reauthorized successfully');
  }
  catch (err) {
    logger.warn(
      { subscriptionId: sub.id, externalSubscriptionId: sub.externalSubscriptionId, err },
      'Microsoft subscription reauthorize failed; deleting row (polling will cover the gap)',
    );
    const repo = createRepository(db);
    try {
      await repo.deleteWebhookSubscription(sub.id);
    }
    catch (deleteErr) {
      logger.error({ subscriptionId: sub.id, err: deleteErr }, 'Failed to delete webhook subscription after reauthorize failure');
    }
  }
}

/**
 * Look up a Microsoft subscription by external ID, obtain a fresh access token,
 * and reauthorize it. Called by the webhook-reauthorize BullMQ worker.
 * NeedsReauthError is caught and handled (function returns without throwing);
 * other errors are re-thrown so BullMQ can retry the job.
 */
export async function reauthorizeSubscriptionForId(externalSubscriptionId: string, db: Db, redis: Redis | null): Promise<void> {
  const repo = createRepository(db);

  const sub = await repo.getWebhookSubscriptionByExternalId(externalSubscriptionId);
  if (!sub) {
    logger.warn({ externalSubscriptionId }, 'webhook-reauthorize: subscription not found, skipping');
    return;
  }

  const cal = await repo.getCalendarById(sub.calendarId);
  if (!cal) {
    logger.warn({ externalSubscriptionId, subscriptionId: sub.id, calendarId: sub.calendarId }, 'webhook-reauthorize: calendar not found, skipping');
    return;
  }

  const account = await repo.getAccountById(cal.accountId);
  if (!account) {
    logger.warn({ externalSubscriptionId, calendarId: sub.calendarId, accountId: cal.accountId }, 'webhook-reauthorize: account not found, skipping');
    return;
  }

  if (account.status === 'needs_reauth') {
    logger.warn({ externalSubscriptionId, accountId: account.id, email: account.email }, 'webhook-reauthorize: account needs_reauth, skipping');
    return;
  }

  let validToken;
  try {
    validToken = await ensureValidToken(account, repo, db, redis);
  }
  catch (err) {
    if (err instanceof NeedsReauthError) {
      logger.warn({ externalSubscriptionId, err }, 'webhook-reauthorize: account needs re-auth, skipping');
      return;
    }
    throw err;
  }

  if (validToken.provider !== 'microsoft') {
    logger.warn({ externalSubscriptionId, provider: validToken.provider }, 'webhook-reauthorize: not a Microsoft account, skipping');
    return;
  }

  const provider = new MicrosoftCalendarProvider(validToken.accessToken);
  await reauthorizeMicrosoftSubscription(sub, provider, db);
}

/**
 * Ensure a single source calendar has a webhook subscription.
 * Called by the webhook-subscribe worker when a specific mapping is created.
 * When force=true, any existing subscription row is deleted first so a fresh one is created
 * (used by the subscriptionRemoved handler to re-subscribe atomically via BullMQ retry).
 * Best-effort: failures are logged at WARN level and do not throw.
 */
export async function ensureSubscriptionForCalendar(calendarId: string, db: Db, redis: Redis | null, force = false): Promise<void> {
  const callbackBaseUrl = process.env['WEBHOOK_CALLBACK_BASE_URL'];
  if (!callbackBaseUrl) {
    return;
  }

  const repo = createRepository(db);

  try {
    const cal = await repo.getCalendarById(calendarId);
    if (!cal) {
      logger.warn({ calendarId }, 'Calendar not found for webhook subscription creation; skipping');
      return;
    }

    const account = await repo.getAccountById(cal.accountId);
    if (!account) {
      logger.warn({ calendarId, accountId: cal.accountId }, 'Account not found for webhook subscription creation; skipping');
      return;
    }

    if (account.status === 'needs_reauth') {
      logger.warn({ calendarId, accountId: account.id, email: account.email }, 'Account needs_reauth; skipping webhook subscription creation');
      return;
    }

    // Check for existing subscription before refreshing tokens (cheaper path for already-covered cases)
    const existing = await repo.getWebhookSubscriptionByCalendarId(calendarId, account.provider);
    if (existing) {
      if (!force) {
        return;
      }
      // force=true: delete the stale row first so a fresh subscription is created below.
      // Idempotent: deleting a non-existent row is a no-op.
      await repo.deleteWebhookSubscription(existing.id);
      logger.info({ calendarId, subscriptionId: existing.id }, 'ensureSubscriptionForCalendar(force): deleted stale subscription row');
    }

    const validToken = await ensureValidToken(account, repo, db, redis);

    if (validToken.provider === 'google') {
      const provider = new GoogleCalendarProvider(
        validToken.client,
        makeTokensRefreshedCallback(repo, account.id, account.email, 'webhook-ensure-calendar'),
      );
      const callbackUrl = `${callbackBaseUrl}/v1/webhooks/google`;

      // Create the provider subscription first, then attempt the DB insert.
      // If the insert hits the unique constraint (another worker won the race),
      // revoke the orphan provider-side subscription we just created (O.59).
      const channelId = randomUUID();
      const expiration = Date.now() + GOOGLE_EXPIRY_MS;
      const channelToken = randomBytes(32).toString('hex');

      const result = await provider.watchCalendar({
        calendarId: cal.externalId,
        channelId,
        callbackUrl,
        expiration,
        token: channelToken,
      });

      const expiresAt = new Date(Number(result.expiration ?? expiration));

      const inserted = await repo.insertWebhookSubscription({
        calendarId: cal.id,
        provider: 'google',
        externalSubscriptionId: result.channelId,
        resourceId: result.resourceId,
        channelToken: encrypt(channelToken),
        expiresAt,
      });

      if (!inserted) {
        // Another worker already inserted a row — revoke our orphan channel
        logger.info({ calendarId: cal.id }, 'Concurrent subscribe race: revoking orphan Google channel (DB row already exists)');
        try {
          await provider.stopChannel({ channelId: result.channelId, resourceId: result.resourceId });
        }
        catch (revokeErr) {
          logger.warn({ calendarId: cal.id, channelId: result.channelId, err: revokeErr }, 'Failed to revoke orphan Google channel after race; subscription will expire naturally');
        }
        return;
      }
    }
    else {
      const provider = new MicrosoftCalendarProvider(validToken.accessToken);
      const callbackUrl = `${callbackBaseUrl}/v1/webhooks/microsoft`;

      const expirationDateTime = new Date(Date.now() + MICROSOFT_EXPIRY_MS).toISOString();
      const clientState = randomBytes(32).toString('hex');

      const result = await provider.createGraphSubscription({
        notificationUrl: callbackUrl,
        lifecycleNotificationUrl: callbackUrl,
        resource: `me/calendars/${cal.externalId}/events`,
        expirationDateTime,
        clientState,
      });

      const expiresAt = new Date(result.expirationDateTime);

      const inserted = await repo.insertWebhookSubscription({
        calendarId: cal.id,
        provider: 'microsoft',
        externalSubscriptionId: result.id,
        resourceId: null,
        channelToken: encrypt(clientState),
        expiresAt,
      });

      if (!inserted) {
        // Another worker already inserted a row — revoke our orphan subscription
        logger.info({ calendarId: cal.id }, 'Concurrent subscribe race: revoking orphan Microsoft subscription (DB row already exists)');
        try {
          await provider.deleteGraphSubscription(result.id);
        }
        catch (revokeErr) {
          logger.warn({ calendarId: cal.id, subscriptionId: result.id, err: revokeErr }, 'Failed to revoke orphan Microsoft subscription after race; subscription will expire naturally');
        }
        return;
      }
    }

    logger.info({ calendarId: cal.id, externalId: cal.externalId, provider: account.provider }, 'Webhook subscription created for source calendar');
  }
  catch (err) {
    if (err instanceof NeedsReauthError) {
      logger.warn({ calendarId, err }, 'Account needs re-auth during webhook subscription creation; skipping');
      return;
    }

    logger.warn({ calendarId, err }, 'Failed to create webhook subscription for source calendar; polling will cover the gap');
    // On the force path the subscription row was already deleted, so a transient failure here
    // leaves the calendar uncovered. Re-throw so the BullMQ worker marks the job failed and retries.
    if (force) {
      throw err;
    }
  }
}
