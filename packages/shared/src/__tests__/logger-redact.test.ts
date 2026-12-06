import { Writable } from 'node:stream';

import pino from 'pino';
import { DrizzleQueryError } from 'drizzle-orm';
import { GaxiosError } from 'gaxios';
import { describe, expect, it } from 'vitest';

import { pinoErrSerializer, PINO_REDACT } from '../observability/logger-redact.js';

/** Creates a pino logger that writes JSON to an in-memory buffer. */
function makeTestLogger() {
  let output = '';
  const dest = new Writable({
    write(chunk: Buffer, _enc: BufferEncoding, cb: () => void) {
      output += chunk.toString();
      cb();
    },
  });
  const log = pino(
    {
      level: 'trace',
      redact: PINO_REDACT,
      // Mirror the real logger: register under err, error, and e.
      serializers: { err: pinoErrSerializer, error: pinoErrSerializer, e: pinoErrSerializer },
    },
    dest,
  );
  const getOutput = () => output;
  return { log, getOutput };
}

/** Builds a synthetic GaxiosError-shaped Error. */
function makeGaxiosError(opts: {
  clientSecret?: string;
  code?: string;
  accessToken?: string;
  refreshToken?: string;
  authHeader?: string;
  responseData?: Record<string, unknown>;
  errorCode?: string;
  message?: string;
}): Error & Record<string, unknown> {
  const err = new Error(opts.message ?? 'Request failed with status code 400') as Error & Record<string, unknown>;
  err['config'] = {
    data: {
      ...(opts.clientSecret !== undefined && { client_secret: opts.clientSecret }),
      ...(opts.code !== undefined && { code: opts.code }),
      grant_type: 'authorization_code',
    },
    headers: {
      ...(opts.authHeader !== undefined && { Authorization: opts.authHeader }),
      'Content-Type': 'application/json',
    },
  };
  err['request'] = { body: JSON.stringify({ grant_type: 'authorization_code' }) };
  err['response'] = {
    status: 400,
    data: opts.responseData ?? {
      ...(opts.accessToken !== undefined && { access_token: opts.accessToken }),
      ...(opts.refreshToken !== undefined && { refresh_token: opts.refreshToken }),
      error: 'invalid_grant',
    },
  };
  if (opts.errorCode !== undefined) {
    err['code'] = opts.errorCode;
  }
  return err;
}

describe('PINO_REDACT + pinoErrSerializer', () => {
  describe('pinoErrSerializer — isolation (return value)', () => {
    it('strips config, request, response from GaxiosError-shaped errors', () => {
      const err = makeGaxiosError({
        clientSecret: 'cs-secret',
        code: 'oauth-code-abc',
        accessToken: 'at-secret',
        authHeader: 'Bearer header-secret',
      });

      const result = pinoErrSerializer(err) as Record<string, unknown>;

      expect('config' in result).toBe(false);
      expect('request' in result).toBe(false);
      expect('response' in result).toBe(false);
    });

    it('preserves message, stack, type on GaxiosError', () => {
      const err = makeGaxiosError({ message: 'OAuth token exchange failed', errorCode: 'ECONNRESET' });
      const result = pinoErrSerializer(err) as Record<string, unknown>;

      expect(result['message']).toBe('OAuth token exchange failed');
      expect(typeof result['stack']).toBe('string');
      expect(result['type']).toBe('Error');
    });

    it('preserves non-secret error code on GaxiosError', () => {
      const err = makeGaxiosError({ errorCode: '23505' });
      const result = pinoErrSerializer(err) as Record<string, unknown>;
      expect(result['code']).toBe('23505');
    });

    it('passes regular errors through unchanged', () => {
      const err = Object.assign(new Error('plain'), { code: 'ENOENT' });
      const result = pinoErrSerializer(err) as Record<string, unknown>;

      expect(result['message']).toBe('plain');
      expect(result['code']).toBe('ENOENT');
      expect('config' in result).toBe(false);
    });
  });

  describe('logger output — GaxiosError secrets never reach emitted JSON (err key)', () => {
    it('does not emit client_secret from GaxiosError config.data', () => {
      const { log, getOutput } = makeTestLogger();
      const err = makeGaxiosError({ clientSecret: 'VERY_SECRET_CLIENT_SECRET' });
      log.error({ err }, 'token exchange failed');

      expect(getOutput()).not.toContain('VERY_SECRET_CLIENT_SECRET');
    });

    it('does not emit OAuth code from GaxiosError config.data', () => {
      const { log, getOutput } = makeTestLogger();
      const err = makeGaxiosError({ code: 'OAUTH_CODE_XYZ_123' });
      log.error({ err }, 'token exchange failed');

      expect(getOutput()).not.toContain('OAUTH_CODE_XYZ_123');
    });

    it('does not emit Authorization header from GaxiosError config.headers', () => {
      const { log, getOutput } = makeTestLogger();
      const err = makeGaxiosError({ authHeader: 'Bearer SENSITIVE_ACCESS_TOKEN' });
      log.error({ err }, 'request failed');

      expect(getOutput()).not.toContain('SENSITIVE_ACCESS_TOKEN');
    });

    it('does not emit access_token or refresh_token from response.data', () => {
      const { log, getOutput } = makeTestLogger();
      const err = makeGaxiosError({
        accessToken: 'AT_RESPONSE_SECRET',
        refreshToken: 'RT_RESPONSE_SECRET',
      });
      log.error({ err }, 'response contained tokens');

      const out = getOutput();
      expect(out).not.toContain('AT_RESPONSE_SECRET');
      expect(out).not.toContain('RT_RESPONSE_SECRET');
    });

    it('still emits error message and stack trace', () => {
      const { log, getOutput } = makeTestLogger();
      const err = makeGaxiosError({ message: 'token_exchange_error_msg' });
      log.error({ err }, 'oauth error');

      const out = getOutput();
      expect(out).toContain('token_exchange_error_msg');
      expect(out).toContain('stack');
    });

    it('preserves non-secret error code (e.g. Postgres 23505)', () => {
      const { log, getOutput } = makeTestLogger();
      const err = makeGaxiosError({ errorCode: '23505' });
      log.error({ err }, 'db error');

      const parsed = JSON.parse(getOutput().trim()) as Record<string, unknown>;
      const errField = parsed['err'] as Record<string, unknown>;
      expect(errField['code']).toBe('23505');
    });

    // pino stdSerializers.err attaches a `raw` field with the original Error object.
    // That must NOT appear in emitted JSON — it could carry the original GaxiosError with all its secrets.
    it('does not emit a raw field in the serialized err output', () => {
      const { log, getOutput } = makeTestLogger();
      const err = makeGaxiosError({ clientSecret: 'RAW_FIELD_SECRET' });
      log.error({ err }, 'should not have raw');

      const parsed = JSON.parse(getOutput().trim()) as Record<string, unknown>;
      const errField = parsed['err'] as Record<string, unknown>;
      expect('raw' in errField).toBe(false);
      expect(getOutput()).not.toContain('RAW_FIELD_SECRET');
    });
  });

  describe('logger output — GaxiosError secrets stripped under error and e keys', () => {
    it('strips GaxiosError secrets when logged under error: key', () => {
      const { log, getOutput } = makeTestLogger();
      const error = makeGaxiosError({ clientSecret: 'ERROR_KEY_SECRET', authHeader: 'Bearer ERROR_KEY_HEADER' });
      log.error({ error }, 'should be stripped under error key');

      const out = getOutput();
      expect(out).not.toContain('ERROR_KEY_SECRET');
      expect(out).not.toContain('ERROR_KEY_HEADER');
    });

    it('strips GaxiosError secrets when logged under e: key', () => {
      const { log, getOutput } = makeTestLogger();
      const e = makeGaxiosError({ clientSecret: 'E_KEY_SECRET' });
      log.error({ e }, 'should be stripped under e key');

      expect(getOutput()).not.toContain('E_KEY_SECRET');
    });
  });

  describe('logger output — redact paths on plain log payloads', () => {
    it('redacts access_token at top level', () => {
      const { log, getOutput } = makeTestLogger();
      log.info({ access_token: 'AT_PLAIN_SECRET' }, 'token stored');

      expect(getOutput()).not.toContain('AT_PLAIN_SECRET');
      expect(getOutput()).toContain('[REDACTED]');
    });

    it('redacts refresh_token at top level', () => {
      const { log, getOutput } = makeTestLogger();
      log.info({ refresh_token: 'RT_PLAIN_SECRET' }, 'token stored');

      expect(getOutput()).not.toContain('RT_PLAIN_SECRET');
    });

    it('redacts password at top level', () => {
      const { log, getOutput } = makeTestLogger();
      log.info({ password: 'hunter2' }, 'login attempt');

      expect(getOutput()).not.toContain('hunter2');
    });

    it('redacts req.headers.authorization (lowercase)', () => {
      const { log, getOutput } = makeTestLogger();
      log.info({ req: { headers: { authorization: 'Bearer REQ_TOKEN_LOWER' } } }, 'incoming request');

      expect(getOutput()).not.toContain('REQ_TOKEN_LOWER');
    });

    it('redacts req.headers.Authorization (capital-A)', () => {
      const { log, getOutput } = makeTestLogger();
      log.info({ req: { headers: { Authorization: 'Bearer REQ_TOKEN_UPPER' } } }, 'incoming request');

      expect(getOutput()).not.toContain('REQ_TOKEN_UPPER');
    });

    it('redacts req.headers.cookie', () => {
      const { log, getOutput } = makeTestLogger();
      log.info({ req: { headers: { cookie: 'session=SESSION_SECRET' } } }, 'request');

      expect(getOutput()).not.toContain('SESSION_SECRET');
    });

    it('does NOT redact bare error code (23505 preserved)', () => {
      const { log, getOutput } = makeTestLogger();
      log.error({ code: '23505' }, 'db constraint violation');

      const parsed = JSON.parse(getOutput().trim()) as Record<string, unknown>;
      expect(parsed['code']).toBe('23505');
    });

    it('redacts client_secret in nested config.data', () => {
      const { log, getOutput } = makeTestLogger();
      log.info({ config: { data: { client_secret: 'CS_NESTED' } } }, 'outbound');

      expect(getOutput()).not.toContain('CS_NESTED');
    });

    // Top-level response.data and request.body
    it('redacts top-level response.data', () => {
      const { log, getOutput } = makeTestLogger();
      log.info({ response: { data: { access_token: 'RESP_DATA_SECRET' } } }, 'response');

      expect(getOutput()).not.toContain('RESP_DATA_SECRET');
    });

    it('redacts top-level request.body', () => {
      const { log, getOutput } = makeTestLogger();
      log.info({ request: { body: { client_secret: 'REQ_BODY_SECRET' } } }, 'request body');

      expect(getOutput()).not.toContain('REQ_BODY_SECRET');
    });

    // token path (confirm *.token wildcard fires)
    it('redacts nested token field', () => {
      const { log, getOutput } = makeTestLogger();
      log.info({ auth: { token: 'NESTED_TOKEN_SECRET' } }, 'auth info');

      expect(getOutput()).not.toContain('NESTED_TOKEN_SECRET');
    });
  });

  // Contract test against the real GaxiosError class — not a hand-crafted Error.
  // Locks the serializer against the actual class shape so a gaxios upgrade that changes
  // property names would be caught here.
  describe('real GaxiosError', () => {
    it('strips secret from GaxiosError.config logged through the real class', () => {
      const { log, getOutput } = makeTestLogger();
      const realErr = new GaxiosError(
        'Request failed',
        {
          headers: { Authorization: 'Bearer REAL_GAXI_SECRET' },
          data: { client_secret: 'REAL_GAXI_CS' },
          url: 'https://oauth2.googleapis.com/token',
          method: 'POST',
        },
        {
          status: 400,
          statusText: 'Bad Request',
          data: { access_token: 'REAL_GAXI_AT', error: 'invalid_grant' },
          headers: {},
          config: {} as never,
          request: {} as never,
        },
      );

      log.error({ err: realErr }, 'real GaxiosError logged');
      const out = getOutput();

      expect(out).not.toContain('REAL_GAXI_SECRET');
      expect(out).not.toContain('REAL_GAXI_CS');
      expect(out).not.toContain('REAL_GAXI_AT');
      // Message and stack must still appear.
      expect(out).toContain('Request failed');
      expect(out).toContain('stack');
    });
  });
});

describe('pinoErrSerializer — DrizzleQueryError', () => {
  function makeQueryError(): DrizzleQueryError {
    const pgError = Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), {
      code: '23505',
      detail: 'Key (email)=(alice@example.com) already exists.',
    });
    return new DrizzleQueryError(
      'insert into "users" ("email", "refresh_token") values ($1, $2)',
      ['alice@example.com', 'ENCRYPTED_TOKEN_BLOB'],
      pgError,
    );
  }

  it('drops params and redacts them from message and stack', () => {
    const { log, getOutput } = makeTestLogger();
    log.error({ err: makeQueryError() }, 'db write failed');

    const out = getOutput();
    expect(out).not.toContain('alice@example.com');
    expect(out).not.toContain('ENCRYPTED_TOKEN_BLOB');

    const { err } = JSON.parse(out.trim()) as { err: Record<string, unknown> };
    expect(err['params']).toBeUndefined();
    expect(err['message']).toContain('params: [REDACTED]');
    expect(err['stack']).toContain('params: [REDACTED]');
    expect(err['stack']).toContain('    at ');
  });

  it('keeps the parameterized query and the Postgres code from the cause', () => {
    const { log, getOutput } = makeTestLogger();
    log.error({ err: makeQueryError() }, 'db write failed');

    const { err } = JSON.parse(getOutput().trim()) as { err: Record<string, unknown> };
    expect(err['query']).toBe('insert into "users" ("email", "refresh_token") values ($1, $2)');
    expect(err['message']).toContain('duplicate key value violates unique constraint');
    expect(err['cause']).toMatchObject({ code: '23505' });
    expect((err['cause'] as Record<string, unknown>)['detail']).toBeUndefined();
  });

  it('leaves errors without a failed query untouched', () => {
    const err = Object.assign(new Error('boom'), { code: 'ECONNRESET' });
    const serialized = pinoErrSerializer(err);
    expect(serialized.message).toBe('boom');
    expect(serialized['code']).toBe('ECONNRESET');
  });
});
