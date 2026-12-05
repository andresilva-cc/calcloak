import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import type { getDb } from '@calcloak/shared/db';
import { users } from '@calcloak/shared/schema';
import { sendEmail } from '@calcloak/shared/email';

import { isInviteOnlyRegistration } from '../lib/inviteOnly.js';
import { logger } from '../lib/logger.js';
import { buildWelcomeEmail } from '../email/render.js';

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

// Arbitrary constant key for the advisory lock that serialises first-user creation.
const FIRST_USER_LOCK_KEY = 7_261_500_001;

type NewUserFields = { role: 'admin' | 'user'; status: 'active' | 'pending_invite' };

async function anyUserExists(db: Db | Tx): Promise<boolean> {
  const rows = await db.select({ id: users.id }).from(users).limit(1);
  return rows.length > 0;
}

/**
 * Insert a new user or update emailVerified=true for an existing one, atomically.
 * onConflictDoUpdate never touches status or role, so existing users are never changed.
 *
 * The very first account on an empty instance becomes an active admin, bypassing the
 * approval gate. That path holds a transaction-scoped advisory lock, so two
 * simultaneous first sign-ups can't both see an empty table.
 */
export async function findOrCreateUser(db: Db, email: string): Promise<{ id: string; role: string; status: string }> {
  const now = new Date().toISOString();
  const userId = randomUUID();
  const regular: NewUserFields = { role: 'user', status: isInviteOnlyRegistration() ? 'pending_invite' : 'active' };

  const upsert = (conn: Db | Tx, fields: NewUserFields) => conn
    .insert(users)
    .values({
      id: userId,
      email,
      displayName: null,
      passwordHash: null,
      status: fields.status,
      emailVerified: true,
      role: fields.role,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: users.email,
      set: { emailVerified: true, updatedAt: now },
    })
    .returning({ id: users.id, role: users.role, status: users.status });

  const rows = await anyUserExists(db)
    ? await upsert(db, regular)
    : await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${FIRST_USER_LOCK_KEY}::bigint)`);
        const isFirst = !(await anyUserExists(tx));
        return upsert(tx, isFirst ? { role: 'admin', status: 'active' } : regular);
      });

  const row = rows[0];
  if (!row) {
    throw new Error('findOrCreateUser: no row returned from upsert');
  }

  const wasInserted = row.id === userId;
  if (wasInserted && row.role === 'admin') {
    logger.info({ userId: row.id }, 'first account created: granted admin');
  }

  // Welcome email only for a newly inserted ACTIVE user. Pending users are welcomed by
  // the approval email later.
  if (wasInserted && row.status === 'active') {
    const welcome = buildWelcomeEmail(null, { appUrl: process.env['WEB_BASE_URL'] ?? '' });
    void sendEmail({ to: email, subject: welcome.subject, react: welcome.react });
  }

  return { id: row.id, role: row.role, status: row.status };
}
