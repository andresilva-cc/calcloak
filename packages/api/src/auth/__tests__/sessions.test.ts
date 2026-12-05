import { SQL } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// We mock the drizzle DB to avoid needing a real PostgreSQL connection
// Each test sets up the mock behaviors for the DB operations

describe('sessions', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  describe('createSession', () => {
    it('inserts a session row and returns the session ID (UUID)', async () => {
      const insertedRows: unknown[] = [];
      const mockDb = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockImplementation((row: unknown) => {
            insertedRows.push(row);
            return Promise.resolve();
          }),
        }),
        delete: vi.fn(),
        select: vi.fn(),
      };

      const { createSession } = await import('../sessions.js');
      const sessionId = await createSession(mockDb as never, 'user-123');

      expect(typeof sessionId).toBe('string');
      // UUID format
      expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(mockDb.insert).toHaveBeenCalledOnce();
      expect(insertedRows).toHaveLength(1);
    });

    it('sets expires_at 7 days from now', async () => {
      const insertedRows: Array<{ expiresAt: string }> = [];
      const mockDb = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockImplementation((row: { expiresAt: string }) => {
            insertedRows.push(row);
            return Promise.resolve();
          }),
        }),
      };

      const before = new Date();
      const { createSession } = await import('../sessions.js');
      await createSession(mockDb as never, 'user-123');
      const after = new Date();

      const row = insertedRows[0];
      const expiresAt = new Date(row!.expiresAt);
      const sevenDaysFromBefore = new Date(before.getTime() + 7 * 24 * 60 * 60 * 1000);
      const sevenDaysFromAfter = new Date(after.getTime() + 7 * 24 * 60 * 60 * 1000);

      expect(expiresAt.getTime()).toBeGreaterThanOrEqual(sevenDaysFromBefore.getTime() - 1000);
      expect(expiresAt.getTime()).toBeLessThanOrEqual(sevenDaysFromAfter.getTime() + 1000);
    });

    it('sets user_id to the provided userId', async () => {
      const insertedRows: Array<{ userId: string }> = [];
      const mockDb = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockImplementation((row: { userId: string }) => {
            insertedRows.push(row);
            return Promise.resolve();
          }),
        }),
      };

      const { createSession } = await import('../sessions.js');
      await createSession(mockDb as never, 'user-xyz');

      expect(insertedRows[0]?.userId).toBe('user-xyz');
    });
  });

  describe('rotateSession', () => {
    it('returns a new session ID when old session exists and is not expired', async () => {
      const now = new Date();
      const futureExpiry = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const oldSessionRow = { id: 'old-session-id', userId: 'user-123', expiresAt: futureExpiry, createdAt: now.toISOString() };

      const insertedRows: unknown[] = [];
      const txMock = {
        delete: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([oldSessionRow]),
          }),
        }),
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockImplementation((row: unknown) => {
            insertedRows.push(row);
            return Promise.resolve();
          }),
        }),
      };
      const mockDb = {
        transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<string>) => fn(txMock)),
      };

      const { rotateSession } = await import('../sessions.js');
      const result = await rotateSession(mockDb as never, 'old-session-id');

      expect(result).not.toBeNull();
      expect(typeof result?.newSessionId).toBe('string');
      expect(result?.newSessionId).not.toBe('old-session-id');
      expect(result?.newSessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(result?.userId).toBe('user-123');
      expect(mockDb.transaction).toHaveBeenCalledOnce();
      expect(txMock.delete).toHaveBeenCalledOnce();
      expect(insertedRows).toHaveLength(1);
    });

    it('returns null when old session does not exist (already claimed or never existed)', async () => {
      const txMock = {
        delete: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
        insert: vi.fn(),
      };
      const mockDb = {
        transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<null>) => fn(txMock)),
      };

      const { rotateSession } = await import('../sessions.js');
      const result = await rotateSession(mockDb as never, 'nonexistent-session');

      expect(result).toBeNull();
      expect(txMock.insert).not.toHaveBeenCalled();
    });

    it('deletes the expired session and returns null without inserting a new one', async () => {
      const now = new Date();
      const pastExpiry = new Date(now.getTime() - 1000).toISOString();
      const expiredRow = { id: 'old-session-id', userId: 'user-123', expiresAt: pastExpiry, createdAt: now.toISOString() };

      const txMock = {
        delete: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([expiredRow]),
          }),
        }),
        insert: vi.fn(),
      };
      const mockDb = {
        transaction: vi.fn().mockImplementation((fn: (tx: typeof txMock) => Promise<null>) => fn(txMock)),
      };

      const { rotateSession } = await import('../sessions.js');
      const result = await rotateSession(mockDb as never, 'old-session-id');

      expect(result).toBeNull();
      // DELETE ran (atomic claim) but no INSERT (expired → don't reissue)
      expect(txMock.delete).toHaveBeenCalledOnce();
      expect(txMock.insert).not.toHaveBeenCalled();
    });

    it('atomic-claim branch: losing caller (DELETE returns []) returns null and never inserts', async () => {
      // Branch-witness of the atomic-claim contract: when DELETE ... RETURNING yields [],
      // the session was already claimed by another caller. rotateSession must return null
      // and must NOT call insert. This is the discriminating case — a pre-tx
      // SELECT-then-insert implementation would have inserted here and double-issued.
      // Note: this is a deterministic branch test against a mock DB, not a real-concurrency
      // test. True cross-process atomicity is enforced by Postgres row-locking on
      // DELETE ... RETURNING and is covered at the integration layer.
      const now = new Date();
      const futureExpiry = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const sessionRow = { id: 'shared-session', userId: 'user-xyz', expiresAt: futureExpiry, createdAt: now.toISOString() };

      function makeTxMock(returningRows: unknown[]) {
        return {
          delete: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue(returningRows),
            }),
          }),
          insert: vi.fn().mockReturnValue({
            values: vi.fn().mockResolvedValue(undefined),
          }),
        };
      }

      const txWinner = makeTxMock([sessionRow]); // wins: DELETE returns the row
      const txLoser = makeTxMock([]); // loses: DELETE returns nothing (already claimed)

      let callCount = 0;
      const mockDb = {
        transaction: vi.fn().mockImplementation((fn: (tx: ReturnType<typeof makeTxMock>) => Promise<unknown>) => {
          callCount++;
          return fn(callCount === 1 ? txWinner : txLoser);
        }),
      };

      const { rotateSession } = await import('../sessions.js');
      // Run sequentially — the mock is deterministic; Promise.all would not add concurrency here
      const result1 = await rotateSession(mockDb as never, 'shared-session'); // winner path
      const result2 = await rotateSession(mockDb as never, 'shared-session'); // loser path

      expect(result1).not.toBeNull();
      expect(result1?.userId).toBe('user-xyz');
      expect(result2).toBeNull();

      // Critical: the loser must NOT have called insert — proves no double-issue
      expect(txLoser.insert).not.toHaveBeenCalled();
      // Winner does insert exactly once
      expect(txWinner.insert).toHaveBeenCalledOnce();
    });
  });

  describe('deleteSession', () => {
    it('calls delete on the sessions table with the session ID', async () => {
      const mockDb = {
        delete: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      };

      const { deleteSession } = await import('../sessions.js');
      await deleteSession(mockDb as never, 'session-to-delete');

      expect(mockDb.delete).toHaveBeenCalledOnce();
    });

    it('does not throw when the session does not exist', async () => {
      const mockDb = {
        delete: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      };

      const { deleteSession } = await import('../sessions.js');
      await expect(deleteSession(mockDb as never, 'nonexistent-session')).resolves.toBeUndefined();
    });
  });

  describe('pruneExpiredSessions', () => {
    it('calls delete on sessions where expires_at < now', async () => {
      const whereMock = vi.fn().mockResolvedValue(undefined);
      const mockDb = {
        delete: vi.fn().mockReturnValue({
          where: whereMock,
        }),
      };

      const { pruneExpiredSessions } = await import('../sessions.js');
      await pruneExpiredSessions(mockDb as never);

      expect(mockDb.delete).toHaveBeenCalledOnce();
      const whereArg = (whereMock.mock.calls as unknown as [SQL][])[0]?.[0];
      expect(whereArg).toBeInstanceOf(SQL);
    });
  });
});
