import { Writable } from 'node:stream';

import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { pinoErrSerializer, PINO_REDACT } from '@calcloak/shared/observability/logger-redact';

describe('logger', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('exports a pino logger instance with info/error/debug methods', async () => {
    const { logger } = await import('./logger.js');
    expect(typeof logger.info).toBe('function');
    expect(typeof logger.error).toBe('function');
    expect(typeof logger.debug).toBe('function');
  });

  it('defaults to "info" level when LOG_LEVEL is not set', async () => {
    delete process.env['LOG_LEVEL'];
    const { logger } = await import('./logger.js');
    expect(logger.level).toBe('info');
  });

  it('respects LOG_LEVEL env var when set to a valid level', async () => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    const { logger } = await import('./logger.js');
    expect(logger.level).toBe('debug');
  });

  it('throws when LOG_LEVEL is set to an invalid value', async () => {
    vi.stubEnv('LOG_LEVEL', 'verbose');
    await expect(import('./logger.js')).rejects.toThrow(/Invalid LOG_LEVEL/);
  });
});

// engine logger applies pinoErrSerializer: message/stack survive, secrets are stripped
describe('engine logger pinoErrSerializer integration', () => {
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
        serializers: { err: pinoErrSerializer, error: pinoErrSerializer, e: pinoErrSerializer },
      },
      dest,
    );
    return { log, getOutput: () => output };
  }

  it('preserves error message and stack in emitted JSON', () => {
    const { log, getOutput } = makeTestLogger();
    const err = new Error('token refresh failed');
    log.error({ err }, 'engine error');

    const parsed = JSON.parse(getOutput()) as Record<string, unknown>;
    const errField = parsed['err'] as Record<string, unknown>;
    expect(errField['message']).toBe('token refresh failed');
    expect(typeof errField['stack']).toBe('string');
  });

  it('strips config/request/response from GaxiosError-shaped errors', () => {
    const { log, getOutput } = makeTestLogger();
    const err = Object.assign(new Error('request failed'), {
      config: { data: { client_secret: 'VERY_SECRET' } },
      request: { body: '...' },
      response: { status: 400, data: { refresh_token: 'SECRET_RT' } },
    });
    log.error({ err }, 'engine error');

    const raw = getOutput();
    expect(raw).not.toContain('VERY_SECRET');
    expect(raw).not.toContain('SECRET_RT');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const errField = parsed['err'] as Record<string, unknown>;
    expect('config' in errField).toBe(false);
    expect('request' in errField).toBe(false);
    expect('response' in errField).toBe(false);
  });
});
