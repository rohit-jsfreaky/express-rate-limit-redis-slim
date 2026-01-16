import type { ClientRateLimitInfo, Store } from 'express-rate-limit';

/**
 * Generic interface for sending commands to Redis.
 * This allows support for various Redis clients including ioredis, @upstash/redis, etc.
 */
export interface SendCommandFn {
  /**
   * Execute a Redis command with arguments.
   *
   * @param command - The Redis command to execute (e.g., 'EVAL', 'DEL')
   * @param args - Arguments for the command
   * @returns Promise resolving to the command result
   */
  (command: string, args: (string | number)[]): Promise<unknown>;
}

/**
 * Generic Redis client interface.
 * Supports clients that implement either `eval` method (ioredis) or `sendCommand` (generic).
 */
export interface RedisClient {
  /**
   * Execute a Lua script using the EVAL command.
   * This is the standard method in ioredis.
   *
   * @param script - The Lua script to execute
   * @param numKeys - Number of keys being passed
   * @param args - Key and argument values
   */
  eval?(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;

  /**
   * Alternative method for clients that use sendCommand pattern.
   * Used by some Redis clients like @upstash/redis.
   */
  sendCommand?(command: string, args: (string | number)[]): Promise<unknown>;

  /**
   * Call method - alternative for some Redis clients.
   */
  call?(command: string, ...args: (string | number)[]): Promise<unknown>;
}

/**
 * Configuration options for the Redis store.
 */
export interface RedisStoreOptions {
  /**
   * A Redis client instance.
   * Must implement either `eval`, `sendCommand`, or `call` method.
   *
   * Supported clients:
   * - ioredis
   * - @upstash/redis (with sendCommand wrapper)
   * - Any client implementing the RedisClient interface
   */
  client?: RedisClient;

  /**
   * Alternative to passing a client - provide a sendCommand function directly.
   * Useful for custom Redis implementations or edge environments.
   *
   * @example
   * ```ts
   * sendCommand: async (command, args) => {
   *   return await customRedis.execute(command, ...args);
   * }
   * ```
   */
  sendCommand?: SendCommandFn;

  /**
   * Prefix to add to all rate limit keys.
   * Useful for namespacing when sharing a Redis instance.
   *
   * @default "rl:"
   */
  prefix?: string;

  /**
   * If true, requests will be allowed through when Redis connection fails.
   * If false, an error will be thrown.
   *
   * @default false
   */
  passOnConnectionError?: boolean;
}

/**
 * Response from the increment operation.
 * This matches the format expected by express-rate-limit.
 */
export interface IncrementResponse extends ClientRateLimitInfo {
  /**
   * The total number of hits for this client in the current window.
   */
  totalHits: number;

  /**
   * The Date when the rate limit window resets.
   */
  resetTime: Date | undefined;
}

/**
 * Internal type for parsing Lua script responses.
 * Redis can return numbers as strings depending on the client.
 */
export type LuaScriptResponse = [number | string, number | string];

/**
 * Options passed to the store's init method by express-rate-limit.
 */
export interface StoreInitOptions {
  /**
   * The window size in milliseconds.
   */
  windowMs: number;
}

/**
 * Re-export types from express-rate-limit for convenience.
 */
export type { Store, ClientRateLimitInfo };
