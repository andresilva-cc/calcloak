import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock ioredis so tests don't require a live Redis server
const mockOn = vi.fn().mockReturnThis();
const MockRedis = vi.fn().mockImplementation(() => ({ on: mockOn }));

vi.mock('ioredis', () => ({
  default: MockRedis,
  Redis: MockRedis,
}));

describe('getRedis', () => {
  beforeEach(() => {
    vi.resetModules();
    MockRedis.mockClear();
    mockOn.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns a Redis instance for the given URL', async () => {
    const { getRedis } = await import('../redis.js');
    const redis = getRedis('redis://localhost:6379');
    expect(redis).toBeDefined();
  });

  it('registers a connect handler to unref the socket', async () => {
    const { getRedis } = await import('../redis.js');
    getRedis('redis://localhost:6379');
    expect(mockOn).toHaveBeenCalledWith('connect', expect.any(Function));
  });

  it('returns the same cached instance for the same URL on subsequent calls', async () => {
    const { getRedis } = await import('../redis.js');
    const r1 = getRedis('redis://localhost:6379');
    const r2 = getRedis('redis://localhost:6379');
    expect(r1).toBe(r2);
    // Redis constructor called only once despite two getRedis calls
    expect(MockRedis).toHaveBeenCalledOnce();
  });

  it('creates a new instance for a different URL', async () => {
    const { getRedis } = await import('../redis.js');
    const r1 = getRedis('redis://host-a:6379');
    const r2 = getRedis('redis://host-b:6379');
    expect(r1).not.toBe(r2);
    expect(MockRedis).toHaveBeenCalledTimes(2);
  });
});
