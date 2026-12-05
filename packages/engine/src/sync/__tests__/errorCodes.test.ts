import { describe, expect, it } from 'vitest';

import { classifyError } from '../errorCodes.js';
import { CircuitBreakerError } from '../errors.js';

describe('classifyError', () => {
  it('returns circuit_breaker for CircuitBreakerError', () => {
    expect(classifyError(new CircuitBreakerError('mapping-1', 50))).toBe('circuit_breaker');
  });

  describe('auth_expired', () => {
    it('returns auth_expired for HTTP 401 status', () => {
      const err = Object.assign(new Error('Unauthorized'), { status: 401 });
      expect(classifyError(err)).toBe('auth_expired');
    });

    it('returns auth_expired for "Token has been expired or revoked" message', () => {
      const err = new Error('Token has been expired or revoked');
      expect(classifyError(err)).toBe('auth_expired');
    });

    it('returns auth_expired for "invalid_grant" in message', () => {
      const err = new Error('invalid_grant: account has been disabled');
      expect(classifyError(err)).toBe('auth_expired');
    });

    it('returns auth_expired for Microsoft token expired message', () => {
      const err = new Error('Microsoft access token expired or invalid');
      expect(classifyError(err)).toBe('auth_expired');
    });

    it('returns auth_expired for generic "token expired" message', () => {
      const err = new Error('token expired for user');
      expect(classifyError(err)).toBe('auth_expired');
    });
  });

  describe('permission_denied', () => {
    it('returns permission_denied for HTTP 403 status', () => {
      const err = Object.assign(new Error('Forbidden'), { status: 403 });
      expect(classifyError(err)).toBe('permission_denied');
    });

    it('returns permission_denied for "Forbidden" in message', () => {
      const err = new Error('Request failed: Forbidden');
      expect(classifyError(err)).toBe('permission_denied');
    });

    it('returns permission_denied for "insufficient permissions" in message', () => {
      const err = new Error('Google Calendar: insufficient permissions to access this resource');
      expect(classifyError(err)).toBe('permission_denied');
    });

    it('returns permission_denied for "access denied" in message', () => {
      const err = new Error('Access denied to calendar');
      expect(classifyError(err)).toBe('permission_denied');
    });
  });

  describe('calendar_not_found', () => {
    it('returns calendar_not_found for HTTP 404 status', () => {
      const err = Object.assign(new Error('Not Found'), { status: 404 });
      expect(classifyError(err)).toBe('calendar_not_found');
    });

    it('returns calendar_not_found for "Not Found" in message', () => {
      const err = new Error('Resource Not Found');
      expect(classifyError(err)).toBe('calendar_not_found');
    });

    it('returns calendar_not_found for "calendar not found" in message', () => {
      const err = new Error('calendar not found for the given id');
      expect(classifyError(err)).toBe('calendar_not_found');
    });

    it('does NOT classify HTTP 400 with "not found" in message as calendar_not_found', () => {
      const err = Object.assign(new Error('Bad Request: resource not found in body'), { status: 400 });
      expect(classifyError(err)).not.toBe('calendar_not_found');
    });
  });

  describe('rate_limited', () => {
    it('returns rate_limited for HTTP 429 status', () => {
      const err = Object.assign(new Error('Too Many Requests'), { status: 429 });
      expect(classifyError(err)).toBe('rate_limited');
    });

    it('returns rate_limited for "rate limit" in message', () => {
      const err = new Error('Rate limit exceeded');
      expect(classifyError(err)).toBe('rate_limited');
    });

    it('returns rate_limited for "Too Many Requests" in message', () => {
      const err = new Error('Too Many Requests from this client');
      expect(classifyError(err)).toBe('rate_limited');
    });

    it('returns rate_limited for "quota exceeded" in message', () => {
      const err = new Error('Google Calendar API quota exceeded');
      expect(classifyError(err)).toBe('rate_limited');
    });
  });

  describe('provider_unreachable', () => {
    it('returns provider_unreachable for ETIMEDOUT code', () => {
      const err = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
      expect(classifyError(err)).toBe('provider_unreachable');
    });

    it('returns provider_unreachable for ECONNREFUSED code', () => {
      const err = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      expect(classifyError(err)).toBe('provider_unreachable');
    });

    it('returns provider_unreachable for ENOTFOUND code', () => {
      const err = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
      expect(classifyError(err)).toBe('provider_unreachable');
    });

    it('returns provider_unreachable for ECONNRESET code', () => {
      const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      expect(classifyError(err)).toBe('provider_unreachable');
    });

    it('does NOT classify a code-only error as provider_unreachable when code is unknown', () => {
      const err = Object.assign(new Error('some weird error'), { code: 'EUNKNOWN_CODE' });
      // Falls through to unknown_error since the code is not in the known network set
      expect(classifyError(err)).toBe('unknown_error');
    });
  });

  describe('provider_error', () => {
    it('returns provider_error for HTTP 500 status', () => {
      const err = Object.assign(new Error('Internal Server Error'), { status: 500 });
      expect(classifyError(err)).toBe('provider_error');
    });

    it('returns provider_error for HTTP 503 status', () => {
      const err = Object.assign(new Error('Service Unavailable'), { status: 503 });
      expect(classifyError(err)).toBe('provider_error');
    });

    it('returns provider_error for HTTP 502 status', () => {
      const err = Object.assign(new Error('Bad Gateway'), { status: 502 });
      expect(classifyError(err)).toBe('provider_error');
    });
  });

  describe('unknown_error', () => {
    it('returns unknown_error for a plain Error with no recognizable pattern', () => {
      const err = new Error('Something completely unexpected happened');
      expect(classifyError(err)).toBe('unknown_error');
    });

    it('returns unknown_error for a non-Error value (string)', () => {
      expect(classifyError('just a string')).toBe('unknown_error');
    });

    it('returns unknown_error for null', () => {
      expect(classifyError(null)).toBe('unknown_error');
    });

    it('returns unknown_error for undefined', () => {
      expect(classifyError(undefined)).toBe('unknown_error');
    });

    it('returns unknown_error for a plain object', () => {
      expect(classifyError({ message: 'oops' })).toBe('unknown_error');
    });
  });
});
