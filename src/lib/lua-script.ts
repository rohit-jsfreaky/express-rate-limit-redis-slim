/**
 * Atomic Lua Script for Rate Limiting
 *
 * This script performs an atomic increment-and-set-expiry operation.
 * It ensures that the count increment and TTL setting happen in a single
 * Redis transaction, preventing race conditions that can occur when
 * these operations are performed separately.
 *
 * The script handles three scenarios:
 * 1. Key doesn't exist: Create with value 1 and set expiry
 * 2. Key exists with valid TTL: Increment and return remaining TTL
 * 3. Key exists but has no TTL (zombie key): Increment, reset expiry, return window
 *
 * KEYS[1] - The rate limit key (e.g., "rl:192.168.1.1" or "rl:user:123")
 * ARGV[1] - The window size in seconds
 *
 * Returns: [currentCount, ttlInSeconds]
 */
export const RATE_LIMIT_SCRIPT = `
-- Increment the key atomically
local current = redis.call('INCR', KEYS[1])
local ttl = -1

if current == 1 then
    -- First request in this window: set the expiration
    -- Using EXPIRE ensures the key will be automatically cleaned up
    redis.call('EXPIRE', KEYS[1], ARGV[1])
    ttl = tonumber(ARGV[1])
else
    -- Key already exists, get the remaining TTL
    ttl = redis.call('TTL', KEYS[1])
    
    -- Handle "zombie keys" - keys that exist but have no expiration
    -- This can happen if Redis was interrupted between INCR and EXPIRE
    -- in a non-atomic implementation, or if PERSIST was called
    if ttl < 0 then
        -- Reset the expiration to prevent infinite accumulation
        redis.call('EXPIRE', KEYS[1], ARGV[1])
        ttl = tonumber(ARGV[1])
    end
end

-- Return both values as an array
-- current: the hit count after this request
-- ttl: seconds until the window resets
return { current, ttl }
`;

/**
 * Script for decrementing a key (used when a request should not count)
 *
 * KEYS[1] - The rate limit key
 *
 * Returns: The new count after decrement, or 0 if key doesn't exist
 */
export const DECREMENT_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current then
    current = tonumber(current)
    if current > 0 then
        return redis.call('DECR', KEYS[1])
    end
end
return 0
`;
