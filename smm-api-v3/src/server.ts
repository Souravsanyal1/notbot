import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { disconnectPrisma, getPrisma } from "./lib/prisma.js";
import { createRedisClient, createRedisRateLimiter } from "./lib/redis.js";
import { createLogger } from "./logger.js";
import { createPrismaApiKeyRepository } from "./middleware/auth.js";
import { createProviderRegistry } from "./providers/index.js";
import { OrderService } from "./services/orderService.js";
import { OrderSyncService } from "./services/orderSyncService.js";
import { createPrismaWebhookRepository } from "./services/webhookRepository.js";
import { startOrderSyncWorker, type OrderSyncWorkerHandle } from "./workers/orderSyncWorker.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const prisma = getPrisma();
  const redis = createRedisClient(config.redisUrl);
  const workerRedis = createRedisClient(config.redisUrl);

  await redis.connect();
  await workerRedis.connect();
  await prisma.$connect();

  const providerRegistry = createProviderRegistry({
    encryptionKey: config.providerEncryptionKey,
    defaultTimeoutMs: config.providerTimeoutMs,
    envProviders: config.envProviders,
  });

  const orderService = new OrderService({
    prisma,
    providerRegistry,
    logger,
    duplicateOrderWindowSeconds: config.duplicateOrderWindowSeconds,
  });

  const rateLimiter = createRedisRateLimiter(
    redis,
    config.rateLimitMaxPerMin,
    config.rateLimitWindowSeconds,
  );

  const app = createApp({
    apiKeyRepo: createPrismaApiKeyRepository(prisma),
    apiKeyPepper: config.apiKeyPepper,
    rateLimiter,
    orderService,
    webhookRepo: createPrismaWebhookRepository(prisma),
    logger,
    trustProxy: config.trustProxy,
    healthCheck: async () => {
      const dbOk = await prisma
        .$queryRaw`SELECT 1`
        .then(() => true)
        .catch(() => false);
      const redisOk = await redis
        .ping()
        .then((r) => r === "PONG")
        .catch(() => false);
      return { db: dbOk, redis: redisOk };
    },
  });

  let syncWorker: OrderSyncWorkerHandle | undefined;
  if (config.orderSyncEnabled) {
    const syncService = new OrderSyncService(prisma, providerRegistry, logger);
    syncWorker = await startOrderSyncWorker({
      redis: workerRedis,
      syncService,
      logger,
      intervalMs: config.orderSyncIntervalMs,
      batchSize: config.orderSyncBatchSize,
    });
    logger.info(
      { intervalMs: config.orderSyncIntervalMs, batchSize: config.orderSyncBatchSize },
      "Background order sync worker started",
    );
  }

  const server = app.listen(config.port, () => {
    logger.info({ port: config.port, env: config.nodeEnv }, "SMM Reseller API v3 listening");
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Shutting down gracefully");
    server.close();
    if (syncWorker) await syncWorker.stop();
    await redis.quit();
    await workerRedis.quit();
    await disconnectPrisma();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("Fatal startup error:", err);
  process.exit(1);
});
