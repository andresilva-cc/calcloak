import { describe, expect, it } from 'vitest';
import { isDisposableEmail } from '../disposableEmail.js';

describe('isDisposableEmail', () => {
  it('returns true for a well-known disposable domain (mailinator.com)', () => {
    expect(isDisposableEmail('user@mailinator.com')).toBe(true);
  });

  it('returns true for another disposable domain (guerrillamail.com)', () => {
    expect(isDisposableEmail('test@guerrillamail.com')).toBe(true);
  });

  it('returns false for a legitimate domain (example.com)', () => {
    expect(isDisposableEmail('user@example.com')).toBe(false);
  });

  it('returns false for gmail.com', () => {
    expect(isDisposableEmail('user@gmail.com')).toBe(false);
  });

  it('returns false for a corporate domain', () => {
    expect(isDisposableEmail('user@company.io')).toBe(false);
  });

  it('is case-insensitive (uppercased domain)', () => {
    expect(isDisposableEmail('user@MAILINATOR.COM')).toBe(true);
  });

  it('returns false for an email without @', () => {
    expect(isDisposableEmail('notanemail')).toBe(false);
  });
});
