import type pino from 'pino';

import type { getDb } from '@calcloak/shared/db';

/**
 * Hono context variables shared across the app and all routers.
 * Routers that add user-specific variables (e.g. `user`) extend this locally.
 */
export type AppVariables = {
  db: ReturnType<typeof getDb>;
  requestId: string;
  logger: pino.Logger;
};
