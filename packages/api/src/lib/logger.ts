import pino from 'pino';

import { pinoErrSerializer, PINO_REDACT, resolveLevel } from '@calcloak/shared/observability/logger-redact';

const transport
  = process.env['NODE_ENV'] !== 'production'
    ? { target: 'pino-pretty' }
    : undefined;

export const logger = pino({
  level: resolveLevel(),
  transport,
  redact: PINO_REDACT,
  // Register under err, error, and e so GaxiosError stripping fires regardless of which key is used.
  serializers: { err: pinoErrSerializer, error: pinoErrSerializer, e: pinoErrSerializer },
});

export default logger;
