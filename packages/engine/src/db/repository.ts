import { randomUUID } from 'node:crypto';

import { and, desc, eq, exists, gt, gte, inArray, isNull, lt, lte, max, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

import { NOTIFICATION_DESCRIPTION_MAX_LEN } from '@calcloak/shared/types';
import type { SyncMappingWithCalendars } from '../sync/types.js';
import type { Account, Calendar, EventLink, Notification, SyncHistory, SyncMapping, WebhookSubscription, WorkerHeartbeat } from './schema.js';
import { accounts, auditEvents, calendars, eventLinks, notifications, sessions, syncHistory, syncMappings, users, webhookSubscriptions, workerHeartbeats } from './schema.js';
import type * as schema from './schema.js';

type Db = PostgresJsDatabase<typeof schema>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

// ---------------------------------------------------------------------------
// Live-row helpers
// These encode the "only process non-deleted rows" contract in one place.
// ---------------------------------------------------------------------------

/** Predicate: account has not been soft-deleted. */
function whereAccountLive() {
  return isNull(accounts.deletedAt);
}

/** Predicate: sync mapping is eligible to be processed (not soft-deleted and not paused). */
export function whereMappingSyncEligible() {
  return and(isNull(syncMappings.deletedAt), isNull(syncMappings.pausedAt));
}

export interface EventLinkUpdate {
  destinationEventId?: string;
  sourceStart?: string;
  sourceEnd?: string;
  sourceStatus?: string;
}

export interface SyncMappingUpdate {
  reverseSyncToken?: string | null;
  bidirectional?: boolean;
}

function now(): string {
  return new Date().toISOString();
}

export function createRepository(db: Db | Tx) {
  return {
    async upsertAccount(data: Omit<Account, 'id' | 'status' | 'createdAt' | 'updatedAt' | 'deletedAt'> & { providerAccountId: string; providerTenantId: string }): Promise<Account> {
      const id = randomUUID();
      const timestamp = now();
      const rows = await db
        .insert(accounts)
        .values({
          id,
          userId: data.userId,
          provider: data.provider,
          email: data.email,
          accessToken: data.accessToken,
          refreshToken: data.refreshToken,
          tokenExpiry: data.tokenExpiry,
          status: 'active',
          providerAccountId: data.providerAccountId,
          providerTenantId: data.providerTenantId,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .onConflictDoUpdate({
          target: [accounts.provider, accounts.providerTenantId, accounts.providerAccountId],
          // Only update the row if it belongs to the same user;
          // a cross-user conflict will produce zero rows instead of hijacking.
          where: eq(accounts.userId, data.userId),
          set: {
            email: data.email,
            accessToken: data.accessToken,
            refreshToken: data.refreshToken,
            tokenExpiry: data.tokenExpiry,
            deletedAt: null,
            status: 'active',
            updatedAt: timestamp,
          },
        })
        .returning()
        .execute();
      // When the where-guarded conflict update is a no-op (cross-user conflict or
      // concurrent duplicate), Postgres returns zero rows — re-fetch to distinguish
      // the two cases.
      if (rows.length === 0) {
        const existing = await db
          .select()
          .from(accounts)
          .where(and(eq(accounts.provider, data.provider), eq(accounts.providerTenantId, data.providerTenantId), eq(accounts.providerAccountId, data.providerAccountId)))
          .execute();
        const found = existing[0];
        if (!found) {
          throw new Error(`upsertAccount: no row found after conflict for (${data.provider}, ${data.providerTenantId}, ${data.providerAccountId})`);
        }
        // Cross-user conflict: the row belongs to a different user — never return it.
        if (found.userId !== data.userId) {
          throw new Error(`upsertAccount: identity owned by a different user`);
        }
        return found;
      }
      return rows[0]!;
    },

    async getAccountById(id: string): Promise<Account | undefined> {
      const rows = await db
        .select()
        .from(accounts)
        .where(and(eq(accounts.id, id), whereAccountLive()))
        .execute();
      return rows[0];
    },

    // Disconnect cleanup only: everything else must use getAccountById, which hides disconnected accounts.
    async getAccountByIdIncludingDisconnected(id: string): Promise<Account | undefined> {
      const rows = await db
        .select()
        .from(accounts)
        .where(eq(accounts.id, id))
        .execute();
      return rows[0];
    },

    async getAccountByProviderEmail(provider: string, email: string): Promise<Account | undefined> {
      // Intentionally includes soft-deleted rows: OAuth re-login must detect an existing
      // (possibly deleted) account to decide whether to reactivate or reject it.
      const rows = await db
        .select()
        .from(accounts)
        .where(and(eq(accounts.provider, provider), eq(accounts.email, email)))
        .execute();
      return rows[0];
    },

    async countAccountsNeedingReauth(): Promise<number> {
      const rows = await db
        .select({ count: sql<number>`count(*)` })
        .from(accounts)
        .where(and(eq(accounts.status, 'needs_reauth'), whereAccountLive()))
        .execute();
      return Number(rows[0]?.count ?? 0);
    },

    /** full rows for the reauth-notification reconciliation sweep. */
    async getAccountsNeedingReauth(): Promise<Account[]> {
      return db
        .select()
        .from(accounts)
        .where(and(eq(accounts.status, 'needs_reauth'), whereAccountLive()))
        .execute();
    },

    async updateAccountStatus(id: string, status: 'active' | 'needs_reauth'): Promise<void> {
      const rows = await db
        .update(accounts)
        .set({ status, updatedAt: now() })
        .where(eq(accounts.id, id))
        .returning({ id: accounts.id })
        .execute();
      if (rows.length === 0) {
        throw new Error(`Account not found: ${id}`);
      }
    },

    async updateAccountTokens(id: string, tokens: { accessToken: string; refreshToken?: string; tokenExpiry: number }): Promise<void> {
      const { refreshToken, ...rest } = tokens;
      const fields: Record<string, unknown> = { ...rest, updatedAt: now() };
      if (refreshToken !== undefined) {
        fields['refreshToken'] = refreshToken;
      }
      const rows = await db
        .update(accounts)
        .set(fields)
        .where(eq(accounts.id, id))
        .returning({ id: accounts.id })
        .execute();
      if (rows.length === 0) {
        throw new Error(`Account not found: ${id}`);
      }
    },

    async upsertCalendar(data: Omit<Calendar, 'id' | 'syncToken' | 'lastSyncedAt' | 'createdAt' | 'accessRole' | 'isWritable' | 'calendarKind' | 'deletedAt' | 'pollPageToken' | 'consecutiveListFailures' | 'consecutive403Failures' | 'consecutiveDeltaFailures'> & { accessRole?: string | null; isWritable?: boolean | null; calendarKind?: string | null }): Promise<Calendar> {
      const id = randomUUID();
      const timestamp = now();
      const rows = await db
        .insert(calendars)
        .values({
          id,
          ...data,
          createdAt: timestamp,
        })
        .onConflictDoUpdate({
          target: [calendars.accountId, calendars.externalId],
          set: {
            name: data.name,
            accessRole: data.accessRole ?? null,
            isWritable: data.isWritable ?? null,
            calendarKind: data.calendarKind ?? null,
          },
        })
        .returning()
        .execute();
      return rows[0]!;
    },

    async getCalendarById(id: string): Promise<Calendar | undefined> {
      const rows = await db
        .select()
        .from(calendars)
        .where(eq(calendars.id, id))
        .execute();
      return rows[0];
    },

    async updateCalendarSyncToken(id: string, syncToken: string | null): Promise<void> {
      const rows = await db
        .update(calendars)
        .set({ syncToken })
        .where(eq(calendars.id, id))
        .returning({ id: calendars.id })
        .execute();
      if (rows.length === 0) {
        throw new Error(`Calendar not found: ${id}`);
      }
    },

    async updateCalendarLastSynced(id: string): Promise<void> {
      const rows = await db
        .update(calendars)
        .set({ lastSyncedAt: now() })
        .where(eq(calendars.id, id))
        .returning({ id: calendars.id })
        .execute();
      if (rows.length === 0) {
        throw new Error(`Calendar not found: ${id}`);
      }
    },

    async updateCalendarPollPageToken(id: string, token: string | null): Promise<void> {
      const rows = await db
        .update(calendars)
        .set({ pollPageToken: token })
        .where(eq(calendars.id, id))
        .returning({ id: calendars.id })
        .execute();
      if (rows.length === 0) {
        throw new Error(`Calendar not found: ${id}`);
      }
    },

    async incrementCalendarListFailures(id: string): Promise<number> {
      const rows = await db
        .update(calendars)
        .set({ consecutiveListFailures: sql`COALESCE(${calendars.consecutiveListFailures}, 0) + 1` })
        .where(eq(calendars.id, id))
        .returning({ consecutiveListFailures: calendars.consecutiveListFailures })
        .execute();
      if (rows.length === 0) {
        throw new Error(`Calendar not found: ${id}`);
      }
      return rows[0]!.consecutiveListFailures ?? 1;
    },

    async resetCalendarListFailures(id: string): Promise<void> {
      await db
        .update(calendars)
        .set({ consecutiveListFailures: 0 })
        .where(and(eq(calendars.id, id), sql`${calendars.consecutiveListFailures} > 0`))
        .execute();
    },

    async incrementCalendar403Failures(id: string): Promise<number> {
      const rows = await db
        .update(calendars)
        .set({ consecutive403Failures: sql`COALESCE(${calendars.consecutive403Failures}, 0) + 1` })
        .where(eq(calendars.id, id))
        .returning({ consecutive403Failures: calendars.consecutive403Failures })
        .execute();
      if (rows.length === 0) {
        throw new Error(`Calendar not found: ${id}`);
      }
      return rows[0]!.consecutive403Failures ?? 1;
    },

    async resetCalendar403Failures(id: string): Promise<void> {
      await db
        .update(calendars)
        .set({ consecutive403Failures: 0 })
        .where(and(eq(calendars.id, id), sql`${calendars.consecutive403Failures} > 0`))
        .execute();
    },

    async incrementCalendarDeltaFailures(id: string): Promise<number> {
      const rows = await db
        .update(calendars)
        .set({ consecutiveDeltaFailures: sql`COALESCE(${calendars.consecutiveDeltaFailures}, 0) + 1` })
        .where(eq(calendars.id, id))
        .returning({ consecutiveDeltaFailures: calendars.consecutiveDeltaFailures })
        .execute();
      if (rows.length === 0) {
        throw new Error(`Calendar not found: ${id}`);
      }
      return rows[0]!.consecutiveDeltaFailures ?? 1;
    },

    async resetCalendarDeltaFailures(id: string): Promise<void> {
      await db
        .update(calendars)
        .set({ consecutiveDeltaFailures: 0 })
        .where(and(eq(calendars.id, id), sql`${calendars.consecutiveDeltaFailures} > 0`))
        .execute();
    },

    async softDeleteCalendar(id: string): Promise<void> {
      const rows = await db
        .update(calendars)
        .set({ deletedAt: now() })
        .where(eq(calendars.id, id))
        .returning({ id: calendars.id })
        .execute();
      if (rows.length === 0) {
        throw new Error(`Calendar not found: ${id}`);
      }
    },

    async getCalendarByAccountAndExternalId(accountId: string, externalId: string): Promise<Calendar | undefined> {
      const rows = await db
        .select()
        .from(calendars)
        .where(and(eq(calendars.accountId, accountId), eq(calendars.externalId, externalId)))
        .execute();
      return rows[0];
    },

    async getCalendarByExternalId(userId: string, externalId: string): Promise<Calendar | undefined> {
      const rows = await db
        .select({ calendars })
        .from(calendars)
        .innerJoin(accounts, and(eq(calendars.accountId, accounts.id), eq(accounts.userId, userId), whereAccountLive()))
        .where(eq(calendars.externalId, externalId))
        .execute();
      return rows[0]?.calendars;
    },

    async getAllSyncMappings(): Promise<SyncMapping[]> {
      return db
        .select()
        .from(syncMappings)
        .where(isNull(syncMappings.deletedAt))
        .execute();
    },

    async upsertSyncMapping(sourceCalendarId: string, destinationCalendarId: string): Promise<SyncMapping> {
      const id = randomUUID();
      const timestamp = now();
      const rows = await db
        .insert(syncMappings)
        .values({
          id,
          sourceCalendarId,
          destinationCalendarId,
          createdAt: timestamp,
        })
        .onConflictDoNothing()
        .returning()
        .execute();
      if (rows[0]) {
        return rows[0];
      }
      // Already exists — fetch the live row (ignores soft-deleted rows so re-creation works)
      const existing = await db
        .select()
        .from(syncMappings)
        .where(and(
          eq(syncMappings.sourceCalendarId, sourceCalendarId),
          eq(syncMappings.destinationCalendarId, destinationCalendarId),
          whereMappingSyncEligible(),
        ))
        .execute();
      return existing[0]!;
    },

    async getSyncMappingByCalendars(sourceCalendarId: string, destinationCalendarId: string): Promise<SyncMapping | undefined> {
      const rows = await db
        .select()
        .from(syncMappings)
        .where(and(
          eq(syncMappings.sourceCalendarId, sourceCalendarId),
          eq(syncMappings.destinationCalendarId, destinationCalendarId),
          whereMappingSyncEligible(),
        ))
        .execute();
      return rows[0];
    },

    async getSyncMappingById(id: string): Promise<SyncMapping | undefined> {
      // Intentionally includes soft-deleted rows: the cleanup worker calls this
      // after soft-deleting a mapping and needs to read the row to delete its event links.
      const rows = await db
        .select()
        .from(syncMappings)
        .where(eq(syncMappings.id, id))
        .execute();
      return rows[0];
    },

    async getSyncMappingsByAccountId(accountId: string): Promise<SyncMapping[]> {
      const accountCalendarsSubquery = db
        .select({ id: calendars.id })
        .from(calendars)
        .where(eq(calendars.accountId, accountId));
      return db
        .select()
        .from(syncMappings)
        .where(
          and(
            or(
              inArray(syncMappings.sourceCalendarId, accountCalendarsSubquery),
              inArray(syncMappings.destinationCalendarId, accountCalendarsSubquery),
            ),
            isNull(syncMappings.deletedAt),
          ),
        )
        .execute();
    },

    async userHasRemainingMappings(userId: string): Promise<boolean> {
      const userCalendarsSubquery = db
        .select({ id: calendars.id })
        .from(calendars)
        .innerJoin(accounts, eq(calendars.accountId, accounts.id))
        .where(and(eq(accounts.userId, userId), isNull(accounts.deletedAt)));
      const rows = await db
        .select({ id: syncMappings.id })
        .from(syncMappings)
        .where(
          and(
            isNull(syncMappings.deletedAt),
            or(
              inArray(syncMappings.sourceCalendarId, userCalendarsSubquery),
              inArray(syncMappings.destinationCalendarId, userCalendarsSubquery),
            ),
          ),
        )
        .limit(1)
        .execute();
      return rows.length > 0;
    },

    async updateSyncMappingReverseSyncToken(id: string, reverseSyncToken: string | null): Promise<void> {
      const rows = await db
        .update(syncMappings)
        .set({ reverseSyncToken })
        .where(eq(syncMappings.id, id))
        .returning({ id: syncMappings.id })
        .execute();
      if (rows.length === 0) {
        throw new Error(`SyncMapping not found: ${id}`);
      }
    },

    async getEventLinkCountForMapping(syncMappingId: string): Promise<number> {
      const rows = await db
        .select({ count: sql<number>`COUNT(*)` })
        .from(eventLinks)
        .where(eq(eventLinks.syncMappingId, syncMappingId))
        .execute();
      return Number(rows[0]?.count ?? 0);
    },

    async softDeleteSyncMapping(id: string): Promise<void> {
      const rows = await db
        .update(syncMappings)
        .set({ deletedAt: now() })
        .where(eq(syncMappings.id, id))
        .returning({ id: syncMappings.id })
        .execute();
      if (rows.length === 0) {
        throw new Error(`SyncMapping not found: ${id}`);
      }
    },

    async pauseSyncMapping(id: string, reason: 'user' | 'safety_threshold' | 'permission_lost' | 'source_deleted' = 'user'): Promise<SyncMapping | undefined> {
      const rows = await db
        .update(syncMappings)
        .set({ pausedAt: now(), pausedReason: reason })
        .where(and(eq(syncMappings.id, id), isNull(syncMappings.deletedAt), isNull(syncMappings.pausedAt)))
        .returning()
        .execute();
      return rows[0];
    },

    async unpauseSyncMapping(id: string): Promise<SyncMapping | undefined> {
      // Safety-threshold pauses get a one-shot override so the next cycle can
      // apply the pending deletes without re-tripping the gate.
      const rows = await db
        .update(syncMappings)
        .set({
          pausedAt: null,
          pausedReason: null,
          safetyOverride: sql`CASE WHEN ${syncMappings.pausedReason} = 'safety_threshold' THEN true ELSE null END`,
        })
        .where(and(eq(syncMappings.id, id), isNull(syncMappings.deletedAt), sql`${syncMappings.pausedAt} IS NOT NULL`))
        .returning()
        .execute();
      if (rows[0]) return rows[0];
      // Already active (or deleted) — re-fetch so callers get consistent semantics.
      const existing = await db
        .select()
        .from(syncMappings)
        .where(and(eq(syncMappings.id, id), isNull(syncMappings.deletedAt)))
        .execute();
      return existing[0];
    },

    // Repoint path: flip src/dst/bidirectional and clear pause state atomically.
    async repointSyncMapping(
      id: string,
      newSourceCalendarId: string,
      newDestinationCalendarId: string,
      newBidirectional: boolean,
    ): Promise<void> {
      await db
        .update(syncMappings)
        .set({
          sourceCalendarId: newSourceCalendarId,
          destinationCalendarId: newDestinationCalendarId,
          bidirectional: newBidirectional,
          pausedAt: null,
          pausedReason: null,
          safetyOverride: null,
        })
        .where(and(eq(syncMappings.id, id), isNull(syncMappings.deletedAt)))
        .execute();
    },

    // Reset path: clear all three pause fields to null atomically.
    // Unlike unpauseSyncMapping, this does NOT set safetyOverride — a reset is an
    // active fresh start, not a one-shot override of the safety gate.
    async clearPauseStateForReset(id: string): Promise<void> {
      await db
        .update(syncMappings)
        .set({ pausedAt: null, pausedReason: null, safetyOverride: null })
        .where(and(eq(syncMappings.id, id), isNull(syncMappings.deletedAt)))
        .execute();
    },

    // Atomically consume the one-shot safety override: clears safety_override only when it
    // is currently true, in a single UPDATE+RETURNING. Returns true if the flag was set and
    // is now consumed; false if it was already null/false. The deleted_at guard prevents
    // consuming the flag on a soft-deleted mapping.
    async consumeSafetyOverride(id: string): Promise<boolean> {
      const rows = await db
        .update(syncMappings)
        .set({ safetyOverride: null })
        .where(and(eq(syncMappings.id, id), eq(syncMappings.safetyOverride, true), isNull(syncMappings.deletedAt)))
        .returning({ id: syncMappings.id })
        .execute();
      return rows.length > 0;
    },

    async countEventLinksByMappingAndDirection(syncMappingId: string, direction: string): Promise<number> {
      const rows = await db
        .select({ count: sql<number>`COUNT(*)` })
        .from(eventLinks)
        .where(and(eq(eventLinks.syncMappingId, syncMappingId), eq(eventLinks.direction, direction)))
        .execute();
      return Number(rows[0]?.count ?? 0);
    },

    async softDeleteAccount(id: string): Promise<void> {
      const rows = await db
        .update(accounts)
        .set({ deletedAt: now() })
        .where(eq(accounts.id, id))
        .returning({ id: accounts.id })
        .execute();
      if (rows.length === 0) {
        throw new Error(`Account not found: ${id}`);
      }
    },

    async hardDeleteSyncMapping(id: string): Promise<void> {
      await db
        .delete(eventLinks)
        .where(eq(eventLinks.syncMappingId, id))
        .execute();
      await db
        .delete(syncMappings)
        .where(eq(syncMappings.id, id))
        .execute();
    },

    async hardDeleteAccount(id: string): Promise<void> {
      const accountCalendarsSubquery = db
        .select({ id: calendars.id })
        .from(calendars)
        .where(eq(calendars.accountId, id));

      // 1. event_links (references sync_mappings — both source- and destination-side)
      await db
        .delete(eventLinks)
        .where(
          inArray(
            eventLinks.syncMappingId,
            db.select({ id: syncMappings.id }).from(syncMappings).where(
              or(
                inArray(syncMappings.sourceCalendarId, accountCalendarsSubquery),
                inArray(syncMappings.destinationCalendarId, accountCalendarsSubquery),
              ),
            ),
          ),
        )
        .execute();

      // 2. sync_mappings (both source- and destination-side)
      await db
        .delete(syncMappings)
        .where(
          or(
            inArray(syncMappings.sourceCalendarId, accountCalendarsSubquery),
            inArray(syncMappings.destinationCalendarId, accountCalendarsSubquery),
          ),
        )
        .execute();

      // 3. calendars
      await db
        .delete(calendars)
        .where(eq(calendars.accountId, id))
        .execute();

      // 4. account
      await db
        .delete(accounts)
        .where(eq(accounts.id, id))
        .execute();
    },

    async createEventLink(data: Omit<EventLink, 'id' | 'createdAt' | 'updatedAt' | 'recurringEventId' | 'direction'> & { recurringEventId?: string | null; direction?: string }): Promise<EventLink> {
      const id = randomUUID();
      const timestamp = now();
      const rows = await db
        .insert(eventLinks)
        .values({
          id,
          ...data,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .returning()
        .execute();
      return rows[0]!;
    },

    async getEventLinkBySourceIdAndDirection(syncMappingId: string, sourceEventId: string, direction: string): Promise<EventLink | undefined> {
      const rows = await db
        .select()
        .from(eventLinks)
        .where(and(
          eq(eventLinks.syncMappingId, syncMappingId),
          eq(eventLinks.sourceEventId, sourceEventId),
          eq(eventLinks.direction, direction),
        ))
        .execute();
      return rows[0];
    },

    async getEventLinksByRecurringEventId(syncMappingId: string, recurringEventId: string): Promise<EventLink[]> {
      return db
        .select()
        .from(eventLinks)
        .where(and(
          eq(eventLinks.syncMappingId, syncMappingId),
          eq(eventLinks.recurringEventId, recurringEventId),
        ))
        .execute();
    },

    async getEventLinksByRecurringEventIdAndDirection(syncMappingId: string, recurringEventId: string, direction: string): Promise<EventLink[]> {
      return db
        .select()
        .from(eventLinks)
        .where(and(
          eq(eventLinks.syncMappingId, syncMappingId),
          eq(eventLinks.recurringEventId, recurringEventId),
          eq(eventLinks.direction, direction),
        ))
        .execute();
    },

    /**
     * Batch-fetch EventLinks for a mapping+direction whose sourceEventId is in the provided set.
     * Returns an empty array for empty input (no query issued).
     */
    async getEventLinksBySourceIds(syncMappingId: string, direction: string, sourceIds: string[]): Promise<EventLink[]> {
      if (sourceIds.length === 0) return [];
      return db
        .select()
        .from(eventLinks)
        .where(and(
          eq(eventLinks.syncMappingId, syncMappingId),
          eq(eventLinks.direction, direction),
          inArray(eventLinks.sourceEventId, sourceIds),
        ))
        .execute();
    },

    /**
     * Batch-fetch EventLinks whose destinationEventId is in the provided set (cross-mapping check).
     * Scoped to mappings owned by the given userId so cross-user ID collisions cannot suppress
     * a legitimate event. Returns an empty array for empty input (no query issued).
     */
    async getEventLinksByDestinationIds(userId: string, destinationIds: string[]): Promise<EventLink[]> {
      if (destinationIds.length === 0) return [];
      return db
        .select({ eventLinks })
        .from(eventLinks)
        .innerJoin(syncMappings, eq(eventLinks.syncMappingId, syncMappings.id))
        .innerJoin(calendars, eq(syncMappings.sourceCalendarId, calendars.id))
        .innerJoin(accounts, and(eq(calendars.accountId, accounts.id), eq(accounts.userId, userId)))
        .where(inArray(eventLinks.destinationEventId, destinationIds))
        .execute()
        .then(rows => rows.map(r => r.eventLinks));
    },

    /**
     * Fetch EventLinks for a mapping+direction whose sourceStart falls within [timeMinIso, timeMaxIso].
     * Comparison is lexicographic (both stored and parameter values must be ISO-8601 UTC strings).
     * Used by window-refresh reconciliation to detect orphaned links absent from the listEvents response.
     */
    async getEventLinksInWindow(syncMappingId: string, direction: string, timeMinIso: string, timeMaxIso: string): Promise<EventLink[]> {
      return db
        .select()
        .from(eventLinks)
        .where(and(
          eq(eventLinks.syncMappingId, syncMappingId),
          eq(eventLinks.direction, direction),
          gte(eventLinks.sourceStart, timeMinIso),
          lte(eventLinks.sourceStart, timeMaxIso),
        ))
        .execute();
    },

    async updateEventLink(id: string, data: EventLinkUpdate): Promise<void> {
      const rows = await db
        .update(eventLinks)
        .set({ ...data, updatedAt: now() })
        .where(eq(eventLinks.id, id))
        .returning({ id: eventLinks.id })
        .execute();
      if (rows.length === 0) {
        throw new Error(`Event link not found: ${id}`);
      }
    },

    async deleteEventLink(id: string): Promise<void> {
      const rows = await db
        .delete(eventLinks)
        .where(eq(eventLinks.id, id))
        .returning({ id: eventLinks.id })
        .execute();
      if (rows.length === 0) {
        throw new Error(`Event link not found: ${id}`);
      }
    },

    async getEventLinksByMappingId(syncMappingId: string): Promise<EventLink[]> {
      return db
        .select()
        .from(eventLinks)
        .where(eq(eventLinks.syncMappingId, syncMappingId))
        .execute();
    },

    async deleteEventLinksForMapping(syncMappingId: string): Promise<void> {
      await db
        .delete(eventLinks)
        .where(eq(eventLinks.syncMappingId, syncMappingId))
        .execute();
    },

    async getEventLinkByDestinationId(destinationEventId: string): Promise<EventLink | undefined> {
      const rows = await db
        .select()
        .from(eventLinks)
        .where(eq(eventLinks.destinationEventId, destinationEventId))
        .execute();
      return rows[0];
    },

    async getDestinationEventIdsByCalendarId(calendarId: string): Promise<string[]> {
      const rows = await db
        .select({ destinationEventId: eventLinks.destinationEventId })
        .from(eventLinks)
        .innerJoin(syncMappings, eq(eventLinks.syncMappingId, syncMappings.id))
        .where(and(eq(syncMappings.destinationCalendarId, calendarId), isNull(syncMappings.deletedAt)))
        .execute();
      return rows.map(r => r.destinationEventId);
    },

    async getAllAccounts(): Promise<Account[]> {
      return db
        .select()
        .from(accounts)
        .where(whereAccountLive())
        .execute();
    },

    async getAccountsByUserId(userId: string): Promise<Account[]> {
      return db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, userId), whereAccountLive()))
        .execute();
    },

    async getAllCalendars(): Promise<Calendar[]> {
      return db
        .select()
        .from(calendars)
        .execute();
    },

    async getLastSyncedAt(): Promise<string | null> {
      const rows = await db
        .select({ last: max(calendars.lastSyncedAt) })
        .from(calendars)
        .execute();
      return rows[0]?.last ?? null;
    },

    async getEventLinkCount(): Promise<number> {
      const rows = await db
        .select({ count: sql<number>`COUNT(*)` })
        .from(eventLinks)
        .execute();
      return Number(rows[0]?.count ?? 0);
    },

    async getMappingsWithCalendars(): Promise<SyncMappingWithCalendars[]> {
      const srcCal = alias(calendars, 'src_cal');
      const dstCal = alias(calendars, 'dst_cal');

      const rows = await db
        .select({
          id: syncMappings.id,
          name: syncMappings.name,
          sourceCalendarId: syncMappings.sourceCalendarId,
          destinationCalendarId: syncMappings.destinationCalendarId,
          createdAt: syncMappings.createdAt,
          bidirectional: syncMappings.bidirectional,
          reverseSyncToken: syncMappings.reverseSyncToken,
          deletedAt: syncMappings.deletedAt,
          pausedAt: syncMappings.pausedAt,
          pausedReason: syncMappings.pausedReason,
          safetyOverride: syncMappings.safetyOverride,
          busyBlockType: syncMappings.busyBlockType,
          srcId: srcCal.id,
          srcAccountId: srcCal.accountId,
          srcExternalId: srcCal.externalId,
          srcName: srcCal.name,
          srcAccessRole: srcCal.accessRole,
          srcIsWritable: srcCal.isWritable,
          srcCalendarKind: srcCal.calendarKind,
          srcSyncToken: srcCal.syncToken,
          srcLastSyncedAt: srcCal.lastSyncedAt,
          srcCreatedAt: srcCal.createdAt,
          srcDeletedAt: srcCal.deletedAt,
          srcPollPageToken: srcCal.pollPageToken,
          srcConsecutiveListFailures: srcCal.consecutiveListFailures,
          srcConsecutive403Failures: srcCal.consecutive403Failures,
          srcConsecutiveDeltaFailures: srcCal.consecutiveDeltaFailures,
          dstId: dstCal.id,
          dstAccountId: dstCal.accountId,
          dstExternalId: dstCal.externalId,
          dstName: dstCal.name,
          dstAccessRole: dstCal.accessRole,
          dstIsWritable: dstCal.isWritable,
          dstCalendarKind: dstCal.calendarKind,
          dstSyncToken: dstCal.syncToken,
          dstLastSyncedAt: dstCal.lastSyncedAt,
          dstCreatedAt: dstCal.createdAt,
          dstDeletedAt: dstCal.deletedAt,
          dstPollPageToken: dstCal.pollPageToken,
          dstConsecutiveListFailures: dstCal.consecutiveListFailures,
          dstConsecutive403Failures: dstCal.consecutive403Failures,
          dstConsecutiveDeltaFailures: dstCal.consecutiveDeltaFailures,
        })
        .from(syncMappings)
        .innerJoin(srcCal, eq(syncMappings.sourceCalendarId, srcCal.id))
        .innerJoin(dstCal, eq(syncMappings.destinationCalendarId, dstCal.id))
        .where(whereMappingSyncEligible())
        .execute();

      return rows.map(r => ({
        id: r.id,
        name: r.name,
        sourceCalendarId: r.sourceCalendarId,
        destinationCalendarId: r.destinationCalendarId,
        createdAt: r.createdAt,
        bidirectional: r.bidirectional,
        reverseSyncToken: r.reverseSyncToken,
        deletedAt: r.deletedAt,
        pausedAt: r.pausedAt,
        pausedReason: r.pausedReason,
        safetyOverride: r.safetyOverride,
        busyBlockType: r.busyBlockType,
        sourceCalendar: {
          id: r.srcId,
          accountId: r.srcAccountId,
          externalId: r.srcExternalId,
          name: r.srcName,
          accessRole: r.srcAccessRole,
          isWritable: r.srcIsWritable,
          calendarKind: r.srcCalendarKind,
          syncToken: r.srcSyncToken,
          lastSyncedAt: r.srcLastSyncedAt,
          createdAt: r.srcCreatedAt,
          deletedAt: r.srcDeletedAt,
          pollPageToken: r.srcPollPageToken,
          consecutiveListFailures: r.srcConsecutiveListFailures,
          consecutive403Failures: r.srcConsecutive403Failures,
          consecutiveDeltaFailures: r.srcConsecutiveDeltaFailures,
        },
        destinationCalendar: {
          id: r.dstId,
          accountId: r.dstAccountId,
          externalId: r.dstExternalId,
          name: r.dstName,
          accessRole: r.dstAccessRole,
          isWritable: r.dstIsWritable,
          calendarKind: r.dstCalendarKind,
          syncToken: r.dstSyncToken,
          lastSyncedAt: r.dstLastSyncedAt,
          createdAt: r.dstCreatedAt,
          deletedAt: r.dstDeletedAt,
          pollPageToken: r.dstPollPageToken,
          consecutiveListFailures: r.dstConsecutiveListFailures,
          consecutive403Failures: r.dstConsecutive403Failures,
          consecutiveDeltaFailures: r.dstConsecutiveDeltaFailures,
        },
      }));
    },

    async insertWebhookSubscription(data: {
      calendarId: string;
      provider: string;
      externalSubscriptionId: string;
      resourceId: string | null;
      channelToken?: string | null;
      expiresAt: Date;
    }): Promise<WebhookSubscription | undefined> {
      if (!data.calendarId) {
        throw new Error('insertWebhookSubscription: calendarId must be set');
      }
      const rows = await db
        .insert(webhookSubscriptions)
        .values(data)
        .onConflictDoNothing({ target: [webhookSubscriptions.calendarId, webhookSubscriptions.provider] })
        .returning()
        .execute();
      return rows[0];
    },

    async updateWebhookSubscription(id: string, data: {
      externalSubscriptionId?: string;
      resourceId?: string | null;
      channelToken?: string | null;
      expiresAt?: Date;
    }): Promise<WebhookSubscription> {
      const rows = await db
        .update(webhookSubscriptions)
        .set(data)
        .where(eq(webhookSubscriptions.id, id))
        .returning()
        .execute();
      if (rows.length === 0) {
        throw new Error(`WebhookSubscription not found: ${id}`);
      }
      return rows[0]!;
    },

    async deleteWebhookSubscription(id: string): Promise<void> {
      await db
        .delete(webhookSubscriptions)
        .where(eq(webhookSubscriptions.id, id))
        .execute();
    },

    async getExpiringWebhookSubscriptions(before: Date): Promise<WebhookSubscription[]> {
      return db
        .select()
        .from(webhookSubscriptions)
        .where(lt(webhookSubscriptions.expiresAt, before))
        .execute();
    },

    async getWebhookSubscriptionByCalendarId(calendarId: string, provider: string): Promise<WebhookSubscription | undefined> {
      const rows = await db
        .select()
        .from(webhookSubscriptions)
        .where(and(eq(webhookSubscriptions.calendarId, calendarId), eq(webhookSubscriptions.provider, provider)))
        .limit(1)
        .execute();
      return rows[0];
    },

    async getWebhookSubscriptionByExternalId(externalSubscriptionId: string): Promise<WebhookSubscription | undefined> {
      const rows = await db
        .select()
        .from(webhookSubscriptions)
        .where(eq(webhookSubscriptions.externalSubscriptionId, externalSubscriptionId))
        .execute();
      return rows[0];
    },

    async getWebhookSubscriptionsByExternalIds(externalSubscriptionIds: string[]): Promise<WebhookSubscription[]> {
      if (externalSubscriptionIds.length === 0) {
        return [];
      }
      return db
        .select()
        .from(webhookSubscriptions)
        .where(inArray(webhookSubscriptions.externalSubscriptionId, externalSubscriptionIds))
        .execute();
    },

    async getCalendarsByIds(ids: string[]): Promise<Calendar[]> {
      if (ids.length === 0) {
        return [];
      }
      return db
        .select()
        .from(calendars)
        .where(inArray(calendars.id, ids))
        .execute();
    },

    async getAccountsByIds(ids: string[]): Promise<Account[]> {
      if (ids.length === 0) {
        return [];
      }
      return db
        .select()
        .from(accounts)
        .where(and(inArray(accounts.id, ids), whereAccountLive()))
        .execute();
    },

    async getWebhookSubscriptionsByCalendarIds(calendarIds: string[]): Promise<WebhookSubscription[]> {
      if (calendarIds.length === 0) {
        return [];
      }
      return db
        .select()
        .from(webhookSubscriptions)
        .where(inArray(webhookSubscriptions.calendarId, calendarIds))
        .execute();
    },

    async getCalendarAccountInfoByIds(calendarIds: string[]): Promise<{ calendarId: string; accountId: string; provider: string }[]> {
      if (calendarIds.length === 0) {
        return [];
      }
      const rows = await db
        .select({
          calendarId: calendars.id,
          accountId: calendars.accountId,
          provider: accounts.provider,
        })
        .from(calendars)
        .innerJoin(accounts, eq(calendars.accountId, accounts.id))
        .where(inArray(calendars.id, calendarIds))
        .execute();
      return rows;
    },

    async getSourceCalendarIdsWithMappings(): Promise<string[]> {
      const rows = await db
        .select({ sourceCalendarId: syncMappings.sourceCalendarId })
        .from(syncMappings)
        .where(isNull(syncMappings.deletedAt))
        .execute();
      return [...new Set(rows.map(r => r.sourceCalendarId))];
    },

    async getCalendarIdsWithWebhookSubscriptions(): Promise<string[]> {
      const rows = await db
        .select({ calendarId: webhookSubscriptions.calendarId })
        .from(webhookSubscriptions)
        .execute();
      return rows.map(r => r.calendarId);
    },

    async getCalendarsByAccountId(accountId: string): Promise<Calendar[]> {
      return db
        .select()
        .from(calendars)
        .where(eq(calendars.accountId, accountId))
        .execute();
    },

    async isCalendarReferencedByActiveMapping(calendarId: string): Promise<boolean> {
      const rows = await db
        .select({ id: syncMappings.id })
        .from(syncMappings)
        .where(and(
          or(
            eq(syncMappings.sourceCalendarId, calendarId),
            eq(syncMappings.destinationCalendarId, calendarId),
          ),
          isNull(syncMappings.deletedAt),
        ))
        .limit(1)
        .execute();
      return rows.length > 0;
    },

    async deleteCalendarById(id: string): Promise<void> {
      await db
        .delete(calendars)
        .where(eq(calendars.id, id))
        .execute();
    },

    async getSourceCalendarIdsForAccount(accountId: string): Promise<string[]> {
      const accountCalendars = await db
        .select({ id: calendars.id })
        .from(calendars)
        .where(eq(calendars.accountId, accountId))
        .execute();
      if (accountCalendars.length === 0) {
        return [];
      }
      const calendarIds = accountCalendars.map(c => c.id);
      const rows = await db
        .select({ sourceCalendarId: syncMappings.sourceCalendarId })
        .from(syncMappings)
        .where(and(
          inArray(syncMappings.sourceCalendarId, calendarIds),
          isNull(syncMappings.deletedAt),
        ))
        .execute();
      return rows.map(r => r.sourceCalendarId);
    },

    async insertSyncHistory(data: {
      syncMappingId: string;
      direction: string;
      trigger: string;
      eventsProcessed: number;
      eventsCreated: number;
      eventsUpdated: number;
      eventsDeleted: number;
      outcome: string;
      errorSummary: string | null;
      startedAt: Date;
      completedAt: Date;
    }): Promise<SyncHistory> {
      const rows = await db
        .insert(syncHistory)
        .values(data)
        .returning()
        .execute();
      return rows[0]!;
    },

    async getRecentSyncHistoryByMapping(syncMappingId: string, limit: number): Promise<SyncHistory[]> {
      return db
        .select()
        .from(syncHistory)
        .where(eq(syncHistory.syncMappingId, syncMappingId))
        .orderBy(desc(syncHistory.startedAt))
        .limit(limit)
        .execute();
    },

    // Relies on the existing (syncMappingId, startedAt) index — sufficient because
    // pruneSyncHistory caps total rows per mapping at SYNC_HISTORY_MAX_ROWS (200),
    // so the direction-filtered LIMIT 3 scan never touches an unbounded set.
    async getRecentSyncHistoryByMappingAndDirection(syncMappingId: string, direction: 'forward' | 'reverse', limit: number): Promise<SyncHistory[]> {
      return db
        .select()
        .from(syncHistory)
        .where(and(eq(syncHistory.syncMappingId, syncMappingId), eq(syncHistory.direction, direction)))
        .orderBy(desc(syncHistory.startedAt))
        .limit(limit)
        .execute();
    },

    async pruneSyncHistory(syncMappingId: string, keepCount: number): Promise<void> {
      await db
        .delete(syncHistory)
        .where(and(
          eq(syncHistory.syncMappingId, syncMappingId),
          sql`${syncHistory.id} IN (
            SELECT id FROM sync_history
            WHERE sync_mapping_id = ${syncMappingId}
            ORDER BY started_at DESC
            OFFSET ${keepCount}
          )`,
        ))
        .execute();
    },

    async pruneSyncHistoryOlderThan(syncMappingId: string, before: Date): Promise<void> {
      await db
        .delete(syncHistory)
        .where(and(
          eq(syncHistory.syncMappingId, syncMappingId),
          lt(syncHistory.startedAt, before),
        ))
        .execute();
    },

    async insertNotification(data: {
      userId: string;
      severity: string;
      title: string;
      description: string;
      actionLabel?: string | null;
      actionUrl?: string | null;
      params?: string | null;
    }): Promise<Notification> {
      const rows = await db
        .insert(notifications)
        .values({
          userId: data.userId,
          severity: data.severity,
          title: data.title,
          description: data.description.slice(0, NOTIFICATION_DESCRIPTION_MAX_LEN),
          actionLabel: data.actionLabel ?? null,
          actionUrl: data.actionUrl ?? null,
          params: data.params ?? null,
        })
        .returning()
        .execute();
      return rows[0]!;
    },

    async getUnreadNotificationForUser(userId: string, actionUrl: string): Promise<Notification | undefined> {
      const rows = await db
        .select()
        .from(notifications)
        .where(and(
          eq(notifications.userId, userId),
          eq(notifications.actionUrl, actionUrl),
          isNull(notifications.readAt),
        ))
        .limit(1)
        .execute();
      return rows[0];
    },

    /**
     * most recent notification for a user+actionUrl created at/after `since`,
     * regardless of read state. Used by the reauth reconciliation sweep, which must not
     * re-nag a user who already read the notification but hasn't reconnected yet (unlike
     * getUnreadNotificationForUser's unread-only dedup, used by the real flip-time event).
     */
    async getRecentNotificationForUser(userId: string, actionUrl: string, since: Date): Promise<Notification | undefined> {
      const rows = await db
        .select()
        .from(notifications)
        .where(and(
          eq(notifications.userId, userId),
          eq(notifications.actionUrl, actionUrl),
          gte(notifications.createdAt, since),
        ))
        .orderBy(desc(notifications.createdAt))
        .limit(1)
        .execute();
      return rows[0];
    },

    async pruneNotifications(before: Date): Promise<void> {
      await db
        .delete(notifications)
        .where(lt(notifications.createdAt, before))
        .execute();
    },

    async getUserIdsByStatus(status: string): Promise<string[]> {
      const rows = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.status, status))
        .execute();
      return rows.map(r => r.id);
    },

    /** All of a user's account IDs, soft-deleted ones included. */
    async getAllAccountIdsByUserId(userId: string): Promise<string[]> {
      const rows = await db
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.userId, userId))
        .execute();
      return rows.map(r => r.id);
    },

    async getUserStatus(userId: string): Promise<string | undefined> {
      const rows = await db
        .select({ status: users.status })
        .from(users)
        .where(eq(users.id, userId))
        .execute();
      return rows[0]?.status;
    },

    /** Deletes a 'deleting' user (and sessions) once no accounts remain; true if deleted. */
    async finalizeUserDeletion(userId: string): Promise<boolean> {
      return db.transaction(async (tx) => {
        const locked = await tx
          .select({ status: users.status })
          .from(users)
          .where(eq(users.id, userId))
          .for('update');
        if (locked[0]?.status !== 'deleting') {
          return false;
        }
        const remaining = await tx
          .select({ id: accounts.id })
          .from(accounts)
          .where(eq(accounts.userId, userId))
          .limit(1);
        if (remaining.length > 0) {
          return false;
        }
        await tx.delete(sessions).where(eq(sessions.userId, userId));
        await tx.delete(users).where(eq(users.id, userId));
        return true;
      });
    },

    async pruneExpiredSessions(now: Date = new Date()): Promise<void> {
      await db
        .delete(sessions)
        .where(lt(sessions.expiresAt, now.toISOString()))
        .execute();
    },

    async pruneAuditEvents(before: Date): Promise<void> {
      await db
        .delete(auditEvents)
        .where(lt(auditEvents.occurredAt, before))
        .execute();
    },

    async getMappingsByUserId(userId: string): Promise<SyncMappingWithCalendars[]> {
      const srcCal = alias(calendars, 'src_cal');
      const dstCal = alias(calendars, 'dst_cal');
      const srcAcct = alias(accounts, 'src_acct');

      const rows = await db
        .select({
          id: syncMappings.id,
          name: syncMappings.name,
          sourceCalendarId: syncMappings.sourceCalendarId,
          destinationCalendarId: syncMappings.destinationCalendarId,
          createdAt: syncMappings.createdAt,
          bidirectional: syncMappings.bidirectional,
          reverseSyncToken: syncMappings.reverseSyncToken,
          deletedAt: syncMappings.deletedAt,
          pausedAt: syncMappings.pausedAt,
          pausedReason: syncMappings.pausedReason,
          safetyOverride: syncMappings.safetyOverride,
          busyBlockType: syncMappings.busyBlockType,
          srcId: srcCal.id,
          srcAccountId: srcCal.accountId,
          srcExternalId: srcCal.externalId,
          srcName: srcCal.name,
          srcAccessRole: srcCal.accessRole,
          srcIsWritable: srcCal.isWritable,
          srcCalendarKind: srcCal.calendarKind,
          srcSyncToken: srcCal.syncToken,
          srcLastSyncedAt: srcCal.lastSyncedAt,
          srcCreatedAt: srcCal.createdAt,
          srcDeletedAt: srcCal.deletedAt,
          srcPollPageToken: srcCal.pollPageToken,
          srcConsecutiveListFailures: srcCal.consecutiveListFailures,
          srcConsecutive403Failures: srcCal.consecutive403Failures,
          srcConsecutiveDeltaFailures: srcCal.consecutiveDeltaFailures,
          dstId: dstCal.id,
          dstAccountId: dstCal.accountId,
          dstExternalId: dstCal.externalId,
          dstName: dstCal.name,
          dstAccessRole: dstCal.accessRole,
          dstIsWritable: dstCal.isWritable,
          dstCalendarKind: dstCal.calendarKind,
          dstSyncToken: dstCal.syncToken,
          dstLastSyncedAt: dstCal.lastSyncedAt,
          dstCreatedAt: dstCal.createdAt,
          dstDeletedAt: dstCal.deletedAt,
          dstPollPageToken: dstCal.pollPageToken,
          dstConsecutiveListFailures: dstCal.consecutiveListFailures,
          dstConsecutive403Failures: dstCal.consecutive403Failures,
          dstConsecutiveDeltaFailures: dstCal.consecutiveDeltaFailures,
        })
        .from(syncMappings)
        .innerJoin(srcCal, eq(syncMappings.sourceCalendarId, srcCal.id))
        .innerJoin(dstCal, eq(syncMappings.destinationCalendarId, dstCal.id))
        .innerJoin(srcAcct, and(eq(srcCal.accountId, srcAcct.id), eq(srcAcct.userId, userId)))
        .where(whereMappingSyncEligible())
        .execute();

      return rows.map(r => ({
        id: r.id,
        name: r.name,
        sourceCalendarId: r.sourceCalendarId,
        destinationCalendarId: r.destinationCalendarId,
        createdAt: r.createdAt,
        bidirectional: r.bidirectional,
        reverseSyncToken: r.reverseSyncToken,
        deletedAt: r.deletedAt,
        pausedAt: r.pausedAt,
        pausedReason: r.pausedReason,
        safetyOverride: r.safetyOverride,
        busyBlockType: r.busyBlockType,
        sourceCalendar: {
          id: r.srcId,
          accountId: r.srcAccountId,
          externalId: r.srcExternalId,
          name: r.srcName,
          accessRole: r.srcAccessRole,
          isWritable: r.srcIsWritable,
          calendarKind: r.srcCalendarKind,
          syncToken: r.srcSyncToken,
          lastSyncedAt: r.srcLastSyncedAt,
          createdAt: r.srcCreatedAt,
          deletedAt: r.srcDeletedAt,
          pollPageToken: r.srcPollPageToken,
          consecutiveListFailures: r.srcConsecutiveListFailures,
          consecutive403Failures: r.srcConsecutive403Failures,
          consecutiveDeltaFailures: r.srcConsecutiveDeltaFailures,
        },
        destinationCalendar: {
          id: r.dstId,
          accountId: r.dstAccountId,
          externalId: r.dstExternalId,
          name: r.dstName,
          accessRole: r.dstAccessRole,
          isWritable: r.dstIsWritable,
          calendarKind: r.dstCalendarKind,
          syncToken: r.dstSyncToken,
          lastSyncedAt: r.dstLastSyncedAt,
          createdAt: r.dstCreatedAt,
          deletedAt: r.dstDeletedAt,
          pollPageToken: r.dstPollPageToken,
          consecutiveListFailures: r.dstConsecutiveListFailures,
          consecutive403Failures: r.dstConsecutive403Failures,
          consecutiveDeltaFailures: r.dstConsecutiveDeltaFailures,
        },
      }));
    },

    async getUserIdsWithActiveMappings(): Promise<string[]> {
      const rows = await db
        .selectDistinct({ userId: accounts.userId })
        .from(syncMappings)
        .innerJoin(calendars, or(
          eq(syncMappings.sourceCalendarId, calendars.id),
          eq(syncMappings.destinationCalendarId, calendars.id),
        ))
        .innerJoin(accounts, eq(calendars.accountId, accounts.id))
        .where(and(whereMappingSyncEligible(), whereAccountLive()))
        .execute();
      return rows.map(r => r.userId);
    },

    async getUsersWithActiveMappingsAndLastRefresh(): Promise<{ userId: string; lastWindowRefreshAt: string | null }[]> {
      const rows = await db
        .selectDistinct({ userId: accounts.userId, lastWindowRefreshAt: users.lastWindowRefreshAt })
        .from(syncMappings)
        .innerJoin(calendars, or(
          eq(syncMappings.sourceCalendarId, calendars.id),
          eq(syncMappings.destinationCalendarId, calendars.id),
        ))
        .innerJoin(accounts, eq(calendars.accountId, accounts.id))
        .innerJoin(users, eq(accounts.userId, users.id))
        .where(and(whereMappingSyncEligible(), whereAccountLive()))
        .execute();
      return rows.map(r => ({ userId: r.userId, lastWindowRefreshAt: r.lastWindowRefreshAt ?? null }));
    },

    async updateUserLastWindowRefresh(userId: string, isoTimestamp: string): Promise<void> {
      await db
        .update(users)
        .set({ lastWindowRefreshAt: isoTimestamp })
        .where(eq(users.id, userId))
        .execute();
    },

    async upsertHeartbeat(data: {
      service: string;
      lastHeartbeatAt: Date;
      pid: number;
      commitSha: string;
    }): Promise<void> {
      await db
        .insert(workerHeartbeats)
        .values({
          service: data.service,
          lastHeartbeatAt: data.lastHeartbeatAt,
          pid: data.pid,
          commitSha: data.commitSha,
          updatedAt: data.lastHeartbeatAt,
        })
        .onConflictDoUpdate({
          target: workerHeartbeats.service,
          set: {
            lastHeartbeatAt: data.lastHeartbeatAt,
            pid: data.pid,
            commitSha: data.commitSha,
            updatedAt: data.lastHeartbeatAt,
          },
        })
        .execute();
    },

    async getHeartbeat(service: string): Promise<WorkerHeartbeat | undefined> {
      const rows = await db
        .select()
        .from(workerHeartbeats)
        .where(eq(workerHeartbeats.service, service))
        .limit(1)
        .execute();
      return rows[0];
    },

    async getAllUserIds(): Promise<string[]> {
      const rows = await db
        .selectDistinct({ id: users.id })
        .from(users)
        .execute();
      return rows.map(r => r.id);
    },

    async getUserContact(userId: string): Promise<{ email: string; locale: string | null } | undefined> {
      const rows = await db
        .select({ email: users.email, locale: users.locale })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1)
        .execute();
      const row = rows[0];
      if (!row) return undefined;
      return { email: row.email, locale: row.locale ?? null };
    },

    /**
     * Returns the userId that owns a calendar (via the account relationship).
     * Used by the permission-downgrade detector to resolve the notification recipient.
     */
    async getUserIdForCalendar(calendarId: string): Promise<string | undefined> {
      const rows = await db
        .select({ userId: accounts.userId })
        .from(calendars)
        .innerJoin(accounts, eq(calendars.accountId, accounts.id))
        .where(eq(calendars.id, calendarId))
        .limit(1)
        .execute();
      return rows[0]?.userId;
    },

    /**
     * Returns active (not soft-deleted, not already paused) sync mappings that
     * are broken when the given calendar loses write access:
     *   - mappings where this calendar is the destination (forward needs a writable dest)
     *   - mappings where this calendar is the source AND bidirectional=true (reverse needs a writable src)
     *
     * Used by the permission-downgrade auto-pause logic in calendarRefresh.ts.
     */
    async getActiveMappingsBrokenByCalendarDowngrade(calendarId: string): Promise<SyncMapping[]> {
      return db
        .select()
        .from(syncMappings)
        .where(
          and(
            isNull(syncMappings.deletedAt),
            isNull(syncMappings.pausedAt),
            or(
              eq(syncMappings.destinationCalendarId, calendarId),
              and(
                eq(syncMappings.sourceCalendarId, calendarId),
                eq(syncMappings.bidirectional, true),
              ),
            ),
          ),
        )
        .execute();
    },

    async countWebhookSubscriptionsOlderThan(provider: string, cutoff: Date): Promise<number> {
      const rows = await db
        .select({ count: sql<string>`count(*)` })
        .from(webhookSubscriptions)
        .where(and(
          eq(webhookSubscriptions.provider, provider),
          gte(webhookSubscriptions.expiresAt, new Date()),
          lte(webhookSubscriptions.createdAt, cutoff),
        ))
        .execute();
      return Number(rows[0]?.count ?? 0);
    },

    // Count poll-triggered, change-bearing syncs in [cutoff, now) whose source
    // calendar belongs to `provider` AND currently has a webhook subscription.
    // Non-zero result means the poll caught real changes that webhooks should have delivered.
    async countPollDetectedChangesForSubscribedSource(provider: string, cutoff: Date): Promise<number> {
      const rows = await db
        .select({ count: sql<string>`count(*)` })
        .from(syncHistory)
        .innerJoin(syncMappings, and(
          eq(syncMappings.id, syncHistory.syncMappingId),
          isNull(syncMappings.deletedAt),
        ))
        .innerJoin(calendars, eq(calendars.id, syncMappings.sourceCalendarId))
        .innerJoin(accounts, and(
          eq(accounts.id, calendars.accountId),
          eq(accounts.provider, provider),
          isNull(accounts.deletedAt),
        ))
        .where(and(
          eq(syncHistory.trigger, 'poll'),
          eq(syncHistory.direction, 'forward'),
          eq(syncHistory.outcome, 'success'),
          gte(syncHistory.startedAt, cutoff),
          gt(
            sql`${syncHistory.eventsCreated} + ${syncHistory.eventsUpdated} + ${syncHistory.eventsDeleted}`,
            0,
          ),
          exists(
            db.select({ one: sql`1` })
              .from(webhookSubscriptions)
              .where(and(
                eq(webhookSubscriptions.calendarId, calendars.id),
                eq(webhookSubscriptions.provider, provider),
                gte(webhookSubscriptions.expiresAt, new Date()),
              )),
          ),
        ))
        .execute();
      return Number(rows[0]?.count ?? 0);
    },
  };
}
