import type { NextFunction, Request, Response } from "express";
import { ApiError } from "../errors.js";
import type { RateLimiter } from "../lib/redis.js";

/**
 * Enforces account-level rate limiting shared across all API keys of the same account.
 */
export function createAccountRateLimitMiddleware(limiter: RateLimiter) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const accountId = req.auth?.accountId;
      if (!accountId) {
        throw new ApiError("Invalid API key", "INVALID_KEY", 401);
      }

      const result = await limiter.check(accountId);
      res.setHeader("X-RateLimit-Limit", String(result.limit));
      res.setHeader("X-RateLimit-Remaining", String(result.remaining));
      res.setHeader("X-RateLimit-Reset", String(result.resetAtUnix));

      if (!result.allowed) {
        res.setHeader("Retry-After", String(result.retryAfterSeconds));
        throw new ApiError(
          `Rate limit exceeded. Limit is ${result.limit} requests per minute per account.`,
          "RATE_LIMITED",
          429,
          { retryable: true, details: { retry_after: result.retryAfterSeconds } },
        );
      }

      next();
    } catch (err) {
      if (err instanceof ApiError) {
        next(err);
        return;
      }
      // Fail closed with retryable error if Redis is unavailable to protect upstream providers
      next(
        new ApiError("Rate limiter temporarily unavailable", "PROVIDER_UNAVAILABLE", 503, {
          retryable: true,
        }),
      );
    }
  };
}
