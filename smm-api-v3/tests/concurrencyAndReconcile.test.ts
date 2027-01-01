import { OrderStatus, type PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/logger.js";
import type { ProviderAdapter, ProviderRegistry } from "../src/providers/index.js";
import { refundOrderTx, reserveBalanceTx } from "../src/services/ledger.js";
import { OrderService } from "../src/services/orderService.js";
import { OrderSyncService } from "../src/services/orderSyncService.js";

describe("concurrency, refill/cancel idempotency, and SUBMISSION_UNKNOWN reconciliation", () => {
  it("prevents concurrent balance overdraws via conditional atomic reserve", async () => {
    let balanceMicro = 5_000_000n; // $5.00
    const ledger = new Map<string, bigint>();

    const tx = {
      account: {
        updateMany: async ({ where, data }: any) => {
          // Simulate async DB interleaving
          await new Promise((r) => setTimeout(r, Math.random() * 5));
          if (balanceMicro < where.balanceMicro.gte) return { count: 0 };
          balanceMicro -= data.balanceMicro.decrement;
          return { count: 1 };
        },
        findUniqueOrThrow: async () => ({ balanceMicro }),
      },
      ledgerEntry: {
        create: async ({ data }: any) => {
          ledger.set(data.idempotencyKey, data.amountMicro);
          return data;
        },
      },
    } as any;

    // 5 concurrent $2.00 reserves against a $5.00 balance -> at most 2 succeed ($4.00 spent, $1.00 left)
    const results = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((orderId) =>
        reserveBalanceTx(tx, {
          accountId: "acct-c",
          orderId,
          chargeMicro: 2_000_000n,
          currency: "USD",
          description: `Order #${orderId}`,
        }),
      ),
    );

    const succeeded = results.filter((r) => r.status === "fulfilled").length;
    const failed = results.filter((r) => r.status === "rejected").length;
    expect(succeeded).toBe(2);
    expect(failed).toBe(3);
    expect(balanceMicro).toBe(1_000_000n);
    expect(ledger.size).toBe(2);
  });

  it("never double-refunds under concurrent refund attempts", async () => {
    let balanceMicro = 0n;
    const order = { chargeMicro: 3_000_000n, refundedMicro: 0n, status: OrderStatus.PENDING };
    const ledger = new Set<string>();

    const tx = {
      ledgerEntry: {
        findUnique: async ({ where }: any) => (ledger.has(where.idempotencyKey) ? { id: "x" } : null),
        create: async ({ data }: any) => {
          ledger.add(data.idempotencyKey);
          return data;
        },
      },
      order: {
        findUniqueOrThrow: async () => ({ ...order }),
        updateMany: async ({ where, data }: any) => {
          if (order.refundedMicro !== where.refundedMicro) return { count: 0 };
          order.refundedMicro += data.refundedMicro.increment;
          return { count: 1 };
        },
      },
      account: {
        update: async ({ data }: any) => {
          balanceMicro += data.balanceMicro.increment;
          return { balanceMicro };
        },
      },
    } as any;

    const outcomes = await Promise.all(
      [1, 2, 3].map(() =>
        refundOrderTx(tx, {
          orderId: 99,
          accountId: "acct-r",
          refundAmountMicro: 3_000_000n,
          currency: "USD",
          type: "REFUND",
          idempotencyKey: "order:99:refund:failed",
          description: "Refund #99",
        }),
      ),
    );

    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(balanceMicro).toBe(3_000_000n);
    expect(order.refundedMicro).toBe(3_000_000n);
  });

  it("reconciles SUBMISSION_UNKNOWN via read-only lookup without ever calling addOrder", async () => {
    const unknownOrder = {
      id: 42,
      accountId: "acct-1",
      providerId: "prov-1",
      providerOrderId: null,
      requestId: "req-timeout-42",
      status: OrderStatus.SUBMISSION_UNKNOWN,
      startCount: null,
      remains: 100,
      provider: { id: "prov-1", code: "prov_a" },
      account: { currency: "USD" },
    };
    const update = vi.fn(async ({ data }: any) => ({ ...unknownOrder, ...data }));

    const prisma = {
      order: {
        findMany: vi.fn(async () => [unknownOrder]),
        update,
      },
    } as unknown as PrismaClient;

    const adapter: ProviderAdapter = {
      code: "prov_a",
      name: "Provider A",
      adapterType: "NOTPANEL_V3",
      getServices: vi.fn(async () => []),
      addOrder: vi.fn(async () => {
        throw new Error("addOrder must NEVER be called during reconciliation");
      }),
      getStatus: vi.fn(),
      getBalance: vi.fn(),
      lookupOrderByRequestId: vi.fn(async () => ({
        providerOrderId: "ext-4242",
        status: "IN_PROGRESS" as const,
      })),
    };

    const registry: ProviderRegistry = { getAdapterForProvider: () => adapter };
    const syncService = new OrderSyncService(prisma, registry, createLogger("silent"));

    const summary = await syncService.reconcileUnknownSubmissions(10);
    expect(summary).toEqual({ checked: 1, resolved: 1, needsManualReview: 0, errors: 0 });
    expect(adapter.addOrder).not.toHaveBeenCalled();
    expect(adapter.lookupOrderByRequestId).toHaveBeenCalledWith("req-timeout-42");
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 42 },
        data: expect.objectContaining({
          providerOrderId: "ext-4242",
          status: OrderStatus.IN_PROGRESS,
        }),
      }),
    );
  });

  it("enforces idempotency on refill and cancel requests", async () => {
    const idemStore = new Map<string, any>();
    const refillCreate = vi.fn(async () => ({ id: 7 }));
    const cancelCreate = vi.fn(async () => ({ id: 8 }));
    const requestRefill = vi.fn(async () => ({ providerRefillId: "pr-1" }));
    const requestCancel = vi.fn(async () => ({ accepted: true }));

    const orderBase = {
      id: 50,
      accountId: "acct-1",
      providerId: "prov-1",
      providerOrderId: "ext-50",
      service: { supportsRefill: true, supportsCancel: true },
      provider: { id: "prov-1", code: "prov_a" },
    };

    let currentStatus: OrderStatus = OrderStatus.COMPLETED;
    const prisma = {
      idempotencyRecord: {
        findUnique: async ({ where }: any) =>
          idemStore.get(`${where.accountId_requestId.accountId}:${where.accountId_requestId.requestId}`) ?? null,
        create: async ({ data }: any) => {
          idemStore.set(`${data.accountId}:${data.requestId}`, data);
          return data;
        },
      },
      order: {
        findFirst: async () => ({ ...orderBase, status: currentStatus }),
      },
      refillRequest: {
        create: refillCreate,
        update: vi.fn(async () => ({})),
      },
      cancelRequest: {
        create: cancelCreate,
        update: vi.fn(async () => ({})),
      },
    } as unknown as PrismaClient;

    const adapter: ProviderAdapter = {
      code: "prov_a",
      name: "Provider A",
      adapterType: "STANDARD_V2",
      getServices: vi.fn(async () => []),
      addOrder: vi.fn(),
      getStatus: vi.fn(),
      getBalance: vi.fn(),
      requestRefill,
      requestCancel,
    };

    const service = new OrderService({
      prisma,
      providerRegistry: { getAdapterForProvider: () => adapter },
      logger: createLogger("silent"),
      duplicateOrderWindowSeconds: 60,
    });

    const r1 = await service.requestRefill("acct-1", 50, "idem-refill-1");
    const r2 = await service.requestRefill("acct-1", 50, "idem-refill-1");
    expect(r1).toEqual({ refill: 7 });
    expect(r2).toEqual({ refill: 7 });
    expect(requestRefill).toHaveBeenCalledTimes(1);

    currentStatus = OrderStatus.PENDING;
    const c1 = await service.requestCancel("acct-1", 50, "idem-cancel-1");
    const c2 = await service.requestCancel("acct-1", 50, "idem-cancel-1");
    expect(c1).toEqual({ cancel: 8, status: "Submitted" });
    expect(c2).toEqual({ cancel: 8, status: "Submitted" });
    expect(requestCancel).toHaveBeenCalledTimes(1);
  });
});
