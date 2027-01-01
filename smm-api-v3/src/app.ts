import crypto from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import helmet from "helmet";
import type { Logger } from "pino";
import { ApiError } from "./errors.js";
import { createApiKeyAuthMiddleware, type ApiKeyRepository } from "./middleware/auth.js";
import { createErrorHandler } from "./middleware/errorHandler.js";
import { createAccountRateLimitMiddleware } from "./middleware/rateLimit.js";
import type { RateLimiter } from "./lib/redis.js";
import { createApiV3Router } from "./routes/apiV3.js";
import type { OrderService } from "./services/orderService.js";
import type { WebhookRepository } from "./services/webhookRepository.js";

export interface CreateAppDeps {
  apiKeyRepo: ApiKeyRepository;
  apiKeyPepper: string;
  rateLimiter: RateLimiter;
  orderService: OrderService;
  webhookRepo?: WebhookRepository;
  logger: Logger;
  trustProxy?: boolean;
  healthCheck?: () => Promise<{ db: boolean; redis: boolean }>;
}

export function createApp(deps: CreateAppDeps): Express {
  const app = express();

  app.disable("x-powered-by");
  if (deps.trustProxy) {
    app.set("trust proxy", 1);
  }

  app.use(helmet());
  app.use(express.json({ limit: "256kb" }));
  app.use(express.urlencoded({ extended: true, limit: "256kb" }));

  // Attach correlation request ID and structured request log
  app.use((req: Request, res: Response, next) => {
    const incoming = req.header("x-request-id");
    const requestId = incoming && incoming.trim().length <= 128 ? incoming.trim() : crypto.randomUUID();
    req.requestId = requestId;
    res.setHeader("X-Request-Id", requestId);

    const startedAt = Date.now();
    res.on("finish", () => {
      deps.logger.info(
        {
          requestId,
          method: req.method,
          path: req.path,
          statusCode: res.statusCode,
          durationMs: Date.now() - startedAt,
          accountId: req.auth?.accountId,
          keyPrefix: req.auth?.keyPrefix,
        },
        "HTTP request completed",
      );
    });
    next();
  });

  // Root info endpoint (friendly 200 OK instead of 404 when visited in browser or health probes)
  app.get("/", (_req: Request, res: Response) => {
    res.status(200).json({
      status: "ok",
      service: "smm-reseller-api-v3",
      endpoint: "/api/v3",
      health: "/health",
    });
  });

  // Liveness / readiness endpoint for container orchestration (API-only, no UI)
  app.get("/health", async (_req: Request, res: Response) => {
    if (!deps.healthCheck) {
      res.status(200).json({ status: "ok" });
      return;
    }
    const status = await deps.healthCheck();
    const ok = status.db && status.redis;
    res.status(ok ? 200 : 503).json({ status: ok ? "ok" : "degraded", ...status });
  });

  const authMiddleware = createApiKeyAuthMiddleware(deps.apiKeyRepo, deps.apiKeyPepper);
  const rateLimitMiddleware = createAccountRateLimitMiddleware(deps.rateLimiter);
  const apiV3Router = createApiV3Router({
    orderService: deps.orderService,
    webhookRepo: deps.webhookRepo,
    authMiddleware,
    rateLimitMiddleware,
  });

  // Serve the API on /api/v3 (canonical) as well as POST / (in case a client omits /api/v3)
  app.use("/api/v3", apiV3Router);
  app.use("/", apiV3Router);

  app.use((_req: Request, res: Response) => {
    res.status(404).json(new ApiError("Endpoint not found", "INVALID_REQUEST", 404).toJSON());
  });

  app.use(createErrorHandler(deps.logger));

  return app;
}
