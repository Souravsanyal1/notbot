import { Queue, Worker } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { OrderSyncService } from "../services/orderSyncService.js";

export const ORDER_SYNC_QUEUE_NAME = "smm-order-sync";

export interface OrderSyncWorkerHandle {
  stop(): Promise<void>;
}

export async function startOrderSyncWorker(options: {
  redis: Redis;
  syncService: OrderSyncService;
  logger: Logger;
  intervalMs: number;
  batchSize: number;
}): Promise<OrderSyncWorkerHandle> {
  const queue = new Queue(ORDER_SYNC_QUEUE_NAME, {
    connection: options.redis,
  });

  await queue.upsertJobScheduler(
    "sync-pending-orders",
    { every: options.intervalMs },
    {
      name: "sync-pending-orders",
      data: { batchSize: options.batchSize },
      opts: {
        removeOnComplete: 50,
        removeOnFail: 100,
      },
    },
  );

  await queue.upsertJobScheduler(
    "reconcile-unknown-submissions",
    { every: Math.max(options.intervalMs * 4, 120_000) },
    {
      name: "reconcile-unknown-submissions",
      data: { batchSize: options.batchSize },
      opts: {
        removeOnComplete: 50,
        removeOnFail: 100,
      },
    },
  );

  await queue.upsertJobScheduler(
    "sync-provider-balances",
    { every: Math.max(options.intervalMs * 5, 300_000) },
    {
      name: "sync-provider-balances",
      opts: {
        removeOnComplete: 20,
        removeOnFail: 50,
      },
    },
  );

  const worker = new Worker(
    ORDER_SYNC_QUEUE_NAME,
    async (job) => {
      if (job.name === "sync-pending-orders") {
        const batchSize =
          typeof job.data?.batchSize === "number" ? job.data.batchSize : options.batchSize;
        const summary = await options.syncService.syncPendingOrders(batchSize);
        options.logger.info({ jobId: job.id, ...summary }, "Order sync batch completed");
        return summary;
      }

      if (job.name === "reconcile-unknown-submissions") {
        const batchSize =
          typeof job.data?.batchSize === "number" ? job.data.batchSize : options.batchSize;
        const summary = await options.syncService.reconcileUnknownSubmissions(batchSize);
        options.logger.info({ jobId: job.id, ...summary }, "SUBMISSION_UNKNOWN reconciliation completed");
        return summary;
      }

      if (job.name === "sync-provider-balances") {
        const updated = await options.syncService.syncProviderBalances();
        options.logger.info({ jobId: job.id, updated }, "Provider balance sync completed");
        return { updated };
      }

      return null;
    },
    {
      connection: options.redis,
      concurrency: 1,
    },
  );

  worker.on("failed", (job, err) => {
    options.logger.error(
      { jobId: job?.id, jobName: job?.name, err },
      "Order sync job failed",
    );
  });

  return {
    async stop() {
      await worker.close();
      await queue.close();
    },
  };
}
