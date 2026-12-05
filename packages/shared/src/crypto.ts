import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

const ERROR_MESSAGE
  = 'ENCRYPTION_KEY must be a 64-character hex string (32 bytes).'
    + ' Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"';

let cachedKey: Buffer | undefined;

// Loaded lazily so importing this module for timingSafeStringEq alone does not
// require ENCRYPTION_KEY to be set.
function getKey(): Buffer {
  if (cachedKey !== undefined) {
    return cachedKey;
  }
  const raw = process.env['ENCRYPTION_KEY'];
  if (!raw || raw.length !== 64) {
    throw new Error(ERROR_MESSAGE);
  }
  const buf = Buffer.from(raw, 'hex');
  if (buf.length !== 32) {
    throw new Error(ERROR_MESSAGE);
  }
  cachedKey = buf;
  return cachedKey;
}

/** Test-only helper: clears the memoized key so tests that stub ENCRYPTION_KEY get a fresh load. */
export function _resetKeyCache(): void {
  cachedKey = undefined;
}

/**
 * Constant-time string equality. Length mismatch short-circuits (length is not the
 * secret); equal-length strings are compared via timingSafeEqual to prevent timing
 * attacks on secret tokens.
 */
export function timingSafeStringEq(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function encrypt(plaintext: string): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', getKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decrypt(ciphertext: string): string {
  const parts = ciphertext.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid ciphertext format: expected iv:authTag:ciphertext');
  }
  const [ivHex, authTagHex, encryptedHex] = parts;
  const iv = Buffer.from(ivHex!, 'hex');
  const authTag = Buffer.from(authTagHex!, 'hex');
  const encrypted = Buffer.from(encryptedHex!, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', getKey(), iv);
  decipher.setAuthTag(authTag);
  return decipher.update(encrypted, undefined, 'utf8') + decipher.final('utf8');
}
