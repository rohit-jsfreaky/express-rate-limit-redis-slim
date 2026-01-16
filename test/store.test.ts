import Redis from 'ioredis-mock';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisStore } from '../src/index.js';
import type { RedisStoreOptions } from '../src/types.js';

describe('RedisStore', () => {
  let redisClient: Redis;
  let store: RedisStore;

  beforeEach(() => {
    // Create a fresh mock Redis instance for each test
    redisClient = new Redis();
    store = new RedisStore({
      client: redisClient as unknown as RedisStoreOptions['client'],
      prefix: 'test:',
    });
    // Initialize with a 60 second window
    store.init({ windowMs: 60000 });
  });

  describe('constructor', () => {
    it('should throw error when neither client nor sendCommand is provided', () => {
      expect(() => new RedisStore({} as RedisStoreOptions)).toThrow(
        'RedisStore requires either a `client` or `sendCommand` option'
      );
    });

    it('should accept a sendCommand function', async () => {
      const mockSendCommand = vi.fn().mockResolvedValue([1, 60]);
      const customStore = new RedisStore({
        sendCommand: mockSendCommand,
        prefix: 'custom:',
      });
      customStore.init({ windowMs: 60000 });

      await customStore.increment('test-key');

      expect(mockSendCommand).toHaveBeenCalledWith('EVAL', expect.any(Array));
    });

    it('should use default prefix when not provided', async () => {
      const mockSendCommand = vi.fn().mockResolvedValue([1, 60]);
      const customStore = new RedisStore({ sendCommand: mockSendCommand });
      customStore.init({ windowMs: 60000 });

      await customStore.increment('test-key');

      // Default prefix is 'rl:'
      expect(mockSendCommand).toHaveBeenCalledWith('EVAL', expect.arrayContaining(['rl:test-key']));
    });
  });

  describe('increment', () => {
    it('should return totalHits of 1 on first request', async () => {
      const result = await store.increment('user:123');

      expect(result.totalHits).toBe(1);
      expect(result.resetTime).toBeInstanceOf(Date);
    });

    it('should increment totalHits on subsequent requests', async () => {
      await store.increment('user:456');
      await store.increment('user:456');
      const result = await store.increment('user:456');

      expect(result.totalHits).toBe(3);
    });

    it('should track different keys independently', async () => {
      await store.increment('user:aaa');
      await store.increment('user:aaa');
      await store.increment('user:bbb');

      const resultA = await store.increment('user:aaa');
      const resultB = await store.increment('user:bbb');

      expect(resultA.totalHits).toBe(3);
      expect(resultB.totalHits).toBe(2);
    });

    it('should calculate resetTime correctly', async () => {
      const before = Date.now();
      const result = await store.increment('user:time');
      const after = Date.now();

      expect(result.resetTime).toBeInstanceOf(Date);
      if (result.resetTime) {
        const resetMs = result.resetTime.getTime();
        // Reset time should be approximately 60 seconds from now
        expect(resetMs).toBeGreaterThanOrEqual(before + 59000);
        expect(resetMs).toBeLessThanOrEqual(after + 61000);
      }
    });

    it('should handle prefix correctly', async () => {
      const prefixedStore = new RedisStore({
        client: redisClient as unknown as RedisStoreOptions['client'],
        prefix: 'myapp:ratelimit:',
      });
      prefixedStore.init({ windowMs: 60000 });

      const result = await prefixedStore.increment('api:user:1');
      expect(result.totalHits).toBe(1);
    });
  });

  describe('decrement', () => {
    it('should decrement the hit count', async () => {
      await store.increment('user:dec');
      await store.increment('user:dec');
      await store.increment('user:dec');

      await store.decrement('user:dec');

      const result = await store.increment('user:dec');
      // After: 3 increments - 1 decrement + 1 increment = 3
      expect(result.totalHits).toBe(3);
    });

    it('should not go below 0', async () => {
      await store.decrement('nonexistent');
      const result = await store.increment('nonexistent');
      expect(result.totalHits).toBe(1);
    });
  });

  describe('resetKey', () => {
    it('should reset the hit count for a key', async () => {
      await store.increment('user:reset');
      await store.increment('user:reset');
      await store.increment('user:reset');

      await store.resetKey('user:reset');

      const result = await store.increment('user:reset');
      expect(result.totalHits).toBe(1);
    });

    it('should not affect other keys', async () => {
      await store.increment('user:keep');
      await store.increment('user:keep');
      await store.increment('user:toReset');

      await store.resetKey('user:toReset');

      const resultKeep = await store.increment('user:keep');
      const resultReset = await store.increment('user:toReset');

      expect(resultKeep.totalHits).toBe(3);
      expect(resultReset.totalHits).toBe(1);
    });
  });

  describe('shutdown', () => {
    it('should resolve without error', async () => {
      await expect(store.shutdown()).resolves.toBeUndefined();
    });
  });

  describe('passOnConnectionError', () => {
    it('should pass request through when Redis fails and passOnConnectionError is true', async () => {
      const failingStore = new RedisStore({
        sendCommand: async () => {
          throw new Error('Connection refused');
        },
        passOnConnectionError: true,
      });
      failingStore.init({ windowMs: 60000 });

      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const result = await failingStore.increment('user:fail');

      expect(result.totalHits).toBe(0);
      expect(result.resetTime).toBeUndefined();
      consoleSpy.mockRestore();
    });

    it('should throw error when Redis fails and passOnConnectionError is false', async () => {
      const failingStore = new RedisStore({
        sendCommand: async () => {
          throw new Error('Connection refused');
        },
        passOnConnectionError: false,
      });
      failingStore.init({ windowMs: 60000 });

      await expect(failingStore.increment('user:fail')).rejects.toThrow('Connection refused');
    });
  });

  describe('Lua script response parsing', () => {
    it('should handle array response [number, number]', async () => {
      const mockStore = new RedisStore({
        sendCommand: async () => [5, 30],
      });
      mockStore.init({ windowMs: 60000 });

      const result = await mockStore.increment('test');
      expect(result.totalHits).toBe(5);
    });

    it('should handle array response [string, string]', async () => {
      const mockStore = new RedisStore({
        sendCommand: async () => ['10', '45'],
      });
      mockStore.init({ windowMs: 60000 });

      const result = await mockStore.increment('test');
      expect(result.totalHits).toBe(10);
    });

    it('should throw on invalid response format', async () => {
      const mockStore = new RedisStore({
        sendCommand: async () => 'invalid',
      });
      mockStore.init({ windowMs: 60000 });

      await expect(mockStore.increment('test')).rejects.toThrow(
        'Unexpected Lua script response format'
      );
    });
  });
});

describe('RedisStore with various window sizes', () => {
  it('should handle 1-second window', async () => {
    const client = new Redis();
    const store = new RedisStore({
      client: client as unknown as RedisStoreOptions['client'],
    });
    store.init({ windowMs: 1000 });

    const result = await store.increment('fast');
    expect(result.totalHits).toBe(1);
    expect(result.resetTime).toBeInstanceOf(Date);
  });

  it('should handle 1-hour window', async () => {
    const client = new Redis();
    const store = new RedisStore({
      client: client as unknown as RedisStoreOptions['client'],
    });
    store.init({ windowMs: 3600000 });

    const result = await store.increment('slow');
    expect(result.totalHits).toBe(1);
    if (result.resetTime) {
      const resetInMs = result.resetTime.getTime() - Date.now();
      // Should be approximately 1 hour
      expect(resetInMs).toBeGreaterThanOrEqual(3590000);
      expect(resetInMs).toBeLessThanOrEqual(3610000);
    }
  });
});
