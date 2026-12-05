import { existsSync } from 'node:fs';

import { defineConfig } from 'drizzle-kit';

// Local convenience: pick up DATABASE_URL from the root .env when it isn't exported.
if (!process.env['DATABASE_URL'] && existsSync('.env')) {
  process.loadEnvFile('.env');
}

export default defineConfig({
  schema: './packages/shared/src/db/schema.ts',
  dialect: 'postgresql',
  out: './drizzle',
  dbCredentials: {
    url: process.env['DATABASE_URL'] ?? '',
  },
});
