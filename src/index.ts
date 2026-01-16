import { DECREMENT_SCRIPT, RATE_LIMIT_SCRIPT } from './lib/lua-script.js';
import type {
  IncrementResponse,
  LuaScriptResponse,
  RedisClient,
  RedisStoreOptions,
  SendCommandFn,
  Store,
} from './types.js';

// Re-export types for consumers
export type {
  RedisStoreOptions,
  RedisClient,
  SendCommandFn,
  IncrementResponse,
} from './types.js';

/**
 * A lightweight Redis store for express-rate-limit.
 *
 * Features:
 * - Atomic Lua script for race-condition-free rate limiting
 * - Support for multiple Redis clients (ioredis, @upstash/redis, etc.)
 * - Configurable key prefix
 * - Optional pass-through on connection errors
 *
 * @example
 * ```ts
 * import { rateLimit } from 'express-rate-limit';
 * import { RedisStore } from 'express-rate-limit-redis-slim';
 * import Redis from 'ioredis';
 *
 * const client = new Redis();
 *
 * const limiter = rateLimit({
 *   windowMs: 15 * 60 * 1000, // 15 minutes
 *   limit: 100,
 *   store: new RedisStore({ client }),
 * });
 *
 * app.use(limiter);
 * ```
 */
export class RedisStore implements Store {
  /**
   * The window duration in seconds (converted from milliseconds).
   */
  private windowMs = 60000;

  /**
   * Key prefix for all rate limit entries.
   */
  private readonly keyPrefix: string;

  /**
   * Whether to allow requests when Redis connection fails.
   */
  private readonly passOnConnectionError: boolean;

  /**
   * Function to send commands to Redis.
   */
  private readonly sendCommand: SendCommandFn;

  /**
   * Creates a new Redis store instance.
   *
   * @param options - Configuration options
   * @throws Error if neither client nor sendCommand is provided
   */
  constructor(options: RedisStoreOptions) {
    const { client, sendCommand, prefix = 'rl:', passOnConnectionError = false } = options;

    this.keyPrefix = prefix;
    this.passOnConnectionError = passOnConnectionError;

    // Validate that we have a way to communicate with Redis
    if (!client && !sendCommand) {
      throw new Error(
        'RedisStore requires either a `client` or `sendCommand` option. ' +
          'Please provide a Redis client instance or a custom sendCommand function.'
      );
    }

    // Create the sendCommand function based on what was provided
    if (sendCommand) {
      this.sendCommand = sendCommand;
    } else if (client) {
      this.sendCommand = this.createSendCommandFromClient(client);
    } else {
      // This should never happen due to the check above, but TypeScript needs it
      throw new Error('Unable to create sendCommand function');
    }
  }

  /**
   * Creates a sendCommand function from a Redis client instance.
   * Supports multiple client interfaces (eval, sendCommand, call).
   */
  private createSendCommandFromClient(client: RedisClient): SendCommandFn {
    // Check for ioredis-style eval method
    if (typeof client.eval === 'function') {
      const evalFn = client.eval.bind(client);
      return async (command: string, args: (string | number)[]): Promise<unknown> => {
        if (command === 'EVAL') {
          const [script, numKeys, ...rest] = args;
          return evalFn(script as string, numKeys as number, ...rest);
        }
        // For other commands, try call method or throw
        if (typeof client.call === 'function') {
          return client.call(command, ...args);
        }
        throw new Error(`Unsupported command: ${command}. Client only supports EVAL.`);
      };
    }

    // Check for sendCommand method
    if (typeof client.sendCommand === 'function') {
      return client.sendCommand.bind(client);
    }

    // Check for call method (some clients use this)
    if (typeof client.call === 'function') {
      const callFn = client.call.bind(client);
      return async (command: string, args: (string | number)[]): Promise<unknown> => {
        return callFn(command, ...args);
      };
    }

    throw new Error(
      'Redis client must implement at least one of: eval(), sendCommand(), or call() methods.'
    );
  }

  /**
   * Initialize the store with express-rate-limit options.
   * Called automatically by express-rate-limit when the middleware is created.
   *
   * @param options - Options from express-rate-limit including windowMs
   */
  init(options: { windowMs: number }): void {
    this.windowMs = options.windowMs;
  }

  /**
   * Increment the hit count for a given key.
   * Uses an atomic Lua script to prevent race conditions.
   *
   * @param key - The unique identifier for the client (e.g., IP address)
   * @returns The current hit count and reset time
   */
  async increment(key: string): Promise<IncrementResponse> {
    const prefixedKey = this.keyPrefix + key;
    const windowSeconds = Math.ceil(this.windowMs / 1000);

    try {
      const result = await this.sendCommand('EVAL', [
        RATE_LIMIT_SCRIPT,
        1,
        prefixedKey,
        windowSeconds.toString(),
      ]);

      // Parse the Lua script response
      const [totalHits, ttlSeconds] = this.parseLuaResponse(result);

      // Calculate reset time from TTL
      const resetTime = new Date(Date.now() + ttlSeconds * 1000);

      return {
        totalHits,
        resetTime,
      };
    } catch (error) {
      return this.handleError(error);
    }
  }

  /**
   * Decrement the hit count for a key.
   * Useful when a request should not count against the limit.
   *
   * @param key - The unique identifier for the client
   */
  async decrement(key: string): Promise<void> {
    const prefixedKey = this.keyPrefix + key;

    try {
      await this.sendCommand('EVAL', [DECREMENT_SCRIPT, 1, prefixedKey]);
    } catch (error) {
      // Only log in development, don't throw
      if (process.env['NODE_ENV'] !== 'production') {
        console.warn('[express-rate-limit-redis-slim] Decrement failed:', error);
      }
    }
  }

  /**
   * Reset (delete) the rate limit entry for a key.
   * The next request from this client will start a fresh window.
   *
   * @param key - The unique identifier for the client
   */
  async resetKey(key: string): Promise<void> {
    const prefixedKey = this.keyPrefix + key;

    try {
      await this.sendCommand('EVAL', ['return redis.call("DEL", KEYS[1])', 1, prefixedKey]);
    } catch (error) {
      // Only log in development, don't throw
      if (process.env['NODE_ENV'] !== 'production') {
        console.warn('[express-rate-limit-redis-slim] ResetKey failed:', error);
      }
    }
  }

  /**
   * Shutdown the store.
   * This is a no-op as we don't own the Redis client lifecycle.
   * The caller is responsible for closing the Redis connection.
   */
  shutdown(): Promise<void> {
    // No-op: The store doesn't own the Redis client
    // The caller is responsible for closing the connection
    return Promise.resolve();
  }

  /**
   * Parse the response from the Lua script.
   * Handles both numeric and string responses from different Redis clients.
   */
  private parseLuaResponse(result: unknown): [number, number] {
    // Handle array response [count, ttl]
    if (Array.isArray(result)) {
      const [count, ttl] = result as LuaScriptResponse;
      return [
        typeof count === 'string' ? Number.parseInt(count, 10) : count,
        typeof ttl === 'string' ? Number.parseInt(ttl, 10) : ttl,
      ];
    }

    // Handle object response { count, ttl } (some clients return objects)
    if (result && typeof result === 'object' && 'count' in result) {
      const obj = result as { count: number | string; ttl: number | string };
      return [
        typeof obj.count === 'string' ? Number.parseInt(obj.count, 10) : obj.count,
        typeof obj.ttl === 'string' ? Number.parseInt(obj.ttl, 10) : obj.ttl,
      ];
    }

    // Invalid response format
    throw new Error(`Unexpected Lua script response format: ${JSON.stringify(result)}`);
  }

  /**
   * Handle errors from Redis operations.
   */
  private handleError(error: unknown): IncrementResponse {
    if (this.passOnConnectionError) {
      // Allow the request through by returning a minimal response
      console.warn('[express-rate-limit-redis-slim] Redis error, passing request through:', error);
      return {
        totalHits: 0,
        resetTime: undefined,
      };
    }

    // Re-throw the error to be handled by express-rate-limit
    throw error;
  }
}

// Default export for convenience
export default RedisStore;
