/**
 * Real unit tests for magicToken.ts security primitives.
 *
 * Uses a lightweight in-memory Redis simulator that genuinely implements
 * GET / SET / DEL / EVAL (via the Lua script logic translated to JS), so
 * these tests exercise the actual code paths — not mocked return values.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';

// ── In-memory Redis simulator ─────────────────────────────────────────────────
//
// Implements the subset of commands used by magicToken.ts:
//   GET, SET (with EX), DEL, EVAL (for LUA_CONSUME_OTP and LUA_GET_DEL_NONCE)
//
// The two Lua scripts are translated to JS logic here so the tests verify
// real behaviour without a live Redis process.

type EvalArgs = [script: string, numkeys: number, ...rest: string[]];

function makeMemoryRedis(): Redis {
  const store = new Map<string, string>();

  const parseScript = (script: string): 'CONSUME_OTP' | 'GET_DEL_NONCE' | null => {
    if (script.includes('__primary_missing__')) return 'CONSUME_OTP';
    if (script.includes('__nonce_mismatch__')) return 'GET_DEL_NONCE';
    return null;
  };

  const redis = {
    get: (key: string): Promise<string | null> => {
      return Promise.resolve(store.get(key) ?? null);
    },

    set: (key: string, value: string, ...args: unknown[]): Promise<'OK'> => {
      // Accept (key, value) or (key, value, 'EX', seconds) — ignore TTL
      void args;
      store.set(key, value);
      return Promise.resolve('OK' as const);
    },

    del: (...keys: string[]): Promise<number> => {
      let count = 0;
      for (const k of keys) {
        if (store.delete(k)) count++;
      }
      return Promise.resolve(count);
    },

    multi: () => {
      const ops: Array<() => void> = [];
      interface Pipeline {
        set: (key: string, value: string, ...args: unknown[]) => Pipeline;
        exec: () => Promise<unknown[]>;
      }
      const chain: Pipeline = {
        set: (key: string, value: string, ...args: unknown[]): Pipeline => {
          void args;
          ops.push(() => {
            store.set(key, value);
          });
          return chain;
        },
        exec: (): Promise<unknown[]> => {
          for (const op of ops) op();
          return Promise.resolve(ops.map(() => 'OK'));
        },
      };
      return chain;
    },

    eval: (...args: EvalArgs): Promise<string | null> => {
      const [script, , rawKey, ...argv] = args;
      const key = rawKey ?? '';
      const kind = parseScript(script);

      if (kind === 'CONSUME_OTP') {
        // KEYS[1] = secondary OTP key (ml:otp:<email>:<otp>)
        // Returns: JSON record, "" (secondary not found), or "__primary_missing__"
        const hash = store.get(key);
        if (!hash) return Promise.resolve('');
        const primaryKey = `ml:token:${hash}`;
        const val = store.get(primaryKey);
        if (!val) {
          store.delete(key);
          return Promise.resolve('__primary_missing__');
        }
        store.delete(primaryKey);
        store.delete(key);
        return Promise.resolve(val);
      }

      if (kind === 'GET_DEL_NONCE') {
        const val = store.get(key) ?? null;
        if (!val) return Promise.resolve('');
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(val) as Record<string, unknown>;
        }
        catch {
          return Promise.resolve('');
        }
        const expectedNonce = argv[0] ?? '';
        if (parsed['nonce'] !== expectedNonce) return Promise.resolve('__nonce_mismatch__');
        store.delete(key);
        return Promise.resolve(val);
      }

      return Promise.resolve(null);
    },
  } as unknown as Redis;

  return redis;
}

// ─────────────────────────────────────────────────────────────────────────────

describe('consumeMagicToken (nonce-aware, single-use)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('(a) returns the record on first consume and null on the second call (single-use)', async () => {
    const { createMagicToken, consumeMagicToken } = await import('../magicToken.js');
    const redis = makeMemoryRedis();

    const { rawToken, nonce } = await createMagicToken(redis, 'user@example.com');

    const first = await consumeMagicToken(redis, rawToken, nonce);
    expect(first).not.toBeNull();
    expect(first?.email).toBe('user@example.com');
    expect(first?.nonce).toBe(nonce);

    // Second call — key was DELed, must return null
    const second = await consumeMagicToken(redis, rawToken, nonce);
    expect(second).toBeNull();
  });

  it('(b) nonce mismatch returns null WITHOUT deleting the key — a subsequent correct-nonce consume still works', async () => {
    const { createMagicToken, consumeMagicToken } = await import('../magicToken.js');
    const redis = makeMemoryRedis();

    const { rawToken, nonce } = await createMagicToken(redis, 'user@example.com');

    // Wrong nonce — token must survive
    const mismatch = await consumeMagicToken(redis, rawToken, 'wrong-nonce-value');
    expect(mismatch).toBeNull();

    // Correct nonce — should still work because the key was NOT deleted
    const correct = await consumeMagicToken(redis, rawToken, nonce);
    expect(correct).not.toBeNull();
    expect(correct?.email).toBe('user@example.com');
  });

  it('(b) missing nonce (empty string) returns null and does not destroy the token', async () => {
    const { createMagicToken, consumeMagicToken } = await import('../magicToken.js');
    const redis = makeMemoryRedis();

    const { rawToken, nonce } = await createMagicToken(redis, 'user@example.com');

    // Missing nonce (empty string passed by route when cookie absent)
    const missing = await consumeMagicToken(redis, rawToken, '');
    expect(missing).toBeNull();

    // Token still there
    const correct = await consumeMagicToken(redis, rawToken, nonce);
    expect(correct).not.toBeNull();
  });

  it('returns null for a completely unknown token', async () => {
    const { consumeMagicToken } = await import('../magicToken.js');
    const redis = makeMemoryRedis();

    const result = await consumeMagicToken(redis, 'totally-made-up-token', 'any-nonce');
    expect(result).toBeNull();
  });
});

describe('consumeMagicOtp (nonce-free, single-use)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('(c) resolves via the OTP index, is single-use, cleans up the index key', async () => {
    const { createMagicToken, consumeMagicOtp } = await import('../magicToken.js');
    const redis = makeMemoryRedis();

    const { otp } = await createMagicToken(redis, 'user@example.com');

    const first = await consumeMagicOtp(redis, 'user@example.com', otp);
    expect(first).not.toBeNull();
    expect(first?.email).toBe('user@example.com');
    expect(first?.otp).toBe(otp);

    // Second call — primary consumed + OTP index removed → null
    const second = await consumeMagicOtp(redis, 'user@example.com', otp);
    expect(second).toBeNull();
  });

  it('(c) rejects a mismatched email — returns null even if OTP value exists for different email', async () => {
    const { createMagicToken, consumeMagicOtp } = await import('../magicToken.js');
    const redis = makeMemoryRedis();

    const { otp } = await createMagicToken(redis, 'alice@example.com');

    // Try to consume alice's OTP under bob's email
    const result = await consumeMagicOtp(redis, 'bob@example.com', otp);
    expect(result).toBeNull();

    // alice's token is still intact (otp index key was keyed by alice's email)
    const aliceResult = await consumeMagicOtp(redis, 'alice@example.com', otp);
    expect(aliceResult).not.toBeNull();
  });

  it('returns null for a wrong OTP code', async () => {
    const { createMagicToken, consumeMagicOtp } = await import('../magicToken.js');
    const redis = makeMemoryRedis();

    await createMagicToken(redis, 'user@example.com');

    const result = await consumeMagicOtp(redis, 'user@example.com', '000000');
    expect(result).toBeNull();
  });

  it('consuming via token first leaves OTP index stale — OTP consume returns null', async () => {
    const { createMagicToken, consumeMagicToken, consumeMagicOtp } = await import('../magicToken.js');
    const redis = makeMemoryRedis();

    const { rawToken, nonce, otp } = await createMagicToken(redis, 'user@example.com');

    // Consume via token first
    const tokenResult = await consumeMagicToken(redis, rawToken, nonce);
    expect(tokenResult).not.toBeNull();

    // OTP index still exists but primary key is gone — consumeMagicOtp must return null
    const otpResult = await consumeMagicOtp(redis, 'user@example.com', otp);
    expect(otpResult).toBeNull();
  });
});
