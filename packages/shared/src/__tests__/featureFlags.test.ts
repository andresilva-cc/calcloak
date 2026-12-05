import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetCache, isFeatureEnabled, parseFeatureFlagsEnv } from '../featureFlags.js';

describe('parseFeatureFlagsEnv', () => {
  it('returns empty set for undefined', () => {
    expect(parseFeatureFlagsEnv(undefined).size).toBe(0);
  });

  it('returns empty set for empty string', () => {
    expect(parseFeatureFlagsEnv('').size).toBe(0);
  });

  it('returns empty set for whitespace-only string', () => {
    expect(parseFeatureFlagsEnv('  ,  , ').size).toBe(0);
  });

  it('parses a single flag', () => {
    const flags = parseFeatureFlagsEnv('newSyncBatch');
    expect(flags.has('newSyncBatch')).toBe(true);
    expect(flags.size).toBe(1);
  });

  it('parses multiple flags', () => {
    const flags = parseFeatureFlagsEnv('newSyncBatch,microsoftV2');
    expect(flags.has('newSyncBatch')).toBe(true);
    expect(flags.has('microsoftV2')).toBe(true);
    expect(flags.size).toBe(2);
  });

  it('trims whitespace around flag names', () => {
    const flags = parseFeatureFlagsEnv(' newSyncBatch , microsoftV2 ');
    expect(flags.has('newSyncBatch')).toBe(true);
    expect(flags.has('microsoftV2')).toBe(true);
  });

  it('ignores empty tokens between commas', () => {
    const flags = parseFeatureFlagsEnv('a,,b');
    expect(flags.has('a')).toBe(true);
    expect(flags.has('b')).toBe(true);
    expect(flags.size).toBe(2);
  });
});

describe('isFeatureEnabled', () => {
  beforeEach(() => {
    _resetCache();
  });

  afterEach(() => {
    _resetCache();
  });

  describe('global env only', () => {
    it('returns false for unknown flag when env is empty', () => {
      process.env['FEATURE_FLAGS'] = '';
      expect(isFeatureEnabled('newSyncBatch')).toBe(false);
    });

    it('returns true when flag is in FEATURE_FLAGS env', () => {
      process.env['FEATURE_FLAGS'] = 'newSyncBatch,microsoftV2';
      expect(isFeatureEnabled('newSyncBatch')).toBe(true);
    });

    it('returns false when flag is not in FEATURE_FLAGS env', () => {
      process.env['FEATURE_FLAGS'] = 'microsoftV2';
      expect(isFeatureEnabled('newSyncBatch')).toBe(false);
    });

    it('returns false when FEATURE_FLAGS env is not set', () => {
      delete process.env['FEATURE_FLAGS'];
      expect(isFeatureEnabled('anyFlag')).toBe(false);
    });
  });

  describe('per-user overrides', () => {
    it('per-user true (canary) enables flag when globally off', () => {
      process.env['FEATURE_FLAGS'] = '';
      expect(isFeatureEnabled('newFeature', { userFlags: { newFeature: true } })).toBe(true);
    });

    it('per-user false (kill-switch) disables flag when globally on', () => {
      process.env['FEATURE_FLAGS'] = 'newFeature';
      expect(isFeatureEnabled('newFeature', { userFlags: { newFeature: false } })).toBe(false);
    });

    it('per-user override on different flag does not affect checked flag', () => {
      process.env['FEATURE_FLAGS'] = 'newFeature';
      expect(isFeatureEnabled('newFeature', { userFlags: { otherFlag: false } })).toBe(true);
    });

    it('null userFlags falls back to global env', () => {
      process.env['FEATURE_FLAGS'] = 'newFeature';
      expect(isFeatureEnabled('newFeature', { userFlags: null })).toBe(true);
    });

    it('undefined opts falls back to global env', () => {
      process.env['FEATURE_FLAGS'] = 'newFeature';
      expect(isFeatureEnabled('newFeature')).toBe(true);
    });
  });
});
