/**
 * Q5 — Tag-as-hint tests
 *
 * Verifies that `calcloak_managed` is a performance hint only; EventLink is the
 * authoritative "we created this" record.
 *
 * Scenarios covered:
 *   A. Chained mapping A→B + B→C: B→C must not re-create A→B's busy blocks.
 *   B. Cross-mapping startup race: tagged event whose dest link exists in another
 *      mapping is skipped.
 *   C. Orphan tagged event: tag present, no EventLink anywhere → warning + synced
 *      as real.
 *   D. Normal managed event with matching source link → still skipped (loop
 *      prevention intact).
 *   E. SECURITY: destination link owned by a different user does not suppress sync.
 *   F. Forged tag with no owning-user link → synced as real.
 *   G. Orphan tagged event via runInitialSync (window-refresh path) → added to
 *      seenSourceEventIds so reconciliation does not delete the newly created link.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { runDirectionalSync, runInitialSync, type SyncConfig } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeResult() {
  return { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
}

/**
 * Create a mapping with a sync token set (so `runDirectionalSync` takes the
 * incremental path when called with a non-null syncToken).
 */
async function makeMappingWithToken(
  repo: ReturnType<typeof createRepository>,
): Promise<SyncMappingWithCalendars> {
  return createTestMapping(repo, { sourceSyncToken: 'initial-token' });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Q5 — tag as hint: EventLink is authoritative skip decision', () => {
  let repo: ReturnType<typeof createRepository>;
  let srcProvider: ReturnType<typeof createMockCalendarProvider>;
  let destProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;
  const config: SyncConfig = makeDefaultConfig();
  const cycleStart = new Date('2099-11-01T00:00:00Z');

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    srcProvider = createMockCalendarProvider();
    destProvider = createMockCalendarProvider();
    mapping = await makeMappingWithToken(repo);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // A. Chained mapping A→B then B→C
  // -------------------------------------------------------------------------
  describe('chained mapping (A→B + B→C)', () => {
    it('B→C must NOT skip/re-create A→B busy blocks via destination-link cross-check', async () => {
      // The A→B sync created a block in calendar B with destinationEventId 'busy-block-in-b'.
      // A separate mapping (mappingAB) holds that EventLink, owned by the same user.
      // The B→C sync now scans calendar B and sees 'busy-block-in-b' tagged as managed.
      // Because 'busy-block-in-b' IS in getEventLinksByDestinationIds, B→C must SKIP it.

      // Create a real "A→B" mapping in the store under the same user so ownership resolves.
      const sameAccount = await repo.upsertAccount({
        provider: 'google',
        email: 'test@example.com',
        accessToken: 'enc-access',
        refreshToken: 'enc-refresh',
        tokenExpiry: 1700000000,
        userId: 'pending-migration',
        providerAccountId: 'test-oid',
        providerTenantId: '',
      });
      const calA = await repo.upsertCalendar({ accountId: sameAccount.id, externalId: 'cal-a-ext', name: 'Calendar A' });
      const calB = await repo.upsertCalendar({ accountId: sameAccount.id, externalId: 'cal-b-ext', name: 'Calendar B' });
      const mappingAB = await repo.upsertSyncMapping(calA.id, calB.id);

      await repo.createEventLink({
        syncMappingId: mappingAB.id, // real A→B mapping
        sourceEventId: 'event-in-a',
        destinationEventId: 'busy-block-in-b',
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'forward',
      });

      const managedBlock = makeEvent({ id: 'busy-block-in-b', isCalcloakManaged: true });

      srcProvider.listEvents.mockResolvedValue({
        events: [managedBlock],
        nextSyncToken: 'new-token',
        nextPageToken: null,
      });
      destProvider.listManagedEvents.mockResolvedValue([]);

      const result = makeResult();
      await runDirectionalSync(
        mapping.sourceCalendar,
        mapping.destinationCalendar,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        'sync-token', // non-null → incremental path
        'forward',
        mapping.id,
        repo,
        result,
        config,
        cycleStart,
        false,
        'pending-migration',
      );

      // Skipped — proved by destination link in A→B mapping
      expect(result.skipped).toBe(1);
      expect(result.created).toBe(0);
      expect(destProvider.createBusyBlock).not.toHaveBeenCalled();
    });

    it('B→C must NOT double-skip a legitimate B-source event (no link = create)', async () => {
      // A genuine event in calendar B (not tagged as managed) has NO EventLink.
      // B→C must create a busy block for it.
      const genuineEvent = makeEvent({ id: 'genuine-b-event', isCalcloakManaged: false });

      srcProvider.listEvents.mockResolvedValue({
        events: [genuineEvent],
        nextSyncToken: 'new-token',
        nextPageToken: null,
      });
      destProvider.listManagedEvents.mockResolvedValue([]);

      const result = makeResult();
      await runDirectionalSync(
        mapping.sourceCalendar,
        mapping.destinationCalendar,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        'sync-token',
        'forward',
        mapping.id,
        repo,
        result,
        config,
        cycleStart,
      );

      expect(result.created).toBe(1);
      expect(destProvider.createBusyBlock).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // B. Cross-mapping startup race
  // -------------------------------------------------------------------------
  describe('cross-mapping startup race', () => {
    it('tagged event whose destinationEventId exists in another mapping is skipped', async () => {
      // Another mapping (owned by the same user) previously created this event as its busy block.
      // Create a real "other mapping" in the store so ownership can be resolved.
      const sameAccount = await repo.upsertAccount({
        provider: 'google',
        email: 'test@example.com',
        accessToken: 'enc-access',
        refreshToken: 'enc-refresh',
        tokenExpiry: 1700000000,
        userId: 'pending-migration',
        providerAccountId: 'test-oid',
        providerTenantId: '',
      });
      const calX = await repo.upsertCalendar({ accountId: sameAccount.id, externalId: 'cal-x-ext', name: 'Calendar X' });
      const calY = await repo.upsertCalendar({ accountId: sameAccount.id, externalId: 'cal-y-ext', name: 'Calendar Y' });
      const otherMapping = await repo.upsertSyncMapping(calX.id, calY.id);

      await repo.createEventLink({
        syncMappingId: otherMapping.id, // real other mapping
        sourceEventId: 'other-source-event',
        destinationEventId: 'cross-mapping-block',
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'forward',
      });

      const taggedEvent = makeEvent({ id: 'cross-mapping-block', isCalcloakManaged: true });

      srcProvider.listEvents.mockResolvedValue({
        events: [taggedEvent],
        nextSyncToken: 'new-token',
        nextPageToken: null,
      });
      destProvider.listManagedEvents.mockResolvedValue([]);

      const result = makeResult();
      await runDirectionalSync(
        mapping.sourceCalendar,
        mapping.destinationCalendar,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        'sync-token',
        'forward',
        mapping.id,
        repo,
        result,
        config,
        cycleStart,
        false,
        'pending-migration',
      );

      expect(result.skipped).toBe(1);
      expect(destProvider.createBusyBlock).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // C. Orphan tagged event
  // -------------------------------------------------------------------------
  describe('orphan tagged event', () => {
    it('logs a warning and processes orphan as a real event (creates a busy block)', async () => {
      const warnSpy = vi.spyOn(
        (await import('../../lib/logger.js')).default,
        'warn',
      );

      // Tagged event with NO EventLink anywhere — orphan.
      const orphanEvent = makeEvent({ id: 'orphan-block', isCalcloakManaged: true });

      srcProvider.listEvents.mockResolvedValue({
        events: [orphanEvent],
        nextSyncToken: 'new-token',
        nextPageToken: null,
      });
      destProvider.listManagedEvents.mockResolvedValue([]);

      const result = makeResult();
      await runDirectionalSync(
        mapping.sourceCalendar,
        mapping.destinationCalendar,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        'sync-token',
        'forward',
        mapping.id,
        repo,
        result,
        config,
        cycleStart,
      );

      // Orphan is processed as a real event
      expect(result.created).toBe(1);
      expect(result.skipped).toBe(0);
      expect(destProvider.createBusyBlock).toHaveBeenCalledTimes(1);

      // Warning was emitted
      const warnCalls = warnSpy.mock.calls as unknown as [{ sourceEventId: string }, string][];
      const orphanWarn = warnCalls.find(
        call => typeof call[1] === 'string' && call[1].includes('orphan'),
      );
      expect(orphanWarn).toBeDefined();

      warnSpy.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  // D. Normal managed event with matching source link — loop prevention intact
  // -------------------------------------------------------------------------
  describe('normal managed event with matching EventLink', () => {
    it('skips a managed event that has a matching source link in this mapping+direction', async () => {
      // This mapping already has a forward EventLink for 'managed-src-event'.
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'managed-src-event',
        destinationEventId: 'dst-block',
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'forward',
      });

      const managedEvent = makeEvent({ id: 'managed-src-event', isCalcloakManaged: true });

      srcProvider.listEvents.mockResolvedValue({
        events: [managedEvent],
        nextSyncToken: 'new-token',
        nextPageToken: null,
      });
      destProvider.listManagedEvents.mockResolvedValue([]);

      const result = makeResult();
      await runDirectionalSync(
        mapping.sourceCalendar,
        mapping.destinationCalendar,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        'sync-token',
        'forward',
        mapping.id,
        repo,
        result,
        config,
        cycleStart,
      );

      // Still skipped — loop prevention remains intact
      expect(result.skipped).toBe(1);
      expect(result.created).toBe(0);
      expect(destProvider.createBusyBlock).not.toHaveBeenCalled();
    });

    it('skips a managed event that has a destination link in THIS mapping (cross-check)', async () => {
      // A forward link has destinationEventId matching the event ID we see in source.
      // This simulates: the block 'busy-dest-id' was created by this mapping's forward sync,
      // and now the reverse scan sees it.
      await repo.createEventLink({
        syncMappingId: mapping.id,
        sourceEventId: 'original-source',
        destinationEventId: 'busy-dest-id',
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'forward',
      });

      const managedEvent = makeEvent({ id: 'busy-dest-id', isCalcloakManaged: true });

      srcProvider.listEvents.mockResolvedValue({
        events: [managedEvent],
        nextSyncToken: 'new-token',
        nextPageToken: null,
      });
      destProvider.listManagedEvents.mockResolvedValue([]);

      const result = makeResult();
      await runDirectionalSync(
        mapping.sourceCalendar,
        mapping.destinationCalendar,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        'sync-token',
        'reverse', // scanning destination as source for reverse direction
        mapping.id,
        repo,
        result,
        config,
        cycleStart,
        false,
        'pending-migration',
      );

      // Still skipped — loop prevention remains intact
      expect(result.skipped).toBe(1);
      expect(result.created).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // E. SECURITY — different-user destination link must NOT suppress sync
  // -------------------------------------------------------------------------
  describe('security: cross-user destination link is ignored', () => {
    it('a destination link owned by a different user does not cause skip', async () => {
      // Create an EventLink owned by a DIFFERENT user ('attacker-user-id').
      // Their account has a different identity so upsertAccount creates a new account.
      const attackerAccount = await repo.upsertAccount({
        provider: 'google',
        email: 'attacker@evil.com',
        accessToken: 'enc-x',
        refreshToken: 'enc-y',
        tokenExpiry: 1700000000,
        userId: 'attacker-user-id',
        providerAccountId: 'attacker-oid',
        providerTenantId: '',
      });
      const attackerCal = await repo.upsertCalendar({
        accountId: attackerAccount.id,
        externalId: 'attacker-cal',
        name: 'Attacker Calendar',
      });
      const attackerDest = await repo.upsertCalendar({
        accountId: attackerAccount.id,
        externalId: 'attacker-dest',
        name: 'Attacker Dest',
      });
      const attackerMapping = await repo.upsertSyncMapping(attackerCal.id, attackerDest.id);

      // The attacker creates a link whose destinationEventId matches a real event
      // in the victim's calendar, hoping to suppress it from being synced.
      await repo.createEventLink({
        syncMappingId: attackerMapping.id,
        sourceEventId: 'attacker-source',
        destinationEventId: 'victim-real-event',
        sourceStart: '2099-12-01T10:00:00Z',
        sourceEnd: '2099-12-01T11:00:00Z',
        sourceStatus: 'confirmed',
        direction: 'forward',
      });

      // The real event is tagged as managed (attacker also tagged it somehow)
      const realEvent = makeEvent({ id: 'victim-real-event', isCalcloakManaged: true });

      srcProvider.listEvents.mockResolvedValue({
        events: [realEvent],
        nextSyncToken: 'new-token',
        nextPageToken: null,
      });
      destProvider.listManagedEvents.mockResolvedValue([]);

      const result = makeResult();
      await runDirectionalSync(
        mapping.sourceCalendar,
        mapping.destinationCalendar,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        'sync-token',
        'forward',
        mapping.id,
        repo,
        result,
        config,
        cycleStart,
        false,
        'pending-migration', // victim's userId — attacker's link is scoped OUT
      );

      // The attacker's destination link must NOT suppress this event — it is processed normally.
      expect(result.created).toBe(1);
      expect(result.skipped).toBe(0);
      expect(destProvider.createBusyBlock).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // F. Forged tag with no owning-user link → synced as real
  // -------------------------------------------------------------------------
  describe('forged tag: no owning-user link', () => {
    it('a tagged event with no EventLink for this user is synced as real (createBusyBlock called)', async () => {
      // An event is tagged calcloak_managed but has NO EventLink owned by this user.
      // This could happen if someone manually adds the tag or if a link was cleaned up.
      const forgedTagEvent = makeEvent({ id: 'forged-tag-event', isCalcloakManaged: true });

      srcProvider.listEvents.mockResolvedValue({
        events: [forgedTagEvent],
        nextSyncToken: 'new-token',
        nextPageToken: null,
      });
      destProvider.listManagedEvents.mockResolvedValue([]);

      const result = makeResult();
      await runDirectionalSync(
        mapping.sourceCalendar,
        mapping.destinationCalendar,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        'sync-token',
        'forward',
        mapping.id,
        repo,
        result,
        config,
        cycleStart,
        false,
        'pending-migration',
      );

      // No link exists → treated as orphan → synced as a real event
      expect(result.created).toBe(1);
      expect(result.skipped).toBe(0);
      expect(destProvider.createBusyBlock).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // G. Orphan tagged event via runInitialSync: seenSourceEventIds prevents reconciliation delete
  // -------------------------------------------------------------------------
  describe('orphan tagged event via runInitialSync (window-refresh path)', () => {
    it('reconciliation does NOT delete the EventLink created for an orphan tagged event in the same cycle', async () => {
      // Use the existing mapping but clear its sync token so runInitialSync uses the
      // initial (window-refresh) path which includes the orphan-link reconciliation.
      await repo.updateCalendarSyncToken(mapping.sourceCalendar.id, null);
      const freshSrcCal = (await repo.getCalendarById(mapping.sourceCalendar.id))!;
      const freshMapping: SyncMappingWithCalendars = { ...mapping, sourceCalendar: freshSrcCal };

      // An orphan tagged event: isCalcloakManaged=true but no EventLink exists.
      const orphanEvent = makeEvent({
        id: 'orphan-tagged-event',
        isCalcloakManaged: true,
        start: { dateTime: cycleStart.toISOString() },
        end: { dateTime: new Date(cycleStart.getTime() + 3600000).toISOString() },
      });

      srcProvider.listEvents.mockResolvedValue({
        events: [orphanEvent],
        nextSyncToken: 'initial-token',
        nextPageToken: null,
      });
      destProvider.listManagedEvents.mockResolvedValue([]);

      const result = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
      await runInitialSync(
        freshMapping,
        srcProvider as unknown as CalendarProvider,
        destProvider as unknown as CalendarProvider,
        repo,
        result,
        config,
        cycleStart,
        'forward',
        undefined,
        'pending-migration',
      );

      // The orphan was processed as real → a busy block and EventLink were created.
      expect(result.created).toBe(1);
      expect(result.deleted).toBe(0);
      expect(destProvider.createBusyBlock).toHaveBeenCalledTimes(1);

      // Reconciliation must NOT have deleted the newly created EventLink.
      // If seenSourceEventIds did not contain the orphan ID, reconciliation would treat
      // the new link as an orphan and delete it (result.deleted would be 1).
      const link = await repo.getEventLinkBySourceIdAndDirection(freshMapping.id, 'orphan-tagged-event', 'forward');
      expect(link).toBeDefined();
    });
  });
});
