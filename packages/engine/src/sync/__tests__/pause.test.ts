import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { runSyncMapping } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

describe('Q3: mapping pause — engine guard and eligibility', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    vi.useFakeTimers();
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    mapping = await createTestMapping(repo);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ── engine guard ──────────────────────────────────────────────────────────

  it('runSyncMapping skips a paused mapping and returns zero-count result', async () => {
    const paused: SyncMappingWithCalendars = { ...mapping, pausedAt: '2026-01-01T00:00:00.000Z' };

    const result = await runSyncMapping(
      paused,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);
    expect(result.deleted).toBe(0);
    expect(result.errors).toBe(0);
    // Engine must NOT have called any provider method
    expect(mockProvider.listEvents).not.toHaveBeenCalled();
    expect(mockProvider.createBusyBlock).not.toHaveBeenCalled();
  });

  it('runSyncMapping does not skip an active (pausedAt=null) mapping', async () => {
    expect(mapping.pausedAt).toBeNull();

    mockProvider.listEvents.mockResolvedValue({
      events: [makeEvent({ id: 'ev-1' })],
      nextSyncToken: 'tok',
      nextPageToken: null,
    });
    mockProvider.createBusyBlock.mockResolvedValue('dst-ev-1');

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(mockProvider.listEvents).toHaveBeenCalled();
    expect(result.created).toBeGreaterThanOrEqual(0); // sync ran
  });

  // ── eligibility helper (getMappingsWithCalendars) ─────────────────────────

  it('getMappingsWithCalendars excludes paused mappings', async () => {
    await repo.pauseSyncMapping(mapping.id);

    const eligible = await repo.getMappingsWithCalendars();
    expect(eligible.find(m => m.id === mapping.id)).toBeUndefined();
  });

  it('getMappingsWithCalendars includes active (unpaused) mappings', async () => {
    const eligible = await repo.getMappingsWithCalendars();
    expect(eligible.find(m => m.id === mapping.id)).toBeDefined();
  });

  it('getMappingsWithCalendars shows mapping again after unpause', async () => {
    await repo.pauseSyncMapping(mapping.id);
    await repo.unpauseSyncMapping(mapping.id);

    const eligible = await repo.getMappingsWithCalendars();
    const found = eligible.find(m => m.id === mapping.id);
    expect(found).toBeDefined();
    expect(found?.pausedAt).toBeNull();
  });

  // ── pauseSyncMapping ──────────────────────────────────────────────────────

  it('pauseSyncMapping sets pausedAt timestamp', async () => {
    const before = Date.now();
    const result = await repo.pauseSyncMapping(mapping.id);
    const after = Date.now();

    expect(result).toBeDefined();
    expect(result!.pausedAt).not.toBeNull();
    const ts = new Date(result!.pausedAt!).getTime();
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });

  it('pauseSyncMapping is idempotent — second call returns undefined (already paused)', async () => {
    await repo.pauseSyncMapping(mapping.id);
    const second = await repo.pauseSyncMapping(mapping.id);
    expect(second).toBeUndefined();
  });

  it('pauseSyncMapping returns undefined for a deleted mapping', async () => {
    await repo.softDeleteSyncMapping(mapping.id);
    const result = await repo.pauseSyncMapping(mapping.id);
    expect(result).toBeUndefined();
  });

  // ── unpauseSyncMapping ────────────────────────────────────────────────────

  it('unpauseSyncMapping clears pausedAt', async () => {
    await repo.pauseSyncMapping(mapping.id);
    const result = await repo.unpauseSyncMapping(mapping.id);

    expect(result).toBeDefined();
    expect(result!.pausedAt).toBeNull();
  });

  it('unpauseSyncMapping is idempotent — returns row even if not paused', async () => {
    // Mapping is not paused; unpause should still return the row
    const result = await repo.unpauseSyncMapping(mapping.id);
    expect(result).toBeDefined();
    expect(result!.pausedAt).toBeNull();
  });

  it('unpauseSyncMapping returns undefined for a deleted mapping', async () => {
    await repo.softDeleteSyncMapping(mapping.id);
    const result = await repo.unpauseSyncMapping(mapping.id);
    expect(result).toBeUndefined();
  });

  it('unpauseSyncMapping does not clear syncToken', async () => {
    // Verify that unpause doesn't touch the source calendar syncToken
    const tokenBefore = mapping.sourceCalendar.syncToken;
    await repo.pauseSyncMapping(mapping.id);
    await repo.unpauseSyncMapping(mapping.id);

    const srcCal = await repo.getCalendarById(mapping.sourceCalendar.id);
    expect(srcCal?.syncToken).toBe(tokenBefore);
  });
});
