import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the postgres driver to avoid needing a real DB in unit tests.
// The drizzle postgres-js driver accesses client.options.parsers and client.options.serializers.
const mockClient = {
  options: {
    parsers: {} as Record<string, unknown>,
    serializers: {} as Record<string, unknown>,
  },
};

vi.mock('postgres', () => ({
  default: vi.fn(() => mockClient),
}));

describe('getDb factory', () => {
  beforeEach(async () => {
    const { _resetDbCache } = await import('../db/index.js');
    _resetDbCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('exports getDb function', async () => {
    const { getDb } = await import('../db/index.js');
    expect(typeof getDb).toBe('function');
  });

  it('returns a Drizzle instance when given a connection string', async () => {
    const { getDb } = await import('../db/index.js');
    const db = getDb('postgresql://localhost:5432/test');
    // Drizzle instances expose query builder methods
    expect(db).toBeDefined();
    expect(typeof db.select).toBe('function');
    expect(typeof db.insert).toBe('function');
    expect(typeof db.update).toBe('function');
    expect(typeof db.delete).toBe('function');
  });

  it('calls postgres() with the provided connection string and empty opts when DATABASE_SSL is not set', async () => {
    vi.stubEnv('DATABASE_SSL', undefined as unknown as string);
    const postgresModule = await import('postgres');
    const mockPostgres = vi.mocked(postgresModule.default);
    mockPostgres.mockClear();

    const { getDb } = await import('../db/index.js');
    getDb('postgresql://localhost:5432/mydb');

    expect(mockPostgres).toHaveBeenCalledWith('postgresql://localhost:5432/mydb', {});
  });

  it('calls postgres() with ssl: require when DATABASE_SSL=require', async () => {
    vi.stubEnv('DATABASE_SSL', 'require');
    const postgresModule = await import('postgres');
    const mockPostgres = vi.mocked(postgresModule.default);
    mockPostgres.mockClear();

    const { getDb } = await import('../db/index.js');
    getDb('postgresql://localhost:5432/mydb');

    expect(mockPostgres).toHaveBeenCalledWith('postgresql://localhost:5432/mydb', { ssl: 'require' });
  });
});
