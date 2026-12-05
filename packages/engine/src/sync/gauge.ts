import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

import type * as schema from '../db/schema.js';
import { createRepository } from '../db/repository.js';
import logger from '../lib/logger.js';

type Db = PostgresJsDatabase<typeof schema>;

/**
 * Emits a structured log line with the count of accounts in needs_reauth status.
 * Meant for a log-based metric and alert (e.g. a reauth spike); see docs/observability/slo.md.
 */
export async function emitNeedsReauthGauge(db: Db): Promise<void> {
  const repo = createRepository(db);
  const count = await repo.countAccountsNeedingReauth();
  logger.info({ event: 'gauge_needs_reauth', count }, 'needs_reauth gauge');
}
