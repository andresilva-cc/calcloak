import { Redis } from 'ioredis';

import { createSharedLogger } from './observability/logger-redact.js';

const logger = createSharedLogger();

function redisHost(url: string): string {
  try {
    const parsed = new URL(url);
    const h = parsed.host; // host:port, no credentials
    return h.length > 0 ? h : 'unknown';
  }
  catch {
    return 'unknown';
  }
}

const cache = new Map<string, Redis>();

export function getRedis(url: string): Redis {
  const existing = cache.get(url);
  if (existing) {
    return existing;
  }

  const host = redisHost(url);
  const client = new Redis(url);
  // Allow Node.js to exit even if this connection is still open.
  // The underlying net.Socket exposes unref() but it only exists once connected.
  client.on('connect', () => {
    client.stream?.unref();
    logger.info({ host }, 'redis: connected');
  });
  client.on('error', (err: Error) => {
    logger.error({ err }, 'redis: connection error');
  });
  client.on('close', () => {
    logger.warn('redis: connection closed');
  });
  cache.set(url, client);
  return client;
}

// Separate cache for BullMQ connections — these require maxRetriesPerRequest: null
// and enableReadyCheck: false, which differ from the general-purpose getRedis() client.
// BullMQ internally .duplicate()s this connection for blocking operations, so sharing
// one instance per URL is safe and removes the per-Queue/Worker fresh-connection cost.
const bullmqCache = new Map<string, Redis>();

export function getBullmqConnection(url: string): Redis {
  const existing = bullmqCache.get(url);
  if (existing) {
    return existing;
  }
  const client = new Redis(url, { maxRetriesPerRequest: null, enableReadyCheck: false });
  client.on('error', (err: Error) => {
    logger.error({ err }, 'bullmq redis: connection error');
  });
  bullmqCache.set(url, client);
  return client;
}

export function _resetBullmqConnectionCache(): void {
  bullmqCache.clear();
}
