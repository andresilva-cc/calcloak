import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const VALID_KEY = 'a'.repeat(64);

describe('packages/shared crypto', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('module import without ENCRYPTION_KEY (Arch-W1)', () => {
    it('can be imported and timingSafeStringEq used without ENCRYPTION_KEY set', async () => {
      vi.stubEnv('ENCRYPTION_KEY', undefined as unknown as string);
      // Must NOT throw — timingSafeStringEq is key-independent
      const { timingSafeStringEq } = await import('../crypto.js');
      expect(timingSafeStringEq('abc', 'abc')).toBe(true);
      expect(timingSafeStringEq('abc', 'xyz')).toBe(false);
    });
  });

  describe('encrypt/decrypt throw when ENCRYPTION_KEY is absent at call time', () => {
    it('encrypt throws when ENCRYPTION_KEY is not set', async () => {
      vi.stubEnv('ENCRYPTION_KEY', undefined as unknown as string);
      const { encrypt } = await import('../crypto.js');
      expect(() => encrypt('hello')).toThrow(/ENCRYPTION_KEY must be a 64-character hex string/);
    });

    it('decrypt throws when ENCRYPTION_KEY is not set', async () => {
      vi.stubEnv('ENCRYPTION_KEY', undefined as unknown as string);
      const { decrypt } = await import('../crypto.js');
      expect(() => decrypt('aa:bb:cc')).toThrow(/ENCRYPTION_KEY must be a 64-character hex string/);
    });

    it('encrypt throws when ENCRYPTION_KEY is too short', async () => {
      vi.stubEnv('ENCRYPTION_KEY', 'abcd1234');
      const { encrypt } = await import('../crypto.js');
      expect(() => encrypt('hello')).toThrow(/ENCRYPTION_KEY must be a 64-character hex string/);
    });

    it('encrypt throws when ENCRYPTION_KEY is 65 characters (odd-length hex)', async () => {
      vi.stubEnv('ENCRYPTION_KEY', 'a'.repeat(65));
      const { encrypt } = await import('../crypto.js');
      expect(() => encrypt('hello')).toThrow(/ENCRYPTION_KEY must be a 64-character hex string/);
    });
  });

  describe('encrypt', () => {
    it('returns a non-empty string different from the input', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { encrypt } = await import('../crypto.js');
      const result = encrypt('test-token');
      expect(result).toBeTruthy();
      expect(result).not.toBe('test-token');
    });

    it('produces different ciphertext for the same input (unique IVs)', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { encrypt } = await import('../crypto.js');
      const first = encrypt('test-token');
      const second = encrypt('test-token');
      expect(first).not.toBe(second);
    });

    it('returns the format iv:authTag:ciphertext in hex', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { encrypt } = await import('../crypto.js');
      const result = encrypt('hello');
      const parts = result.split(':');
      expect(parts).toHaveLength(3);
      expect(parts[0]).toHaveLength(32);
      expect(parts[1]).toHaveLength(32);
      expect(parts[2]!.length).toBeGreaterThan(0);
    });
  });

  describe('decrypt', () => {
    it('round-trips: decrypt(encrypt(plaintext)) === plaintext', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { encrypt, decrypt } = await import('../crypto.js');
      const plaintext = 'test-token';
      const encrypted = encrypt(plaintext);
      expect(decrypt(encrypted)).toBe(plaintext);
    });

    it('throws on invalid ciphertext format', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { decrypt } = await import('../crypto.js');
      expect(() => decrypt('not-valid-format')).toThrow(
        /Invalid ciphertext format/,
      );
    });
  });

  describe('timingSafeStringEq', () => {
    it('returns false for strings of different lengths', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { timingSafeStringEq } = await import('../crypto.js');
      expect(timingSafeStringEq('short', 'much-longer-string')).toBe(false);
    });

    it('returns true for identical strings', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { timingSafeStringEq } = await import('../crypto.js');
      expect(timingSafeStringEq('secret-token', 'secret-token')).toBe(true);
    });

    it('returns false for equal-length strings that differ (exercises timingSafeEqual buffer path)', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { timingSafeStringEq } = await import('../crypto.js');
      // Same length so length pre-check passes; timingSafeEqual must catch the difference
      expect(timingSafeStringEq('aaaa', 'bbbb')).toBe(false);
    });

    it('returns false for empty strings that differ by non-empty', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { timingSafeStringEq } = await import('../crypto.js');
      expect(timingSafeStringEq('', 'x')).toBe(false);
    });

    it('returns true for two empty strings', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { timingSafeStringEq } = await import('../crypto.js');
      expect(timingSafeStringEq('', '')).toBe(true);
    });
  });

  describe('_resetKeyCache (test helper)', () => {
    it('allows the key to be re-read after reset', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { encrypt, _resetKeyCache } = await import('../crypto.js');
      // Prime the cache
      encrypt('hello');
      // Reset and ensure re-read works with same key
      _resetKeyCache();
      expect(() => encrypt('hello')).not.toThrow();
    });
  });
});
