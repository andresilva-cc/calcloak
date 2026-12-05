import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

import { sendEmail } from '@calcloak/shared/email';
import { getRedis } from '@calcloak/shared/redis';

import type * as schema from '../db/schema.js';
import { createRepository } from '../db/repository.js';
import logger from '../lib/logger.js';
import { buildActionRequiredEmail } from './render.js';
import type { NotificationType } from './render.js';

type Db = PostgresJsDatabase<typeof schema>;

/**
 * exported so the reauth-reconciliation sweep (sync/notifications.ts) can derive its
 * own read-or-unread dedup window from the SAME env var/default as this email cooldown,
 * instead of hardcoding a separate 24h constant that could silently drift out of sync.
 */
export function getCooldownSeconds(): number {
  const env = process.env['NOTIFICATION_EMAIL_COOLDOWN_SECONDS'];
  if (env === undefined) {
    return 86400;
  }
  const n = Number(env);
  return Number.isFinite(n) && n > 0 ? n : 86400;
}

export async function sendActionRequiredEmail(
  db: Db,
  opts: {
    userId: string;
    type: NotificationType;
    actionUrl: string;
    params: Record<string, string>;
  },
): Promise<void> {
  try {
    if (
      process.env['RESEND_API_KEY'] === undefined
      || process.env['EMAIL_FROM'] === undefined
      || process.env['REDIS_URL'] === undefined
    ) {
      return;
    }

    const repo = createRepository(db);
    const contact = await repo.getUserContact(opts.userId);
    if (contact === undefined) {
      return;
    }

    const redisUrl = process.env['REDIS_URL'];
    const redis = getRedis(redisUrl);
    const cooldownKey = `email-notif:${opts.userId}:${opts.type}:${opts.actionUrl}`;
    const ok = await redis.set(cooldownKey, '1', 'EX', getCooldownSeconds(), 'NX');
    if (ok !== 'OK') {
      return;
    }

    const base = process.env['WEB_BASE_URL'];
    if (!base) {
      logger.warn({ userId: opts.userId }, 'WEB_BASE_URL not set — email CTA will use relative URL');
    }
    const ctaUrl = base ? base + opts.actionUrl : opts.actionUrl;

    const { subject, react } = buildActionRequiredEmail(contact.locale, opts.type, opts.params, ctaUrl);
    await sendEmail({ to: contact.email, subject, react });
  }
  catch (err) {
    logger.error({ userId: opts.userId, type: opts.type, err }, 'sendActionRequiredEmail failed; non-fatal');
  }
}
