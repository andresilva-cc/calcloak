import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock db/index.js so the module can load without DATABASE_URL env var
vi.mock('../db/index.js', () => ({ db: {} }));

// Mock crypto so the module can load without ENCRYPTION_KEY env var
vi.mock('../lib/crypto.js', () => ({
  encrypt: vi.fn((v: string) => `encrypted:${v}`),
  decrypt: vi.fn((v: string) => v.replace('encrypted:', '')),
}));

import type { createRepository } from '../db/repository.js';
import { createMockCalendarProvider } from '../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../providers/types.js';
import { createTestSetup, makeEvent } from '../sync/__tests__/helpers.js';
import { runCleanup } from '../cleanup.js';

describe('runCleanup', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;

  // DB entities seeded per test
  let calendarExternalId: string;
  let syncMappingId: string;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();

    // Seed account + calendars + sync mapping
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'test@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: 9999999999,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    calendarExternalId = 'dest-cal-external';
    const dstCal = await repo.upsertCalendar({
      accountId: account.id,
      externalId: calendarExternalId,
      name: 'Destination',
    });

    const srcCal = await repo.upsertCalendar({
      accountId: account.id,
      externalId: 'src-cal-external',
      name: 'Source',
    });

    const mapping = await repo.upsertSyncMapping(srcCal.id, dstCal.id);
    syncMappingId = mapping.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // AC: dry-run lists events without deleting
  // -------------------------------------------------------------------------

  it('dry-run mode lists events and returns count without deleting', async () => {
    const managedEvents = [
      makeEvent({ id: 'ev1', summary: 'Busy', isCalcloakManaged: true }),
      makeEvent({ id: 'ev2', summary: 'Busy', isCalcloakManaged: true }),
    ];
    mockProvider.listManagedEvents.mockResolvedValue(managedEvents);

    const result = await runCleanup(
      mockProvider as unknown as CalendarProvider,
      repo,
      calendarExternalId,
      { dryRun: true },
    );

    expect(result.found).toBe(2);
    expect(result.deleted).toBe(0);
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // AC: normal mode deletes events and EventLinks
  // -------------------------------------------------------------------------

  it('normal mode deletes all managed events', async () => {
    // Seed event links so we can verify deletion
    await repo.createEventLink({
      syncMappingId,
      sourceEventId: 'src-ev1',
      destinationEventId: 'ev1',
      sourceStart: '2026-03-01T10:00:00Z',
      sourceEnd: '2026-03-01T11:00:00Z',
      sourceStatus: 'confirmed',
    });
    await repo.createEventLink({
      syncMappingId,
      sourceEventId: 'src-ev2',
      destinationEventId: 'ev2',
      sourceStart: '2026-03-02T10:00:00Z',
      sourceEnd: '2026-03-02T11:00:00Z',
      sourceStatus: 'confirmed',
    });

    const managedEvents = [
      makeEvent({ id: 'ev1', summary: 'Busy', isCalcloakManaged: true }),
      makeEvent({ id: 'ev2', summary: 'Busy', isCalcloakManaged: true }),
    ];
    mockProvider.listManagedEvents.mockResolvedValue(managedEvents);
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const result = await runCleanup(
      mockProvider as unknown as CalendarProvider,
      repo,
      calendarExternalId,
      { dryRun: false },
    );

    expect(result.found).toBe(2);
    expect(result.deleted).toBe(2);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledTimes(2);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({
      calendarId: calendarExternalId,
      eventId: 'ev1',
    });
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({
      calendarId: calendarExternalId,
      eventId: 'ev2',
    });

    // Verify EventLinks are deleted from DB
    const linksAfter = await repo.getEventLinksByMappingId(syncMappingId);
    expect(linksAfter).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // AC: after cleanup, dry-run reports 0 events
  // -------------------------------------------------------------------------

  it('after normal cleanup, subsequent call sees 0 events', async () => {
    const managedEvents = [
      makeEvent({ id: 'ev1', summary: 'Busy', isCalcloakManaged: true }),
    ];
    mockProvider.listManagedEvents
      .mockResolvedValueOnce(managedEvents)
      .mockResolvedValueOnce([]);

    await runCleanup(
      mockProvider as unknown as CalendarProvider,
      repo,
      calendarExternalId,
      { dryRun: false },
    );

    // Second call (dry-run) should see 0
    const result = await runCleanup(
      mockProvider as unknown as CalendarProvider,
      repo,
      calendarExternalId,
      { dryRun: true },
    );

    expect(result.found).toBe(0);
    expect(result.deleted).toBe(0);
  });

  // -------------------------------------------------------------------------
  // AC: EventLink deletion per cleaned-up event
  // -------------------------------------------------------------------------

  it('deletes EventLink for events that have one; skips gracefully for orphans', async () => {
    await repo.createEventLink({
      syncMappingId,
      sourceEventId: 'src-ev1',
      destinationEventId: 'ev-with-link',
      sourceStart: '2026-03-01T10:00:00Z',
      sourceEnd: '2026-03-01T11:00:00Z',
      sourceStatus: 'confirmed',
    });

    const managedEvents = [
      makeEvent({ id: 'ev-with-link', summary: 'Busy', isCalcloakManaged: true }),
      makeEvent({ id: 'ev-orphan', summary: 'Busy', isCalcloakManaged: true }), // no EventLink
    ];
    mockProvider.listManagedEvents.mockResolvedValue(managedEvents);
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const result = await runCleanup(
      mockProvider as unknown as CalendarProvider,
      repo,
      calendarExternalId,
      { dryRun: false },
    );

    expect(result.deleted).toBe(2);

    // EventLink for ev-with-link should be gone
    const link = await repo.getEventLinkByDestinationId('ev-with-link');
    expect(link).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // AC: empty calendar exits cleanly with "No busy blocks found."
  // -------------------------------------------------------------------------

  it('returns found=0 when no managed events exist', async () => {
    mockProvider.listManagedEvents.mockResolvedValue([]);

    const result = await runCleanup(
      mockProvider as unknown as CalendarProvider,
      repo,
      calendarExternalId,
      { dryRun: false },
    );

    expect(result.found).toBe(0);
    expect(result.deleted).toBe(0);
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // AC: pagination — listManagedEvents handles >250 events (provider paginates internally)
  // -------------------------------------------------------------------------

  it('processes all events returned by listManagedEvents (pagination handled by provider)', async () => {
    // listManagedEvents in GoogleCalendarProvider already paginates internally;
    // the cleanup script just needs to process all returned events correctly.
    const manyEvents = Array.from({ length: 300 }, (_, i) =>
      makeEvent({ id: `ev-${String(i)}`, summary: 'Busy', isCalcloakManaged: true }),
    );
    mockProvider.listManagedEvents.mockResolvedValue(manyEvents);
    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const result = await runCleanup(
      mockProvider as unknown as CalendarProvider,
      repo,
      calendarExternalId,
      { dryRun: false },
    );

    expect(result.found).toBe(300);
    expect(result.deleted).toBe(300);
    expect(mockProvider.listManagedEvents).toHaveBeenCalledTimes(1);
    expect(mockProvider.listManagedEvents).toHaveBeenCalledWith({
      calendarId: calendarExternalId,
    });
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledTimes(300);
  });

  // -------------------------------------------------------------------------
  // AC: deleteBusyBlock error mid-loop — continues and counts only successes
  // -------------------------------------------------------------------------

  it('continues deleting remaining events when deleteBusyBlock throws mid-loop', async () => {
    const managedEvents = [
      makeEvent({ id: 'ev1', summary: 'Busy', isCalcloakManaged: true }),
      makeEvent({ id: 'ev2', summary: 'Busy', isCalcloakManaged: true }),
      makeEvent({ id: 'ev3', summary: 'Busy', isCalcloakManaged: true }),
    ];
    mockProvider.listManagedEvents.mockResolvedValue(managedEvents);

    // ev2 throws a transient network error; ev1 and ev3 succeed
    mockProvider.deleteBusyBlock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(undefined);

    const result = await runCleanup(
      mockProvider as unknown as CalendarProvider,
      repo,
      calendarExternalId,
      { dryRun: false },
    );

    // (a) loop continues — all 3 delete calls were attempted
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledTimes(3);
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({ calendarId: calendarExternalId, eventId: 'ev1' });
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({ calendarId: calendarExternalId, eventId: 'ev2' });
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledWith({ calendarId: calendarExternalId, eventId: 'ev3' });

    // (b) count reflects only successfully deleted events (ev1 and ev3)
    expect(result.found).toBe(3);
    expect(result.deleted).toBe(2);
  });

  // -------------------------------------------------------------------------
  // AC: dry-run with 0 events
  // -------------------------------------------------------------------------

  it('dry-run with 0 events returns found=0, deleted=0', async () => {
    mockProvider.listManagedEvents.mockResolvedValue([]);

    const result = await runCleanup(
      mockProvider as unknown as CalendarProvider,
      repo,
      calendarExternalId,
      { dryRun: true },
    );

    expect(result.found).toBe(0);
    expect(result.deleted).toBe(0);
    expect(mockProvider.deleteBusyBlock).not.toHaveBeenCalled();
  });
});
