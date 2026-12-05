import { describe, expect, it } from 'vitest';

import { crc32 } from '../crc32.js';

describe('crc32', () => {
  it('crc32("") === 0', () => {
    expect(crc32('')).toBe(0);
  });

  it('crc32("123456789") === 0xCBF43926 (3421780262)', () => {
    expect(crc32('123456789')).toBe(0xCBF43926);
  });

  it('crc32("a") matches known value 0xE8B7BE43 (3904355907)', () => {
    expect(crc32('a')).toBe(0xE8B7BE43);
  });

  it('is deterministic — same input always produces same output', () => {
    expect(crc32('hello')).toBe(crc32('hello'));
  });

  it('returns an unsigned 32-bit integer (>= 0)', () => {
    expect(crc32('test')).toBeGreaterThanOrEqual(0);
    expect(crc32('test')).toBeLessThanOrEqual(0xFFFFFFFF);
  });
});
