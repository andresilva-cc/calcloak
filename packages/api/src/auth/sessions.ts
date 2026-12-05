import { randomUUID } from 'node:crypto';

import { eq, lt } from 'drizzle-orm';

import type { getDb } from '@calcloak/shared/db';
import { sessions } from '@calcloak/shared/schema';

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

async function insertSession(db: Db | Tx, userId: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();

  await db.insert(sessions).values({
    id,
    userId,
    expiresAt,
    createdAt: now.toISOString(),
  });

  return id;
}

export async function createSession(db: Db, userId: string): Promise<string> {
  return insertSession(db, userId);
}

export async function rotateSession(db: Db, oldSessionId: string): Promise<{ newSessionId: string; userId: string } | null> {
  return db.transaction(async (tx) => {
    const deleted = await tx.delete(sessions).where(eq(sessions.id, oldSessionId)).returning();
    const row = deleted[0];
    if (!row) {
      return null;
    }
    if (new Date(row.expiresAt) <= new Date()) {
      return null;
    }
    const newSessionId = await insertSession(tx, row.userId);
    return { newSessionId, userId: row.userId };
  });
}

export async function deleteSession(db: Db, sessionId: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, sessionId));
}

export async function pruneExpiredSessions(db: Db): Promise<void> {
  const now = new Date().toISOString();
  await db.delete(sessions).where(lt(sessions.expiresAt, now));
}
