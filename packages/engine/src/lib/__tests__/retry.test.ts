import { Gaxios, GaxiosError } from 'gaxios';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RETRY_AFTER_MAX_MS, getRetryAfterMs, withRetry } from '../retry.js';

/**
 * Installs a global setTimeout spy that captures only delays the retry logic
 * produces (>= 100 ms). Scheduler/vitest noise is typically 1 ms and is
 * intentionally excluded by the threshold. All intended retry delays in these
 * tests are >= 1000 ms, so the threshold does not drop any legitimate value.
 *
 * Returns the captured-delays array. Must be called inside a test; the caller
 * is responsible for restoring via vi.unstubAllGlobals() (already in afterEach).
 */
function captureRetryDelays(): number[] {
  const capturedDelays: number[] = [];
  const originalSetTimeout = setTimeout;
  vi.stubGlobal('setTimeout', (fn: () => void, delay: number) => {
    if (delay >= 100) capturedDelays.push(delay);
    return originalSetTimeout(fn, 0);
  });
  return capturedDelays;
}

describe('withRetry', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the result immediately when fn succeeds on the first attempt', async () => {
    const fn = vi.fn().mockResolvedValue('success');
    const result = await withRetry(fn, 3, 1000);
    expect(result).toBe('success');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries after a transient network error (ECONNRESET) and succeeds on second attempt', async () => {
    const networkErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const fn = vi.fn()
      .mockRejectedValueOnce(networkErr)
      .mockResolvedValueOnce('recovered');

    // Use backoffMs=0 so tests complete without fake timer management
    const result = await withRetry(fn, 3, 0);
    expect(result).toBe('recovered');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  // Native fetch (undici) throws TypeError('fetch failed', { cause: systemError })
  // instead of surfacing the errno at the top level, and gaxios wraps that TypeError
  // under GaxiosError.error rather than copying it to .code. Drive a REAL Gaxios
  // request through such a fetchImplementation so this is retried, not swallowed.
  it('retries after an undici-shaped network error surfaced via a real GaxiosError', async () => {
    const gaxios = new Gaxios({
      fetchImplementation: () => {
        const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        return Promise.reject(new TypeError('fetch failed', { cause }));
      },
    });
    let undiciNetworkError: unknown;
    try {
      await gaxios.request({ url: 'https://oauth2.googleapis.com/token', retryConfig: { retry: 0 } });
    }
    catch (err) {
      undiciNetworkError = err;
    }
    expect(undiciNetworkError).toBeInstanceOf(GaxiosError);

    const fn = vi.fn()
      .mockRejectedValueOnce(undiciNetworkError)
      .mockResolvedValueOnce('recovered');

    const result = await withRetry(fn, 3, 0);
    expect(result).toBe('recovered');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('retries on 429 (Too Many Requests) and succeeds on third attempt', async () => {
    const rateLimitErr = Object.assign(new Error('Too Many Requests'), { status: 429 });
    const fn = vi.fn()
      .mockRejectedValueOnce(rateLimitErr)
      .mockRejectedValueOnce(rateLimitErr)
      .mockResolvedValueOnce('ok');

    const result = await withRetry(fn, 3, 0);
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('retries on 500 (Internal Server Error)', async () => {
    const serverErr = Object.assign(new Error('Internal Server Error'), { status: 500 });
    const fn = vi.fn()
      .mockRejectedValueOnce(serverErr)
      .mockResolvedValueOnce('ok');

    const result = await withRetry(fn, 3, 0);
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('retries on 503 (Service Unavailable)', async () => {
    const unavailableErr = Object.assign(new Error('Service Unavailable'), { status: 503 });
    const fn = vi.fn()
      .mockRejectedValueOnce(unavailableErr)
      .mockResolvedValueOnce('ok');

    const result = await withRetry(fn, 3, 0);
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('does NOT retry on 400 (Bad Request) — permanent failure', async () => {
    const badRequestErr = Object.assign(new Error('Bad Request'), { status: 400 });
    const fn = vi.fn().mockRejectedValueOnce(badRequestErr);

    await expect(withRetry(fn, 3, 0)).rejects.toThrow('Bad Request');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('does NOT retry on 401 (Unauthorized) — permanent failure', async () => {
    const unauthorizedErr = Object.assign(new Error('Unauthorized'), { status: 401 });
    const fn = vi.fn().mockRejectedValueOnce(unauthorizedErr);

    await expect(withRetry(fn, 3, 0)).rejects.toThrow('Unauthorized');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('does NOT retry on 403 (Forbidden) — permanent failure', async () => {
    const forbiddenErr = Object.assign(new Error('Forbidden'), { status: 403 });
    const fn = vi.fn().mockRejectedValueOnce(forbiddenErr);

    await expect(withRetry(fn, 3, 0)).rejects.toThrow('Forbidden');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('throws after exhausting all attempts', async () => {
    const networkErr = Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
    const fn = vi.fn()
      .mockRejectedValueOnce(networkErr)
      .mockRejectedValueOnce(networkErr)
      .mockRejectedValueOnce(networkErr);

    await expect(withRetry(fn, 3, 0)).rejects.toThrow('ECONNRESET');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('uses exponential backoff: 1x, 2x, 4x base delay', async () => {
    const capturedDelays = captureRetryDelays();

    const networkErr = Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
    const fn = vi.fn()
      .mockRejectedValueOnce(networkErr)
      .mockRejectedValueOnce(networkErr)
      .mockRejectedValueOnce(networkErr);

    await expect(withRetry(fn, 3, 1000)).rejects.toThrow('ECONNRESET');

    // Two retries: backoff 1000ms (attempt 1->2), then 2000ms (attempt 2->3)
    expect(capturedDelays).toContain(1000);
    expect(capturedDelays).toContain(2000);
  });

  it('maxAttempts=1 means no retries — throw immediately', async () => {
    const networkErr = Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
    const fn = vi.fn().mockRejectedValueOnce(networkErr);

    await expect(withRetry(fn, 1, 0)).rejects.toThrow('ECONNRESET');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  // covers scenario O.10
  it('honors Retry-After floor: 429 with retry-after:2 waits at least 2000ms over default 1000ms backoff', async () => {
    const capturedDelays = captureRetryDelays();

    // 429 with Retry-After: 2 (GraphHttpError shape via retryAfter field)
    const rateLimitErr = Object.assign(new Error('Too Many Requests'), {
      status: 429,
      retryAfter: '2',
    });
    const fn = vi.fn()
      .mockRejectedValueOnce(rateLimitErr)
      .mockResolvedValueOnce('ok');

    const result = await withRetry(fn, 3, 1000);
    expect(result).toBe('ok');
    // Retry-After 2s = 2000ms > exponential 1000ms — exactly one retry at 2000ms
    expect(capturedDelays).toEqual([2000]);
  });

  // covers scenario O.10
  it('exponential backoff wins when Retry-After is smaller than the computed delay', async () => {
    const capturedDelays = captureRetryDelays();

    // backoffMs=5000, attempt 1 → exponential = 5000ms; Retry-After: 1 → 1000ms
    // Math.max(5000, 1000) must pick 5000
    const rateLimitErr = Object.assign(new Error('Too Many Requests'), {
      status: 429,
      retryAfter: '1',
    });
    const fn = vi.fn()
      .mockRejectedValueOnce(rateLimitErr)
      .mockResolvedValueOnce('ok');

    const result = await withRetry(fn, 3, 5000);
    expect(result).toBe('ok');
    expect(capturedDelays).toEqual([5000]);
  });

  // covers scenario O.10
  it('falls back to exponential backoff when 429 has no Retry-After header', async () => {
    const capturedDelays = captureRetryDelays();

    const rateLimitErr = Object.assign(new Error('Too Many Requests'), { status: 429 });
    const fn = vi.fn()
      .mockRejectedValueOnce(rateLimitErr)
      .mockResolvedValueOnce('ok');

    const result = await withRetry(fn, 3, 1000);
    expect(result).toBe('ok');
    expect(capturedDelays).toContain(1000);
  });
});

// covers scenario O.10
describe('getRetryAfterMs', () => {
  it('parses delta-seconds string "2" → 2000ms', () => {
    const err = Object.assign(new Error(), { retryAfter: '2' });
    expect(getRetryAfterMs(err)).toBe(2000);
  });

  it('parses delta-seconds string "0" → 0ms', () => {
    const err = Object.assign(new Error(), { retryAfter: '0' });
    expect(getRetryAfterMs(err)).toBe(0);
  });

  it('parses an HTTP-date far in the future → capped at RETRY_AFTER_MAX_MS', () => {
    // 1-hour future date always exceeds the cap regardless of clock skew
    const futureDate = new Date(Date.now() + 3_600_000).toUTCString();
    const err = Object.assign(new Error(), { retryAfter: futureDate });
    expect(getRetryAfterMs(err)).toBe(RETRY_AFTER_MAX_MS);
  });

  it('returns 0 for a past HTTP-date (clamp)', () => {
    const pastDate = new Date(Date.now() - 5000).toUTCString();
    const err = Object.assign(new Error(), { retryAfter: pastDate });
    expect(getRetryAfterMs(err)).toBe(0);
  });

  it('returns null when retryAfter is absent', () => {
    const err = new Error('no header');
    expect(getRetryAfterMs(err)).toBeNull();
  });

  it('returns null for non-numeric junk', () => {
    const err = Object.assign(new Error(), { retryAfter: 'banana' });
    expect(getRetryAfterMs(err)).toBeNull();
  });

  it('caps values above RETRY_AFTER_MAX_MS', () => {
    // 86400 seconds = 86_400_000ms — must be capped at 60_000ms
    const err = Object.assign(new Error(), { retryAfter: '86400' });
    expect(getRetryAfterMs(err)).toBe(RETRY_AFTER_MAX_MS);
  });

  it('reads from err.response.headers["retry-after"] (Gaxios shape)', () => {
    const err = Object.assign(new Error(), {
      response: {
        headers: { 'retry-after': '3' },
      },
    });
    expect(getRetryAfterMs(err)).toBe(3000);
  });

  it('reads from err.response.headers["Retry-After"] (capitalized)', () => {
    const err = Object.assign(new Error(), {
      response: {
        headers: { 'Retry-After': '5' },
      },
    });
    expect(getRetryAfterMs(err)).toBe(5000);
  });

  it('reads from err.retryAfter (GraphHttpError shape)', () => {
    const err = Object.assign(new Error(), { retryAfter: '10' });
    expect(getRetryAfterMs(err)).toBe(10000);
  });

  it('reads from err.headers["retry-after"] (bare headers map)', () => {
    const err = Object.assign(new Error(), {
      headers: { 'retry-after': '7' },
    });
    expect(getRetryAfterMs(err)).toBe(7000);
  });

  it('reads from err.headers["Retry-After"] (bare headers map, capitalized)', () => {
    const err = Object.assign(new Error(), {
      headers: { 'Retry-After': '7' },
    });
    expect(getRetryAfterMs(err)).toBe(7000);
  });

  it('returns null for null input', () => {
    expect(getRetryAfterMs(null)).toBeNull();
  });

  it('returns null for non-object input', () => {
    expect(getRetryAfterMs('string error')).toBeNull();
    expect(getRetryAfterMs(42)).toBeNull();
  });
});
