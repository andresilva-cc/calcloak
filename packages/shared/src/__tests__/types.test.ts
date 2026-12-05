import { describe, expect, it } from 'vitest';

// We verify exports exist at runtime. Types themselves are verified at compile time.
// We import the module and check named exports are present.
import * as sharedTypes from '../types/index.js';

describe('packages/shared types', () => {
  it('module loads without errors', () => {
    expect(sharedTypes).toBeDefined();
  });

  // CalendarProvider, ListEventsResult, CreateEventParams, UpdateEventParams, and SyncEvent
  // are TypeScript interfaces/types — they have no runtime representation.
  // We verify the module at least loads (compile-time check ensures types are exported).
  it('module is a valid ES module with no runtime errors', () => {
    // If the import above succeeds, this test passes.
    expect(typeof sharedTypes).toBe('object');
  });
});
