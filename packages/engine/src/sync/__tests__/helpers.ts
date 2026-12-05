import { randomUUID } from 'node:crypto';

import type { createRepository, EventLinkUpdate } from '../../db/repository.js';
import type { SyncConfig } from '../engine.js';
import type { Account, AuditEvent, Calendar, EventLink, Notification, SyncHistory, SyncMapping, WebhookSubscription, WorkerHeartbeat } from '../../db/schema.js';
import type { CalendarEvent } from '../../providers/types.js';
import type { SyncMappingWithCalendars } from '../types.js';

// ---------------------------------------------------------------------------
// In-memory repository mock (replaces in-memory SQLite after pg migration)
// All tests that previously called createTestDb() + createRepository(db) now
// call createTestSetup() instead. No real database required.
// ---------------------------------------------------------------------------

export type MockStore = {
  accounts: Map<string, Account>;
  calendars: Map<string, Calendar>;
  syncMappings: Map<string, SyncMapping>;
  eventLinks: Map<string, EventLink>;
  webhookSubscriptions: Map<string, WebhookSubscription>;
  syncHistory: Map<string, SyncHistory>;
  notifications: Map<string, Notification>;
  auditEvents: Map<string, AuditEvent>;
  workerHeartbeats: Map<string, WorkerHeartbeat>;
  userLastWindowRefreshAt: Map<string, string>;
  userStatuses: Map<string, string>;
  sessions: Map<string, { userId: string; expiresAt: string }>;
};

function now(): string {
  return new Date().toISOString();
}

function createStore(): MockStore {
  return {
    accounts: new Map(),
    calendars: new Map(),
    syncMappings: new Map(),
    eventLinks: new Map(),
    webhookSubscriptions: new Map(),
    syncHistory: new Map(),
    notifications: new Map(),
    auditEvents: new Map(),
    workerHeartbeats: new Map(),
    userLastWindowRefreshAt: new Map(),
    userStatuses: new Map(),
    sessions: new Map(),
  };
}

function createMockRepository(store: MockStore): ReturnType<typeof createRepository> {
  return {
    upsertAccount(data) {
      // Check for existing account by provider identity (provider+tenantId+accountId)
      const existing = [...store.accounts.values()].find(
        a => a.provider === data.provider && a.providerTenantId === data.providerTenantId && a.providerAccountId === data.providerAccountId,
      );
      if (existing) {
        // Cross-user conflict: throw so a caller can never receive another user's row.
        if (existing.userId !== data.userId) {
          return Promise.reject(new Error('upsertAccount: identity owned by a different user'));
        }
        const updated: Account = {
          ...existing,
          accessToken: data.accessToken,
          refreshToken: data.refreshToken,
          tokenExpiry: data.tokenExpiry,
          deletedAt: null,
          status: 'active',
          updatedAt: now(),
        };
        store.accounts.set(existing.id, updated);
        return Promise.resolve(updated);
      }
      const account: Account = {
        id: randomUUID(),
        userId: data.userId,
        provider: data.provider,
        email: data.email,
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        tokenExpiry: data.tokenExpiry,
        status: 'active',
        providerAccountId: data.providerAccountId,
        providerTenantId: data.providerTenantId,
        createdAt: now(),
        updatedAt: now(),
        deletedAt: null,
      };
      store.accounts.set(account.id, account);
      return Promise.resolve(account);
    },

    getAccountById(id) {
      const account = store.accounts.get(id);
      return Promise.resolve(account?.deletedAt === null ? account : undefined);
    },

    getAccountByIdIncludingDisconnected(id) {
      return Promise.resolve(store.accounts.get(id));
    },

    getAccountByProviderEmail(provider, email) {
      return Promise.resolve(
        [...store.accounts.values()].find(
          a => a.provider === provider && a.email === email,
        ),
      );
    },

    countAccountsNeedingReauth() {
      const count = [...store.accounts.values()].filter(a => a.status === 'needs_reauth').length;
      return Promise.resolve(count);
    },

    getAccountsNeedingReauth() {
      return Promise.resolve(
        [...store.accounts.values()].filter(a => a.status === 'needs_reauth' && a.deletedAt === null),
      );
    },

    updateAccountStatus(id, status) {
      const account = store.accounts.get(id);
      if (!account) return Promise.reject(new Error(`Account not found: ${id}`));
      store.accounts.set(id, { ...account, status, updatedAt: now() });
      return Promise.resolve();
    },

    updateAccountTokens(id, tokens) {
      const account = store.accounts.get(id);
      if (!account) return Promise.reject(new Error(`Account not found: ${id}`));
      const updated: Account = {
        ...account,
        accessToken: tokens.accessToken,
        tokenExpiry: tokens.tokenExpiry,
        updatedAt: now(),
      };
      if (tokens.refreshToken !== undefined) {
        updated.refreshToken = tokens.refreshToken;
      }
      store.accounts.set(id, updated);
      return Promise.resolve();
    },

    upsertCalendar(data) {
      const existing = [...store.calendars.values()].find(
        c => c.accountId === data.accountId && c.externalId === data.externalId,
      );
      if (existing) {
        const updated: Calendar = { ...existing, name: data.name };
        store.calendars.set(existing.id, updated);
        return Promise.resolve(updated);
      }
      const calendar: Calendar = {
        id: randomUUID(),
        accountId: data.accountId,
        externalId: data.externalId,
        name: data.name,
        accessRole: data.accessRole ?? null,
        isWritable: data.isWritable ?? null,
        calendarKind: data.calendarKind ?? null,
        syncToken: null,
        lastSyncedAt: null,
        createdAt: now(),
        deletedAt: null,
        pollPageToken: null,
        consecutiveListFailures: 0,
        consecutive403Failures: 0,
        consecutiveDeltaFailures: 0,
      };
      store.calendars.set(calendar.id, calendar);
      return Promise.resolve(calendar);
    },

    getCalendarById(id) {
      return Promise.resolve(store.calendars.get(id));
    },

    updateCalendarSyncToken(id, syncToken) {
      const cal = store.calendars.get(id);
      if (!cal) return Promise.reject(new Error(`Calendar not found: ${id}`));
      store.calendars.set(id, { ...cal, syncToken });
      return Promise.resolve();
    },

    updateCalendarLastSynced(id) {
      const cal = store.calendars.get(id);
      if (!cal) return Promise.reject(new Error(`Calendar not found: ${id}`));
      store.calendars.set(id, { ...cal, lastSyncedAt: now() });
      return Promise.resolve();
    },

    updateCalendarPollPageToken(id, token) {
      const cal = store.calendars.get(id);
      if (!cal) return Promise.reject(new Error(`Calendar not found: ${id}`));
      store.calendars.set(id, { ...cal, pollPageToken: token });
      return Promise.resolve();
    },

    incrementCalendarListFailures(id) {
      const cal = store.calendars.get(id);
      if (!cal) return Promise.reject(new Error(`Calendar not found: ${id}`));
      const newCount = (cal.consecutiveListFailures ?? 0) + 1;
      store.calendars.set(id, { ...cal, consecutiveListFailures: newCount });
      return Promise.resolve(newCount);
    },

    resetCalendarListFailures(id) {
      const cal = store.calendars.get(id);
      if (!cal) return Promise.resolve();
      if ((cal.consecutiveListFailures ?? 0) > 0) {
        store.calendars.set(id, { ...cal, consecutiveListFailures: 0 });
      }
      return Promise.resolve();
    },

    incrementCalendar403Failures(id) {
      const cal = store.calendars.get(id);
      if (!cal) return Promise.reject(new Error(`Calendar not found: ${id}`));
      const newCount = (cal.consecutive403Failures ?? 0) + 1;
      store.calendars.set(id, { ...cal, consecutive403Failures: newCount });
      return Promise.resolve(newCount);
    },

    resetCalendar403Failures(id) {
      const cal = store.calendars.get(id);
      if (!cal) return Promise.resolve();
      if ((cal.consecutive403Failures ?? 0) > 0) {
        store.calendars.set(id, { ...cal, consecutive403Failures: 0 });
      }
      return Promise.resolve();
    },

    incrementCalendarDeltaFailures(id) {
      const cal = store.calendars.get(id);
      if (!cal) return Promise.reject(new Error(`Calendar not found: ${id}`));
      const newCount = (cal.consecutiveDeltaFailures ?? 0) + 1;
      store.calendars.set(id, { ...cal, consecutiveDeltaFailures: newCount });
      return Promise.resolve(newCount);
    },

    resetCalendarDeltaFailures(id) {
      const cal = store.calendars.get(id);
      if (!cal) return Promise.resolve();
      if ((cal.consecutiveDeltaFailures ?? 0) > 0) {
        store.calendars.set(id, { ...cal, consecutiveDeltaFailures: 0 });
      }
      return Promise.resolve();
    },

    softDeleteCalendar(id) {
      const cal = store.calendars.get(id);
      if (!cal) return Promise.reject(new Error(`Calendar not found: ${id}`));
      store.calendars.set(id, { ...cal, deletedAt: now() });
      return Promise.resolve();
    },

    getCalendarByAccountAndExternalId(accountId, externalId) {
      return Promise.resolve(
        [...store.calendars.values()].find(
          c => c.accountId === accountId && c.externalId === externalId,
        ),
      );
    },

    getCalendarByExternalId(userId, externalId) {
      return Promise.resolve(
        [...store.calendars.values()].find((c) => {
          const account = store.accounts.get(c.accountId);
          return account?.userId === userId && c.externalId === externalId;
        }),
      );
    },

    getAllSyncMappings() {
      return Promise.resolve([...store.syncMappings.values()].filter(m => m.deletedAt === null));
    },

    upsertSyncMapping(sourceCalendarId, destinationCalendarId) {
      // Only return an existing mapping if it is not soft-deleted (mirrors real upsert behaviour)
      const existing = [...store.syncMappings.values()].find(
        m =>
          m.sourceCalendarId === sourceCalendarId
          && m.destinationCalendarId === destinationCalendarId
          && m.deletedAt === null,
      );
      if (existing) return Promise.resolve(existing);
      const mapping: SyncMapping = {
        id: randomUUID(),
        name: null,
        sourceCalendarId,
        destinationCalendarId,
        createdAt: now(),
        bidirectional: false,
        reverseSyncToken: null,
        deletedAt: null,
        pausedAt: null,
        pausedReason: null,
        safetyOverride: null,
        busyBlockType: 'default',
      };
      store.syncMappings.set(mapping.id, mapping);
      return Promise.resolve(mapping);
    },

    getSyncMappingByCalendars(sourceCalendarId, destinationCalendarId) {
      return Promise.resolve(
        [...store.syncMappings.values()].find(
          m =>
            m.sourceCalendarId === sourceCalendarId
            && m.destinationCalendarId === destinationCalendarId
            && m.deletedAt === null,
        ),
      );
    },

    getSyncMappingById(id) {
      return Promise.resolve(store.syncMappings.get(id));
    },

    getSyncMappingsByAccountId(accountId) {
      const calendarIds = new Set(
        [...store.calendars.values()]
          .filter(c => c.accountId === accountId)
          .map(c => c.id),
      );
      return Promise.resolve(
        [...store.syncMappings.values()].filter(
          m => m.deletedAt === null && (calendarIds.has(m.sourceCalendarId) || calendarIds.has(m.destinationCalendarId)),
        ),
      );
    },

    userHasRemainingMappings(userId: string) {
      const userCalendarIds = new Set(
        [...store.calendars.values()]
          .filter((c) => {
            const acct = store.accounts.get(c.accountId);
            return acct?.userId === userId;
          })
          .map(c => c.id),
      );
      const has = [...store.syncMappings.values()].some(
        m => m.deletedAt === null && (userCalendarIds.has(m.sourceCalendarId) || userCalendarIds.has(m.destinationCalendarId)),
      );
      return Promise.resolve(has);
    },

    updateSyncMappingReverseSyncToken(id, reverseSyncToken) {
      const mapping = store.syncMappings.get(id);
      if (!mapping) return Promise.reject(new Error(`SyncMapping not found: ${id}`));
      store.syncMappings.set(id, { ...mapping, reverseSyncToken });
      return Promise.resolve();
    },

    getEventLinkCountForMapping(syncMappingId) {
      return Promise.resolve(
        [...store.eventLinks.values()].filter(el => el.syncMappingId === syncMappingId).length,
      );
    },

    pauseSyncMapping(id, reason = 'user') {
      const mapping = store.syncMappings.get(id);
      if (!mapping || mapping.deletedAt !== null || mapping.pausedAt !== null) return Promise.resolve(undefined);
      const updated: SyncMapping = { ...mapping, pausedAt: now(), pausedReason: reason };
      store.syncMappings.set(id, updated);
      return Promise.resolve(updated);
    },

    unpauseSyncMapping(id) {
      const mapping = store.syncMappings.get(id);
      if (!mapping || mapping.deletedAt !== null) return Promise.resolve(undefined);
      // Conditional: only update when actually paused (mirrors real SQL `pausedAt IS NOT NULL`).
      // Returns the existing row for the already-active idempotent case.
      if (mapping.pausedAt === null) return Promise.resolve(mapping);
      // Mirror real DB CASE: safety_threshold pauses set safetyOverride; others clear it.
      const safetyOverride = mapping.pausedReason === 'safety_threshold' ? true : null;
      const updated: SyncMapping = { ...mapping, pausedAt: null, pausedReason: null, safetyOverride };
      store.syncMappings.set(id, updated);
      return Promise.resolve(updated);
    },

    consumeSafetyOverride(id) {
      const mapping = store.syncMappings.get(id);
      if (!mapping || mapping.deletedAt !== null || mapping.safetyOverride !== true) {
        return Promise.resolve(false);
      }
      store.syncMappings.set(id, { ...mapping, safetyOverride: null });
      return Promise.resolve(true);
    },

    clearPauseStateForReset(id) {
      const mapping = store.syncMappings.get(id);
      if (mapping) {
        store.syncMappings.set(id, { ...mapping, pausedAt: null, pausedReason: null, safetyOverride: null });
      }
      return Promise.resolve();
    },

    repointSyncMapping(id, newSourceCalendarId, newDestinationCalendarId, newBidirectional) {
      const mapping = store.syncMappings.get(id);
      if (mapping && mapping.deletedAt === null) {
        store.syncMappings.set(id, {
          ...mapping,
          sourceCalendarId: newSourceCalendarId,
          destinationCalendarId: newDestinationCalendarId,
          bidirectional: newBidirectional,
          pausedAt: null,
          pausedReason: null,
          safetyOverride: null,
        });
      }
      return Promise.resolve();
    },

    countEventLinksByMappingAndDirection(syncMappingId, direction) {
      const count = [...store.eventLinks.values()].filter(
        el => el.syncMappingId === syncMappingId && el.direction === direction,
      ).length;
      return Promise.resolve(count);
    },

    softDeleteSyncMapping(id) {
      const mapping = store.syncMappings.get(id);
      if (!mapping) return Promise.reject(new Error(`SyncMapping not found: ${id}`));
      store.syncMappings.set(id, { ...mapping, deletedAt: now() });
      return Promise.resolve();
    },

    softDeleteAccount(id) {
      const account = store.accounts.get(id);
      if (!account) return Promise.reject(new Error(`Account not found: ${id}`));
      store.accounts.set(id, { ...account, deletedAt: now() });
      return Promise.resolve();
    },

    hardDeleteSyncMapping(id) {
      for (const [linkId, link] of store.eventLinks) {
        if (link.syncMappingId === id) {
          store.eventLinks.delete(linkId);
        }
      }
      store.syncMappings.delete(id);
      return Promise.resolve();
    },

    hardDeleteAccount(id) {
      // Collect calendar IDs for this account
      const calendarIds = new Set(
        [...store.calendars.values()]
          .filter(c => c.accountId === id)
          .map(c => c.id),
      );
      // Collect mapping IDs involving those calendars
      const mappingIds = new Set(
        [...store.syncMappings.values()]
          .filter(m => calendarIds.has(m.sourceCalendarId) || calendarIds.has(m.destinationCalendarId))
          .map(m => m.id),
      );
      // Delete event links
      for (const [linkId, link] of store.eventLinks) {
        if (mappingIds.has(link.syncMappingId)) {
          store.eventLinks.delete(linkId);
        }
      }
      // Delete sync mappings
      for (const mappingId of mappingIds) {
        store.syncMappings.delete(mappingId);
      }
      // Delete calendars
      for (const calId of calendarIds) {
        store.calendars.delete(calId);
      }
      // Delete account
      store.accounts.delete(id);
      return Promise.resolve();
    },

    createEventLink(data) {
      const direction = data.direction ?? 'forward';
      // Enforce unique constraint: (sync_mapping_id, source_event_id, direction)
      const duplicate = [...store.eventLinks.values()].find(
        el =>
          el.syncMappingId === data.syncMappingId
          && el.sourceEventId === data.sourceEventId
          && el.direction === direction,
      );
      if (duplicate) {
        return Promise.reject(
          new Error(
            `unique constraint violation: event_links_mapping_source_idx (syncMappingId=${data.syncMappingId}, sourceEventId=${data.sourceEventId}, direction=${direction})`,
          ),
        );
      }
      const link: EventLink = {
        id: randomUUID(),
        syncMappingId: data.syncMappingId,
        sourceEventId: data.sourceEventId,
        destinationEventId: data.destinationEventId,
        sourceStart: data.sourceStart,
        sourceEnd: data.sourceEnd,
        sourceStatus: data.sourceStatus,
        recurringEventId: data.recurringEventId ?? null,
        direction,
        createdAt: now(),
        updatedAt: now(),
      };
      store.eventLinks.set(link.id, link);
      return Promise.resolve(link);
    },

    getEventLinkBySourceIdAndDirection(syncMappingId, sourceEventId, direction) {
      return Promise.resolve(
        [...store.eventLinks.values()].find(
          el => el.syncMappingId === syncMappingId && el.sourceEventId === sourceEventId && el.direction === direction,
        ),
      );
    },

    getEventLinksByRecurringEventId(syncMappingId, recurringEventId) {
      return Promise.resolve(
        [...store.eventLinks.values()].filter(
          el => el.syncMappingId === syncMappingId && el.recurringEventId === recurringEventId,
        ),
      );
    },

    getEventLinksByRecurringEventIdAndDirection(syncMappingId, recurringEventId, direction) {
      return Promise.resolve(
        [...store.eventLinks.values()].filter(
          el => el.syncMappingId === syncMappingId && el.recurringEventId === recurringEventId && el.direction === direction,
        ),
      );
    },

    getEventLinksBySourceIds(syncMappingId, direction, sourceIds) {
      if (sourceIds.length === 0) return Promise.resolve([]);
      return Promise.resolve(
        [...store.eventLinks.values()].filter(
          el =>
            el.syncMappingId === syncMappingId
            && el.direction === direction
            && sourceIds.includes(el.sourceEventId),
        ),
      );
    },

    getEventLinksByDestinationIds(userId, destinationIds) {
      if (destinationIds.length === 0) return Promise.resolve([]);
      return Promise.resolve(
        [...store.eventLinks.values()].filter((el) => {
          if (!destinationIds.includes(el.destinationEventId)) return false;
          // Resolve ownership chain: syncMappingId → sourceCalendarId → accountId → userId
          const mapping = store.syncMappings.get(el.syncMappingId);
          if (!mapping) return false;
          const calendar = store.calendars.get(mapping.sourceCalendarId);
          if (!calendar) return false;
          const account = store.accounts.get(calendar.accountId);
          if (!account) return false;
          return account.userId === userId;
        }),
      );
    },

    getEventLinksInWindow(syncMappingId, direction, timeMinIso, timeMaxIso) {
      return Promise.resolve(
        [...store.eventLinks.values()].filter(
          el =>
            el.syncMappingId === syncMappingId
            && el.direction === direction
            && el.sourceStart >= timeMinIso
            && el.sourceStart <= timeMaxIso,
        ),
      );
    },

    updateEventLink(id, data: EventLinkUpdate) {
      const link = store.eventLinks.get(id);
      if (!link) return Promise.reject(new Error(`Event link not found: ${id}`));
      store.eventLinks.set(id, { ...link, ...data, updatedAt: now() });
      return Promise.resolve();
    },

    deleteEventLink(id) {
      if (!store.eventLinks.has(id)) return Promise.reject(new Error(`Event link not found: ${id}`));
      store.eventLinks.delete(id);
      return Promise.resolve();
    },

    getEventLinksByMappingId(syncMappingId) {
      return Promise.resolve(
        [...store.eventLinks.values()].filter(el => el.syncMappingId === syncMappingId),
      );
    },

    deleteEventLinksForMapping(syncMappingId) {
      for (const [id, link] of store.eventLinks) {
        if (link.syncMappingId === syncMappingId) {
          store.eventLinks.delete(id);
        }
      }
      return Promise.resolve();
    },

    getEventLinkByDestinationId(destinationEventId) {
      return Promise.resolve(
        [...store.eventLinks.values()].find(el => el.destinationEventId === destinationEventId),
      );
    },

    getDestinationEventIdsByCalendarId(calendarId: string) {
      const mappingIds = new Set(
        [...store.syncMappings.values()]
          .filter(m => m.destinationCalendarId === calendarId && m.deletedAt === null)
          .map(m => m.id),
      );
      const ids = [...store.eventLinks.values()]
        .filter(el => mappingIds.has(el.syncMappingId))
        .map(el => el.destinationEventId);
      return Promise.resolve(ids);
    },

    getAllAccounts() {
      return Promise.resolve([...store.accounts.values()].filter(a => a.deletedAt === null));
    },

    getAccountsByUserId(userId: string) {
      return Promise.resolve(
        [...store.accounts.values()].filter(a => a.userId === userId && a.deletedAt === null),
      );
    },

    getAllCalendars() {
      return Promise.resolve([...store.calendars.values()]);
    },

    getLastSyncedAt() {
      const dates = [...store.calendars.values()]
        .map(c => c.lastSyncedAt)
        .filter((d): d is string => d !== null);
      if (dates.length === 0) return Promise.resolve(null);
      return Promise.resolve(dates.reduce((a, b) => (a > b ? a : b)));
    },

    getEventLinkCount() {
      return Promise.resolve(store.eventLinks.size);
    },

    getMappingsWithCalendars(): Promise<SyncMappingWithCalendars[]> {
      return Promise.resolve(
        [...store.syncMappings.values()]
          .filter(m => m.deletedAt === null && m.pausedAt === null)
          .map((m) => {
            const sourceCalendar = store.calendars.get(m.sourceCalendarId);
            const destinationCalendar = store.calendars.get(m.destinationCalendarId);
            if (!sourceCalendar || !destinationCalendar) {
              throw new Error(`Calendar not found for mapping ${m.id}`);
            }
            return { ...m, pausedReason: m.pausedReason ?? null, sourceCalendar, destinationCalendar };
          }),
      );
    },

    getMappingsByUserId(userId: string): Promise<SyncMappingWithCalendars[]> {
      return Promise.resolve(
        [...store.syncMappings.values()].flatMap((m) => {
          if (m.deletedAt !== null || m.pausedAt !== null) return [];
          const sourceCalendar = store.calendars.get(m.sourceCalendarId);
          const destinationCalendar = store.calendars.get(m.destinationCalendarId);
          if (!sourceCalendar || !destinationCalendar) return [];
          const srcAccount = store.accounts.get(sourceCalendar.accountId);
          if (!srcAccount || srcAccount.userId !== userId) return [];
          return [{ ...m, pausedReason: m.pausedReason ?? null, sourceCalendar, destinationCalendar }];
        }),
      );
    },

    insertWebhookSubscription(data) {
      const sub: WebhookSubscription = {
        id: randomUUID(),
        calendarId: data.calendarId,
        provider: data.provider,
        externalSubscriptionId: data.externalSubscriptionId,
        resourceId: data.resourceId,
        channelToken: data.channelToken ?? null,
        expiresAt: data.expiresAt,
        createdAt: new Date(),
      };
      store.webhookSubscriptions.set(sub.id, sub);
      return Promise.resolve(sub);
    },

    updateWebhookSubscription(id, data) {
      const sub = store.webhookSubscriptions.get(id);
      if (!sub) return Promise.reject(new Error(`WebhookSubscription not found: ${id}`));
      const updated: WebhookSubscription = { ...sub, ...data };
      store.webhookSubscriptions.set(id, updated);
      return Promise.resolve(updated);
    },

    deleteWebhookSubscription(id) {
      store.webhookSubscriptions.delete(id);
      return Promise.resolve();
    },

    getExpiringWebhookSubscriptions(before) {
      return Promise.resolve(
        [...store.webhookSubscriptions.values()].filter(s => s.expiresAt < before),
      );
    },

    getWebhookSubscriptionByCalendarId(calendarId, provider) {
      return Promise.resolve(
        [...store.webhookSubscriptions.values()].find(
          s => s.calendarId === calendarId && s.provider === provider,
        ),
      );
    },

    getWebhookSubscriptionByExternalId(externalSubscriptionId) {
      return Promise.resolve(
        [...store.webhookSubscriptions.values()].find(
          s => s.externalSubscriptionId === externalSubscriptionId,
        ),
      );
    },

    getWebhookSubscriptionsByCalendarIds(calendarIds) {
      return Promise.resolve(
        [...store.webhookSubscriptions.values()].filter(s => calendarIds.includes(s.calendarId)),
      );
    },

    getWebhookSubscriptionsByExternalIds(externalSubscriptionIds) {
      return Promise.resolve(
        [...store.webhookSubscriptions.values()].filter(
          s => externalSubscriptionIds.includes(s.externalSubscriptionId),
        ),
      );
    },

    getCalendarsByIds(ids) {
      return Promise.resolve(
        ids.map(id => store.calendars.get(id)).filter((c): c is Calendar => c !== undefined),
      );
    },

    getAccountsByIds(ids) {
      return Promise.resolve(
        ids
          .map(id => store.accounts.get(id))
          .filter((a): a is Account => a !== undefined && a.deletedAt === null),
      );
    },

    getSourceCalendarIdsWithMappings() {
      const ids = [
        ...new Set(
          [...store.syncMappings.values()]
            .filter(m => m.deletedAt === null)
            .map(m => m.sourceCalendarId),
        ),
      ];
      return Promise.resolve(ids);
    },

    getCalendarAccountInfoByIds(calendarIds: string[]) {
      const result = calendarIds.flatMap((calId) => {
        const cal = store.calendars.get(calId);
        if (!cal) {
          return [];
        }
        const account = store.accounts.get(cal.accountId);
        if (!account) {
          return [];
        }
        return [{ calendarId: cal.id, accountId: cal.accountId, provider: account.provider }];
      });
      return Promise.resolve(result);
    },

    getCalendarIdsWithWebhookSubscriptions() {
      const ids = [...store.webhookSubscriptions.values()]
        .map(s => s.calendarId);
      return Promise.resolve(ids);
    },

    getCalendarsByAccountId(accountId) {
      return Promise.resolve(
        [...store.calendars.values()].filter(c => c.accountId === accountId),
      );
    },

    isCalendarReferencedByActiveMapping(calendarId) {
      const referenced = [...store.syncMappings.values()].some(
        m => m.deletedAt === null && (m.sourceCalendarId === calendarId || m.destinationCalendarId === calendarId),
      );
      return Promise.resolve(referenced);
    },

    deleteCalendarById(id) {
      store.calendars.delete(id);
      return Promise.resolve();
    },

    getSourceCalendarIdsForAccount(accountId) {
      const calendarIds = new Set(
        [...store.calendars.values()]
          .filter(c => c.accountId === accountId)
          .map(c => c.id),
      );
      const ids = [...store.syncMappings.values()]
        .filter(m => m.deletedAt === null && calendarIds.has(m.sourceCalendarId))
        .map(m => m.sourceCalendarId);
      return Promise.resolve(ids);
    },

    insertSyncHistory(data) {
      const entry: SyncHistory = {
        id: randomUUID(),
        syncMappingId: data.syncMappingId,
        direction: data.direction,
        trigger: data.trigger,
        eventsProcessed: data.eventsProcessed,
        eventsCreated: data.eventsCreated,
        eventsUpdated: data.eventsUpdated,
        eventsDeleted: data.eventsDeleted,
        outcome: data.outcome,
        errorSummary: data.errorSummary,
        startedAt: data.startedAt,
        completedAt: data.completedAt,
      };
      store.syncHistory.set(entry.id, entry);
      return Promise.resolve(entry);
    },

    getRecentSyncHistoryByMapping(syncMappingId, limit) {
      const rows = [...store.syncHistory.values()]
        .filter(h => h.syncMappingId === syncMappingId)
        .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
        .slice(0, limit);
      return Promise.resolve(rows);
    },

    getRecentSyncHistoryByMappingAndDirection(syncMappingId, direction, limit) {
      const rows = [...store.syncHistory.values()]
        .filter(h => h.syncMappingId === syncMappingId && h.direction === direction)
        .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
        .slice(0, limit);
      return Promise.resolve(rows);
    },

    pruneSyncHistory(syncMappingId, keepCount) {
      const rows = [...store.syncHistory.values()]
        .filter(h => h.syncMappingId === syncMappingId)
        .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
      const toDelete = rows.slice(keepCount);
      for (const row of toDelete) {
        store.syncHistory.delete(row.id);
      }
      return Promise.resolve();
    },

    pruneSyncHistoryOlderThan(syncMappingId, before) {
      for (const [id, row] of store.syncHistory) {
        if (row.syncMappingId === syncMappingId && row.startedAt < before) {
          store.syncHistory.delete(id);
        }
      }
      return Promise.resolve();
    },

    insertNotification(data) {
      const notif: Notification = {
        id: randomUUID(),
        userId: data.userId,
        severity: data.severity,
        title: data.title,
        description: data.description.slice(0, 500),
        actionLabel: data.actionLabel ?? null,
        actionUrl: data.actionUrl ?? null,
        params: data.params ?? null,
        readAt: null,
        createdAt: new Date(),
      };
      store.notifications.set(notif.id, notif);
      return Promise.resolve(notif);
    },

    getUnreadNotificationForUser(userId, actionUrl) {
      const found = [...store.notifications.values()].find(
        n => n.userId === userId && n.actionUrl === actionUrl && n.readAt === null,
      );
      return Promise.resolve(found);
    },

    getRecentNotificationForUser(userId, actionUrl, since) {
      const matches = [...store.notifications.values()]
        .filter(n => n.userId === userId && n.actionUrl === actionUrl && n.createdAt >= since)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return Promise.resolve(matches[0]);
    },

    pruneNotifications(before) {
      for (const [id, notif] of store.notifications) {
        if (notif.createdAt < before) {
          store.notifications.delete(id);
        }
      }
      return Promise.resolve();
    },

    getUserIdsByStatus(status) {
      return Promise.resolve([...store.userStatuses].filter(([, s]) => s === status).map(([id]) => id));
    },

    getAllAccountIdsByUserId(userId) {
      return Promise.resolve([...store.accounts.values()].filter(a => a.userId === userId).map(a => a.id));
    },

    getUserStatus(userId) {
      return Promise.resolve(store.userStatuses.get(userId));
    },

    finalizeUserDeletion(userId) {
      if (store.userStatuses.get(userId) !== 'deleting') {
        return Promise.resolve(false);
      }
      if ([...store.accounts.values()].some(a => a.userId === userId)) {
        return Promise.resolve(false);
      }
      for (const [id, session] of store.sessions) {
        if (session.userId === userId) {
          store.sessions.delete(id);
        }
      }
      for (const [id, notif] of store.notifications) {
        if (notif.userId === userId) {
          store.notifications.delete(id);
        }
      }
      store.userStatuses.delete(userId);
      return Promise.resolve(true);
    },

    pruneExpiredSessions(now = new Date()) {
      for (const [id, session] of store.sessions) {
        if (session.expiresAt < now.toISOString()) {
          store.sessions.delete(id);
        }
      }
      return Promise.resolve();
    },

    pruneAuditEvents(before) {
      for (const [id, evt] of store.auditEvents) {
        if (evt.occurredAt < before) {
          store.auditEvents.delete(id);
        }
      }
      return Promise.resolve();
    },

    getUserIdsWithActiveMappings() {
      const userIds = new Set<string>();
      for (const mapping of store.syncMappings.values()) {
        if (mapping.deletedAt !== null) continue;
        const srcCal = store.calendars.get(mapping.sourceCalendarId);
        const dstCal = store.calendars.get(mapping.destinationCalendarId);
        for (const cal of [srcCal, dstCal]) {
          if (!cal) continue;
          const account = store.accounts.get(cal.accountId);
          if (account && account.deletedAt === null) {
            userIds.add(account.userId);
          }
        }
      }
      return Promise.resolve([...userIds]);
    },

    getUsersWithActiveMappingsAndLastRefresh() {
      const userMap = new Map<string, string | null>();
      for (const mapping of store.syncMappings.values()) {
        if (mapping.deletedAt !== null) continue;
        const srcCal = store.calendars.get(mapping.sourceCalendarId);
        const dstCal = store.calendars.get(mapping.destinationCalendarId);
        for (const cal of [srcCal, dstCal]) {
          if (!cal) continue;
          const account = store.accounts.get(cal.accountId);
          if (account && account.deletedAt === null) {
            if (!userMap.has(account.userId)) {
              userMap.set(account.userId, store.userLastWindowRefreshAt.get(account.userId) ?? null);
            }
          }
        }
      }
      return Promise.resolve([...userMap.entries()].map(([userId, lastWindowRefreshAt]) => ({ userId, lastWindowRefreshAt })));
    },

    updateUserLastWindowRefresh(userId, isoTimestamp) {
      store.userLastWindowRefreshAt.set(userId, isoTimestamp);
      return Promise.resolve();
    },

    upsertHeartbeat(data) {
      store.workerHeartbeats.set(data.service, {
        service: data.service,
        lastHeartbeatAt: data.lastHeartbeatAt,
        pid: data.pid,
        commitSha: data.commitSha,
        updatedAt: data.lastHeartbeatAt,
      });
      return Promise.resolve();
    },

    getHeartbeat(service) {
      return Promise.resolve(store.workerHeartbeats.get(service));
    },

    getAllUserIds() {
      const ids = new Set<string>();
      for (const account of store.accounts.values()) {
        ids.add(account.userId);
      }
      return Promise.resolve([...ids]);
    },

    getUserIdForCalendar(calendarId: string) {
      const cal = store.calendars.get(calendarId);
      if (!cal) return Promise.resolve(undefined);
      const account = store.accounts.get(cal.accountId);
      return Promise.resolve(account?.userId);
    },

    getUserContact(_userId: string) {
      return Promise.resolve(undefined);
    },

    countWebhookSubscriptionsOlderThan(provider: string, cutoff: Date) {
      const count = [...store.webhookSubscriptions.values()].filter(
        s => s.provider === provider && s.expiresAt >= new Date() && s.createdAt <= cutoff,
      ).length;
      return Promise.resolve(count);
    },

    countPollDetectedChangesForSubscribedSource(provider: string, cutoff: Date) {
      const subscribedCalendarIds = new Set(
        [...store.webhookSubscriptions.values()]
          .filter(s => s.provider === provider)
          .map(s => s.calendarId),
      );
      const providerAccountIds = new Set(
        [...store.accounts.values()]
          .filter(a => a.provider === provider)
          .map(a => a.id),
      );
      const providerCalendarIds = new Set(
        [...store.calendars.values()]
          .filter(c => providerAccountIds.has(c.accountId))
          .map(c => c.id),
      );
      const mappingSourceCalendarIds = new Map(
        [...store.syncMappings.values()]
          .filter(m => m.deletedAt === null)
          .map(m => [m.id, m.sourceCalendarId]),
      );
      const count = [...store.syncHistory.values()].filter((h) => {
        if (h.trigger !== 'poll') return false;
        if (h.direction !== 'forward') return false;
        if (h.outcome !== 'success') return false;
        if (h.startedAt < cutoff) return false;
        if (h.eventsCreated + h.eventsUpdated + h.eventsDeleted <= 0) return false;
        const srcCalId = mappingSourceCalendarIds.get(h.syncMappingId);
        if (!srcCalId) return false;
        if (!providerCalendarIds.has(srcCalId)) return false;
        if (!subscribedCalendarIds.has(srcCalId)) return false;
        return true;
      }).length;
      return Promise.resolve(count);
    },

    getActiveMappingsBrokenByCalendarDowngrade(calendarId: string) {
      const result = [...store.syncMappings.values()].filter(
        m =>
          m.deletedAt === null
          && m.pausedAt === null
          && (
            m.destinationCalendarId === calendarId
            || (m.sourceCalendarId === calendarId && m.bidirectional === true)
          ),
      );
      return Promise.resolve(result);
    },
  };
}

// ---------------------------------------------------------------------------
// createTestSetup: replaces createTestDb() + createRepository(db).
// Returns a repo (in-memory mock) and a reset function.
// ---------------------------------------------------------------------------

export function createTestSetup() {
  const store = createStore();
  const repo = createMockRepository(store);
  return { repo, store };
}

// ---------------------------------------------------------------------------
// createTestMapping: same API as before, but uses mock repo instead of real db
// ---------------------------------------------------------------------------

export async function createTestMapping(
  repo: ReturnType<typeof createRepository>,
  opts?: { sourceSyncToken?: string | null },
): Promise<SyncMappingWithCalendars> {
  const account = await repo.upsertAccount({
    provider: 'google',
    email: 'test@example.com',
    accessToken: 'enc-access',
    refreshToken: 'enc-refresh',
    tokenExpiry: 1700000000,
    userId: 'pending-migration',
    providerAccountId: 'test-oid',
    providerTenantId: '',
  });

  const srcCal = await repo.upsertCalendar({
    accountId: account.id,
    externalId: 'src-cal-external',
    name: 'Source Calendar',
  });

  const dstCal = await repo.upsertCalendar({
    accountId: account.id,
    externalId: 'dst-cal-external',
    name: 'Destination Calendar',
  });

  // Set sync token if provided
  const syncToken = opts?.sourceSyncToken ?? 'initial-sync-token';
  if (syncToken !== null) {
    await repo.updateCalendarSyncToken(srcCal.id, syncToken);
  }

  const mapping = await repo.upsertSyncMapping(srcCal.id, dstCal.id);

  // Re-fetch calendars to get updated syncToken
  const sourceCalendar = (await repo.getCalendarById(srcCal.id))!;
  const destinationCalendar = (await repo.getCalendarById(dstCal.id))!;

  return {
    ...mapping,
    sourceCalendar,
    destinationCalendar,
  };
}

export function makeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'event-1',
    summary: 'Test Event',
    start: { dateTime: '2099-12-01T10:00:00Z' },
    end: { dateTime: '2099-12-01T11:00:00Z' },
    status: 'confirmed',
    transparency: 'opaque',
    isCalcloakManaged: false,
    isRecurringParent: false,
    ...overrides,
  };
}

export function makeDefaultConfig(overrides?: Partial<SyncConfig>): SyncConfig {
  return {
    window_days: 90,
    max_events_per_cycle: 50,
    max_buffered_events: 10000,
    sync_free_events: false,
    ...overrides,
  };
}
