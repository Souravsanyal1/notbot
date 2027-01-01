import type { NextFunction, Request, Response } from "express";
import type { PrismaClient } from "@prisma/client";
import { ApiError } from "../errors.js";
import { hashApiKey } from "../lib/crypto.js";

export interface AuthenticatedContext {
  accountId: string;
  apiKeyId: string;
  keyPrefix: string;
  currency: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthenticatedContext;
      requestId?: string;
    }
  }
}

export interface ApiKeyRepository {
  findActiveByHash(keyHash: string): Promise<{
    id: string;
    accountId: string;
    keyPrefix: string;
    isActive: boolean;
    expiresAt: Date | null;
    revokedAt: Date | null;
    account: {
      id: string;
      isActive: boolean;
      currency: string;
    };
  } | null>;
  touchLastUsed(apiKeyId: string): Promise<void>;
}

export function createPrismaApiKeyRepository(prisma: PrismaClient): ApiKeyRepository {
  return {
    findActiveByHash(keyHash: string) {
      return prisma.apiKey.findUnique({
        where: { keyHash },
        select: {
          id: true,
          accountId: true,
          keyPrefix: true,
          isActive: true,
          expiresAt: true,
          revokedAt: true,
          account: {
            select: {
              id: true,
              isActive: true,
              currency: true,
            },
          },
        },
      });
    },
    async touchLastUsed(apiKeyId: string) {
      await prisma.apiKey.update({
        where: { id: apiKeyId },
        data: { lastUsedAt: new Date() },
      });
    },
  };
}

export function createApiKeyAuthMiddleware(repo: ApiKeyRepository, pepper: string) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const bodyKey = typeof req.body?.key === "string" ? req.body.key.trim() : "";
      if (!bodyKey) {
        throw new ApiError("Invalid API key", "INVALID_KEY", 401);
      }

      const keyHash = hashApiKey(bodyKey, pepper);
      const record = await repo.findActiveByHash(keyHash);

      if (!record || !record.isActive || record.revokedAt) {
        throw new ApiError("Invalid API key", "INVALID_KEY", 401);
      }

      if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) {
        throw new ApiError("API key expired", "INVALID_KEY", 401);
      }

      if (!record.account.isActive) {
        throw new ApiError("Account is disabled", "INVALID_KEY", 403);
      }

      req.auth = {
        accountId: record.account.id,
        apiKeyId: record.id,
        keyPrefix: record.keyPrefix,
        currency: record.account.currency,
      };

      // Best-effort non-blocking lastUsedAt update
      void repo.touchLastUsed(record.id).catch(() => {});

      next();
    } catch (err) {
      next(err);
    }
  };
}
