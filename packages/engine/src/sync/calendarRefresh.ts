import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Redis } from 'ioredis';

import type * as schema from '../db/schema.js';
import { createRepository } from '../db/repository.js';
import logger from '../lib/logger.js';
import { GoogleCalendarProvider } from '../providers/google.js';
import { MicrosoftCalendarProvider } from '../providers/microsoft.js';
import { NeedsReauthError, ensureValidToken, makeTokensRefreshedCallback } from '../auth/tokenManager.js';
import { notifyPermissionLost } from './notifications.js';

type Db = PostgresJsDatabase<typeof schema>;

/**
 * Fetches the current calendar list from the provider for the given account
 * and upserts each calendar into the database.
 *
 * Skips silently if the account is not found or needs re-authentication.
 */
export async function runCalendarRefresh(accountId: string, db: Db, redis: Redis | null): Promise<void> {
  const repo = createRepository(db);

  const account = await repo.getAccountById(accountId);
  if (!account) {
    logger.warn({ accountId }, 'calendar-refresh: account not found; skipping');
    return;
  }

  if (account.status === 'needs_reauth') {
    logger.warn({ accountId, email: account.email }, 'calendar-refresh: account needs re-auth; skipping');
    return;
  }

  let provider: GoogleCalendarProvider | MicrosoftCalendarProvider;
  try {
    const validToken = await ensureValidToken(account, repo, db, redis);
    if (validToken.provider === 'google') {
      provider = new GoogleCalendarProvider(
        validToken.client,
        makeTokensRefreshedCallback(repo, account.id, account.email, 'calendar-refresh'),
        account.email,
      );
    }
    else {
      provider = new MicrosoftCalendarProvider(validToken.accessToken);
    }
  }
  catch (err) {
    if (err instanceof NeedsReauthError) {
      logger.warn({ accountId, email: account.email }, 'calendar-refresh: token validation requires re-auth');
      throw err;
    }
    logger.error({ accountId, err }, 'calendar-refresh: unexpected error during token validation; skipping');
    return;
  }

  let calendars: Awaited<ReturnType<typeof provider.listCalendars>>;
  try {
    calendars = await provider.listCalendars();
  }
  catch (err) {
    if (err instanceof NeedsReauthError) {
      logger.warn({ accountId, email: account.email }, 'calendar-refresh: listCalendars requires re-auth');
    }
    throw err;
  }
  logger.info({ accountId, count: calendars.length }, 'calendar-refresh: fetched calendar list');

  for (const cal of calendars) {
    try {
      // Read the existing row BEFORE the upsert to detect is_writable true→false transitions.
      const existing = await repo.getCalendarByAccountAndExternalId(accountId, cal.externalId);
      const oldIsWritable = existing?.isWritable ?? null;
      const newIsWritable = cal.isWritable ?? null;

      const upserted = await repo.upsertCalendar({
        accountId,
        externalId: cal.externalId,
        name: cal.name,
        accessRole: cal.accessRole,
        isWritable: cal.isWritable,
        calendarKind: cal.calendarKind,
      });

      // Detect genuine downgrade: old was explicitly true, new is explicitly false.
      // null→false is NOT a downgrade (unknown→read-only, e.g. first refresh of a new account).
      if (oldIsWritable === true && newIsWritable === false) {
        logger.warn({ accountId, calendarId: upserted.id, externalId: cal.externalId }, 'calendar-refresh: calendar lost write access; checking affected mappings');
        try {
          const brokenMappings = await repo.getActiveMappingsBrokenByCalendarDowngrade(upserted.id);
          const userId = await repo.getUserIdForCalendar(upserted.id);
          for (const mapping of brokenMappings) {
            const paused = await repo.pauseSyncMapping(mapping.id, 'permission_lost');
            if (paused) {
              logger.warn({ mappingId: mapping.id, calendarId: upserted.id }, 'calendar-refresh: paused mapping due to permission loss');
              if (userId != null) {
                await notifyPermissionLost(db, userId, mapping.id);
              }
            }
          }
        }
        catch (downgradeErr) {
          logger.error({ accountId, calendarId: upserted.id, err: downgradeErr }, 'calendar-refresh: error handling permission downgrade; continuing');
        }
      }
    }
    catch (err) {
      logger.error({ accountId, externalId: cal.externalId, err }, 'calendar-refresh: failed to upsert calendar; continuing');
    }
  }

  // Remove calendars that no longer exist on the provider side
  const providerExternalIds = new Set(calendars.map(c => c.externalId));
  const dbCalendars = await repo.getCalendarsByAccountId(accountId);

  if (calendars.length === 0 && dbCalendars.length > 0) {
    logger.warn({ accountId, dbCount: dbCalendars.length }, 'calendar-refresh: provider returned 0 calendars but account has calendars in DB; skipping deletion to prevent data loss from transient empty response');
    logger.info({ accountId, upserted: 0, deleted: 0, skipped: 0 }, 'calendar-refresh: complete');
    return;
  }
  let deleted = 0;
  let skipped = 0;
  for (const dbCal of dbCalendars) {
    if (providerExternalIds.has(dbCal.externalId)) {
      continue;
    }
    try {
      const referenced = await repo.isCalendarReferencedByActiveMapping(dbCal.id);
      if (referenced) {
        logger.warn({ accountId, calendarId: dbCal.id, externalId: dbCal.externalId }, 'calendar-refresh: stale calendar is referenced by active mapping; skipping deletion');
        skipped++;
        continue;
      }
      await repo.deleteCalendarById(dbCal.id);
      deleted++;
    }
    catch (err) {
      logger.error({ accountId, calendarId: dbCal.id, externalId: dbCal.externalId, err }, 'calendar-refresh: failed to delete stale calendar; continuing');
    }
  }

  logger.info({ accountId, upserted: calendars.length, deleted, skipped }, 'calendar-refresh: complete');
}
