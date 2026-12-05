/**
 * Regression tests: soft-delete filter missing across repository reads.
 *
 * Scenario coverage:
 *   - O.* (system-operational): scheduler / poller skip soft-deleted accounts and mappings
 *   - M.* (mapping-config): upsertSyncMapping allows re-creation after prior soft-delete
 *   - A.* (account-oauth): getAccountById returns undefined for soft-deleted account (webhook safety)
 */

import { describe, expect, it } from 'vitest';

import { createTestSetup, createTestMapping } from '../sync/__tests__/helpers.js';
import { whereMappingSyncEligible } from './repository.js';

describe('soft-delete filter — repository (in-memory mock)', () => {
  // ─── Scenario O.1 ─ scheduler / poller account selection ─────────────────

  describe('getAllAccounts — skips soft-deleted accounts', () => {
    it('does not return a soft-deleted account (O.1)', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount({
        provider: 'google',
        email: 'user@example.com',
        accessToken: 'tok',
        refreshToken: 'ref',
        tokenExpiry: 9999,
        userId: 'user-PLACEHOLDER',
        providerAccountId: 'test-oid',
        providerTenantId: '',
      });
      await repo.softDeleteAccount(account.id);

      const all = await repo.getAllAccounts();
      expect(all).toHaveLength(0);
    });

    it('returns live accounts and omits soft-deleted ones', async () => {
      const { repo } = createTestSetup();
      await repo.upsertAccount({
        provider: 'google',
        email: 'live@example.com',
        accessToken: 'tok',
        refreshToken: 'ref',
        tokenExpiry: 9999,
        userId: 'user-live',
        providerAccountId: 'oid-live',
        providerTenantId: '',
      });
      const dead = await repo.upsertAccount({
        provider: 'google',
        email: 'dead@example.com',
        accessToken: 'tok',
        refreshToken: 'ref',
        tokenExpiry: 9999,
        userId: 'user-dead',
        providerAccountId: 'oid-dead',
        providerTenantId: '',
      });
      await repo.softDeleteAccount(dead.id);

      const all = await repo.getAllAccounts();
      expect(all).toHaveLength(1);
      expect(all[0]?.email).toBe('live@example.com');
    });
  });

  describe('getAccountsByUserId — skips soft-deleted accounts', () => {
    it('returns empty list when the only account is soft-deleted (O.1)', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount({
        provider: 'google',
        email: 'user@example.com',
        accessToken: 'tok',
        refreshToken: 'ref',
        tokenExpiry: 9999,
        userId: 'user-PLACEHOLDER',
        providerAccountId: 'test-oid',
        providerTenantId: '',
      });
      await repo.softDeleteAccount(account.id);

      const accounts = await repo.getAccountsByUserId('user-1');
      expect(accounts).toHaveLength(0);
    });

    // soft-deleted needs_reauth account must not surface in reauth listings
    it('does not return a soft-deleted needs_reauth account (W2)', async () => {
      const { repo, store } = createTestSetup();
      const account = await repo.upsertAccount({
        provider: 'google',
        email: 'reauth@example.com',
        accessToken: 'tok',
        refreshToken: 'ref',
        tokenExpiry: 9999,
        userId: 'user-PLACEHOLDER',
        providerAccountId: 'test-oid',
        providerTenantId: '',
      });
      // Mark as needs_reauth then soft-delete — simulates a decommissioned account
      store.accounts.set(account.id, { ...account, status: 'needs_reauth', deletedAt: new Date().toISOString() });

      const result = await repo.getAccountsByUserId('user-1');
      expect(result).toHaveLength(0);
    });
  });

  describe('getAccountById — skips soft-deleted accounts', () => {
    it('returns undefined for a soft-deleted account (A.* / webhook handler safety)', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount({
        provider: 'google',
        email: 'user@example.com',
        accessToken: 'tok',
        refreshToken: 'ref',
        tokenExpiry: 9999,
        userId: 'user-PLACEHOLDER',
        providerAccountId: 'test-oid',
        providerTenantId: '',
      });
      await repo.softDeleteAccount(account.id);

      const found = await repo.getAccountById(account.id);
      expect(found).toBeUndefined();
    });
  });

  // ─── Scenario O.2 ─ poller mapping selection ─────────────────────────────

  describe('getMappingsWithCalendars — skips soft-deleted mappings', () => {
    it('does not return a soft-deleted mapping (O.2)', async () => {
      const { repo } = createTestSetup();
      const mapping = await createTestMapping(repo, { sourceSyncToken: 'tok' });
      await repo.softDeleteSyncMapping(mapping.id);

      const all = await repo.getMappingsWithCalendars();
      expect(all).toHaveLength(0);
    });

    it('returns live mappings and omits soft-deleted ones', async () => {
      const { repo } = createTestSetup();
      const live = await createTestMapping(repo, { sourceSyncToken: 'tok' });

      // Create a second account+mapping (distinct identity), then soft-delete it
      const deadAccount = await repo.upsertAccount({
        provider: 'google',
        email: 'dead@example.com',
        accessToken: 'tok',
        refreshToken: 'ref',
        tokenExpiry: 9999,
        userId: 'other-user',
        providerAccountId: 'dead-oid',
        providerTenantId: '',
      });
      const deadSrc = await repo.upsertCalendar({ accountId: deadAccount.id, externalId: 'dead-src', name: 'Dead Src' });
      const deadDst = await repo.upsertCalendar({ accountId: deadAccount.id, externalId: 'dead-dst', name: 'Dead Dst' });
      const dead = await repo.upsertSyncMapping(deadSrc.id, deadDst.id);
      await repo.softDeleteSyncMapping(dead.id);

      const all = await repo.getMappingsWithCalendars();
      expect(all).toHaveLength(1);
      expect(all[0]?.id).toBe(live.id);
    });
  });

  // ─── Scenario O.3 ─ paused mapping excluded from eligible set ────────────

  describe('getMappingsWithCalendars — skips paused mappings', () => {
    it('does not return a paused mapping (O.3)', async () => {
      const { repo } = createTestSetup();
      const mapping = await createTestMapping(repo, { sourceSyncToken: 'tok' });
      await repo.pauseSyncMapping(mapping.id);

      const all = await repo.getMappingsWithCalendars();
      expect(all).toHaveLength(0);
    });

    it('returns the mapping again after unpause', async () => {
      const { repo } = createTestSetup();
      const mapping = await createTestMapping(repo, { sourceSyncToken: 'tok' });
      await repo.pauseSyncMapping(mapping.id);
      await repo.unpauseSyncMapping(mapping.id);

      const all = await repo.getMappingsWithCalendars();
      expect(all).toHaveLength(1);
      expect(all[0]?.id).toBe(mapping.id);
    });
  });

  // ─── Scenario M.1 ─ upsertSyncMapping re-creation after soft-delete ──────

  describe('upsertSyncMapping — allows re-creation after soft-delete (M.1)', () => {
    it('creates a new row when the previous one was soft-deleted', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount({
        provider: 'google',
        email: 'user@example.com',
        accessToken: 'tok',
        refreshToken: 'ref',
        tokenExpiry: 9999,
        userId: 'user-PLACEHOLDER',
        providerAccountId: 'test-oid',
        providerTenantId: '',
      });
      const srcCal = await repo.upsertCalendar({ accountId: account.id, externalId: 'src', name: 'Src' });
      const dstCal = await repo.upsertCalendar({ accountId: account.id, externalId: 'dst', name: 'Dst' });

      const original = await repo.upsertSyncMapping(srcCal.id, dstCal.id);
      await repo.softDeleteSyncMapping(original.id);

      // Re-creation: the old deleted row must NOT be returned
      const recreated = await repo.upsertSyncMapping(srcCal.id, dstCal.id);
      expect(recreated.id).not.toBe(original.id);
      expect(recreated.deletedAt).toBeNull();

      // The new live row is visible to the poller via getMappingsWithCalendars
      const visible = await repo.getMappingsWithCalendars();
      expect(visible).toHaveLength(1);
      expect(visible[0]?.id).toBe(recreated.id);
    });
  });

  // ─── Scenario M.2 ─ getSyncMappingByCalendars skips deleted mappings ──────

  describe('getSyncMappingByCalendars — skips soft-deleted mappings (M.2)', () => {
    it('returns undefined when the matching mapping is soft-deleted', async () => {
      const { repo } = createTestSetup();
      const account = await repo.upsertAccount({
        provider: 'google',
        email: 'user@example.com',
        accessToken: 'tok',
        refreshToken: 'ref',
        tokenExpiry: 9999,
        userId: 'user-PLACEHOLDER',
        providerAccountId: 'test-oid',
        providerTenantId: '',
      });
      const srcCal = await repo.upsertCalendar({ accountId: account.id, externalId: 'src', name: 'Src' });
      const dstCal = await repo.upsertCalendar({ accountId: account.id, externalId: 'dst', name: 'Dst' });

      const mapping = await repo.upsertSyncMapping(srcCal.id, dstCal.id);
      await repo.softDeleteSyncMapping(mapping.id);

      const found = await repo.getSyncMappingByCalendars(srcCal.id, dstCal.id);
      expect(found).toBeUndefined();
    });
  });
});

// ─── Predicate-level test for whereMappingSyncEligible ───────────
//
// Approach: call the exported function to obtain the real Drizzle SQL object,
// then walk its queryChunks AST to assert both IS NULL conditions are present.
// Removing either isNull() from the real predicate will trip this test — unlike
// the in-memory mock tests above which exercise mock filtering, not SQL generation.
//
// The walker only recurses through queryChunks to avoid touching Drizzle Proxy
// internals (which are circular and would OOM a naive object traversal).

function hasIsNullOnColumn(sqlObj: unknown, columnName: string): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [sqlObj];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const n = node as Record<string, unknown>;
    const chunks = n['queryChunks'];
    if (Array.isArray(chunks) && (chunks as unknown[]).length >= 3) {
      const c1 = (chunks as unknown[])[1];
      const c2 = (chunks as unknown[])[2];
      const c1name = (c1 as Record<string, unknown> | null)?.['name'];
      const c2raw = (c2 as Record<string, unknown> | null)?.['value'];
      const c2val = Array.isArray(c2raw) ? (c2raw as unknown[]).join('') : typeof c2raw === 'string' ? c2raw : '';
      if (c1name === columnName && c2val.toLowerCase().includes('null')) {
        return true;
      }
      for (const item of chunks as unknown[]) {
        if (item && typeof item === 'object') stack.push(item);
      }
    }
    else if (Array.isArray(chunks)) {
      for (const item of chunks as unknown[]) {
        if (item && typeof item === 'object') stack.push(item);
      }
    }
  }
  return false;
}

describe('whereMappingSyncEligible — real Drizzle predicate', () => {
  it('produces an IS NULL condition on deleted_at', () => {
    const predicate = whereMappingSyncEligible();
    expect(hasIsNullOnColumn(predicate, 'deleted_at')).toBe(true);
  });

  it('produces an IS NULL condition on paused_at', () => {
    const predicate = whereMappingSyncEligible();
    expect(hasIsNullOnColumn(predicate, 'paused_at')).toBe(true);
  });

  it('contains both deleted_at and paused_at IS NULL — removing either trips this test', () => {
    // This is the regression guard: if the real SQL predicate loses isNull(syncMappings.pausedAt)
    // or isNull(syncMappings.deletedAt), one of the two assertions below will fail even if the
    // in-memory mock tests still pass (they exercise mock logic, not SQL generation).
    const predicate = whereMappingSyncEligible();
    expect(hasIsNullOnColumn(predicate, 'deleted_at')).toBe(true);
    expect(hasIsNullOnColumn(predicate, 'paused_at')).toBe(true);
  });
});
