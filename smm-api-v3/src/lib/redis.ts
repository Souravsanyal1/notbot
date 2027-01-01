import { Redis } from "ioredis";

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtUnix: number;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  check(accountId: string): Promise<RateLimitResult>;
}

/**
 * Atomic fixed-window counter in Redis via Lua script.
 * Shared across all API keys belonging to the same accountId.
 */
const FIXED_WINDOW_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call("TTL", KEYS[1])
return {current, ttl}
`;

export function createRedisClient(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: true,
  });
}

export function createRedisRateLimiter(
  redis: Redis,
  maxPerWindow: number,
  windowSeconds: number,
): RateLimiter {
  return {
    async check(accountId: string): Promise<RateLimitResult> {
      const nowSec = Math.floor(Date.now() / 1000);
      const windowBucket = Math.floor(nowSec / windowSeconds);
      const key = `ratelimit:account:${accountId}:${windowBucket}`;

      const result = (await redis.eval(
        FIXED_WINDOW_LUA,
        1,
        key,
        String(windowSeconds + 1),
      )) as [number, number];

      const count = Number(result[0]);
      const ttl = Math.max(1, Number(result[1]));
      const allowed = count <= maxPerWindow;
      const remaining = Math.max(0, maxPerWindow - count);
      const resetAtUnix = nowSec + ttl;

      return {
        allowed,
        limit: maxPerWindow,
        remaining,
        resetAtUnix,
        retryAfterSeconds: allowed ? 0 : ttl,
      };
    },
  };
}
