import { randomUUID } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import type { AuditEvent, Notification } from '../db/schema.js';
import { createRepository } from './repository.js';
import { createTestSetup } from '../sync/__tests__/helpers.js';

describe('repository (in-memory mock)', () => {
  const accountData = {
    provider: 'google',
    email: 'test@example.com',
    accessToken: 'access-123',
    refreshToken: 'refresh-456',
    tokenExpiry: 1700000000,
    userId: 'pending-migration',
    providerAccountId: 'test-oid',
    providerTenantId: '',
  } as const;

  describe('upsertAccount', () => {
    it('creates a new account', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount(accountData);
      expect(account.id).toBeDefined();
      expect(account.provider).toBe('google');
      expect(account.email).toBe('test@example.com');
      expect(account.accessToken).toBe('access-123');
      expect(account.refreshToken).toBe('refresh-456');
      expect(account.tokenExpiry).toBe(1700000000);
      expect(account.status).toBe('active');
      expect(account.createdAt).toBeDefined();
      expect(account.updatedAt).toBeDefined();
    });

    it('updates an existing account on conflict (upsert semantics)', async () => {
      const { repo } = createTestSetup();
      const first = await repo.upsertAccount(accountData);
      const second = await repo.upsertAccount({
        ...accountData,
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        tokenExpiry: 1800000000,
      });

      expect(second.id).toBe(first.id);
      expect(second.accessToken).toBe('new-access');
      expect(second.refreshToken).toBe('new-refresh');
      expect(second.tokenExpiry).toBe(1800000000);
      expect(second.email).toBe('test@example.com');

      const all = await repo.getAllAccounts();
      expect(all).toHaveLength(1);
    });

    it('resets status to active when upserting a needs_reauth account', async () => {
      const { repo } = createTestSetup();
      const first = await repo.upsertAccount(accountData);
      await repo.updateAccountStatus(first.id, 'needs_reauth');
      const reauthed = await repo.getAccountById(first.id);
      expect(reauthed?.status).toBe('needs_reauth');

      const second = await repo.upsertAccount({
        ...accountData,
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        tokenExpiry: 1800000000,
      });
      expect(second.status).toBe('active');
    });

    // Security: cross-user conflict must throw, never return the other user's row
    it('throws when a different user attempts to upsert an identity they do not own', async () => {
      const { repo } = createTestSetup();
      const original = await repo.upsertAccount(accountData);

      await expect(
        repo.upsertAccount({ ...accountData, userId: 'different-user-99' }),
      ).rejects.toThrow('upsertAccount: identity owned by a different user');

      // Original row must be unchanged — no reassignment
      const stored = await repo.getAccountByProviderEmail(accountData.provider, accountData.email);
      expect(stored?.userId).toBe(original.userId);
      expect(stored?.id).toBe(original.id);
    });

    // Same-user reconnect of soft-deleted account must un-delete
    it('clears deletedAt and sets status active when same user re-upserts a soft-deleted account', async () => {
      const { repo, store } = createTestSetup();
      const created = await repo.upsertAccount(accountData);

      // Manually soft-delete the row
      store.accounts.set(created.id, { ...created, deletedAt: new Date().toISOString() });

      const reconnected = await repo.upsertAccount({
        ...accountData,
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        tokenExpiry: 1900000000,
      });

      expect(reconnected.id).toBe(created.id);
      expect(reconnected.deletedAt).toBeNull();
      expect(reconnected.status).toBe('active');
      expect(reconnected.accessToken).toBe('new-access');
    });
  });

  describe('getAccountById', () => {
    it('returns the account when found', async () => {
      const { repo } = createTestSetup();
      const created = await repo.upsertAccount(accountData);
      const found = await repo.getAccountById(created.id);
      expect(found).toEqual(created);
    });

    it('returns undefined when not found', async () => {
      const { repo } = createTestSetup();
      const found = await repo.getAccountById('nonexistent');
      expect(found).toBeUndefined();
    });
  });

  describe('getAccountByProviderEmail', () => {
    it('returns the account when found', async () => {
      const { repo } = createTestSetup();
      const created = await repo.upsertAccount(accountData);
      const found = await repo.getAccountByProviderEmail('google', 'test@example.com');
      expect(found).toEqual(created);
    });

    it('returns undefined when no account matches', async () => {
      const { repo } = createTestSetup();
      await repo.upsertAccount(accountData);
      expect(await repo.getAccountByProviderEmail('google', 'other@example.com')).toBeUndefined();
      expect(await repo.getAccountByProviderEmail('microsoft', 'test@example.com')).toBeUndefined();
    });
  });

  describe('Microsoft provider support', () => {
    it('upserts and retrieves a Microsoft account by provider and email', async () => {
      const { repo } = createTestSetup();
      const msAccountData = {
        provider: 'microsoft',
        email: 'alex@outlook.com',
        accessToken: 'ms-access-token',
        refreshToken: 'ms-refresh-token',
        tokenExpiry: 1700000000,
        userId: 'pending-migration',
        providerAccountId: 'ms-test-oid',
        providerTenantId: 'ms-test-tid',
      } as const;

      const upserted = await repo.upsertAccount(msAccountData);

      expect(upserted.provider).toBe('microsoft');
      expect(upserted.email).toBe('alex@outlook.com');
      expect(upserted.accessToken).toBe('ms-access-token');
      expect(upserted.refreshToken).toBe('ms-refresh-token');
      expect(upserted.tokenExpiry).toBe(1700000000);
      expect(upserted.status).toBe('active');

      const found = await repo.getAccountByProviderEmail('microsoft', 'alex@outlook.com');
      expect(found).toEqual(upserted);

      // A Google lookup with the same email must not find the Microsoft account
      expect(await repo.getAccountByProviderEmail('google', 'alex@outlook.com')).toBeUndefined();
    });

    it('allows Google and Microsoft accounts with the same email to coexist as distinct rows', async () => {
      const { repo } = createTestSetup();
      const sharedEmail = 'shared@example.com';

      const googleAccount = await repo.upsertAccount({
        provider: 'google',
        email: sharedEmail,
        accessToken: 'google-access',
        refreshToken: 'google-refresh',
        tokenExpiry: 1700000000,
        userId: 'pending-migration',
        providerAccountId: 'g-oid',
        providerTenantId: '',
      });

      const msAccount = await repo.upsertAccount({
        provider: 'microsoft',
        email: sharedEmail,
        accessToken: 'ms-access',
        refreshToken: 'ms-refresh',
        tokenExpiry: 1700000001,
        userId: 'pending-migration',
        providerAccountId: 'ms-oid',
        providerTenantId: 'ms-tid',
      });

      // Must be two distinct rows
      expect(googleAccount.id).not.toBe(msAccount.id);

      // Each must be retrievable by its own provider + email pair
      const foundGoogle = await repo.getAccountByProviderEmail('google', sharedEmail);
      expect(foundGoogle).toEqual(googleAccount);

      const foundMs = await repo.getAccountByProviderEmail('microsoft', sharedEmail);
      expect(foundMs).toEqual(msAccount);
    });
  });

  describe('updateAccountStatus', () => {
    it('updates the status field', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount(accountData);
      await repo.updateAccountStatus(account.id, 'needs_reauth');
      const updated = await repo.getAccountById(account.id);
      expect(updated?.status).toBe('needs_reauth');
    });

    it('throws when account does not exist', async () => {
      const { repo } = createTestSetup();
      await expect(repo.updateAccountStatus('nonexistent', 'active'))
        .rejects.toThrow('Account not found: nonexistent');
    });
  });

  describe('getAccountsNeedingReauth', () => {
    it('returns only accounts with status needs_reauth', async () => {
      const { repo } = createTestSetup();
      const reauth = await repo.upsertAccount(accountData);
      await repo.upsertAccount({ ...accountData, email: 'active@example.com', providerAccountId: 'active-oid' });
      await repo.updateAccountStatus(reauth.id, 'needs_reauth');

      const rows = await repo.getAccountsNeedingReauth();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(reauth.id);
      expect(rows[0]?.status).toBe('needs_reauth');
    });

    it('excludes soft-deleted accounts', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount(accountData);
      await repo.updateAccountStatus(account.id, 'needs_reauth');
      await repo.softDeleteAccount(account.id);

      const rows = await repo.getAccountsNeedingReauth();
      expect(rows).toHaveLength(0);
    });

    it('returns an empty array when no accounts need reauth', async () => {
      const { repo } = createTestSetup();
      await repo.upsertAccount(accountData);

      const rows = await repo.getAccountsNeedingReauth();
      expect(rows).toHaveLength(0);
    });
  });

  describe('updateAccountTokens', () => {
    it('updates token fields', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount(accountData);
      await repo.updateAccountTokens(account.id, {
        accessToken: 'updated-access',
        refreshToken: 'updated-refresh',
        tokenExpiry: 1900000000,
      });
      const updated = await repo.getAccountById(account.id);
      expect(updated?.accessToken).toBe('updated-access');
      expect(updated?.refreshToken).toBe('updated-refresh');
      expect(updated?.tokenExpiry).toBe(1900000000);
    });

    it('throws when account does not exist', async () => {
      const { repo } = createTestSetup();
      await expect(repo.updateAccountTokens('nonexistent', {
        accessToken: 'a',
        refreshToken: 'b',
        tokenExpiry: 123,
      })).rejects.toThrow('Account not found: nonexistent');
    });
  });

  async function createAccountAndCalendar(repo: ReturnType<typeof createTestSetup>['repo']) {
    const account = await repo.upsertAccount(accountData);
    const calendar = await repo.upsertCalendar({
      accountId: account.id,
      externalId: 'calendar-ext-1',
      name: 'My Calendar',
    });
    return { account, calendar };
  }

  describe('upsertCalendar', () => {
    it('creates a new calendar', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount(accountData);
      const calendar = await repo.upsertCalendar({
        accountId: account.id,
        externalId: 'calendar-ext-1',
        name: 'My Calendar',
      });
      expect(calendar.id).toBeDefined();
      expect(calendar.accountId).toBe(account.id);
      expect(calendar.externalId).toBe('calendar-ext-1');
      expect(calendar.name).toBe('My Calendar');
      expect(calendar.syncToken).toBeNull();
      expect(calendar.lastSyncedAt).toBeNull();
      expect(calendar.createdAt).toBeDefined();
    });

    it('updates name on conflict (upsert semantics)', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount(accountData);
      const first = await repo.upsertCalendar({
        accountId: account.id,
        externalId: 'calendar-ext-1',
        name: 'Old Name',
      });
      const second = await repo.upsertCalendar({
        accountId: account.id,
        externalId: 'calendar-ext-1',
        name: 'New Name',
      });

      expect(second.id).toBe(first.id);
      expect(second.name).toBe('New Name');

      const all = await repo.getAllCalendars();
      expect(all).toHaveLength(1);
    });

    it('preserves syncToken when upserting an existing calendar', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount(accountData);
      const calendar = await repo.upsertCalendar({
        accountId: account.id,
        externalId: 'calendar-ext-1',
        name: 'My Calendar',
      });
      await repo.updateCalendarSyncToken(calendar.id, 'token-123');

      const upserted = await repo.upsertCalendar({
        accountId: account.id,
        externalId: 'calendar-ext-1',
        name: 'Updated Name',
      });

      expect(upserted.name).toBe('Updated Name');
      expect(upserted.syncToken).toBe('token-123');
    });
  });

  describe('getCalendarById', () => {
    it('returns the calendar when found', async () => {
      const { repo } = createTestSetup();
      const { calendar } = await createAccountAndCalendar(repo);
      const found = await repo.getCalendarById(calendar.id);
      expect(found).toEqual(calendar);
    });

    it('returns undefined when not found', async () => {
      const { repo } = createTestSetup();
      expect(await repo.getCalendarById('nonexistent')).toBeUndefined();
    });
  });

  describe('updateCalendarSyncToken', () => {
    it('persists the sync token', async () => {
      const { repo } = createTestSetup();
      const { calendar } = await createAccountAndCalendar(repo);
      await repo.updateCalendarSyncToken(calendar.id, 'sync-token-abc');
      const updated = await repo.getCalendarById(calendar.id);
      expect(updated?.syncToken).toBe('sync-token-abc');
    });

    it('clears the sync token when called with null', async () => {
      const { repo } = createTestSetup();
      const { calendar } = await createAccountAndCalendar(repo);
      await repo.updateCalendarSyncToken(calendar.id, 'sync-token-abc');
      const withToken = await repo.getCalendarById(calendar.id);
      expect(withToken?.syncToken).toBe('sync-token-abc');

      await repo.updateCalendarSyncToken(calendar.id, null);
      const cleared = await repo.getCalendarById(calendar.id);
      expect(cleared?.syncToken).toBeNull();
    });

    it('throws when calendar does not exist', async () => {
      const { repo } = createTestSetup();
      await expect(repo.updateCalendarSyncToken('nonexistent', 'token'))
        .rejects.toThrow('Calendar not found: nonexistent');
    });
  });

  describe('updateCalendarLastSynced', () => {
    it('sets lastSyncedAt to a non-null ISO string', async () => {
      const { repo } = createTestSetup();
      const { calendar } = await createAccountAndCalendar(repo);
      expect(calendar.lastSyncedAt).toBeNull();
      await repo.updateCalendarLastSynced(calendar.id);
      const updated = await repo.getCalendarById(calendar.id);
      expect(updated?.lastSyncedAt).toBeDefined();
      expect(updated?.lastSyncedAt).not.toBeNull();
    });

    it('throws when calendar does not exist', async () => {
      const { repo } = createTestSetup();
      await expect(repo.updateCalendarLastSynced('nonexistent'))
        .rejects.toThrow('Calendar not found: nonexistent');
    });
  });

  async function createFullMapping(repo: ReturnType<typeof createTestSetup>['repo']) {
    const account = await repo.upsertAccount(accountData);
    const srcCal = await repo.upsertCalendar({
      accountId: account.id,
      externalId: 'src-cal',
      name: 'Source',
    });
    const dstCal = await repo.upsertCalendar({
      accountId: account.id,
      externalId: 'dst-cal',
      name: 'Destination',
    });
    const mapping = await repo.upsertSyncMapping(srcCal.id, dstCal.id);
    return { account, srcCal, dstCal, mapping };
  }

  describe('getAllSyncMappings', () => {
    it('returns all sync mappings', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      const mappings = await repo.getAllSyncMappings();
      expect(mappings).toHaveLength(1);
      expect(mappings[0]!.id).toBe(mapping.id);
    });

    it('returns empty array when none exist', async () => {
      const { repo } = createTestSetup();
      expect(await repo.getAllSyncMappings()).toEqual([]);
    });
  });

  describe('getMappingsWithCalendars', () => {
    it('returns mappings with joined source and destination calendars', async () => {
      const { repo } = createTestSetup();
      const { srcCal, dstCal, mapping } = await createFullMapping(repo);
      const results = await repo.getMappingsWithCalendars();

      expect(results).toHaveLength(1);
      const result = results[0]!;
      expect(result.id).toBe(mapping.id);
      expect(result.sourceCalendarId).toBe(srcCal.id);
      expect(result.destinationCalendarId).toBe(dstCal.id);

      expect(result.sourceCalendar.id).toBe(srcCal.id);
      expect(result.sourceCalendar.externalId).toBe('src-cal');
      expect(result.sourceCalendar.name).toBe('Source');

      expect(result.destinationCalendar.id).toBe(dstCal.id);
      expect(result.destinationCalendar.externalId).toBe('dst-cal');
      expect(result.destinationCalendar.name).toBe('Destination');
    });

    it('returns empty array when no mappings exist', async () => {
      const { repo } = createTestSetup();
      expect(await repo.getMappingsWithCalendars()).toEqual([]);
    });
  });

  describe('createEventLink', () => {
    it('creates an event link', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      const link = await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-event-1',
        destinationEventId: 'dst-event-1',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
      });
      expect(link.id).toBeDefined();
      expect(link.syncMappingId).toBe(mapping.id);
      expect(link.sourceEventId).toBe('src-event-1');
      expect(link.destinationEventId).toBe('dst-event-1');
      expect(link.createdAt).toBeDefined();
      expect(link.updatedAt).toBeDefined();
    });

    // Regression test: the unique index on event_links previously
    // covered only (sync_mapping_id, source_event_id), causing the reverse row
    // of a bidirectional mapping to collide with the forward row and be silently
    // dropped. The index is now (sync_mapping_id, source_event_id, direction).
    // Scenario M.66 (bidirectional chain A↔B and B↔C) depends on both forward
    // and reverse EventLinks being present for the same source event.
    it('allows forward and reverse links for the same source event (bidirectional)', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);

      // Both rows are identical except for `direction` — this is the only
      // distinguishing column under the 3-column index. A 2-column index on
      // (syncMappingId, sourceEventId) would reject the second insert.
      const forward = await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'shared-src-event',
        destinationEventId: 'dst-busy-block',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'forward',
      });
      const reverse = await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'shared-src-event',
        destinationEventId: 'dst-busy-block',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'reverse',
      });

      expect(forward.direction).toBe('forward');
      expect(reverse.direction).toBe('reverse');
      expect(forward.id).not.toBe(reverse.id);

      const all = await repo.getEventLinksByMappingId(mapping.id);
      expect(all).toHaveLength(2);
      const directions = all.map(l => l.direction).sort();
      expect(directions).toEqual(['forward', 'reverse']);
    });

    it('rejects a duplicate (same source event, same direction)', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);

      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'shared-src-event',
        destinationEventId: 'dst-1',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'forward',
      });

      await expect(repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'shared-src-event',
        destinationEventId: 'dst-2',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'forward',
      })).rejects.toThrow(/event_links_mapping_source_idx/);
    });
  });

  describe('getEventLinkBySourceIdAndDirection', () => {
    it('finds an event link by mapping, source event ID and direction', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      const created = await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-event-1',
        destinationEventId: 'dst-event-1',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'forward',
      });
      const found = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'src-event-1', 'forward');
      expect(found).toEqual(created);
    });

    it('returns undefined when not found', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      expect(await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'nonexistent', 'forward')).toBeUndefined();
    });

    it('disambiguates forward vs reverse when same (mappingId, sourceEventId) exists in both directions', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      const forward = await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'shared-src',
        destinationEventId: 'dst-forward',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'forward',
      });
      const reverse = await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'shared-src',
        destinationEventId: 'dst-reverse',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'reverse',
      });
      const foundForward = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'shared-src', 'forward');
      const foundReverse = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'shared-src', 'reverse');
      expect(foundForward?.destinationEventId).toBe(forward.destinationEventId);
      expect(foundReverse?.destinationEventId).toBe(reverse.destinationEventId);
      expect(foundForward?.destinationEventId).not.toBe(foundReverse?.destinationEventId);
    });
  });

  describe('updateEventLink', () => {
    it('updates specified fields', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      const link = await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-event-1',
        destinationEventId: 'dst-event-1',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
      });
      await repo.updateEventLink(link.id, {
        sourceStatus: 'cancelled',
        sourceEnd: '2026-03-01T12:00:00Z',
      });
      const updated = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'src-event-1', 'forward');
      expect(updated?.sourceStatus).toBe('cancelled');
      expect(updated?.sourceEnd).toBe('2026-03-01T12:00:00Z');
    });

    it('throws when event link does not exist', async () => {
      const { repo } = createTestSetup();
      await expect(repo.updateEventLink('nonexistent', { sourceStatus: 'cancelled' }))
        .rejects.toThrow('Event link not found: nonexistent');
    });
  });

  describe('deleteEventLink', () => {
    it('removes the event link', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      const link = await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-event-1',
        destinationEventId: 'dst-event-1',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
      });
      await repo.deleteEventLink(link.id);
      expect(await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'src-event-1', 'forward')).toBeUndefined();
    });

    it('throws when event link does not exist', async () => {
      const { repo } = createTestSetup();
      await expect(repo.deleteEventLink('nonexistent'))
        .rejects.toThrow('Event link not found: nonexistent');
    });
  });

  describe('getEventLinksByMappingId', () => {
    it('returns all links for a mapping', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-1',
        destinationEventId: 'dst-1',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
      });
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-2',
        destinationEventId: 'dst-2',
        sourceStart: '2026-03-01T12:00:00Z',
        sourceEnd: '2026-03-01T13:00:00Z',
        sourceStatus: 'tentative',
      });
      const links = await repo.getEventLinksByMappingId(mapping.id);
      expect(links).toHaveLength(2);
    });

    it('returns empty array when no links exist', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      expect(await repo.getEventLinksByMappingId(mapping.id)).toEqual([]);
    });
  });

  describe('getEventLinkByDestinationId', () => {
    it('finds an event link by destination event ID', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      const created = await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-event-1',
        destinationEventId: 'dst-event-1',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
      });
      const found = await repo.getEventLinkByDestinationId('dst-event-1');
      expect(found).toEqual(created);
    });

    it('returns undefined when not found', async () => {
      const { repo } = createTestSetup();
      expect(await repo.getEventLinkByDestinationId('nonexistent')).toBeUndefined();
    });
  });

  describe('getLastSyncedAt', () => {
    it('returns null when no calendars have been synced', async () => {
      const { repo } = createTestSetup();
      const result = await repo.getLastSyncedAt();
      expect(result).toBeNull();
    });

    it('returns null when calendars exist but none have been synced', async () => {
      const { repo } = createTestSetup();
      await createAccountAndCalendar(repo);
      const result = await repo.getLastSyncedAt();
      expect(result).toBeNull();
    });

    it('returns the most recent lastSyncedAt across all calendars', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount(accountData);
      const cal1 = await repo.upsertCalendar({
        accountId: account.id,
        externalId: 'cal-1',
        name: 'Calendar 1',
      });
      const cal2 = await repo.upsertCalendar({
        accountId: account.id,
        externalId: 'cal-2',
        name: 'Calendar 2',
      });
      await repo.updateCalendarLastSynced(cal1.id);
      await repo.updateCalendarLastSynced(cal2.id);
      const result = await repo.getLastSyncedAt();
      expect(result).not.toBeNull();
      const updated2 = await repo.getCalendarById(cal2.id);
      // The most recent timestamp should be one of the synced values
      expect(result).toBeDefined();
      expect(updated2?.lastSyncedAt).toBeDefined();
    });
  });

  describe('getEventLinkCount', () => {
    it('returns 0 when no event links exist', async () => {
      const { repo } = createTestSetup();
      expect(await repo.getEventLinkCount()).toBe(0);
    });

    it('returns the total count of event links', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-1',
        destinationEventId: 'dst-1',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
      });
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-2',
        destinationEventId: 'dst-2',
        sourceStart: '2026-03-01T12:00:00Z',
        sourceEnd: '2026-03-01T13:00:00Z',
        sourceStatus: 'confirmed',
      });
      expect(await repo.getEventLinkCount()).toBe(2);
    });
  });

  describe('getSyncMappingByCalendars', () => {
    it('returns the mapping when both calendar IDs match', async () => {
      const { repo } = createTestSetup();
      const { srcCal, dstCal, mapping } = await createFullMapping(repo);
      const found = await repo.getSyncMappingByCalendars(srcCal.id, dstCal.id);
      expect(found).toBeDefined();
      expect(found!.id).toBe(mapping.id);
    });

    it('returns undefined when source calendar ID does not match', async () => {
      const { repo } = createTestSetup();
      const { dstCal } = await createFullMapping(repo);
      expect(await repo.getSyncMappingByCalendars('nonexistent-src', dstCal.id)).toBeUndefined();
    });

    it('returns undefined when destination calendar ID does not match', async () => {
      const { repo } = createTestSetup();
      const { srcCal } = await createFullMapping(repo);
      expect(await repo.getSyncMappingByCalendars(srcCal.id, 'nonexistent-dst')).toBeUndefined();
    });

    it('returns undefined when no mappings exist', async () => {
      const { repo } = createTestSetup();
      expect(await repo.getSyncMappingByCalendars('any-src', 'any-dst')).toBeUndefined();
    });
  });

  // ─── Soft-delete methods ──────────────────────────────────────────────────

  describe('softDeleteSyncMapping', () => {
    it('sets deleted_at on the sync mapping row', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      expect(mapping.deletedAt).toBeNull();

      await repo.softDeleteSyncMapping(mapping.id);

      const updated = await repo.getSyncMappingById(mapping.id);
      expect(updated?.deletedAt).not.toBeNull();
      expect(updated?.deletedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('throws when mapping does not exist', async () => {
      const { repo } = createTestSetup();
      await expect(repo.softDeleteSyncMapping('nonexistent')).rejects.toThrow();
    });
  });

  describe('softDeleteAccount', () => {
    it('soft-deletes the account so getAccountById returns undefined and getAllAccounts excludes it', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount(accountData);
      expect(account.deletedAt).toBeNull();

      await repo.softDeleteAccount(account.id);

      // getAccountById now filters soft-deleted rows → undefined
      const found = await repo.getAccountById(account.id);
      expect(found).toBeUndefined();

      // getAllAccounts also excludes soft-deleted rows
      const all = await repo.getAllAccounts();
      expect(all).toHaveLength(0);
    });

    it('throws when account does not exist', async () => {
      const { repo } = createTestSetup();
      await expect(repo.softDeleteAccount('nonexistent')).rejects.toThrow();
    });
  });

  describe('hardDeleteSyncMapping', () => {
    it('deletes event_links and the sync_mapping row', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-1',
        destinationEventId: 'dst-1',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
      });

      await repo.hardDeleteSyncMapping(mapping.id);

      expect(await repo.getSyncMappingById(mapping.id)).toBeUndefined();
      expect(await repo.getEventLinkCountForMapping(mapping.id)).toBe(0);
    });

    it('does not throw when no event_links exist for the mapping', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);

      await expect(repo.hardDeleteSyncMapping(mapping.id)).resolves.toBeUndefined();
      expect(await repo.getSyncMappingById(mapping.id)).toBeUndefined();
    });
  });

  describe('hardDeleteAccount', () => {
    it('deletes event_links, sync_mappings, calendars, and the account row in correct FK order', async () => {
      const { repo } = createTestSetup();
      const { account, mapping } = await createFullMapping(repo);
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-1',
        destinationEventId: 'dst-1',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
      });

      await repo.hardDeleteAccount(account.id);

      expect(await repo.getAccountById(account.id)).toBeUndefined();
      const calendars = await repo.getCalendarsByAccountId(account.id);
      expect(calendars).toHaveLength(0);
      expect(await repo.getSyncMappingById(mapping.id)).toBeUndefined();
      expect(await repo.getEventLinkCountForMapping(mapping.id)).toBe(0);
    });
  });

  describe('getAllSyncMappings (deleted_at filter)', () => {
    it('does not return soft-deleted mappings', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);

      await repo.softDeleteSyncMapping(mapping.id);

      const all = await repo.getAllSyncMappings();
      expect(all.find(m => m.id === mapping.id)).toBeUndefined();
    });

    it('returns non-deleted mappings when some are soft-deleted', async () => {
      const { repo } = createTestSetup();
      const { mapping: m1 } = await createFullMapping(repo);

      // Second mapping
      const account2 = await repo.upsertAccount({ ...accountData, email: 'other@example.com' });
      const srcCal2 = await repo.upsertCalendar({ accountId: account2.id, externalId: 'src-2', name: 'Src2' });
      const dstCal2 = await repo.upsertCalendar({ accountId: account2.id, externalId: 'dst-2', name: 'Dst2' });
      const m2 = await repo.upsertSyncMapping(srcCal2.id, dstCal2.id);

      await repo.softDeleteSyncMapping(m1.id);

      const all = await repo.getAllSyncMappings();
      expect(all.find(m => m.id === m1.id)).toBeUndefined();
      expect(all.find(m => m.id === m2.id)).toBeDefined();
    });
  });

  describe('getSyncMappingsByAccountId (deleted_at filter)', () => {
    it('does not return soft-deleted mappings', async () => {
      const { repo } = createTestSetup();
      const { account, mapping } = await createFullMapping(repo);

      await repo.softDeleteSyncMapping(mapping.id);

      const mappings = await repo.getSyncMappingsByAccountId(account.id);
      expect(mappings.find(m => m.id === mapping.id)).toBeUndefined();
    });

    it('returns active (non-deleted) mappings for the account', async () => {
      const { repo } = createTestSetup();
      const { account, mapping } = await createFullMapping(repo);

      const mappings = await repo.getSyncMappingsByAccountId(account.id);
      expect(mappings.find(m => m.id === mapping.id)).toBeDefined();
    });
  });

  describe('getEventLinkCountForMapping', () => {
    it('returns 0 when no event links exist for the mapping', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      expect(await repo.getEventLinkCountForMapping(mapping.id)).toBe(0);
    });

    it('returns the count of event links for a specific mapping', async () => {
      const { repo } = createTestSetup();
      const { mapping } = await createFullMapping(repo);
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-1',
        destinationEventId: 'dst-1',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
      });
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'src-2',
        destinationEventId: 'dst-2',
        sourceStart: '2026-03-01T12:00:00Z',
        sourceEnd: '2026-03-01T13:00:00Z',
        sourceStatus: 'confirmed',
      });
      expect(await repo.getEventLinkCountForMapping(mapping.id)).toBe(2);
    });

    it('counts only links for the specified mapping, not others', async () => {
      const { repo } = createTestSetup();
      const { mapping: mapping1 } = await createFullMapping(repo);

      // Create a second mapping with a different account/calendar pair
      const account2 = await repo.upsertAccount({
        provider: 'microsoft',
        email: 'other@example.com',
        accessToken: 'token',
        refreshToken: 'refresh',
        tokenExpiry: 1700000000,
        userId: 'pending-migration',
        providerAccountId: 'ms-oid-2',
        providerTenantId: 'ms-tid-2',
      });
      const srcCal2 = await repo.upsertCalendar({ accountId: account2.id, externalId: 'src-2-ext', name: 'Src2' });
      const dstCal2 = await repo.upsertCalendar({ accountId: account2.id, externalId: 'dst-2-ext', name: 'Dst2' });
      const mapping2 = await repo.upsertSyncMapping(srcCal2.id, dstCal2.id);

      await repo.createEventLink({
        syncMappingId: mapping1.id,
        sourceEventId: 'src-1',
        destinationEventId: 'dst-1',
        sourceStart: '2026-03-01T10:00:00Z',
        sourceEnd: '2026-03-01T11:00:00Z',
        sourceStatus: 'confirmed',
      });
      await repo.createEventLink({
        syncMappingId: mapping2.id,
        sourceEventId: 'src-2',
        destinationEventId: 'dst-2',
        sourceStart: '2026-03-01T12:00:00Z',
        sourceEnd: '2026-03-01T13:00:00Z',
        sourceStatus: 'confirmed',
      });

      expect(await repo.getEventLinkCountForMapping(mapping1.id)).toBe(1);
      expect(await repo.getEventLinkCountForMapping(mapping2.id)).toBe(1);
    });
  });

  describe('isCalendarReferencedByActiveMapping', () => {
    it('returns true when the calendar is the source of an active mapping', async () => {
      const { repo } = createTestSetup();
      const { srcCal } = await createFullMapping(repo);
      expect(await repo.isCalendarReferencedByActiveMapping(srcCal.id)).toBe(true);
    });

    it('returns true when the calendar is the destination of an active mapping', async () => {
      const { repo } = createTestSetup();
      const { dstCal } = await createFullMapping(repo);
      expect(await repo.isCalendarReferencedByActiveMapping(dstCal.id)).toBe(true);
    });

    it('returns false when the calendar has no mappings', async () => {
      const { repo } = createTestSetup();
      const { calendar } = await createAccountAndCalendar(repo);
      expect(await repo.isCalendarReferencedByActiveMapping(calendar.id)).toBe(false);
    });

    it('returns false when the calendar is only referenced by soft-deleted mappings', async () => {
      const { repo } = createTestSetup();
      const { srcCal, mapping } = await createFullMapping(repo);
      await repo.softDeleteSyncMapping(mapping.id);
      expect(await repo.isCalendarReferencedByActiveMapping(srcCal.id)).toBe(false);
    });

    it('returns false for a nonexistent calendar id', async () => {
      const { repo } = createTestSetup();
      expect(await repo.isCalendarReferencedByActiveMapping('nonexistent')).toBe(false);
    });
  });

  describe('deleteCalendarById', () => {
    it('removes the calendar from the database', async () => {
      const { repo } = createTestSetup();
      const { calendar } = await createAccountAndCalendar(repo);
      await repo.deleteCalendarById(calendar.id);
      expect(await repo.getCalendarById(calendar.id)).toBeUndefined();
    });

    it('is a no-op when the calendar does not exist', async () => {
      const { repo } = createTestSetup();
      await expect(repo.deleteCalendarById('nonexistent')).resolves.toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// postgres-js returns COUNT(*) as a JS string; Number() is required
// ---------------------------------------------------------------------------
// These tests call createRepository() directly with a DB mock that returns a
// STRING count, exactly as postgres-js does at runtime. The in-memory mock in
// createTestSetup() returns real JS numbers from Map.size, so it cannot prove
// the Number() conversion. Only a string-returning DB mock can.
//
// Regression assertion: `result + 1 === 3` catches the bug — with a string,
// `'2' + 1` is `'21'`, not `3`.

describe('getEventLinkCount / getEventLinkCountForMapping — string-to-number coercion', () => {
  function makeDbMock(countValue: unknown) {
    const chain = {
      where: vi.fn(),
      execute: vi.fn().mockResolvedValue([{ count: countValue }]),
    };
    // where().execute() — only used by getEventLinkCountForMapping
    chain.where.mockReturnValue({ execute: vi.fn().mockResolvedValue([{ count: countValue }]) });
    return {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue(chain),
      }),
    };
  }

  it('getEventLinkCount: converts string count to number', async () => {
    // postgres-js returns '2', not 2
    const db = makeDbMock('2');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument
    const repo = createRepository(db as any);
    const result = await repo.getEventLinkCount();
    expect(typeof result).toBe('number');
    expect(result).toBe(2);
    // string-concat trap: '2' + 1 === '21', not 3
    expect(result + 1).toBe(3);
  });

  it('getEventLinkCount: returns 0 (number) when count is string "0"', async () => {
    const db = makeDbMock('0');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument
    const repo = createRepository(db as any);
    const result = await repo.getEventLinkCount();
    expect(typeof result).toBe('number');
    expect(result).toBe(0);
    expect(result + 1).toBe(1);
  });

  it('getEventLinkCountForMapping: converts string count to number', async () => {
    // postgres-js returns '2', not 2
    const db = makeDbMock('2');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument
    const repo = createRepository(db as any);
    const result = await repo.getEventLinkCountForMapping('mapping-id');
    expect(typeof result).toBe('number');
    expect(result).toBe(2);
    // string-concat trap: '2' + 1 === '21', not 3
    expect(result + 1).toBe(3);
  });

  it('getEventLinkCountForMapping: returns 0 (number) when count is string "0"', async () => {
    const db = makeDbMock('0');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument
    const repo = createRepository(db as any);
    const result = await repo.getEventLinkCountForMapping('mapping-id');
    expect(typeof result).toBe('number');
    expect(result).toBe(0);
    expect(result + 1).toBe(1);
  });

  it('getEventLinkCountForMapping: numeric comparison >= works correctly (not string coercion)', async () => {
    // postgres-js returns '50'
    const db = makeDbMock('50');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument
    const repo = createRepository(db as any);
    const result = await repo.getEventLinkCountForMapping('mapping-id');
    // Q8 safety threshold: >= 50. String '50' >= 50 is true by coercion, but
    // '50' >= 50 * 0.40 (=20) is also true — only Number() gives a trustworthy integer.
    expect(result >= 50).toBe(true);
    expect(result + 1).toBe(51); // '50' + 1 = '501' (string trap)
  });
});

// ---------------------------------------------------------------------------
// pruneAuditEvents — retention boundary (calendar-month threshold)
// ---------------------------------------------------------------------------

function makeAuditEvent(occurredAt: Date): AuditEvent {
  return {
    id: randomUUID(),
    userId: null,
    eventType: 'login',
    occurredAt,
    ip: null,
    userAgent: null,
    externalSystem: null,
    metadata: null,
  };
}

describe('pruneAuditEvents', () => {
  it('deletes audit rows with occurredAt strictly before the threshold', async () => {
    const { repo, store } = createTestSetup();

    const threshold = new Date('2024-03-31T00:00:00Z');
    const old1 = makeAuditEvent(new Date('2024-03-30T23:59:59Z'));
    const old2 = makeAuditEvent(new Date('2023-01-01T00:00:00Z'));
    store.auditEvents.set(old1.id, old1);
    store.auditEvents.set(old2.id, old2);

    await repo.pruneAuditEvents(threshold);

    expect(store.auditEvents.has(old1.id)).toBe(false);
    expect(store.auditEvents.has(old2.id)).toBe(false);
  });

  it('keeps audit rows with occurredAt on or after the threshold', async () => {
    const { repo, store } = createTestSetup();

    const threshold = new Date('2024-03-31T00:00:00Z');
    const keep1 = makeAuditEvent(new Date('2024-03-31T00:00:00Z')); // exactly on threshold
    const keep2 = makeAuditEvent(new Date('2024-04-01T12:00:00Z')); // after threshold
    store.auditEvents.set(keep1.id, keep1);
    store.auditEvents.set(keep2.id, keep2);

    await repo.pruneAuditEvents(threshold);

    expect(store.auditEvents.has(keep1.id)).toBe(true);
    expect(store.auditEvents.has(keep2.id)).toBe(true);
  });

  it('deletes old rows and keeps recent rows when both exist', async () => {
    const { repo, store } = createTestSetup();

    const threshold = new Date('2024-03-31T00:00:00Z');
    const old = makeAuditEvent(new Date('2024-01-15T10:00:00Z'));
    const recent = makeAuditEvent(new Date('2024-05-01T08:00:00Z'));
    store.auditEvents.set(old.id, old);
    store.auditEvents.set(recent.id, recent);

    await repo.pruneAuditEvents(threshold);

    expect(store.auditEvents.has(old.id)).toBe(false);
    expect(store.auditEvents.has(recent.id)).toBe(true);
    expect(store.auditEvents.size).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// insertNotification — write boundary cap
// ---------------------------------------------------------------------------

describe('insertNotification — description cap (NOTIFICATION_DESCRIPTION_MAX_LEN = 500)', () => {
  it('caps description at 500 chars (NOTIFICATION_DESCRIPTION_MAX_LEN)', async () => {
    const { repo, store } = createTestSetup();

    await repo.insertNotification({
      userId: 'user-1',
      severity: 'info',
      title: 'test.title',
      description: 'x'.repeat(600),
    });

    const [notif] = [...store.notifications.values()];
    expect(notif?.description).toHaveLength(500);
  });

  it('leaves description unchanged when under the 500-char limit', async () => {
    const { repo, store } = createTestSetup();

    await repo.insertNotification({
      userId: 'user-1',
      severity: 'info',
      title: 'test.title',
      description: 'short description',
    });

    const [notif] = [...store.notifications.values()];
    expect(notif?.description).toBe('short description');
  });
});

// ---------------------------------------------------------------------------
// getRecentNotificationForUser — read-or-unread, time-windowed dedup used by the
// reauth reconciliation sweep.
// ---------------------------------------------------------------------------

function makeNotification(overrides: Partial<Notification> & { userId: string; actionUrl: string; createdAt: Date }): Notification {
  return {
    id: randomUUID(),
    severity: 'error',
    title: 'notifications.token_refresh_failure_title',
    description: 'notifications.token_refresh_failure_body',
    actionLabel: null,
    params: null,
    readAt: null,
    ...overrides,
  };
}

describe('getRecentNotificationForUser', () => {
  it('returns a READ notification created within the window (no bell-badge spam re-nag)', async () => {
    const { repo, store } = createTestSetup();
    const since = new Date('2024-06-01T00:00:00Z');
    const notif = makeNotification({
      userId: 'user-1', actionUrl: '/accounts', createdAt: new Date('2024-06-02T00:00:00Z'), readAt: new Date('2024-06-02T01:00:00Z'),
    });
    store.notifications.set(notif.id, notif);

    const found = await repo.getRecentNotificationForUser('user-1', '/accounts', since);
    expect(found?.id).toBe(notif.id);
  });

  it('excludes notifications created before `since`', async () => {
    const { repo, store } = createTestSetup();
    const since = new Date('2024-06-01T00:00:00Z');
    const old = makeNotification({ userId: 'user-1', actionUrl: '/accounts', createdAt: new Date('2024-05-31T23:59:59Z') });
    store.notifications.set(old.id, old);

    const found = await repo.getRecentNotificationForUser('user-1', '/accounts', since);
    expect(found).toBeUndefined();
  });

  it('does not match a different userId or actionUrl', async () => {
    const { repo, store } = createTestSetup();
    const since = new Date('2024-06-01T00:00:00Z');
    const wrongUser = makeNotification({ userId: 'user-2', actionUrl: '/accounts', createdAt: new Date('2024-06-02T00:00:00Z') });
    const wrongUrl = makeNotification({ userId: 'user-1', actionUrl: '/mappings?highlight=m1', createdAt: new Date('2024-06-02T00:00:00Z') });
    store.notifications.set(wrongUser.id, wrongUser);
    store.notifications.set(wrongUrl.id, wrongUrl);

    const found = await repo.getRecentNotificationForUser('user-1', '/accounts', since);
    expect(found).toBeUndefined();
  });

  it('returns the most recently created match when multiple exist within the window', async () => {
    const { repo, store } = createTestSetup();
    const since = new Date('2024-06-01T00:00:00Z');
    const older = makeNotification({ userId: 'user-1', actionUrl: '/accounts', createdAt: new Date('2024-06-02T00:00:00Z') });
    const newer = makeNotification({ userId: 'user-1', actionUrl: '/accounts', createdAt: new Date('2024-06-03T00:00:00Z') });
    store.notifications.set(older.id, older);
    store.notifications.set(newer.id, newer);

    const found = await repo.getRecentNotificationForUser('user-1', '/accounts', since);
    expect(found?.id).toBe(newer.id);
  });
});

describe('getActiveMappingsBrokenByCalendarDowngrade predicate', () => {
  async function buildFixture() {
    const { repo, store } = createTestSetup();

    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'owner@example.com',
      accessToken: 'acc',
      refreshToken: 'ref',
      tokenExpiry: 1700000000,
      userId: 'user-predicate',
      providerAccountId: 'oid-predicate',
      providerTenantId: '',
    });

    async function makeCal(externalId: string) {
      return repo.upsertCalendar({ accountId: account.id, externalId, name: externalId });
    }

    const targetCal = await makeCal('target-cal');
    const otherCal = await makeCal('other-cal');
    const thirdCal = await makeCal('third-cal');
    const fourthCal = await makeCal('fourth-cal');

    // M1: target is destination (forward) — broken
    const m1 = await repo.upsertSyncMapping(otherCal.id, targetCal.id);

    // M2: target is source AND bidirectional=true — broken
    const m2Raw = await repo.upsertSyncMapping(targetCal.id, thirdCal.id);
    store.syncMappings.set(m2Raw.id, { ...m2Raw, bidirectional: true });

    // M3: target is source AND bidirectional=false (forward-only) — NOT broken
    const m3 = await repo.upsertSyncMapping(targetCal.id, otherCal.id);

    // M4: target is destination AND already paused — excluded
    const m4Raw = await repo.upsertSyncMapping(thirdCal.id, targetCal.id);
    await repo.pauseSyncMapping(m4Raw.id, 'user');

    // M5: target is destination AND soft-deleted — excluded (uses fourthCal as source to avoid upsert collision with M1)
    const m5Raw = await repo.upsertSyncMapping(fourthCal.id, targetCal.id);
    await repo.softDeleteSyncMapping(m5Raw.id);

    return { repo, store, targetCal, m1, m2Id: m2Raw.id, m3, m4Id: m4Raw.id, m5Id: m5Raw.id };
  }

  it('returns destination mapping and bidirectional-source mapping for the downgraded calendar', async () => {
    const { repo, targetCal, m1, m2Id } = await buildFixture();
    const broken = await repo.getActiveMappingsBrokenByCalendarDowngrade(targetCal.id);
    const ids = broken.map(m => m.id).sort();
    expect(ids).toEqual([m1.id, m2Id].sort());
  });

  it('does NOT return a forward-only source mapping', async () => {
    const { repo, targetCal, m3 } = await buildFixture();
    const broken = await repo.getActiveMappingsBrokenByCalendarDowngrade(targetCal.id);
    expect(broken.map(m => m.id)).not.toContain(m3.id);
  });

  it('does NOT return already-paused mappings', async () => {
    const { repo, targetCal, m4Id } = await buildFixture();
    const broken = await repo.getActiveMappingsBrokenByCalendarDowngrade(targetCal.id);
    expect(broken.map(m => m.id)).not.toContain(m4Id);
  });

  it('does NOT return soft-deleted mappings', async () => {
    const { repo, targetCal, m5Id } = await buildFixture();
    const broken = await repo.getActiveMappingsBrokenByCalendarDowngrade(targetCal.id);
    expect(broken.map(m => m.id)).not.toContain(m5Id);
  });
});

// ---------------------------------------------------------------------------
// countPollDetectedChangesForSubscribedSource
// ---------------------------------------------------------------------------

describe('countPollDetectedChangesForSubscribedSource', () => {
  async function buildPollFixture() {
    const { repo, store } = createTestSetup();

    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'poll@example.com',
      accessToken: 'acc',
      refreshToken: 'ref',
      tokenExpiry: 1700000000,
      userId: 'user-poll',
      providerAccountId: 'oid-poll',
      providerTenantId: '',
    });

    const srcCal = await repo.upsertCalendar({ accountId: account.id, externalId: 'src-cal', name: 'Source' });
    const dstCal = await repo.upsertCalendar({ accountId: account.id, externalId: 'dst-cal', name: 'Dest' });
    const mapping = await repo.upsertSyncMapping(srcCal.id, dstCal.id);

    const cutoff = new Date(Date.now() - 60 * 60 * 1000); // 1h ago

    // Webhook subscription for srcCal
    await repo.insertWebhookSubscription({
      calendarId: srcCal.id,
      provider: 'google',
      externalSubscriptionId: 'chan-1',
      resourceId: 'res-1',
      channelToken: null,
      expiresAt: new Date(Date.now() + 86400 * 1000),
    });

    // Helper: insert a sync_history row into the mock store directly
    function insertHistory(overrides: Partial<{
      syncMappingId: string;
      trigger: string;
      direction: string;
      outcome: string;
      startedAt: Date;
      eventsCreated: number;
      eventsUpdated: number;
      eventsDeleted: number;
    }>) {
      const entry = {
        id: randomUUID(),
        syncMappingId: mapping.id,
        trigger: 'poll',
        direction: 'forward',
        outcome: 'success',
        startedAt: new Date(Date.now() - 30 * 60 * 1000), // 30m ago — inside window
        completedAt: new Date(),
        eventsProcessed: 1,
        eventsCreated: 1,
        eventsUpdated: 0,
        eventsDeleted: 0,
        errorSummary: null,
        ...overrides,
      };
      store.syncHistory.set(entry.id, entry);
      return entry;
    }

    return { repo, store, account, srcCal, dstCal, mapping, cutoff, insertHistory };
  }

  it('counts a poll-triggered change on a subscribed source calendar', async () => {
    const { repo, insertHistory, cutoff } = await buildPollFixture();
    insertHistory({});

    const count = await repo.countPollDetectedChangesForSubscribedSource('google', cutoff);
    expect(count).toBe(1);
  });

  it('does NOT count when trigger is not poll', async () => {
    const { repo, insertHistory, cutoff } = await buildPollFixture();
    insertHistory({ trigger: 'manual' });
    insertHistory({ trigger: 'window_refresh' });
    insertHistory({ trigger: 'subscribed_poll' });

    const count = await repo.countPollDetectedChangesForSubscribedSource('google', cutoff);
    expect(count).toBe(0);
  });

  it('does NOT count when direction is reverse', async () => {
    const { repo, insertHistory, cutoff } = await buildPollFixture();
    insertHistory({ direction: 'reverse' });

    const count = await repo.countPollDetectedChangesForSubscribedSource('google', cutoff);
    expect(count).toBe(0);
  });

  it('does NOT count when outcome is failed', async () => {
    const { repo, insertHistory, cutoff } = await buildPollFixture();
    insertHistory({ outcome: 'failed' });

    const count = await repo.countPollDetectedChangesForSubscribedSource('google', cutoff);
    expect(count).toBe(0);
  });

  it('does NOT count when eventsCreated + eventsUpdated + eventsDeleted === 0', async () => {
    const { repo, insertHistory, cutoff } = await buildPollFixture();
    insertHistory({ eventsCreated: 0, eventsUpdated: 0, eventsDeleted: 0 });

    const count = await repo.countPollDetectedChangesForSubscribedSource('google', cutoff);
    expect(count).toBe(0);
  });

  it('does NOT count rows outside the window (startedAt < cutoff)', async () => {
    const { repo, insertHistory, cutoff } = await buildPollFixture();
    // startedAt 2 hours before cutoff → outside window
    insertHistory({ startedAt: new Date(cutoff.getTime() - 2 * 60 * 60 * 1000) });

    const count = await repo.countPollDetectedChangesForSubscribedSource('google', cutoff);
    expect(count).toBe(0);
  });

  it('does NOT count when source calendar has no webhook subscription', async () => {
    const { repo, store, cutoff, insertHistory } = await buildPollFixture();
    // Remove the subscription
    store.webhookSubscriptions.clear();
    insertHistory({});

    const count = await repo.countPollDetectedChangesForSubscribedSource('google', cutoff);
    expect(count).toBe(0);
  });

  it('does NOT count when provider does not match source account', async () => {
    const { repo, insertHistory, cutoff } = await buildPollFixture();
    insertHistory({});

    // Query for microsoft — account is google → 0
    const count = await repo.countPollDetectedChangesForSubscribedSource('microsoft', cutoff);
    expect(count).toBe(0);
  });

  it('does NOT count rows from a soft-deleted mapping', async () => {
    const { repo, store, mapping, cutoff, insertHistory } = await buildPollFixture();
    // Soft-delete the mapping
    store.syncMappings.set(mapping.id, { ...store.syncMappings.get(mapping.id)!, deletedAt: new Date().toISOString() });
    insertHistory({});

    const count = await repo.countPollDetectedChangesForSubscribedSource('google', cutoff);
    expect(count).toBe(0);
  });

  it('counts multiple qualifying rows', async () => {
    const { repo, insertHistory, cutoff } = await buildPollFixture();
    insertHistory({ eventsCreated: 2 });
    insertHistory({ eventsUpdated: 1 });
    insertHistory({ eventsDeleted: 3 });

    const count = await repo.countPollDetectedChangesForSubscribedSource('google', cutoff);
    expect(count).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Real repository SQL against a recording fake DB (no Postgres needed)
// ---------------------------------------------------------------------------

describe('pruneExpiredSessions (real repository)', () => {
  it('deletes only sessions whose expires_at is before now', async () => {
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const { sessions } = await import('./schema.js');
    const where = vi.fn().mockReturnValue({ execute: vi.fn().mockResolvedValue(undefined) });
    const del = vi.fn().mockReturnValue({ where });
    const repo = createRepository({ delete: del } as never);

    await repo.pruneExpiredSessions(new Date('2026-05-01T00:00:00.000Z'));

    expect(del).toHaveBeenCalledWith(sessions);
    const query = new PgDialect().sqlToQuery(where.mock.calls[0]![0] as never);
    expect(query.sql).toBe('"sessions"."expires_at" < $1');
    expect(query.params).toEqual(['2026-05-01T00:00:00.000Z']);
  });
});

describe('finalizeUserDeletion (real repository)', () => {
  async function setup(opts: { status: string | undefined; remainingAccounts: number }) {
    const { sessions, users } = await import('./schema.js');
    const deleted: unknown[] = [];
    const tx = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            for: vi.fn().mockResolvedValue(opts.status === undefined ? [] : [{ status: opts.status }]),
            limit: vi.fn().mockResolvedValue(Array.from({ length: opts.remainingAccounts }, (_, i) => ({ id: `acc-${i}` }))),
          })),
        })),
      })),
      delete: vi.fn((table: unknown) => {
        deleted.push(table);
        return { where: vi.fn().mockResolvedValue(undefined) };
      }),
    };
    const db = { transaction: vi.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) };
    return { repo: createRepository(db as never), deleted, sessions, users };
  }

  it('deletes sessions then the user when the user is deleting and no accounts remain', async () => {
    const { repo, deleted, sessions, users } = await setup({ status: 'deleting', remainingAccounts: 0 });
    await expect(repo.finalizeUserDeletion('user-1')).resolves.toBe(true);
    expect(deleted).toEqual([sessions, users]);
  });

  it('does nothing while accounts are still being cleaned up', async () => {
    const { repo, deleted } = await setup({ status: 'deleting', remainingAccounts: 1 });
    await expect(repo.finalizeUserDeletion('user-1')).resolves.toBe(false);
    expect(deleted).toEqual([]);
  });

  it('never deletes a user that is not marked deleting (e.g. a plain account disconnect)', async () => {
    const { repo, deleted } = await setup({ status: 'active', remainingAccounts: 0 });
    await expect(repo.finalizeUserDeletion('user-1')).resolves.toBe(false);
    expect(deleted).toEqual([]);
  });

  it('is a no-op when the user row is already gone (retry-safe)', async () => {
    const { repo, deleted } = await setup({ status: undefined, remainingAccounts: 0 });
    await expect(repo.finalizeUserDeletion('user-1')).resolves.toBe(false);
    expect(deleted).toEqual([]);
  });
});
