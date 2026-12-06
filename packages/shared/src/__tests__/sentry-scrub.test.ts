import type { ErrorEvent } from '@sentry/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEDUP_MAP_MAX_SIZE, DEDUP_WINDOW_MS, _resetDedupMap, getDedupMapSize, parseSampleRate, scrubSentryEvent } from '../observability/sentry-scrub.js';

describe('scrubSentryEvent', () => {
  beforeEach(() => {
    _resetDedupMap();
  });

  it('redacts DrizzleQueryError params from exception values and params keys', () => {
    const event = {
      exception: { values: [{ type: 'DrizzleQueryError', value: 'Failed query: select * from "users" where "email" = $1\nparams: alice@example.com' }] },
      extra: { params: ['alice@example.com'] },
      contexts: { DrizzleQueryError: { query: 'select 1', params: ['ENCRYPTED_TOKEN_BLOB'] } },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect(result!.exception!.values![0]!.value).toBe('Failed query: select * from "users" where "email" = $1\nparams: [REDACTED]');
    expect(JSON.stringify(result)).not.toMatch(/alice@example\.com|ENCRYPTED_TOKEN_BLOB/);
    expect((result!.contexts as Record<string, Record<string, unknown>>)['DrizzleQueryError']!['query']).toBe('select 1');
  });

  it('dedups failed queries that differ only in params', () => {
    const make = (email: string) => ({ exception: { values: [{ type: 'DrizzleQueryError', value: `Failed query: select 1\nparams: ${email}` }] } }) as unknown as ErrorEvent;
    expect(scrubSentryEvent(make('a@example.com'))).not.toBeNull();
    expect(scrubSentryEvent(make('b@example.com'))).toBeNull();
  });

  it('redacts Authorization header at top level', () => {
    const event = {
      request: { headers: { Authorization: 'Bearer secret-token' } },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.request as Record<string, unknown>)?.headers as Record<string, unknown>)
      .toMatchObject({ Authorization: '[Redacted]' });
  });

  it('redacts Cookie header (case-insensitive key)', () => {
    const event = {
      request: { headers: { Cookie: 'session=abc123' } },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.request as Record<string, unknown>)?.headers as Record<string, unknown>)
      .toMatchObject({ Cookie: '[Redacted]' });
  });

  it('redacts body field containing client_secret (entire body value replaced)', () => {
    const event = {
      extra: {
        body: {
          client_secret: 'super-secret',
          grant_type: 'authorization_code',
        },
      },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    // body key itself is in the redact list — the entire value is replaced
    expect((result!.extra as Record<string, unknown>)?.['body']).toBe('[Redacted]');
  });

  it('redacts client_secret at top-level extra (not wrapped in body)', () => {
    const event = {
      extra: {
        client_secret: 'super-secret',
        grant_type: 'authorization_code',
      },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.extra as Record<string, unknown>)?.['client_secret']).toBe('[Redacted]');
    expect((result!.extra as Record<string, unknown>)?.['grant_type']).toBe('authorization_code');
  });

  it('redacts body field at the config level (entire value replaced)', () => {
    const event = {
      extra: {
        config: {
          body: {
            refresh_token: 'rt-secret',
            access_token: 'at-secret',
          },
        },
      },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    const config = (result!.extra as Record<string, unknown>)?.['config'] as Record<string, unknown>;
    // The entire body value is replaced — not traversed into
    expect(config['body']).toBe('[Redacted]');
  });

  it('redacts refresh_token in top-level extra', () => {
    const event = {
      extra: {
        refresh_token: 'rt-secret',
        access_token: 'at-secret',
      },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.extra as Record<string, unknown>)?.['refresh_token']).toBe('[Redacted]');
    expect((result!.extra as Record<string, unknown>)?.['access_token']).toBe('[Redacted]');
  });

  it('redacts password field', () => {
    const event = {
      extra: { password: 'hunter2' },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.extra as Record<string, unknown>)?.['password']).toBe('[Redacted]');
  });

  it('redacts token field', () => {
    const event = {
      extra: { token: 'mytoken' },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.extra as Record<string, unknown>)?.['token']).toBe('[Redacted]');
  });

  it('does not modify non-sensitive fields', () => {
    const event = {
      extra: { userId: 'u-123', message: 'hello' },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.extra as Record<string, unknown>)?.['userId']).toBe('u-123');
    expect((result!.extra as Record<string, unknown>)?.['message']).toBe('hello');
  });

  // URL / query-string scrubbing for OAuth callback parameters.
  it('redacts sensitive query params in event.request.url', () => {
    const event = {
      request: { url: 'https://api.example.com/auth/callback?code=SECRET&state=JWT&foo=bar' },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.request as Record<string, unknown>)?.['url']).toBe(
      'https://api.example.com/auth/callback?code=[Redacted]&state=[Redacted]&foo=bar',
    );
  });

  it('redacts sensitive params in a bare query_string (no URL prefix)', () => {
    const event = {
      request: { query_string: 'code=SECRET&x=1' },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.request as Record<string, unknown>)?.['query_string']).toBe('code=[Redacted]&x=1');
  });

  it('preserves query_string when no sensitive params present', () => {
    const event = {
      request: { query_string: 'foo=bar&baz=qux' },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.request as Record<string, unknown>)?.['query_string']).toBe('foo=bar&baz=qux');
  });

  it('redacts access_token, refresh_token, token, client_secret, id_token, password in URL query params', () => {
    const event = {
      request: {
        url: 'https://api.example.com/cb?access_token=AT&refresh_token=RT&token=T&client_secret=CS&id_token=IT&password=PW&safe=keep',
      },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.request as Record<string, unknown>)?.['url']).toBe(
      'https://api.example.com/cb?access_token=[Redacted]&refresh_token=[Redacted]&token=[Redacted]&client_secret=[Redacted]&id_token=[Redacted]&password=[Redacted]&safe=keep',
    );
  });

  it('handles malformed URLs gracefully (no throw, returns value unchanged)', () => {
    const event = {
      request: { url: 'not a valid url ??!!code=secret' },
    };
    expect(() => scrubSentryEvent(event as unknown as ErrorEvent)).not.toThrow();
  });

  it('OAuth code in URL is redacted while bare `code` key in extra is preserved', () => {
    const event = {
      request: { url: 'https://api.example.com/cb?code=OAUTH_SECRET&safe=ok' },
      extra: { code: '23505' },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.request as Record<string, unknown>)?.['url']).toBe(
      'https://api.example.com/cb?code=[Redacted]&safe=ok',
    );
    expect((result!.extra as Record<string, unknown>)?.['code']).toBe('23505');
  });

  // Bare `code` key must NOT be redacted — it appears as Postgres error codes,
  // HTTP status codes, etc. OAuth codes are covered by URL/query-string scrubbing instead.
  it('preserves a bare `code` field (e.g. Postgres error code 23505)', () => {
    const event = {
      extra: { code: '23505', detail: 'duplicate key' },
    };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect((result!.extra as Record<string, unknown>)?.['code']).toBe('23505');
  });

  // Depth boundary contract.
  // scrub(obj, depth) guards at depth > 10, so depth 10 is the last level that IS processed.
  // The event root is passed at depth 0. Nesting N `child` layers starting from `extra` means
  // the secret's container is passed at depth N+1 (extra is depth 1, its child depth 2, etc.).
  // Real Sentry payloads never approach this depth; the cap protects against adversarial input.
  it('still redacts a sensitive key at the deepest processed level (depth 10)', () => {
    // extra is processed at depth 1, so we need 9 `child` wrappers so the
    // containing object of `client_secret` is reached at depth 10 (still processed).
    let inner: Record<string, unknown> = { client_secret: 'still-secret' };
    for (let i = 0; i < 9; i++) {
      inner = { child: inner };
    }
    const event = { extra: inner };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    // Navigate back down to verify
    let node = (result!.extra as Record<string, unknown>);
    for (let i = 0; i < 9; i++) {
      node = node['child'] as Record<string, unknown>;
    }
    expect(node['client_secret']).toBe('[Redacted]');
  });

  it('leaves a sensitive key intact when nested beyond depth 10', () => {
    // 10 `child` wrappers means the container is at depth 11 — past the guard.
    // Real Sentry payloads never reach this depth; the limit only guards against cycles.
    let inner: Record<string, unknown> = { client_secret: 'untouched-secret' };
    for (let i = 0; i < 10; i++) {
      inner = { child: inner };
    }
    const event = { extra: inner };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    let node = (result!.extra as Record<string, unknown>);
    for (let i = 0; i < 10; i++) {
      node = node['child'] as Record<string, unknown>;
    }
    expect(node['client_secret']).toBe('untouched-secret');
  });

  it('returns the same event object (mutates in place)', () => {
    const event = { message: 'test' };
    const result = scrubSentryEvent(event as unknown as ErrorEvent);
    expect(result).toBe(event);
  });
});

// Sentry dedup
describe('scrubSentryEvent — dedup', () => {
  beforeEach(() => {
    _resetDedupMap();
    vi.useFakeTimers();
  });

  afterEach(() => {
    _resetDedupMap();
    vi.useRealTimers();
  });

  function makeExceptionEvent(type: string, value: string): ErrorEvent {
    return {
      exception: { values: [{ type, value }] },
    } as unknown as ErrorEvent;
  }

  it('passes the first occurrence of an event', () => {
    const event = makeExceptionEvent('TypeError', 'Cannot read property');
    expect(scrubSentryEvent(event)).not.toBeNull();
  });

  it('drops the second occurrence of the same error within the window', () => {
    const event1 = makeExceptionEvent('TypeError', 'Cannot read property');
    const event2 = makeExceptionEvent('TypeError', 'Cannot read property');
    scrubSentryEvent(event1);
    expect(scrubSentryEvent(event2)).toBeNull();
  });

  it('passes a different error type/value within the window', () => {
    const event1 = makeExceptionEvent('TypeError', 'Cannot read property');
    const event2 = makeExceptionEvent('RangeError', 'Invalid array length');
    scrubSentryEvent(event1);
    expect(scrubSentryEvent(event2)).not.toBeNull();
  });

  it('passes the same error again after the window elapses', () => {
    const event1 = makeExceptionEvent('TypeError', 'Cannot read property');
    const event2 = makeExceptionEvent('TypeError', 'Cannot read property');
    scrubSentryEvent(event1);
    vi.advanceTimersByTime(DEDUP_WINDOW_MS);
    expect(scrubSentryEvent(event2)).not.toBeNull();
  });

  it('falls back to event.message for key when no exception present', () => {
    const msg1 = { message: 'disk full' } as unknown as ErrorEvent;
    const msg2 = { message: 'disk full' } as unknown as ErrorEvent;
    scrubSentryEvent(msg1);
    expect(scrubSentryEvent(msg2)).toBeNull();
  });

  it('lets through events with no exception and no message (no key)', () => {
    const noKey1 = {} as ErrorEvent;
    const noKey2 = {} as ErrorEvent;
    expect(scrubSentryEvent(noKey1)).not.toBeNull();
    expect(scrubSentryEvent(noKey2)).not.toBeNull();
  });

  it('scrubbing is still applied to events that pass dedup', () => {
    const event = makeExceptionEvent('AuthError', 'bad token') as ErrorEvent & {
      extra?: Record<string, unknown>;
    };
    event.extra = { authorization: 'Bearer secret' };
    const result = scrubSentryEvent(event) as ErrorEvent & { extra?: Record<string, unknown> };
    expect(result).not.toBeNull();
    expect(result?.extra?.['authorization']).toBe('[Redacted]');
  });

  it('map is bounded to DEDUP_MAP_MAX_SIZE (eviction keeps size at cap)', () => {
    const overflow = 50;
    for (let i = 0; i < DEDUP_MAP_MAX_SIZE + overflow; i++) {
      scrubSentryEvent(makeExceptionEvent('Error', `msg-${i}`));
    }
    expect(getDedupMapSize()).toBeLessThanOrEqual(DEDUP_MAP_MAX_SIZE);
  });
});

// parseSampleRate
describe('parseSampleRate', () => {
  it('returns 0.25 when env var is undefined', () => {
    expect(parseSampleRate(undefined)).toBe(0.25);
  });

  it('returns 0.25 for empty string (env var set to empty)', () => {
    expect(parseSampleRate('')).toBe(0.25);
  });

  it('returns 0.25 for whitespace-only string', () => {
    expect(parseSampleRate('   ')).toBe(0.25);
  });

  it('returns 0.25 for NaN input', () => {
    expect(parseSampleRate('not-a-number')).toBe(0.25);
  });

  it('returns 0.25 for value below 0', () => {
    expect(parseSampleRate('-0.1')).toBe(0.25);
  });

  it('returns 0.25 for value above 1', () => {
    expect(parseSampleRate('1.1')).toBe(0.25);
  });

  it('returns 0 for "0"', () => {
    expect(parseSampleRate('0')).toBe(0);
  });

  it('returns 1 for "1"', () => {
    expect(parseSampleRate('1')).toBe(1);
  });

  it('returns 0.5 for "0.5"', () => {
    expect(parseSampleRate('0.5')).toBe(0.5);
  });
});
