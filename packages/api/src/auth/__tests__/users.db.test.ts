// Runs against a real, migrated Postgres. Skipped unless TEST_DATABASE_URL is set.
// WARNING: it truncates the users table (and everything that cascades from it).
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getDb } from '@calcloak/shared/db';
import { inviteCodes, users } from '@calcloak/shared/schema';

vi.mock('@calcloak/shared/email', () => ({ sendEmail: vi.fn() }));
vi.mock('@calcloak/shared/redis', () => ({ getRedis: () => ({ del: vi.fn().mockResolvedValue(1) }) }));
vi.mock('../../middleware/rateLimit.js', () => ({ checkRedisRateLimit: vi.fn().mockResolvedValue(true) }));

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL'];

describe.skipIf(!TEST_DATABASE_URL)('findOrCreateUser against Postgres', () => {
  const db = getDb(TEST_DATABASE_URL ?? '');

  beforeEach(async () => {
    vi.stubEnv('JWT_SECRET', 'x'.repeat(48));
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    vi.stubEnv('INVITE_ONLY_REGISTRATION', undefined as unknown as string);
    await db.execute('TRUNCATE users, invite_codes CASCADE');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await db.execute('TRUNCATE users, invite_codes CASCADE');
    await db.$client.end();
  });

  async function rowFor(email: string) {
    const rows = await db.select({ role: users.role, status: users.status }).from(users).where(eq(users.email, email));
    return rows[0];
  }

  it('first user becomes an active admin; the second is pending', async () => {
    const { findOrCreateUser } = await import('../users.js');
    await findOrCreateUser(db, 'first@example.com');
    await findOrCreateUser(db, 'second@example.com');

    expect(await rowFor('first@example.com')).toEqual({ role: 'admin', status: 'active' });
    expect(await rowFor('second@example.com')).toEqual({ role: 'user', status: 'pending_invite' });
  });

  it('signing in again does not change an existing user', async () => {
    const { findOrCreateUser } = await import('../users.js');
    await findOrCreateUser(db, 'first@example.com');
    await findOrCreateUser(db, 'second@example.com');
    await findOrCreateUser(db, 'second@example.com');

    expect(await rowFor('second@example.com')).toEqual({ role: 'user', status: 'pending_invite' });
  });

  it('with INVITE_ONLY_REGISTRATION=false, later users are active (but not admin)', async () => {
    vi.stubEnv('INVITE_ONLY_REGISTRATION', 'false');
    const { findOrCreateUser } = await import('../users.js');
    await findOrCreateUser(db, 'first@example.com');
    await findOrCreateUser(db, 'second@example.com');

    expect(await rowFor('first@example.com')).toEqual({ role: 'admin', status: 'active' });
    expect(await rowFor('second@example.com')).toEqual({ role: 'user', status: 'active' });
  });

  it('concurrent first sign-ups produce exactly one admin', async () => {
    const { findOrCreateUser } = await import('../users.js');
    // One warmed-up client per racer, so every sign-up really runs on its own connection.
    const racers = Array.from({ length: 10 }, (_, i) => getDb(`${TEST_DATABASE_URL}?application_name=racer${i}`));
    await Promise.all(racers.map(r => r.execute('SELECT 1')));
    try {
      await Promise.all(racers.map((r, i) => findOrCreateUser(r, `racer${i}@example.com`)));
    }
    finally {
      await Promise.all(racers.map(r => r.$client.end()));
    }

    const all = await db.select({ role: users.role, status: users.status }).from(users);
    expect(all).toHaveLength(10);
    expect(all.filter(u => u.role === 'admin')).toEqual([{ role: 'admin', status: 'active' }]);
    expect(all.filter(u => u.status === 'pending_invite')).toHaveLength(9);
  });

  it('a pending second user who redeems an invite code becomes active', async () => {
    const { findOrCreateUser } = await import('../users.js');
    const { signAccessToken } = await import('../jwt.js');
    const { inviteRouter } = await import('../../routes/invite.js');

    await findOrCreateUser(db, 'first@example.com');
    const second = await findOrCreateUser(db, 'second@example.com');
    await db.insert(inviteCodes).values({ code: 'WELCOME1', maxUses: 1 });

    const app = new Hono<{ Variables: { db: typeof db } }>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      await next();
    });
    app.route('/v1/invite', inviteRouter);

    const res = await app.request('/v1/invite/redeem', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${await signAccessToken(second.id, second.role)}`,
      },
      body: JSON.stringify({ code: 'welcome1' }),
    });

    expect(res.status).toBe(200);
    expect(await rowFor('second@example.com')).toEqual({ role: 'user', status: 'active' });
  });
});
