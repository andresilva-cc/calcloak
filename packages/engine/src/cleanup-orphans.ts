/**
 * Orphan cleanup script — deletes Calcloak managed events in destination
 * calendars that have no corresponding EVENT_LINK row in the database.
 *
 * This is needed after a disconnect-without-cleanup / reconnect cycle where
 * old busy blocks remain in the destination calendar but their event_links
 * were cascade-deleted on disconnect.
 *
 * Usage:
 *   npm run cleanup:orphans -- --user <userId> [--dry-run]
 *   npm run cleanup:orphans -- --all-users [--dry-run]
 */
import { fileURLToPath } from 'node:url';

import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

import { getDb } from '@calcloak/shared/db';
import type * as schema from '@calcloak/shared/schema';
import type { Account } from '@calcloak/shared/schema';

import { createRepository } from './db/repository.js';
import { ensureValidToken, makeTokensRefreshedCallback } from './auth/tokenManager.js';
import { GoogleCalendarProvider } from './providers/google.js';
import { MicrosoftCalendarProvider } from './providers/microsoft.js';
import type { CalendarProvider } from './providers/types.js';
import logger from './lib/logger.js';

type Db = PostgresJsDatabase<typeof schema>;

export interface OrphanCleanupResult {
  found: number;
  orphans: number;
  deleted: number;
}

export interface OrphanCleanupOptions {
  dryRun: boolean;
}

/**
 * Core orphan-cleanup logic for a single destination calendar.
 *
 * Lists all Calcloak-managed events in the calendar, builds the set of
 * destination event IDs that have a live EVENT_LINK row, and deletes any
 * managed event whose ID is NOT in that set.
 *
 * @param provider       CalendarProvider scoped to the destination account
 * @param repo           Repository instance
 * @param calendarExternalId  External calendar ID (e.g. Google calendar ID)
 * @param calendarId     Internal DB UUID of the destination calendar
 * @param options        `dryRun: true` logs without deleting
 */
export async function runOrphanCleanup(
  provider: CalendarProvider,
  repo: ReturnType<typeof createRepository>,
  calendarExternalId: string,
  calendarId: string,
  options: OrphanCleanupOptions,
): Promise<OrphanCleanupResult> {
  const events = await provider.listManagedEvents({ calendarId: calendarExternalId });
  const found = events.length;

  if (found === 0) {
    return { found: 0, orphans: 0, deleted: 0 };
  }

  const linkedIds = new Set(await repo.getDestinationEventIdsByCalendarId(calendarId));
  const orphanEvents = events.filter(e => !linkedIds.has(e.id));
  const orphans = orphanEvents.length;

  if (orphans === 0) {
    return { found, orphans: 0, deleted: 0 };
  }

  if (options.dryRun) {
    logger.info(
      { calendarId: calendarExternalId, found, orphans },
      'Dry run — would delete the following orphaned events:',
    );
    for (const event of orphanEvents) {
      const start = 'dateTime' in event.start ? event.start.dateTime : event.start.date;
      logger.info({ eventId: event.id, summary: event.summary, start }, 'Would delete orphan');
    }
    return { found, orphans, deleted: 0 };
  }

  let deleted = 0;

  for (let i = 0; i < orphanEvents.length; i++) {
    const event = orphanEvents[i]!;
    const start = 'dateTime' in event.start ? event.start.dateTime : event.start.date;

    // Throttle: ~10 deletes/s to avoid hitting Google/Microsoft rate limits
    if (i > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    }

    try {
      await provider.deleteBusyBlock({ calendarId: calendarExternalId, eventId: event.id });
    }
    catch (err) {
      logger.warn(
        { calendarId: calendarExternalId, eventId: event.id, err },
        'Failed to delete orphaned event, skipping',
      );
      continue;
    }

    logger.info({ calendarId: calendarExternalId, eventId: event.id, start }, 'Deleted orphaned busy block');
    deleted++;
  }

  return { found, orphans, deleted };
}

// ---------------------------------------------------------------------------
// All-users sweep
// ---------------------------------------------------------------------------

/** Writable access roles that indicate a calendar can hold managed events. */
const WRITABLE_ROLES = new Set(['owner', 'writer']);

export interface SweepAllUsersOptions {
  dryRun: boolean;
}

export interface SweepAllUsersSummary {
  usersScanned: number;
  calendarsScanned: number;
  totalFound: number;
  totalOrphans: number;
  totalDeleted: number;
}

export type ProviderFactory = (
  account: Account,
  repo: ReturnType<typeof createRepository>,
  db: Db,
) => Promise<CalendarProvider>;

/** Builds a CalendarProvider for an account; throws on auth failure. */
async function defaultBuildProvider(
  account: Account,
  repo: ReturnType<typeof createRepository>,
  db: Db,
): Promise<CalendarProvider> {
  const validToken = await ensureValidToken(account, repo, db, null);
  if (validToken.provider === 'google') {
    return new GoogleCalendarProvider(
      validToken.client,
      makeTokensRefreshedCallback(repo, account.id, account.email, 'orphan-sweep'),
    );
  }
  return new MicrosoftCalendarProvider(validToken.accessToken);
}

/**
 * Sweeps ALL users in the database, visiting every writable calendar on every
 * account regardless of whether a mapping currently references it.  This covers
 * legacy orphans from delete-without-cleanup where the mapping row is gone.
 *
 * Per-user/account/calendar failures are logged and skipped — the sweep always
 * continues to the next item.  Dry-run touches nothing.
 *
 * @param repo            Repository to use (defaults to `createRepository(db)`)
 * @param buildProvider   Auth + provider factory (injectable for tests)
 */
export async function sweepAllUsers(
  db: Db,
  options: SweepAllUsersOptions,
  repo: ReturnType<typeof createRepository> = createRepository(db),
  buildProvider: ProviderFactory = defaultBuildProvider,
): Promise<SweepAllUsersSummary> {
  const summary: SweepAllUsersSummary = {
    usersScanned: 0,
    calendarsScanned: 0,
    totalFound: 0,
    totalOrphans: 0,
    totalDeleted: 0,
  };

  let userIds: string[];
  try {
    userIds = await repo.getAllUserIds();
  }
  catch (err) {
    logger.error({ err }, 'sweepAllUsers: failed to fetch user ids, aborting');
    return summary;
  }

  if (userIds.length === 0) {
    logger.info('sweepAllUsers: no users found');
    return summary;
  }

  logger.info({ count: userIds.length, dryRun: options.dryRun }, 'sweepAllUsers: starting sweep');

  for (const userId of userIds) {
    summary.usersScanned++;

    let userAccounts: Awaited<ReturnType<typeof repo.getAccountsByUserId>>;
    try {
      // getAccountsByUserId filters to live (non-soft-deleted) accounts only.
      // A user whose account was fully disconnected will have an empty list here and
      // be skipped — their calendars may still contain orphans, but we can't
      // authenticate to delete them without a valid token. Accepted limitation.
      userAccounts = await repo.getAccountsByUserId(userId);
    }
    catch (err) {
      logger.warn({ userId, err }, 'sweepAllUsers: failed to fetch accounts for user, skipping');
      continue;
    }

    for (const account of userAccounts) {
      let calendarList: Awaited<ReturnType<typeof repo.getCalendarsByAccountId>>;
      try {
        calendarList = await repo.getCalendarsByAccountId(account.id);
      }
      catch (err) {
        logger.warn({ userId, accountId: account.id, err }, 'sweepAllUsers: failed to fetch calendars, skipping account');
        continue;
      }

      // Only visit writable destinations — non-writable calendars never hold managed events
      const writableCalendars = calendarList.filter(
        c => c.accessRole !== null && WRITABLE_ROLES.has(c.accessRole),
      );

      if (writableCalendars.length === 0) {
        continue;
      }

      let provider: CalendarProvider;
      try {
        provider = await buildProvider(account, repo, db);
      }
      catch (err) {
        logger.error({ userId, email: account.email, err }, 'sweepAllUsers: failed to authenticate account, skipping');
        continue;
      }

      for (const calendar of writableCalendars) {
        summary.calendarsScanned++;

        let result: OrphanCleanupResult;
        try {
          result = await runOrphanCleanup(provider, repo, calendar.externalId, calendar.id, options);
        }
        catch (err) {
          logger.error({ userId, calendarId: calendar.externalId, err }, 'sweepAllUsers: orphan cleanup failed for calendar, skipping');
          continue;
        }

        summary.totalFound += result.found;
        summary.totalOrphans += result.orphans;
        summary.totalDeleted += result.deleted;

        if (result.orphans > 0) {
          logger.info(
            { userId, calendarId: calendar.externalId, found: result.found, orphans: result.orphans, deleted: result.deleted, dryRun: options.dryRun },
            options.dryRun ? 'sweepAllUsers: would delete orphaned busy blocks' : 'sweepAllUsers: deleted orphaned busy blocks',
          );
        }
      }
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// CLI wiring
// ---------------------------------------------------------------------------

function parseArgs(): { userId: string | undefined; allUsers: boolean; dryRun: boolean } {
  const args = process.argv.slice(2);
  let userId: string | undefined;
  let allUsers = false;
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--user' && args[i + 1]) {
      userId = args[i + 1];
      i++;
    }
    else if (args[i] === '--all-users') {
      allUsers = true;
    }
    else if (args[i] === '--dry-run') {
      dryRun = true;
    }
  }

  // --all-users takes precedence when both flags are given
  if (allUsers) {
    userId = undefined;
  }

  return { userId, allUsers, dryRun };
}

async function main(): Promise<void> {
  const { userId, allUsers, dryRun } = parseArgs();

  if (!userId && !allUsers) {
    console.error(
      'Usage:\n'
      + '  npm run cleanup:orphans -- --user <userId> [--dry-run]\n'
      + '  npm run cleanup:orphans -- --all-users [--dry-run]',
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

  // --all-users path: calendar-based sweep across every user/account
  if (allUsers) {
    if (dryRun) {
      logger.info('Running in dry-run mode — no events will be deleted');
    }

    const summary = await sweepAllUsers(db, { dryRun });

    console.log(
      `Sweep complete: ${String(summary.usersScanned)} user(s), `
      + `${String(summary.calendarsScanned)} calendar(s) scanned, `
      + `${String(summary.totalFound)} managed event(s) found, `
      + `${String(summary.totalOrphans)} orphan(s).`,
    );

    if (summary.totalOrphans === 0) {
      console.log('No orphaned busy blocks found.');
    }
    else if (dryRun) {
      console.log(
        `Would delete ${String(summary.totalOrphans)} orphaned busy block(s). Run without --dry-run to delete them.`,
      );
    }
    else {
      console.log(`Deleted ${String(summary.totalDeleted)} of ${String(summary.totalOrphans)} orphaned busy block(s).`);
    }

    return;
  }

  const repo = createRepository(db);

  // userId is always defined here: parseArgs guarantees either userId or allUsers is set,
  // and the allUsers branch returns above.
  const resolvedUserId = userId!;

  const userAccounts = await repo.getAccountsByUserId(resolvedUserId);
  if (userAccounts.length === 0) {
    logger.error({ userId: resolvedUserId }, 'No accounts found for the specified user');
    process.exitCode = 1;
    return;
  }

  const mappings = await repo.getMappingsByUserId(resolvedUserId);
  if (mappings.length === 0) {
    logger.info({ userId: resolvedUserId }, 'No sync mappings found for user');
    console.log('No sync mappings found for user.');
    return;
  }

  // Collect unique destination calendars across all mappings
  type TargetCalendar = { externalId: string; internalId: string; accountId: string };
  const seen = new Set<string>();
  const targetCalendars: TargetCalendar[] = [];

  for (const mapping of mappings) {
    const { destinationCalendar } = mapping;
    if (!seen.has(destinationCalendar.id)) {
      seen.add(destinationCalendar.id);
      targetCalendars.push({
        externalId: destinationCalendar.externalId,
        internalId: destinationCalendar.id,
        accountId: destinationCalendar.accountId,
      });
    }
  }

  if (dryRun) {
    logger.info(
      { userId: resolvedUserId, calendars: targetCalendars.length },
      'Running in dry-run mode — no events will be deleted',
    );
  }

  let totalFound = 0;
  let totalOrphans = 0;
  let totalDeleted = 0;

  // Group target calendars by account so the provider is built once per account
  const calendarsByAccount = new Map<string, TargetCalendar[]>();
  for (const target of targetCalendars) {
    const list = calendarsByAccount.get(target.accountId) ?? [];
    list.push(target);
    calendarsByAccount.set(target.accountId, list);
  }

  for (const [accountId, calendarsForAccount] of calendarsByAccount) {
    const account = userAccounts.find(a => a.id === accountId);
    if (!account) {
      logger.warn(
        { accountId },
        'Owning account not found, skipping its calendars',
      );
      continue;
    }

    let provider: CalendarProvider;
    try {
      provider = await defaultBuildProvider(account, repo, db);
    }
    catch (err) {
      logger.error(
        { email: account.email, accountId, err },
        'Failed to authenticate account, skipping its calendars',
      );
      continue;
    }

    for (const target of calendarsForAccount) {
      let result: OrphanCleanupResult;
      try {
        result = await runOrphanCleanup(
          provider,
          repo,
          target.externalId,
          target.internalId,
          { dryRun },
        );
      }
      catch (err) {
        logger.error({ calendarId: target.externalId, err }, 'Orphan cleanup failed for calendar');
        continue;
      }

      totalFound += result.found;
      totalOrphans += result.orphans;
      totalDeleted += result.deleted;

      if (result.found === 0) {
        logger.info({ calendarId: target.externalId }, 'No managed events found');
      }
      else if (result.orphans === 0) {
        logger.info(
          { calendarId: target.externalId, found: result.found },
          'No orphaned events found — all managed events have event links',
        );
      }
      else if (dryRun) {
        logger.info(
          { calendarId: target.externalId, found: result.found, orphans: result.orphans },
          'Dry run — would delete orphaned busy blocks',
        );
      }
      else {
        logger.info(
          { calendarId: target.externalId, deleted: result.deleted, orphans: result.orphans },
          'Deleted orphaned busy blocks',
        );
      }
    }
  }

  if (totalOrphans === 0) {
    console.log('No orphaned busy blocks found.');
  }
  else if (dryRun) {
    console.log(
      `Found ${String(totalOrphans)} orphaned busy block(s) out of ${String(totalFound)} managed. Run without --dry-run to delete them.`,
    );
  }
  else {
    console.log(
      `Deleted ${String(totalDeleted)} of ${String(totalOrphans)} orphaned busy block(s).`,
    );
  }
}

// Only invoke when run directly (not imported as a module in tests)
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`\nOrphan cleanup failed: ${message}\n`);
      process.exitCode = 1;
    })
    .finally(() => {
      process.exit(process.exitCode ?? 0);
    });
}
