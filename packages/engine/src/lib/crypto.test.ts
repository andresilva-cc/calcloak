import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const VALID_KEY = 'a'.repeat(64);

describe('crypto', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('encrypt/decrypt throw when ENCRYPTION_KEY is absent at call time', () => {
    it('encrypt throws when ENCRYPTION_KEY is not set', async () => {
      vi.stubEnv('ENCRYPTION_KEY', undefined as unknown as string);
      const { encrypt } = await import('./crypto.js');
      expect(() => encrypt('hello')).toThrow(
        /ENCRYPTION_KEY must be a 64-character hex string/,
      );
    });

    it('encrypt throws when ENCRYPTION_KEY is an empty string', async () => {
      vi.stubEnv('ENCRYPTION_KEY', '');
      const { encrypt } = await import('./crypto.js');
      expect(() => encrypt('hello')).toThrow(
        /ENCRYPTION_KEY must be a 64-character hex string/,
      );
    });

    it('encrypt throws when ENCRYPTION_KEY decodes to fewer than 32 bytes', async () => {
      vi.stubEnv('ENCRYPTION_KEY', 'abcd1234');
      const { encrypt } = await import('./crypto.js');
      expect(() => encrypt('hello')).toThrow(
        /ENCRYPTION_KEY must be a 64-character hex string/,
      );
    });

    it('encrypt throws when ENCRYPTION_KEY is 65 characters (odd-length hex)', async () => {
      vi.stubEnv('ENCRYPTION_KEY', 'a'.repeat(65));
      const { encrypt } = await import('./crypto.js');
      expect(() => encrypt('hello')).toThrow(
        /ENCRYPTION_KEY must be a 64-character hex string/,
      );
    });

    it('includes the generation hint in the error message', async () => {
      vi.stubEnv('ENCRYPTION_KEY', undefined as unknown as string);
      const { encrypt } = await import('./crypto.js');
      expect(() => encrypt('hello')).toThrow(
        /node -e "console\.log\(require\('crypto'\)\.randomBytes\(32\)\.toString\('hex'\)\)"/,
      );
    });
  });

  describe('encrypt', () => {
    it('returns a non-empty string different from the input', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { encrypt } = await import('./crypto.js');
      const result = encrypt('test-token');
      expect(result).toBeTruthy();
      expect(result).not.toBe('test-token');
    });

    it('produces different ciphertext for the same input (unique IVs)', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { encrypt } = await import('./crypto.js');
      const first = encrypt('test-token');
      const second = encrypt('test-token');
      expect(first).not.toBe(second);
    });

    it('returns the format iv:authTag:ciphertext in hex', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { encrypt } = await import('./crypto.js');
      const result = encrypt('hello');
      const parts = result.split(':');
      expect(parts).toHaveLength(3);
      // IV is 16 bytes = 32 hex chars
      expect(parts[0]).toHaveLength(32);
      // Auth tag is 16 bytes = 32 hex chars
      expect(parts[1]).toHaveLength(32);
      // Ciphertext should be non-empty
      expect(parts[2]!.length).toBeGreaterThan(0);
    });
  });

  describe('decrypt', () => {
    it('round-trips: decrypt(encrypt(plaintext)) === plaintext', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { encrypt, decrypt } = await import('./crypto.js');
      const plaintext = 'test-token';
      const encrypted = encrypt(plaintext);
      expect(decrypt(encrypted)).toBe(plaintext);
    });

    it('round-trips with various content types', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { encrypt, decrypt } = await import('./crypto.js');
      const inputs = [
        '',
        'short',
        'a'.repeat(10000),
        'special chars: !@#$%^&*()_+-={}[]|;:,.<>?',
        'unicode: \u00e9\u00e8\u00ea \u00fc\u00f6\u00e4',
      ];
      for (const input of inputs) {
        expect(decrypt(encrypt(input))).toBe(input);
      }
    });

    it('throws on tampered ciphertext (auth tag verification failure)', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { encrypt, decrypt } = await import('./crypto.js');
      const encrypted = encrypt('test-token');
      const parts = encrypted.split(':');
      // Tamper with the ciphertext portion
      const tampered = `${parts[0]}:${parts[1]}:ff${parts[2]!.slice(2)}`;
      expect(() => decrypt(tampered)).toThrow();
    });

    it('throws on tampered auth tag', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { encrypt, decrypt } = await import('./crypto.js');
      const encrypted = encrypt('test-token');
      const parts = encrypted.split(':');
      const tamperedTag = 'ff'.repeat(16);
      const tampered = `${parts[0]}:${tamperedTag}:${parts[2]}`;
      expect(() => decrypt(tampered)).toThrow();
    });

    it('throws on invalid ciphertext format', async () => {
      vi.stubEnv('ENCRYPTION_KEY', VALID_KEY);
      const { decrypt } = await import('./crypto.js');
      expect(() => decrypt('not-valid-format')).toThrow(
        /Invalid ciphertext format/,
      );
    });
  });
});
