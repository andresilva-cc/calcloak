import { Gaxios, GaxiosError } from 'gaxios';
import { describe, expect, it } from 'vitest';

import { getErrorCode, isTransientNetworkError } from '../errorCode.js';

describe('getErrorCode', () => {
  it('returns undefined for non-object input', () => {
    expect(getErrorCode(null)).toBeUndefined();
    expect(getErrorCode(undefined)).toBeUndefined();
    expect(getErrorCode('boom')).toBeUndefined();
  });

  it('returns undefined when no code is found anywhere in the chain', () => {
    expect(getErrorCode(new Error('plain'))).toBeUndefined();
  });

  it('reads a top-level .code (old node-fetch / plain Node system error shape)', () => {
    const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    expect(getErrorCode(err)).toBe('ECONNRESET');
  });

  it('reads .cause.code (raw undici fetch failure, e.g. Microsoft provider calling fetch() directly)', () => {
    const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const err = new TypeError('fetch failed', { cause });
    expect(getErrorCode(err)).toBe('ECONNRESET');
  });

  it('reads .cause.errors[0].code (AggregateError from DNS/happy-eyeballs failures)', () => {
    const aggregate = new AggregateError(
      [Object.assign(new Error('a'), { code: 'ENOTFOUND' }), Object.assign(new Error('b'), { code: 'ETIMEDOUT' })],
      'all addresses failed',
    );
    const err = new TypeError('fetch failed', { cause: aggregate });
    expect(getErrorCode(err)).toBe('ENOTFOUND');
  });

  it('reads a later AggregateError entry\'s code when earlier entries have none', () => {
    const aggregate = new AggregateError(
      [new Error('a, no code'), Object.assign(new Error('b'), { code: 'ETIMEDOUT' })],
      'all addresses failed',
    );
    const err = new TypeError('fetch failed', { cause: aggregate });
    expect(getErrorCode(err)).toBe('ETIMEDOUT');
  });

  it('reads .error.cause.code (GaxiosError wrapping a native-fetch TypeError)', () => {
    const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const wrapped = new TypeError('fetch failed', { cause });
    const err = new GaxiosError('fetch failed', {}, undefined, wrapped);
    expect(getErrorCode(err)).toBe('ECONNRESET');
  });

  it('reads .error.code (GaxiosError wrapping an old node-fetch-style errno error directly)', () => {
    const wrapped = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const err = new GaxiosError('socket hang up', {}, undefined, wrapped);
    expect(getErrorCode(err)).toBe('ECONNRESET');
  });

  it('drives a real Gaxios request through a fetchImplementation that fails the undici way', async () => {
    const gaxios = new Gaxios({
      fetchImplementation: () => {
        const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        return Promise.reject(new TypeError('fetch failed', { cause }));
      },
    });

    let caught: unknown;
    try {
      await gaxios.request({ url: 'https://oauth2.googleapis.com/token', retryConfig: { retry: 0 } });
    }
    catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GaxiosError);
    // The bug this guards against: gaxios does NOT copy the errno to the
    // top-level .code for this error shape.
    expect((caught as GaxiosError).code).toBeUndefined();
    expect(getErrorCode(caught)).toBe('ECONNRESET');
  });
});

describe('isTransientNetworkError', () => {
  it.each(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EPIPE', 'EAI_AGAIN', 'EHOSTUNREACH'])(
    'returns true for %s',
    (code) => {
      const err = Object.assign(new Error('boom'), { code });
      expect(isTransientNetworkError(err)).toBe(true);
    },
  );

  it('returns true for a "read ETIMEDOUT" error (same code, different syscall)', () => {
    const err = Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'read' });
    expect(isTransientNetworkError(err)).toBe(true);
  });

  it('returns true via the .cause chain (e.g. undici fetch failure)', () => {
    const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const err = new TypeError('fetch failed', { cause });
    expect(isTransientNetworkError(err)).toBe(true);
  });

  it('returns false for a non-transient errno (e.g. EACCES)', () => {
    const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    expect(isTransientNetworkError(err)).toBe(false);
  });

  it('returns false when there is no code at all', () => {
    expect(isTransientNetworkError(new Error('plain'))).toBe(false);
    expect(isTransientNetworkError(null)).toBe(false);
  });

  it('returns false for a code that merely contains a transient code as a substring (regex anchors)', () => {
    const err = Object.assign(new Error('boom'), { code: 'ECONNRESETX' });
    expect(isTransientNetworkError(err)).toBe(false);
  });

  // Regression, migrated from the former isTransientRedisError
  // (now unified into this shared classifier): a routine Redis reconnect blip must
  // still be detected even though it carries no errno at all.
  it('returns true for ioredis\'s literal "Connection is closed." message (no error code)', () => {
    expect(isTransientNetworkError(new Error('Connection is closed.'))).toBe(true);
  });

  // Cross-checks against ioredis's own exported constant (`ioredis/built/utils`) rather than
  // a hardcoded literal — a future ioredis wording change fails this test instead of silently
  // reopening the transient-error crash.
  it('matches the exact message ioredis itself throws on a closed connection', async () => {
    const { CONNECTION_CLOSED_ERROR_MSG } = await import('ioredis/built/utils/index.js');
    expect(isTransientNetworkError(new Error(CONNECTION_CLOSED_ERROR_MSG))).toBe(true);
  });

  it('returns true when the "Connection is closed." message is on .cause', () => {
    const cause = new Error('Connection is closed.');
    const err = new Error('wrapped', { cause });
    expect(isTransientNetworkError(err)).toBe(true);
  });

  it('returns false for a similar but non-exact connection-closed message', () => {
    expect(isTransientNetworkError(new Error('Connection is closed'))).toBe(false);
    expect(isTransientNetworkError(new Error('The connection is closed.'))).toBe(false);
  });

  it('returns false for a real programming error (TypeError, no .code)', () => {
    expect(isTransientNetworkError(new TypeError('Cannot read properties of undefined'))).toBe(false);
  });

  it('returns false for a plain string reason (not an Error instance)', () => {
    expect(isTransientNetworkError('connect ETIMEDOUT')).toBe(false);
  });

  it('returns false for undefined/null', () => {
    expect(isTransientNetworkError(undefined)).toBe(false);
    expect(isTransientNetworkError(null)).toBe(false);
  });
});
