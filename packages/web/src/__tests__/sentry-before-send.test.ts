import { describe, expect, it, vi } from 'vitest';

import { CHUNK_RELOAD_KEY } from '../lib/chunkReload.js';
import { makeChunkErrorBeforeSend } from '../lib/sentryBeforeSend.js';

// ─── helpers ─────────────────────────────────────────────────────────────────

function makeStorage(initial: Record<string, string> = {}): Pick<Storage, 'getItem'> {
  const store: Record<string, string> = { ...initial };
  return {
    getItem: (key: string) => store[key] ?? null,
  };
}

function makeSentry() {
  return {
    setTag: vi.fn(),
    addBreadcrumb: vi.fn(),
  };
}

function makeChunkError(): Error {
  const err = new Error('some message');
  err.name = 'ChunkLoadError';
  return err;
}

function makeEvent() {
  return { exception: { values: [] } } as never;
}

function makeHint(err: unknown) {
  return { originalException: err } as never;
}

// ─── makeChunkErrorBeforeSend ─────────────────────────────────────────────────

describe('makeChunkErrorBeforeSend', () => {
  it('returns the event unchanged for non-chunk errors', () => {
    const storage = makeStorage();
    const sentry = makeSentry();
    const beforeSend = makeChunkErrorBeforeSend(storage, sentry);

    const event = makeEvent();
    const result = beforeSend(event, makeHint(new Error('Network error')));

    expect(result).toBe(event);
    expect(sentry.setTag).not.toHaveBeenCalled();
    expect(sentry.addBreadcrumb).not.toHaveBeenCalled();
  });

  it('returns null (drops) on first chunk error (no guard key set)', () => {
    const storage = makeStorage(); // guard not set
    const sentry = makeSentry();
    const beforeSend = makeChunkErrorBeforeSend(storage, sentry);

    const result = beforeSend(makeEvent(), makeHint(makeChunkError()));

    expect(result).toBeNull();
  });

  it('adds a breadcrumb when dropping the first-occurrence chunk error', () => {
    const storage = makeStorage();
    const sentry = makeSentry();
    const beforeSend = makeChunkErrorBeforeSend(storage, sentry);

    beforeSend(makeEvent(), makeHint(makeChunkError()));

    expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
    const callArgs = sentry.addBreadcrumb.mock.calls as unknown as Array<[{ category: string; level: string }]>;
    const crumb = callArgs[0]?.[0];
    expect(crumb?.category).toBe('chunk-reload');
    expect(crumb?.level).toBe('warning');
  });

  it('does NOT call setTag when dropping the first-occurrence chunk error', () => {
    const storage = makeStorage();
    const sentry = makeSentry();
    const beforeSend = makeChunkErrorBeforeSend(storage, sentry);

    beforeSend(makeEvent(), makeHint(makeChunkError()));

    expect(sentry.setTag).not.toHaveBeenCalled();
  });

  it('returns the event (keeps) when chunk error occurs and guard is already set (failed recovery)', () => {
    const storage = makeStorage({ [CHUNK_RELOAD_KEY]: '1' }); // guard already set
    const sentry = makeSentry();
    const beforeSend = makeChunkErrorBeforeSend(storage, sentry);

    const event = makeEvent();
    const result = beforeSend(event, makeHint(makeChunkError()));

    expect(result).toBe(event);
  });

  it('tags chunk_reload=failed_recovery when recovery has already been attempted', () => {
    const storage = makeStorage({ [CHUNK_RELOAD_KEY]: '1' });
    const sentry = makeSentry();
    const beforeSend = makeChunkErrorBeforeSend(storage, sentry);

    beforeSend(makeEvent(), makeHint(makeChunkError()));

    expect(sentry.setTag).toHaveBeenCalledWith('chunk_reload', 'failed_recovery');
  });

  it('adds an error-level breadcrumb in the failed-recovery case (useful context on the captured event)', () => {
    const storage = makeStorage({ [CHUNK_RELOAD_KEY]: '1' });
    const sentry = makeSentry();
    const beforeSend = makeChunkErrorBeforeSend(storage, sentry);

    beforeSend(makeEvent(), makeHint(makeChunkError()));

    expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
    const callArgs = sentry.addBreadcrumb.mock.calls as unknown as Array<[{ category: string; level: string }]>;
    const crumb = callArgs[0]?.[0];
    expect(crumb?.category).toBe('chunk-reload');
    expect(crumb?.level).toBe('error');
  });

  it('returns event unchanged for non-Error originalException', () => {
    const storage = makeStorage();
    const sentry = makeSentry();
    const beforeSend = makeChunkErrorBeforeSend(storage, sentry);

    const event = makeEvent();
    expect(beforeSend(event, makeHint('string error'))).toBe(event);
    expect(beforeSend(event, makeHint(null))).toBe(event);
    expect(beforeSend(event, makeHint(undefined))).toBe(event);
  });

  it('handles MIME-type variant chunk error correctly (drops on first occurrence)', () => {
    const storage = makeStorage();
    const sentry = makeSentry();
    const beforeSend = makeChunkErrorBeforeSend(storage, sentry);

    const err = new Error('Failed to fetch dynamically imported module: /chunk.js');
    const result = beforeSend(makeEvent(), makeHint(err));

    expect(result).toBeNull();
    expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
  });

  it('multi-error lifecycle: same closure re-reads storage — first call drops, second call (guard set) captures with failed_recovery', () => {
    // Mutable store so we can set the guard key between calls (simulating auto-reload + reload)
    const store: Record<string, string> = {};
    const storage: Pick<Storage, 'getItem'> = {
      getItem: (key: string) => store[key] ?? null,
    };
    const sentry = makeSentry();
    const beforeSend = makeChunkErrorBeforeSend(storage, sentry);

    // First call: guard not set — drops
    const result1 = beforeSend(makeEvent(), makeHint(makeChunkError()));
    expect(result1).toBeNull();

    // Simulate the auto-reload setting the guard (as shouldAutoReloadOnChunkError would)
    store[CHUNK_RELOAD_KEY] = '1';

    // Second call on the SAME closure: guard is now set — returns event with tag
    const event2 = makeEvent();
    const result2 = beforeSend(event2, makeHint(makeChunkError()));
    expect(result2).toBe(event2);
    expect(sentry.setTag).toHaveBeenCalledWith('chunk_reload', 'failed_recovery');
  });
});
