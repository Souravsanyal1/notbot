import { OrderStatus, type PrismaClient } from "@prisma/client";
import type { Logger } from "pino";
import { calculatePartialRefundMicro, parseUsdToMicro } from "../lib/money.js";
import type { ProviderRegistry } from "../providers/index.js";
import { refundOrderTx } from "./ledger.js";

const SYNCABLE_STATUSES: OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.IN_PROGRESS,
  OrderStatus.PROCESSING,
];

export interface SyncBatchSummary {
  checked: number;
  updated: number;
  refunded: number;
  errors: number;
}

export class OrderSyncService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly providerRegistry: ProviderRegistry,
    private readonly logger: Logger,
  ) {}

  async syncPendingOrders(batchSize: number = 50): Promise<SyncBatchSummary> {
    const summary: SyncBatchSummary = { checked: 0, updated: 0, refunded: 0, errors: 0 };

    const orders = await this.prisma.order.findMany({
      where: {
        status: { in: SYNCABLE_STATUSES },
        providerId: { not: null },
        providerOrderId: { not: null },
      },
      include: {
        provider: true,
        account: { select: { currency: true } },
      },
      orderBy: [{ lastSyncedAt: "asc" }, { createdAt: "asc" }],
      take: batchSize,
    });

    for (const order of orders) {
      summary.checked += 1;
      if (!order.provider || !order.providerOrderId) continue;

      const adapter = this.providerRegistry.getAdapterForProvider(order.provider);
      if (!adapter) {
        summary.errors += 1;
        this.logger.warn(
          { orderId: order.id, providerCode: order.provider.code },
          "Missing adapter credentials during order sync",
        );
        continue;
      }

      try {
        const statusResult = await adapter.getStatus(order.providerOrderId);
        const newStatus = statusResult.status as OrderStatus;
        const startCount = statusResult.startCount ?? order.startCount;
        const remains = statusResult.remains ?? order.remains;

        const refunded = await this.prisma.$transaction(async (tx) => {
          await tx.order.update({
            where: { id: order.id },
            data: {
              status: newStatus,
              startCount,
              remains,
              lastSyncedAt: new Date(),
              syncAttempts: { increment: 1 },
              lastError: null,
            },
          });

          if (newStatus === OrderStatus.FAILED || newStatus === OrderStatus.CANCELED) {
            return refundOrderTx(tx, {
              orderId: order.id,
              accountId: order.accountId,
              refundAmountMicro: order.chargeMicro - order.refundedMicro,
              currency: order.account.currency,
              type: "REFUND",
              idempotencyKey: `order:${order.id}:refund:${newStatus.toLowerCase()}`,
              description: `Automatic refund for ${newStatus.toLowerCase()} order #${order.id}`,
            });
          }

          if (newStatus === OrderStatus.PARTIAL && remains !== null && remains > 0) {
            const refundMicro = calculatePartialRefundMicro(
              order.chargeMicro,
              order.refundedMicro,
              order.quantity,
              remains,
            );
            if (refundMicro > 0n) {
              return refundOrderTx(tx, {
                orderId: order.id,
                accountId: order.accountId,
                refundAmountMicro: refundMicro,
                currency: order.account.currency,
                type: "PARTIAL_REFUND",
                idempotencyKey: `order:${order.id}:refund:partial`,
                description: `Automatic partial refund for order #${order.id} (remains=${remains})`,
              });
            }
          }

          return false;
        });

        summary.updated += 1;
        if (refunded) summary.refunded += 1;
      } catch (err) {
        summary.errors += 1;
        const message = err instanceof Error ? err.message : String(err);
        await this.prisma.order.update({
          where: { id: order.id },
          data: {
            lastSyncedAt: new Date(),
            syncAttempts: { increment: 1 },
            lastError: message,
          },
        });
        this.logger.warn(
          { orderId: order.id, providerCode: order.provider.code, error: message },
          "Order status sync failed",
        );
      }
    }

    return summary;
  }

  async reconcileUnknownSubmissions(batchSize: number = 50): Promise<{
    checked: number;
    resolved: number;
    needsManualReview: number;
    errors: number;
  }> {
    const summary = { checked: 0, resolved: 0, needsManualReview: 0, errors: 0 };

    const orders = await this.prisma.order.findMany({
      where: {
        status: OrderStatus.SUBMISSION_UNKNOWN,
        providerId: { not: null },
      },
      include: {
        provider: true,
        account: { select: { currency: true } },
      },
      orderBy: [{ lastSyncedAt: "asc" }, { createdAt: "asc" }],
      take: batchSize,
    });

    for (const order of orders) {
      summary.checked += 1;
      if (!order.provider) {
        summary.needsManualReview += 1;
        continue;
      }

      const adapter = this.providerRegistry.getAdapterForProvider(order.provider);
      if (!adapter) {
        summary.errors += 1;
        continue;
      }

      // NEVER blindly call addOrder() here: only perform read-only status/lookup calls.
      try {
        if (order.providerOrderId) {
          const statusResult = await adapter.getStatus(order.providerOrderId);
          const newStatus = statusResult.status as OrderStatus;
          await this.prisma.order.update({
            where: { id: order.id },
            data: {
              status: newStatus,
              startCount: statusResult.startCount ?? order.startCount,
              remains: statusResult.remains ?? order.remains,
              lastSyncedAt: new Date(),
              syncAttempts: { increment: 1 },
              lastError: null,
            },
          });
          summary.resolved += 1;
          continue;
        }

        const lookupKey = order.requestId ?? `order-${order.id}`;
        if (adapter.lookupOrderByRequestId) {
          const found = await adapter.lookupOrderByRequestId(lookupKey);
          if (found) {
            await this.prisma.order.update({
              where: { id: order.id },
              data: {
                providerOrderId: found.providerOrderId,
                status: found.status as OrderStatus,
                lastSyncedAt: new Date(),
                syncAttempts: { increment: 1 },
                lastError: null,
              },
            });
            summary.resolved += 1;
            continue;
          }
        }

        await this.prisma.order.update({
          where: { id: order.id },
          data: {
            lastSyncedAt: new Date(),
            syncAttempts: { increment: 1 },
          },
        });
        summary.needsManualReview += 1;
        this.logger.warn(
          { orderId: order.id, providerCode: order.provider.code },
          "SUBMISSION_UNKNOWN order requires manual operator reconciliation",
        );
      } catch (err) {
        summary.errors += 1;
        await this.prisma.order.update({
          where: { id: order.id },
          data: {
            lastSyncedAt: new Date(),
            syncAttempts: { increment: 1 },
            lastError: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }

    return summary;
  }

  async syncProviderBalances(): Promise<number> {
    const providers = await this.prisma.provider.findMany({ where: { isActive: true } });
    let updated = 0;

    for (const provider of providers) {
      const adapter = this.providerRegistry.getAdapterForProvider(provider);
      if (!adapter) continue;
      try {
        const res = await adapter.getBalance();
        const micro = parseUsdToMicro(res.balance);
        if (micro !== null) {
          await this.prisma.provider.update({
            where: { id: provider.id },
            data: { lastBalanceMicro: micro, lastBalanceAt: new Date() },
          });
          updated += 1;
        }
      } catch (err) {
        this.logger.warn(
          { providerCode: provider.code, error: err instanceof Error ? err.message : String(err) },
          "Provider balance check failed",
        );
      }
    }

    return updated;
  }
}
