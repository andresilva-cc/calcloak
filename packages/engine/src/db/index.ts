import { getDb } from '@calcloak/shared/db';

const DATABASE_URL = process.env['DATABASE_URL'];
if (!DATABASE_URL) {
  throw new Error('DATABASE_URL environment variable is required');
}

export const db = getDb(DATABASE_URL);
