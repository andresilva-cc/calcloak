import { describe, expect, it } from 'vitest';

import { CHUNK_RELOAD_KEY, isChunkLoadError, shouldAutoReloadOnChunkError } from '../chunkReload.js';

// ---------------------------------------------------------------------------
// isChunkLoadError
// ---------------------------------------------------------------------------
describe('isChunkLoadError', () => {
  it('returns true for Error with name ChunkLoadError', () => {
    const err = new Error('some message');
    err.name = 'ChunkLoadError';
    expect(isChunkLoadError(err)).toBe(true);
  });

  it('returns true for "Failed to fetch dynamically imported module" message', () => {
    expect(isChunkLoadError(new Error('Failed to fetch dynamically imported module: /chunk.js'))).toBe(true);
  });

  it('returns true for "Importing a module script failed" message', () => {
    expect(isChunkLoadError(new Error('Importing a module script failed'))).toBe(true);
  });

  it('returns true for "error loading dynamically imported module" message', () => {
    expect(isChunkLoadError(new Error('error loading dynamically imported module'))).toBe(true);
  });

  it('returns true for MIME-type variant: "is not a valid javascript mime type" (Chrome/Safari)', () => {
    expect(isChunkLoadError(new Error('\'text/html\' is not a valid JavaScript MIME type'))).toBe(true);
  });

  it('returns true for MIME-type variant: "failed to load module script" (Chrome)', () => {
    expect(isChunkLoadError(new Error(
      'Failed to load module script: Expected a JavaScript module script but the server responded with a MIME type of text/html',
    ))).toBe(true);
  });

  it('returns true for MIME-type variant: "expected a javascript module script"', () => {
    expect(isChunkLoadError(new Error('Expected a JavaScript module script but MIME type was wrong'))).toBe(true);
  });

  it('MIME-type detection is case-insensitive', () => {
    expect(isChunkLoadError(new Error('\'TEXT/HTML\' IS NOT A VALID JAVASCRIPT MIME TYPE'))).toBe(true);
  });

  it('returns false for a normal Error', () => {
    expect(isChunkLoadError(new Error('Something went wrong'))).toBe(false);
  });

  it('returns false for a non-Error value', () => {
    expect(isChunkLoadError('string error')).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(42)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// shouldAutoReloadOnChunkError — infinite-loop guard
// ---------------------------------------------------------------------------
describe('shouldAutoReloadOnChunkError', () => {
  function makeStorage(): Pick<Storage, 'getItem' | 'setItem'> {
    const store: Record<string, string> = {};
    return {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => { store[key] = value; },
    };
  }

  function makeChunkError(): Error {
    const err = new Error('some message');
    err.name = 'ChunkLoadError';
    return err;
  }

  it('returns true and sets the guard key for a chunk error with empty storage', () => {
    const storage = makeStorage();
    const result = shouldAutoReloadOnChunkError(makeChunkError(), storage);
    expect(result).toBe(true);
    expect(storage.getItem(CHUNK_RELOAD_KEY)).toBe('1');
  });

  it('returns false on the second call (guard already set) — prevents infinite reload loop', () => {
    const storage = makeStorage();
    expect(shouldAutoReloadOnChunkError(makeChunkError(), storage)).toBe(true);
    expect(shouldAutoReloadOnChunkError(makeChunkError(), storage)).toBe(false);
  });

  it('returns false for a non-chunk error and does NOT set the guard key', () => {
    const storage = makeStorage();
    const result = shouldAutoReloadOnChunkError(new Error('Network error'), storage);
    expect(result).toBe(false);
    expect(storage.getItem(CHUNK_RELOAD_KEY)).toBeNull();
  });

  it('returns false for a non-Error value and does NOT set the guard key', () => {
    const storage = makeStorage();
    const result = shouldAutoReloadOnChunkError('some string', storage);
    expect(result).toBe(false);
    expect(storage.getItem(CHUNK_RELOAD_KEY)).toBeNull();
  });

  it('returns true for MIME-type variant and sets the guard key', () => {
    const storage = makeStorage();
    const err = new Error('\'text/html\' is not a valid JavaScript MIME type');
    const result = shouldAutoReloadOnChunkError(err, storage);
    expect(result).toBe(true);
    expect(storage.getItem(CHUNK_RELOAD_KEY)).toBe('1');
  });

  it('MIME-type error: guard prevents a second reload (loop protection)', () => {
    const storage = makeStorage();
    const err = new Error('Failed to load module script: Expected a JavaScript module script but MIME type was wrong');
    expect(shouldAutoReloadOnChunkError(err, storage)).toBe(true);
    expect(shouldAutoReloadOnChunkError(err, storage)).toBe(false);
  });

  it('a TypeError "x is not a function" is NOT detected as a chunk error', () => {
    const storage = makeStorage();
    const err = new TypeError('x is not a function');
    const result = shouldAutoReloadOnChunkError(err, storage);
    expect(result).toBe(false);
    expect(storage.getItem(CHUNK_RELOAD_KEY)).toBeNull();
  });
});
