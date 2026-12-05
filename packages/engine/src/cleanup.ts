/**
 * Cleanup script — deletes all Calcloak busy blocks from destination calendars.
 *
 * Usage:
 *   npm run cleanup -- --user <userId> [--calendar <calendar_external_id>] [--dry-run]
 */
import { fileURLToPath } from 'node:url';

import { getDb } from '@calcloak/shared/db';

import { createRepository } from './db/repository.js';
import { ensureValidToken, makeTokensRefreshedCallback } from './auth/tokenManager.js';
import { GoogleCalendarProvider } from './providers/google.js';
import { MicrosoftCalendarProvider } from './providers/microsoft.js';
import type { CalendarProvider } from './providers/types.js';
import logger from './lib/logger.js';

export interface CleanupResult {
  found: number;
  deleted: number;
}

export interface CleanupOptions {
  dryRun: boolean;
}

/**
 * Core cleanup logic — finds and optionally deletes all Calcloak-managed
 * events in a calendar. Extracted for testability.
 *
 * @param provider   CalendarProvider scoped to the calendar's account
 * @param repo       Repository for EventLink deletions
 * @param calendarId External calendar ID (e.g. from Google)
 * @param options    `dryRun: true` logs without deleting
 */
export async function runCleanup(
  provider: CalendarProvider,
  repo: ReturnType<typeof createRepository>,
  calendarId: string,
  options: CleanupOptions,
): Promise<CleanupResult> {
  const events = await provider.listManagedEvents({ calendarId });
  const found = events.length;

  if (found === 0) {
    return { found: 0, deleted: 0 };
  }

  if (options.dryRun) {
    logger.info({ calendarId, count: found }, 'Dry run — would delete the following events:');
    for (const event of events) {
      const start = 'dateTime' in event.start ? event.start.dateTime : event.start.date;
      logger.info({ eventId: event.id, summary: event.summary, start }, 'Would delete');
    }
    return { found, deleted: 0 };
  }

  let deleted = 0;

  for (const event of events) {
    const start = 'dateTime' in event.start ? event.start.dateTime : event.start.date;

    try {
      await provider.deleteBusyBlock({ calendarId, eventId: event.id });
    }
    catch (err) {
      logger.warn({ calendarId, eventId: event.id, err }, 'Failed to delete event, skipping');
      continue;
    }
    logger.info({ calendarId, eventId: event.id, start }, 'Deleted busy block');

    // Best-effort: delete the matching EventLink (may not exist if DB is out of sync)
    const link = await repo.getEventLinkByDestinationId(event.id);
    if (link) {
      try {
        await repo.deleteEventLink(link.id);
      }
      catch (err) {
        logger.warn({ eventId: event.id, err }, 'Failed to delete EventLink — continuing');
      }
    }

    deleted++;
  }

  return { found, deleted };
}

// ---------------------------------------------------------------------------
// CLI wiring
// ---------------------------------------------------------------------------

function parseArgs(): { userId: string | undefined; calendarId: string | undefined; dryRun: boolean } {
  const args = process.argv.slice(2);
  let userId: string | undefined;
  let calendarId: string | undefined;
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--user' && args[i + 1]) {
      userId = args[i + 1];
      i++;
    }
    else if (args[i] === '--calendar' && args[i + 1]) {
      calendarId = args[i + 1];
      i++;
    }
    else if (args[i] === '--dry-run') {
      dryRun = true;
    }
  }

  return { userId, calendarId, dryRun };
}

async function main(): Promise<void> {
  const { userId, calendarId, dryRun } = parseArgs();

  if (!userId) {
    console.error(
      'Usage: npm run cleanup -- --user <userId> [--calendar <calendar_external_id>] [--dry-run]',
    );
    process.exitCode = 1;
    return;
  }

  const databaseUrl = process.env['DATABASE_URL'];
  if (!databaseUrl) {
    logger.error('DATABASE_URL environment variable is not set');
    process.exitCode = 1;
    return;
  }

  const db = getDb(databaseUrl);
  const repo = createRepository(db);

  const userAccounts = await repo.getAccountsByUserId(userId);
  if (userAccounts.length === 0) {
    logger.error({ userId }, 'No accounts found for the specified user');
    process.exitCode = 1;
    return;
  }

  // Determine which destination calendars to clean up
  type TargetCalendar = { externalId: string; accountId: string };
  let targetCalendars: TargetCalendar[];

  if (calendarId) {
    // Find the calendar row matching the given external ID owned by this user
    const match = await repo.getCalendarByExternalId(userId, calendarId);

    if (!match) {
      logger.error(
        { userId, calendarId },
        'Calendar not found or does not belong to the specified user',
      );
      process.exitCode = 1;
      return;
    }

    targetCalendars = [{ externalId: match.externalId, accountId: match.accountId }];
  }
  else {
    // Collect all destination calendars for the user via their sync mappings
    const mappings = await repo.getMappingsByUserId(userId);
    const seen = new Set<string>();
    targetCalendars = [];

    for (const mapping of mappings) {
      const { destinationCalendar } = mapping;
      if (!seen.has(destinationCalendar.externalId)) {
        seen.add(destinationCalendar.externalId);
        targetCalendars.push({
          externalId: destinationCalendar.externalId,
          accountId: destinationCalendar.accountId,
        });
      }
    }

    if (targetCalendars.length === 0) {
      logger.info({ userId }, 'No destination calendars found for user');
      console.log('No destination calendars found for user.');
      return;
    }
  }

  if (dryRun) {
    logger.info({ userId, calendars: targetCalendars.length }, 'Running in dry-run mode — no events will be deleted');
  }

  let totalFound = 0;
  let totalDeleted = 0;

  for (const target of targetCalendars) {
    const account = userAccounts.find(a => a.id === target.accountId);
    if (!account) {
      logger.warn({ calendarId: target.externalId, accountId: target.accountId }, 'Owning account not found, skipping calendar');
      continue;
    }

    let provider: CalendarProvider;
    try {
      // Explicitly pass null for redis: this is a one-shot CLI script that is never run
      // concurrently, so the distributed lock is intentionally skipped.
      const validToken = await ensureValidToken(account, repo, db, null);

      if (validToken.provider === 'google') {
        provider = new GoogleCalendarProvider(
          validToken.client,
          makeTokensRefreshedCallback(repo, account.id, account.email, 'cleanup-script'),
        );
      }
      else {
        provider = new MicrosoftCalendarProvider(validToken.accessToken);
      }
    }
    catch (err) {
      logger.error({ email: account.email, calendarId: target.externalId, err }, 'Failed to authenticate account, skipping calendar');
      continue;
    }

    let result: CleanupResult;
    try {
      result = await runCleanup(provider, repo, target.externalId, { dryRun });
    }
    catch (err) {
      logger.error({ calendarId: target.externalId, err }, 'Cleanup failed for calendar');
      continue;
    }

    totalFound += result.found;
    totalDeleted += result.deleted;

    if (result.found === 0) {
      logger.info({ calendarId: target.externalId }, 'No busy blocks found');
    }
    else if (dryRun) {
      logger.info({ calendarId: target.externalId, found: result.found }, 'Dry run — would delete busy blocks');
    }
    else {
      logger.info({ calendarId: target.externalId, deleted: result.deleted }, 'Deleted busy blocks');
    }
  }

  if (totalFound === 0) {
    console.log('No busy blocks found.');
  }
  else if (dryRun) {
    console.log(`Found ${String(totalFound)} busy block(s). Run without --dry-run to delete them.`);
  }
  else {
    console.log(`Deleted ${String(totalDeleted)} of ${String(totalFound)} busy block(s).`);
  }
}

// Only invoke when run directly (not imported as a module in tests)
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`\nCleanup failed: ${message}\n`);
      process.exitCode = 1;
    })
    .finally(() => {
      process.exit(process.exitCode ?? 0);
    });
}
