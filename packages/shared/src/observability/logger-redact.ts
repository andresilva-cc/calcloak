import pino from 'pino';

import { isFailedQueryMessage, redactQueryParamsIn } from './redact-query-params.js';

const VALID_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
type LogLevel = typeof VALID_LEVELS[number];

/**
 * Resolves the pino log level from LOG_LEVEL env var.
 * Defaults to 'info'. Throws on invalid values.
 */
export function resolveLevel(): LogLevel {
  const raw = process.env['LOG_LEVEL'];
  if (raw === undefined) {
    return 'info';
  }
  if ((VALID_LEVELS as readonly string[]).includes(raw)) {
    return raw as LogLevel;
  }
  throw new Error(
    `Invalid LOG_LEVEL "${raw}". Valid values: ${VALID_LEVELS.join(', ')}`,
  );
}

/**
 * Pino redact configuration shared by all packages.
 *
 * Fields covered:
 * - OAuth/auth tokens and secrets wherever they appear in the log payload
 * - HTTP request headers (authorization, cookie)
 * - Request/response bodies (config.body, config.data, request.body, response.data)
 *   — this strips GaxiosError request payloads that carry client_secret + code
 *
 * NOTE: bare `code` is intentionally absent (same rationale as sentry-scrub.ts):
 * it would censor Postgres error codes ('23505'), HTTP status codes, etc.
 * OAuth authorization codes are stripped via config.data / config.body paths.
 *
 * TRADEOFF: `token` / `*.token` is a wildcard that can over-redact benign fields
 * also named `token` (e.g. pagination tokens). This is an accepted tradeoff — a
 * generic `token` field logged in plain context is almost certainly a secret.
 *
 * STRATEGY: pino redact handles structured-payload secrets (top-level fields,
 * request headers). The `pinoErrSerializer` handles GaxiosError objects whose
 * secrets are buried inside `config.data`, `config.headers`, and `response.data`
 * sub-objects — paths that pino redact cannot reach once they are nested inside
 * an Error's enumerable properties. Both layers are needed; they are complementary.
 */
export const PINO_REDACT: pino.LoggerOptions['redact'] = {
  paths: [
    // Top-level and wildcard secret fields
    'access_token',
    '*.access_token',
    'refresh_token',
    '*.refresh_token',
    'client_secret',
    '*.client_secret',
    'password',
    '*.password',
    'token',
    '*.token',
    // Magic-link / OTP credentials — defense-in-depth; never log raw OTP/code values
    'otp',
    '*.otp',
    'nonce',
    '*.nonce',
    // HTTP request headers (Hono / node http)
    'req.headers.authorization',
    'req.headers.Authorization',
    'req.headers.cookie',
    // Axios / GaxiosError config body and headers
    'config.body',
    '*.config.body',
    'config.data',
    '*.config.data',
    'config.headers.authorization',
    '*.config.headers.authorization',
    'config.headers.Authorization',
    '*.config.headers.Authorization',
    // Response and request bodies (top-level and nested)
    'response.data',
    '*.response.data',
    'request.body',
    '*.request.body',
  ],
  censor: '[REDACTED]',
};

/**
 * Custom pino err serializer that strips secret-bearing fields from
 * GaxiosError-like errors before they reach the log stream.
 *
 * A GaxiosError is identified by the presence of `.config` or `.response` on
 * the serialized output (pino.stdSerializers.err copies enumerable properties).
 * We remove `.config`, `.request`, and `.response` from those objects while
 * preserving `message`, `stack`, `type`, `code`, and any other safe fields.
 *
 * Plain errors (no `.config`/`.response`) pass through unchanged.
 *
 * Registered under keys `err`, `error`, and `e` — errors must be logged under
 * one of those keys (e.g. `logger.error({ err }, msg)`) to get GaxiosError stripping.
 *
 * NOTE: pino only invokes serializers when the value is an actual Error object,
 * so the parameter type can be tightened to `Error` with no runtime guard needed.
 */
export function pinoErrSerializer(err: Error): pino.SerializedError {
  let base = pino.stdSerializers.err(err);

  // GaxiosError detection: stdlib serializer copies enumerable props, so
  // config/response/request are present on `base` if they were on the Error.
  if (
    base !== null
    && typeof base === 'object'
    && ('config' in base || 'response' in base || 'request' in base)
  ) {
    const { config: _c, request: _req, response: _res, ...safe } = base as Record<string, unknown>;
    base = safe as pino.SerializedError;
  }

  if (isFailedQueryMessage(err.message) || 'params' in err) {
    return redactFailedQuery(err, base);
  }

  return base;
}

/**
 * DrizzleQueryError carries the bound values in `.params` and in its message/stack.
 * Drops `params`, redacts the params line, and keeps `query` (parameterized SQL) plus
 * the driver error from `.cause` (for the Postgres SQLSTATE), minus its `detail`,
 * which can echo row values (e.g. "Key (email)=(...) already exists").
 */
function redactFailedQuery(err: Error, base: pino.SerializedError): pino.SerializedError {
  const { params: _params, ...rest } = base as Record<string, unknown>;
  const safe = rest as pino.SerializedError;
  if (typeof err.message === 'string') {
    safe.message = redactQueryParamsIn(safe.message, err.message);
    if (typeof safe.stack === 'string') {
      safe.stack = redactQueryParamsIn(safe.stack, err.message);
    }
  }
  if (err.cause instanceof Error) {
    const { detail: _detail, parameters: _parameters, ...cause } = pinoErrSerializer(err.cause) as Record<string, unknown>;
    (safe as Record<string, unknown>)['cause'] = cause;
  }
  return safe;
}

/**
 * Creates a pino logger configured with the shared redact + serializer pipeline.
 * Use this in all shared-package modules instead of bare pino({ level }).
 */
export function createSharedLogger(bindings?: Record<string, string>): pino.Logger {
  const base = pino({
    level: resolveLevel(),
    redact: PINO_REDACT,
    serializers: { err: pinoErrSerializer, error: pinoErrSerializer, e: pinoErrSerializer },
  });
  return bindings ? base.child(bindings) : base;
}
