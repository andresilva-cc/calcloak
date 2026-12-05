import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import { createSharedLogger } from '../observability/logger-redact.js';
import * as schema from './schema.js';

const logger = createSharedLogger();

function dbHost(connectionString: string): string {
  try {
    const parsed = new URL(connectionString);
    const h = parsed.hostname; // host only, no port/creds
    return h.length > 0 ? h : 'unknown';
  }
  catch {
    return 'unknown';
  }
}

type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>;
const cache = new Map<string, DrizzleDb>();

export function getDb(connectionString: string): DrizzleDb {
  const existing = cache.get(connectionString);
  if (existing) {
    return existing;
  }
  const ssl = process.env['DATABASE_SSL'] === 'require' ? ('require' as const) : undefined;
  const _rawMax = Number(process.env['DATABASE_POOL_MAX']);
  const max = Number.isInteger(_rawMax) && _rawMax > 0 ? _rawMax : undefined;
  const client = postgres(connectionString, { ...(ssl ? { ssl } : {}), ...(max !== undefined ? { max } : {}) });
  logger.info({ host: dbHost(connectionString), ssl: !!ssl, poolMax: max ?? 'default' }, 'db: pool initialized');
  const db = drizzle(client, { schema });
  cache.set(connectionString, db);
  return db;
}

export function _resetDbCache(): void {
  cache.clear();
}
