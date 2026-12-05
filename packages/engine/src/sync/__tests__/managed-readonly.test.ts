/**
 * Q1 — Managed busy blocks are READ-ONLY.
 *
 * The engine restores deleted blocks and reverts manual edits on next sync.
 * "Absence is not intent" — always restore; never treat a missing/edited block
 * as a user signal.
 *
 * Scenario families tested:
 * D.1/D.2  — dest block deleted → recreated (restore-on-delete)
 * D.13–D.27 — dest block drifted from template → reverted
 *   - title renamed → reverted
 *   - time dragged → reverted
 *   - transparency flipped to free → reverted to opaque
 *   - description added → cleared
 *   - location added → cleared
 *   - attendees added → cleared
 *   - conferencing added → cleared
 *   - color changed → cleared
 *   - custom reminders added → cleared (Google)
 *   - MS categories added → cleared
 * clean block → no API write (no needless PATCH)
 * source-absent + link → reconciliation still deletes (Q1 does not resurrect source-gone blocks)
 * reverse-direction tampering reverted too
 * 404→recreate in incremental update path
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { NotFoundError } from '../../providers/errors.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider, CalendarEvent } from '../../providers/types.js';
import { runDirectionalSync, runInitialSync } from '../engine.js';
import type { SyncConfig } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a correctly-formed managed busy block (template-clean). */
function makeManagedBlock(sourceEventId: string, overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return makeEvent({
    id: `managed-${sourceEventId}`,
    summary: 'Busy',
    transparency: 'opaque',
    isCalcloakManaged: true,
    sourceEventId,
    description: null,
    location: null,
    hasAttendees: false,
    hasConferencing: false,
    colorId: null,
    hasCustomReminders: false,
    msCategories: [],
    ...overrides,
  });
}

/** Seed a forward EventLink. */
async function seedLink(
  repo: ReturnType<typeof createRepository>,
  mappingId: string,
  sourceEventId: string,
  destEventId: string,
  direction = 'forward',
): Promise<void> {
  await repo.createEventLink({
    syncMappingId: mappingId,
    sourceEventId,
    destinationEventId: destEventId,
    sourceStart: '2099-12-01T10:00:00Z',
    sourceEnd: '2099-12-01T11:00:00Z',
    sourceStatus: 'confirmed',
    recurringEventId: null,
    direction,
  });
}

function makeZeroResult() {
  return { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };
}

// ---------------------------------------------------------------------------
// Window-refresh restore/revert tests (runInitialSync path)
// ---------------------------------------------------------------------------

describe('Q1: window-refresh restore-on-delete (dest block missing, source present)', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;
  let config: SyncConfig;
  const cycleStart = new Date('2099-01-01T00:00:00Z');

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    const rawMapping = await createTestMapping(repo);
    await repo.updateCalendarSyncToken(rawMapping.sourceCalendar.id, null);
    const freshSrc = (await repo.getCalendarById(rawMapping.sourceCalendar.id))!;
    mapping = { ...rawMapping, sourceCalendar: freshSrc };
    config = makeDefaultConfig();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // D.1: dest block deleted, source still in window → recreate and repoint link
  it('D.1: restores a deleted dest block when source event is still present', async () => {
    const sourceEvent = makeEvent({ id: 'src-event-1' });

    // EventLink already exists (link was created in a previous cycle)
    await seedLink(repo, mapping.id, 'src-event-1', 'old-dest-id');

    // listEvents returns the source event (still in window)
    mockProvider.listEvents.mockResolvedValue({
      events: [sourceEvent],
      nextSyncToken: 'token-after-refresh',
      nextPageToken: null,
    });

    // listManagedEvents returns EMPTY (dest block was deleted by user)
    mockProvider.listManagedEvents.mockResolvedValue([]);

    mockProvider.createBusyBlock.mockResolvedValue('new-dest-id');

    const result = makeZeroResult();
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      config,
      cycleStart,
    );

    // Must have created a new busy block
    expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();
    const createCall = mockProvider.createBusyBlock.mock.calls as unknown as [{ calendarId: string; sourceEventId?: string }][];
    expect(createCall[0]?.[0]?.calendarId).toBe(mapping.destinationCalendar.externalId);

    // EventLink must be repointed to the new dest id
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'src-event-1', 'forward');
    expect(link).toBeDefined();
    expect(link!.destinationEventId).toBe('new-dest-id');

    expect(result.restored).toBe(1);
    expect(result.created).toBe(0); // not a new create — restored
    expect(result.errors).toBe(0);
  });

  // D.2: same as D.1 but for a reverse-direction link
  it('D.2: restores a deleted dest block for reverse direction', async () => {
    // Make a bidirectional mapping with a reverse link
    const rawMapping = await createTestMapping(repo);
    await repo.updateCalendarSyncToken(rawMapping.sourceCalendar.id, null);
    const freshSrc = (await repo.getCalendarById(rawMapping.sourceCalendar.id))!;
    const biMapping: SyncMappingWithCalendars = { ...rawMapping, sourceCalendar: freshSrc, bidirectional: true };

    // Seed a reverse EventLink
    await repo.createEventLink({
      syncMappingId: biMapping.id,
      sourceEventId: 'rev-source-1',
      destinationEventId: 'rev-old-dest',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: null,
      direction: 'reverse',
    });

    const revSourceEvent = makeEvent({ id: 'rev-source-1' });

    // For reverse: readCalendar = destination, writeCalendar = source
    mockProvider.listEvents.mockResolvedValue({
      events: [revSourceEvent],
      nextSyncToken: 'rev-token',
      nextPageToken: null,
    });
    mockProvider.listManagedEvents.mockResolvedValue([]); // dest (=source cal for forward) block deleted

    mockProvider.createBusyBlock.mockResolvedValue('rev-new-dest');

    const result = makeZeroResult();
    await runInitialSync(
      biMapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      config,
      cycleStart,
      'reverse',
    );

    expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();

    const link = await repo.getEventLinkBySourceIdAndDirection(biMapping.id, 'rev-source-1', 'reverse');
    expect(link).toBeDefined();
    expect(link!.destinationEventId).toBe('rev-new-dest');
    expect(result.restored).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Window-refresh revert-on-drift tests
// ---------------------------------------------------------------------------

describe('Q1: window-refresh revert-on-drift (dest block drifted from template)', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;
  let config: SyncConfig;
  const cycleStart = new Date('2099-01-01T00:00:00Z');

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    const rawMapping = await createTestMapping(repo);
    await repo.updateCalendarSyncToken(rawMapping.sourceCalendar.id, null);
    const freshSrc = (await repo.getCalendarById(rawMapping.sourceCalendar.id))!;
    mapping = { ...rawMapping, sourceCalendar: freshSrc };
    config = makeDefaultConfig();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  async function runWithDriftedBlock(driftedBlock: CalendarEvent) {
    const sourceEvent = makeEvent({ id: 'src-event-1' });
    await seedLink(repo, mapping.id, 'src-event-1', driftedBlock.id);

    mockProvider.listEvents.mockResolvedValue({
      events: [sourceEvent],
      nextSyncToken: 'token',
      nextPageToken: null,
    });
    mockProvider.listManagedEvents.mockResolvedValue([driftedBlock]);

    const result = makeZeroResult();
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      config,
      cycleStart,
    );
    return result;
  }

  it('title renamed → reverted via updateBusyBlock', async () => {
    const drifted = makeManagedBlock('src-event-1', { summary: 'Team Standup' });
    const result = await runWithDriftedBlock(drifted);

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(result.reverted).toBe(1);
    expect(result.errors).toBe(0);
  });

  it('time dragged (start/end changed) → reverted via updateBusyBlock with SOURCE times', async () => {
    // Source event times are 10:00–11:00 (from makeEvent default / seedLink).
    // The drifted block was dragged to 14:00–15:00.
    // The revert call MUST use the SOURCE event's times (10:00–11:00), not the block's.
    const drifted = makeManagedBlock('src-event-1', {
      start: { dateTime: '2099-12-01T14:00:00Z' }, // moved from 10:00 to 14:00
      end: { dateTime: '2099-12-01T15:00:00Z' },
    });
    const result = await runWithDriftedBlock(drifted);

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    const updateCall = mockProvider.updateBusyBlock.mock.calls as unknown as [{ start: { dateTime?: string }; end: { dateTime?: string } }][];
    // Must use the SOURCE event's times, not the drifted block's times
    expect((updateCall[0]?.[0]?.start as { dateTime: string }).dateTime).toBe('2099-12-01T10:00:00Z');
    expect((updateCall[0]?.[0]?.end as { dateTime: string }).dateTime).toBe('2099-12-01T11:00:00Z');
    expect(result.reverted).toBe(1);
  });

  it('transparency flipped to free → reverted to opaque', async () => {
    const drifted = makeManagedBlock('src-event-1', { transparency: 'transparent' });
    const result = await runWithDriftedBlock(drifted);

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(result.reverted).toBe(1);
  });

  it('description added → cleared via updateBusyBlock', async () => {
    const drifted = makeManagedBlock('src-event-1', { description: 'Do not attend' });
    const result = await runWithDriftedBlock(drifted);

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(result.reverted).toBe(1);
  });

  it('location added → cleared via updateBusyBlock', async () => {
    const drifted = makeManagedBlock('src-event-1', { location: 'Conference Room A' });
    const result = await runWithDriftedBlock(drifted);

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(result.reverted).toBe(1);
  });

  it('attendees added → cleared via updateBusyBlock', async () => {
    const drifted = makeManagedBlock('src-event-1', { hasAttendees: true });
    const result = await runWithDriftedBlock(drifted);

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(result.reverted).toBe(1);
  });

  it('conferencing link added → cleared via updateBusyBlock', async () => {
    const drifted = makeManagedBlock('src-event-1', { hasConferencing: true });
    const result = await runWithDriftedBlock(drifted);

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(result.reverted).toBe(1);
  });

  it('color changed → cleared via updateBusyBlock', async () => {
    const drifted = makeManagedBlock('src-event-1', { colorId: '11' });
    const result = await runWithDriftedBlock(drifted);

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(result.reverted).toBe(1);
  });

  it('custom reminders added → cleared via updateBusyBlock', async () => {
    const drifted = makeManagedBlock('src-event-1', { hasCustomReminders: true });
    const result = await runWithDriftedBlock(drifted);

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(result.reverted).toBe(1);
  });

  it('MS categories added → cleared via updateBusyBlock', async () => {
    const drifted = makeManagedBlock('src-event-1', { msCategories: ['Important', 'Work'] });
    const result = await runWithDriftedBlock(drifted);

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(result.reverted).toBe(1);
  });

  it('CLEAN block → no API write (no needless PATCH)', async () => {
    const cleanBlock = makeManagedBlock('src-event-1');
    const result = await runWithDriftedBlock(cleanBlock);

    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(result.reverted).toBe(0);
    expect(result.restored).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it('reverse-direction tampering is also reverted', async () => {
    const rawMapping = await createTestMapping(repo);
    await repo.updateCalendarSyncToken(rawMapping.sourceCalendar.id, null);
    const freshSrc = (await repo.getCalendarById(rawMapping.sourceCalendar.id))!;
    const biMapping: SyncMappingWithCalendars = { ...rawMapping, sourceCalendar: freshSrc, bidirectional: true };

    // Seed a reverse link
    await repo.createEventLink({
      syncMappingId: biMapping.id,
      sourceEventId: 'rev-source-2',
      destinationEventId: 'managed-rev-source-2',
      sourceStart: '2099-12-01T10:00:00Z',
      sourceEnd: '2099-12-01T11:00:00Z',
      sourceStatus: 'confirmed',
      recurringEventId: null,
      direction: 'reverse',
    });

    const revSourceEvent = makeEvent({ id: 'rev-source-2' });
    const driftedBlock = makeManagedBlock('rev-source-2', { summary: 'Hacked Title' });

    mockProvider.listEvents.mockResolvedValue({
      events: [revSourceEvent],
      nextSyncToken: 'rev-token',
      nextPageToken: null,
    });
    mockProvider.listManagedEvents.mockResolvedValue([driftedBlock]);

    const result = makeZeroResult();
    await runInitialSync(
      biMapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      config,
      cycleStart,
      'reverse',
    );

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(result.reverted).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Reconciliation complementarity: source-absent → still deleted (Q1 does not resurrect)
// ---------------------------------------------------------------------------

describe('Q1: reconciliation still deletes when source event is absent (Q1 does not resurrect source-gone blocks)', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    const rawMapping = await createTestMapping(repo);
    await repo.updateCalendarSyncToken(rawMapping.sourceCalendar.id, null);
    const freshSrc = (await repo.getCalendarById(rawMapping.sourceCalendar.id))!;
    mapping = { ...rawMapping, sourceCalendar: freshSrc };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('source absent + link exists → reconciliation deletes the link (not a Q1 restore)', async () => {
    // Use a cycleStart that puts the seeded links (sourceStart 2099-12-01) within the window.
    // seedLink hardcodes sourceStart = '2099-12-01T10:00:00Z'; 90-day window from Nov 15 covers it.
    const localCycleStart = new Date('2099-11-15T00:00:00Z');

    // Seed link for a source event that no longer exists
    await seedLink(repo, mapping.id, 'gone-event', 'managed-gone-event');

    // Seed a second link whose source event IS still present so the reconciliation ratio gate
    // doesn't fire (1 candidate / 2 total = 0.5 < RECONCILIATION_GATE_RATIO=0.80).
    // The reconciliation empty-response guard also requires seenSourceEventIds.size > 0.
    await seedLink(repo, mapping.id, 'present-event', 'managed-present-event');

    const presentSourceEvent = makeEvent({ id: 'present-event' });
    mockProvider.listEvents.mockResolvedValue({
      events: [presentSourceEvent],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    // listManagedEvents returns both managed blocks.
    // The gone-event block is there (dest wasn't cleaned up yet — that's reconciliation's job).
    // The present-event block must be returned so Q1 drift-detection skips it (not restore).
    const managedGone = makeManagedBlock('gone-event', { id: 'managed-gone-event' });
    const managedPresent = makeManagedBlock('present-event', {
      id: 'managed-present-event',
      start: presentSourceEvent.start,
      end: presentSourceEvent.end,
    });
    mockProvider.listManagedEvents.mockResolvedValue([managedGone, managedPresent]);

    mockProvider.deleteBusyBlock.mockResolvedValue(undefined);

    const result = makeZeroResult();
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      makeDefaultConfig(),
      localCycleStart,
    );

    // Reconciliation should have deleted only the gone-event block (not present-event)
    expect(mockProvider.deleteBusyBlock).toHaveBeenCalledOnce();
    const deleteCall = mockProvider.deleteBusyBlock.mock.calls as unknown as [{ calendarId: string; eventId: string }][];
    expect(deleteCall[0]?.[0]?.eventId).toBe('managed-gone-event');
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(1);
    expect(result.restored).toBe(0);

    // gone-event EventLink must be gone
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'gone-event', 'forward');
    expect(link).toBeUndefined();
    // present-event link must still exist
    const presentLink = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'present-event', 'forward');
    expect(presentLink).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Incremental update path: 404→recreate (restore-on-delete)
// ---------------------------------------------------------------------------

describe('Q1: incremental update path — 404 from updateBusyBlock triggers recreate', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;
  const cycleStart = new Date('2099-01-01T00:00:00Z');

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    mapping = await createTestMapping(repo, { sourceSyncToken: 'incremental-token' });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('D.1 incremental: updateBusyBlock throws NotFoundError → recreates and repoints link', async () => {
    // Seed an existing link
    await seedLink(repo, mapping.id, 'src-event-inc', 'old-dest-inc');

    // Incremental update: source event changed its time
    const updatedEvent = makeEvent({
      id: 'src-event-inc',
      start: { dateTime: '2099-12-01T14:00:00Z' },
      end: { dateTime: '2099-12-01T15:00:00Z' },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [updatedEvent],
      nextSyncToken: 'new-inc-token',
      nextPageToken: null,
    });

    // updateBusyBlock throws NotFoundError (dest block was deleted by user)
    mockProvider.updateBusyBlock.mockRejectedValueOnce(new NotFoundError('old-dest-inc'));
    mockProvider.createBusyBlock.mockResolvedValueOnce('new-dest-inc');

    const result = makeZeroResult();
    await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      'incremental-token',
      'forward',
      mapping.id,
      repo,
      result,
      makeDefaultConfig(),
      cycleStart,
    );

    // Should have tried update, then created new block
    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();

    // Link must be repointed
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'src-event-inc', 'forward');
    expect(link).toBeDefined();
    expect(link!.destinationEventId).toBe('new-dest-inc');
    expect(link!.sourceStart).toBe('2099-12-01T14:00:00Z');

    expect(result.restored).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.errors).toBe(0);
  });

  it('non-404 errors from updateBusyBlock are still propagated (not swallowed)', async () => {
    await seedLink(repo, mapping.id, 'src-event-500', 'dest-event-500');

    const updatedEvent = makeEvent({
      id: 'src-event-500',
      start: { dateTime: '2099-12-01T14:00:00Z' },
      end: { dateTime: '2099-12-01T15:00:00Z' },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [updatedEvent],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    const serverError = new Error('Internal server error');
    mockProvider.updateBusyBlock.mockRejectedValueOnce(serverError);

    const result = makeZeroResult();
    await runDirectionalSync(
      mapping.sourceCalendar,
      mapping.destinationCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      'incremental-token',
      'forward',
      mapping.id,
      repo,
      result,
      makeDefaultConfig(),
      cycleStart,
    );

    // Error should be counted, not swallowed
    expect(result.errors).toBe(1);
    expect(result.restored).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// hasDrift logic: idempotency of an already-correct block
// ---------------------------------------------------------------------------

describe('Q1: drift detection edge cases', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;
  const cycleStart = new Date('2099-01-01T00:00:00Z');

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    const rawMapping = await createTestMapping(repo);
    await repo.updateCalendarSyncToken(rawMapping.sourceCalendar.id, null);
    const freshSrc = (await repo.getCalendarById(rawMapping.sourceCalendar.id))!;
    mapping = { ...rawMapping, sourceCalendar: freshSrc };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calling runInitialSync twice on a clean block only skips (no double-patch)', async () => {
    const cleanBlock = makeManagedBlock('src-event-idempotent');
    await seedLink(repo, mapping.id, 'src-event-idempotent', cleanBlock.id);

    const sourceEvent = makeEvent({ id: 'src-event-idempotent' });
    mockProvider.listEvents.mockResolvedValue({
      events: [sourceEvent],
      nextSyncToken: 'token',
      nextPageToken: null,
    });
    mockProvider.listManagedEvents.mockResolvedValue([cleanBlock]);

    const result1 = makeZeroResult();
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result1,
      makeDefaultConfig(),
      cycleStart,
    );

    const result2 = makeZeroResult();
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result2,
      makeDefaultConfig(),
      cycleStart,
    );

    // Zero provider writes across both calls
    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(result1.reverted + result2.reverted).toBe(0);
    expect(result1.restored + result2.restored).toBe(0);
    expect(result1.skipped + result2.skipped).toBe(2);
  });

  it('same instant in different ISO encodings (Z vs +00:00) is NOT treated as drift', async () => {
    // Source event uses compact UTC "Z" suffix; managed block uses "+00:00" offset —
    // different string representations of the same instant.  hasDrift must not fire.
    const sourceEvent = makeEvent({
      id: 'src-format-norm',
      start: { dateTime: '2099-12-01T10:00:00Z' },
      end: { dateTime: '2099-12-01T11:00:00Z' },
    });
    const cleanBlock = makeManagedBlock('src-format-norm', {
      start: { dateTime: '2099-12-01T10:00:00.000+00:00' },
      end: { dateTime: '2099-12-01T11:00:00.000+00:00' },
    });

    await seedLink(repo, mapping.id, 'src-format-norm', cleanBlock.id);
    mockProvider.listEvents.mockResolvedValue({
      events: [sourceEvent],
      nextSyncToken: 'token',
      nextPageToken: null,
    });
    mockProvider.listManagedEvents.mockResolvedValue([cleanBlock]);

    const result = makeZeroResult();
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      makeDefaultConfig(),
      cycleStart,
    );

    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(result.reverted).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it('undefined drift fields do not trigger a false-positive revert', async () => {
    // A managed block with no drift fields set (all undefined) — should be treated as clean
    const blockWithUndefinedFields = makeEvent({
      id: 'managed-undef',
      summary: 'Busy',
      transparency: 'opaque',
      isCalcloakManaged: true,
      sourceEventId: 'src-event-undef',
      // All drift fields are undefined (not set by provider)
    });

    await seedLink(repo, mapping.id, 'src-event-undef', 'managed-undef');
    const sourceEvent = makeEvent({ id: 'src-event-undef' });

    mockProvider.listEvents.mockResolvedValue({
      events: [sourceEvent],
      nextSyncToken: 'token',
      nextPageToken: null,
    });
    mockProvider.listManagedEvents.mockResolvedValue([blockWithUndefinedFields]);

    const result = makeZeroResult();
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      makeDefaultConfig(),
      cycleStart,
    );

    // No spurious revert
    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();
    expect(result.reverted).toBe(0);
    expect(result.skipped).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Anti-loop: Microsoft clean block (simulated Graph defaults) must not trigger revert
// ---------------------------------------------------------------------------

describe('Q1: Microsoft anti-loop — clean block with Graph-default fields must not trigger revert', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;
  let config: SyncConfig;
  const cycleStart = new Date('2099-01-01T00:00:00Z');

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    const rawMapping = await createTestMapping(repo);
    await repo.updateCalendarSyncToken(rawMapping.sourceCalendar.id, null);
    const freshSrc = (await repo.getCalendarById(rawMapping.sourceCalendar.id))!;
    mapping = { ...rawMapping, sourceCalendar: freshSrc };
    config = makeDefaultConfig();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('MS block with Graph defaults (empty categories, null colorId, no online meeting) → no updateBusyBlock call', async () => {
    // Simulates a block exactly as createBusyBlock sets it (clean-state values).
    // categories=[], colorId=null, hasConferencing=false — these are the Graph-default
    // fields that caused the permanent PATCH loop before the fix.
    const cleanMsBlock = makeManagedBlock('src-ms-1', {
      // All drift-checked fields at their clean-state values
      description: null,
      location: null,
      hasAttendees: false,
      hasConferencing: false,
      colorId: null,
      hasCustomReminders: false,
      msCategories: [],
    });
    await seedLink(repo, mapping.id, 'src-ms-1', cleanMsBlock.id);

    const sourceEvent = makeEvent({ id: 'src-ms-1' });
    mockProvider.listEvents.mockResolvedValue({
      events: [sourceEvent],
      nextSyncToken: 'token',
      nextPageToken: null,
    });
    mockProvider.listManagedEvents.mockResolvedValue([cleanMsBlock]);

    const result = makeZeroResult();
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result,
      config,
      cycleStart,
    );

    // Anti-loop invariant: a just-created block must never trigger a revert
    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
    expect(result.reverted).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it('MS block with non-empty categories → reverted, then second cycle with clean block → no second revert', async () => {
    // First cycle: block has categories added → revert fires
    const driftedBlock = makeManagedBlock('src-ms-2', {
      msCategories: ['Work'],
    });
    await seedLink(repo, mapping.id, 'src-ms-2', driftedBlock.id);

    const sourceEvent = makeEvent({ id: 'src-ms-2' });
    mockProvider.listEvents.mockResolvedValue({
      events: [sourceEvent],
      nextSyncToken: 'token',
      nextPageToken: null,
    });
    mockProvider.listManagedEvents.mockResolvedValue([driftedBlock]);

    const result1 = makeZeroResult();
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result1,
      config,
      cycleStart,
    );

    expect(mockProvider.updateBusyBlock).toHaveBeenCalledOnce();
    expect(result1.reverted).toBe(1);

    // Second cycle: block is now clean (as it would be after a successful revert)
    vi.clearAllMocks();
    const cleanBlock = makeManagedBlock('src-ms-2', {
      msCategories: [],
      colorId: null,
      hasConferencing: false,
    });
    mockProvider.listEvents.mockResolvedValue({
      events: [sourceEvent],
      nextSyncToken: 'token2',
      nextPageToken: null,
    });
    mockProvider.listManagedEvents.mockResolvedValue([cleanBlock]);

    const result2 = makeZeroResult();
    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      result2,
      config,
      cycleStart,
    );

    // Reverted block is now clean — no second revert
    expect(mockProvider.updateBusyBlock).not.toHaveBeenCalled();
    expect(result2.reverted).toBe(0);
    expect(result2.skipped).toBe(1);
  });
});
