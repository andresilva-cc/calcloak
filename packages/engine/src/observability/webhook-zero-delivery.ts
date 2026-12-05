import * as Sentry from '@sentry/node';
import type { Redis } from 'ioredis';

import { sumWebhookArrivals } from '@calcloak/shared/observability/webhook-metrics';

import { createRepository } from '../db/repository.js';
import { db } from '../db/index.js';
import logger from '../lib/logger.js';

export const WEBHOOK_ZERO_DELIVERY_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

// Alert window: how many minutes of silence trigger the zero-delivery alarm.
// Default 1440 (24 h) avoids false positives on overnight / idle gaps for
// low-traffic deployments. Override via env for higher-traffic environments.
export const WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES
  = process.env['WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES'] !== undefined
    ? Number(process.env['WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES'])
    : 1440;

const PROVIDERS = ['google', 'microsoft'] as const;

async function checkProviderDelivery(redis: Redis, provider: string): Promise<void> {
  const arrivals = await sumWebhookArrivals(redis, provider, WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES);

  // Only alarm for subscriptions that have been alive at least as long as the
  // alert window — new/recently-renewed subs have no expected deliveries yet.
  const repo = createRepository(db);
  const cutoff = new Date(Date.now() - WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES * 60 * 1000);
  const activeSubscriptions = await repo.countWebhookSubscriptionsOlderThan(provider, cutoff);

  if (activeSubscriptions === 0) {
    logger.info(
      { provider, arrivals, activeSubscriptions, windowMinutes: WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES },
      'webhook_arrival_rate',
    );
    return;
  }

  const pollDetectedChanges = await repo.countPollDetectedChangesForSubscribedSource(provider, cutoff);

  logger.info(
    { provider, arrivals, activeSubscriptions, pollDetectedChanges, windowMinutes: WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES },
    'webhook_arrival_rate',
  );

  if (arrivals === 0 && pollDetectedChanges > 0) {
    const msg
      = `Webhook delivery gap for ${provider}: ${pollDetectedChanges} poll-detected `
        + `source change(s) over ${WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES}m but 0 webhook arrivals`;
    logger.warn(
      { provider, windowMinutes: WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES, activeSubscriptions, pollDetectedChanges },
      'webhook_zero_delivery',
    );
    Sentry.withScope((scope) => {
      scope.setTag('alert_class', 'delivery_gap');
      Sentry.captureMessage(msg, 'warning');
    });
  }
}

export async function emitWebhookZeroDelivery(redis: Redis): Promise<void> {
  for (const provider of PROVIDERS) {
    try {
      await checkProviderDelivery(redis, provider);
    }
    catch (err) {
      logger.warn({ provider, err }, 'webhook_zero_delivery_check_failed');
    }
  }
}

export function startWebhookZeroDeliveryChecker(redis: Redis): NodeJS.Timeout {
  let inFlight = false;

  const interval = setInterval(() => {
    if (inFlight) {
      return;
    }
    inFlight = true;
    void emitWebhookZeroDelivery(redis).finally(() => {
      inFlight = false;
    });
  }, WEBHOOK_ZERO_DELIVERY_INTERVAL_MS);
  interval.unref();
  return interval;
}
