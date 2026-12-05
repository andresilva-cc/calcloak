/**
 * Minimal feature-flag layer.
 *
 * Precedence (highest to lowest):
 *   1. Per-user override (true/false) — explicit value wins over global env.
 *   2. Global FEATURE_FLAGS env var — comma-separated list of enabled flag names.
 *   3. Default: false (unknown flag is off).
 *
 * A per-user `false` acts as a kill-switch even when the flag is globally on.
 * A per-user `true` acts as a canary even when the flag is globally off.
 */

/** Lazily-initialised cache; can be reset via _resetCache() for tests. */
let _cache: Set<string> | null = null;

/**
 * Parse a raw FEATURE_FLAGS env string into a Set of flag names.
 * Trims whitespace and ignores empty tokens.
 */
export function parseFeatureFlagsEnv(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map(s => s.trim())
      .filter(s => s.length > 0),
  );
}

/**
 * Return (or lazily build) the global flag set from process.env.
 * Call _resetCache() in tests before each test that stubs the env.
 */
function getGlobalFlags(): Set<string> {
  if (_cache === null) {
    _cache = parseFeatureFlagsEnv(process.env['FEATURE_FLAGS']);
  }
  return _cache;
}

/** Reset the in-process cache so the next call re-reads process.env. */
export function _resetCache(): void {
  _cache = null;
}

export interface FeatureFlagOptions {
  /** Per-user overrides, e.g. from users.feature_flags JSON column. */
  userFlags?: Record<string, boolean> | null;
}

/**
 * Check whether a feature flag is enabled.
 *
 * @param name - Flag name to check (case-sensitive, matches env list tokens).
 * @param opts - Optional per-user overrides.
 * @returns true if the flag is enabled for this context.
 */
export function isFeatureEnabled(name: string, opts?: FeatureFlagOptions): boolean {
  const userOverride = opts?.userFlags?.[name];

  // Explicit per-user override always wins.
  if (typeof userOverride === 'boolean') {
    return userOverride;
  }

  return getGlobalFlags().has(name);
}
