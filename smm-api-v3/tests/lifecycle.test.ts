import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { OrderStatus, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ApiError } from "../src/errors.js";
import { encryptSecret } from "../src/lib/crypto.js";
import { createLogger } from "../src/logger.js";
import { createProviderRegistry } from "../src/providers/index.js";
import { OrderService } from "../src/services/orderService.js";
import { OrderSyncService } from "../src/services/orderSyncService.js";

const ENC_KEY = crypto.randomBytes(32).toString("hex");
const TEST_PROVIDER_KEY = "mock_provider_test_key_only";

interface MockOrderRecord {
  status: string;
  start_count: number;
  remains: number;
  charge: string;
}

/**
 * In-memory transactional Prisma double used strictly for automated lifecycle testing
 * when PostgreSQL is unavailable in the test environment.
 */
function createInMemoryPrisma(providerApiUrl: string, timeoutMs = 1000) {
  let orderSeq = 1000;
  let ledgerSeq = 1;
  let refillSeq = 1;
  let cancelSeq = 1;

  const account = {
    id: "acct-audit-1",
    currency: "USD",
    balanceMicro: 50_000_000n, // $50.00
    isActive: true,
  };

  const provider = {
    id: "prov-1",
    code: "local_http_mock",
    name: "Local HTTP Mock Provider",
    adapter: "STANDARD_V2" as const,
    apiUrl: providerApiUrl,
    apiKeyEncrypted: encryptSecret(TEST_PROVIDER_KEY, ENC_KEY),
    timeoutMs,
    isActive: true,
    lastBalanceMicro: null as bigint | null,
    lastBalanceAt: null as Date | null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const service = {
    id: 10,
    categoryId: 1,
    name: "Instagram Followers - Audit Test",
    type: "Default",
    ratePer1000Micro: 2_000_000n, // $2.00 per 1000
    minQuantity: 100,
    maxQuantity: 10_000,
    supportsRefill: true,
    supportsCancel: true,
    supportsDripfeed: true,
    isActive: true,
    category: { name: "Instagram Followers", sortOrder: 1, isActive: true },
    mappings: [
      {
        id: "map-1",
        serviceId: 10,
        providerId: provider.id,
        externalServiceId: "ext-900",
        priority: 1,
        isActive: true,
        provider,
      },
    ],
  };

  const orders = new Map<number, Record<string, any>>();
  const ledgerEntries: Array<Record<string, any>> = [];
  const idempotencyRecords = new Map<string, Record<string, any>>();
  const refillRequests: Array<Record<string, any>> = [];
  const cancelRequests: Array<Record<string, any>> = [];

  const db = {
    account: {
      findUnique: async () => ({ ...account }),
      findUniqueOrThrow: async () => ({ ...account }),
      updateMany: async ({ where, data }: any) => {
        if (where.id !== account.id) return { count: 0 };
        if (where.isActive && !account.isActive) return { count: 0 };
        if (where.balanceMicro?.gte !== undefined && account.balanceMicro < where.balanceMicro.gte) {
          return { count: 0 };
        }
        if (data.balanceMicro?.decrement !== undefined) {
          account.balanceMicro -= data.balanceMicro.decrement;
        }
        return { count: 1 };
      },
      update: async ({ data }: any) => {
        if (data.balanceMicro?.increment !== undefined) {
          account.balanceMicro += data.balanceMicro.increment;
        }
        return { ...account };
      },
    },
    service: {
      findMany: async () => [service],
      findFirst: async ({ where }: any) => (where.id === service.id ? service : null),
    },
    provider: {
      findMany: async () => [provider],
      update: async ({ data }: any) => {
        Object.assign(provider, data);
        return provider;
      },
    },
    order: {
      create: async ({ data }: any) => {
        const id = ++orderSeq;
        const row = {
          id,
          refundedMicro: 0n,
          startCount: null,
          remains: data.remains ?? data.quantity,
          providerId: null,
          providerOrderId: null,
          externalServiceId: null,
          lastError: null,
          lastSyncedAt: null,
          syncAttempts: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        orders.set(id, row);
        return { ...row };
      },
      findUniqueOrThrow: async ({ where }: any) => {
        const row = orders.get(where.id);
        if (!row) throw new Error(`Order ${where.id} not found`);
        return { ...row };
      },
      findFirst: async ({ where }: any) => {
        for (const row of orders.values()) {
          if (where.id !== undefined && row.id !== where.id) continue;
          if (where.accountId !== undefined && row.accountId !== where.accountId) continue;
          if (where.dedupKey !== undefined && row.dedupKey !== where.dedupKey) continue;
          if (where.createdAt?.gte && row.createdAt < where.createdAt.gte) continue;
          if (where.status?.notIn && where.status.notIn.includes(row.status)) continue;
          return { ...row, account: { currency: account.currency }, service, provider };
        }
        return null;
      },
      findMany: async ({ where }: any) => {
        const list: any[] = [];
        for (const row of orders.values()) {
          if (where?.status?.in && !where.status.in.includes(row.status)) continue;
          if (where?.providerId?.not === null && !row.providerId) continue;
          if (where?.providerOrderId?.not === null && !row.providerOrderId) continue;
          list.push({ ...row, provider, account: { currency: account.currency } });
        }
        return list;
      },
      update: async ({ where, data }: any) => {
        const row = orders.get(where.id);
        if (!row) throw new Error(`Order ${where.id} not found`);
        const next = { ...row, ...data };
        if (data.syncAttempts?.increment) {
          next.syncAttempts = row.syncAttempts + data.syncAttempts.increment;
        }
        orders.set(where.id, next);
        return { ...next };
      },
      updateMany: async ({ where, data }: any) => {
        const row = orders.get(where.id);
        if (!row) return { count: 0 };
        if (where.refundedMicro !== undefined && row.refundedMicro !== where.refundedMicro) {
          return { count: 0 };
        }
        const next = { ...row };
        if (data.refundedMicro?.increment !== undefined) {
          next.refundedMicro = row.refundedMicro + data.refundedMicro.increment;
        }
        if (data.status !== undefined) next.status = data.status;
        if (data.lastError !== undefined) next.lastError = data.lastError;
        orders.set(where.id, next);
        return { count: 1 };
      },
    },
    ledgerEntry: {
      findUnique: async ({ where }: any) =>
        ledgerEntries.find((e) => e.idempotencyKey === where.idempotencyKey) ?? null,
      create: async ({ data }: any) => {
        if (ledgerEntries.some((e) => e.idempotencyKey === data.idempotencyKey)) {
          throw new Error("Unique constraint violation on ledgerEntry.idempotencyKey");
        }
        const entry = { id: `led-${ledgerSeq++}`, createdAt: new Date(), ...data };
        ledgerEntries.push(entry);
        return entry;
      },
    },
    idempotencyRecord: {
      findUnique: async ({ where }: any) => {
        const k = `${where.accountId_requestId.accountId}:${where.accountId_requestId.requestId}`;
        return idempotencyRecords.get(k) ?? null;
      },
      create: async ({ data }: any) => {
        const k = `${data.accountId}:${data.requestId}`;
        idempotencyRecords.set(k, data);
        return data;
      },
    },
    refillRequest: {
      create: async ({ data }: any) => {
        const row = { id: refillSeq++, ...data };
        refillRequests.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = refillRequests.find((r) => r.id === where.id);
        if (row) Object.assign(row, data);
        return row;
      },
    },
    cancelRequest: {
      create: async ({ data }: any) => {
        const row = { id: cancelSeq++, ...data };
        cancelRequests.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = cancelRequests.find((r) => r.id === where.id);
        if (row) Object.assign(row, data);
        return row;
      },
    },
    $transaction: async (fn: (tx: any) => Promise<any>) => fn(db),
  };

  return {
    prisma: db as unknown as PrismaClient,
    state: { account, provider, orders, ledgerEntries, idempotencyRecords, refillRequests, cancelRequests },
  };
}

describe("end-to-end order lifecycle against real HTTP provider server", () => {
  let server: http.Server;
  let providerUrl: string;
  let providerOrders: Map<string, MockOrderRecord>;
  let nextProviderOrderId = 5000;
  let behavior: "ok" | "http200_error" | "timeout" = "ok";
  let lastReceivedParams: URLSearchParams | null = null;

  beforeAll(async () => {
    providerOrders = new Map();
    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const params = new URLSearchParams(raw);
      lastReceivedParams = params;

      if (params.get("key") !== TEST_PROVIDER_KEY) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid API key" }));
        return;
      }

      const action = params.get("action");
      res.setHeader("content-type", "application/json");

      if (action === "balance") {
        res.writeHead(200);
        res.end(JSON.stringify({ balance: "250.75", currency: "USD" }));
        return;
      }

      if (action === "add") {
        if (behavior === "timeout") {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200);
              res.end(JSON.stringify({ order: ++nextProviderOrderId }));
            }
          }, 800);
          return;
        }
        if (behavior === "http200_error") {
          // Real SMM v2 providers frequently return HTTP 200 with { error: "..." }
          res.writeHead(200);
          res.end(JSON.stringify({ error: "Not enough funds on balance" }));
          return;
        }
        const id = String(++nextProviderOrderId);
        providerOrders.set(id, {
          status: "Pending",
          start_count: 100,
          remains: Number(params.get("quantity")),
          charge: "2.00",
        });
        res.writeHead(200);
        res.end(JSON.stringify({ order: Number(id) }));
        return;
      }

      if (action === "status") {
        const order = providerOrders.get(params.get("order") ?? "");
        if (!order) {
          res.writeHead(200);
          res.end(JSON.stringify({ error: "Order not found" }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify(order));
        return;
      }

      if (action === "refill") {
        res.writeHead(200);
        res.end(JSON.stringify({ refill: 901 }));
        return;
      }

      if (action === "cancel") {
        res.writeHead(200);
        res.end(JSON.stringify({ cancel: { error: "Already started" } }));
        return;
      }

      res.writeHead(400);
      res.end(JSON.stringify({ error: "Unknown action" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    providerUrl = `http://127.0.0.1:${addr.port}/api/v2`;
  });

  beforeEach(() => {
    behavior = "ok";
    lastReceivedParams = null;
    providerOrders.clear();
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  it("reserves balance, forwards mapped service ID, syncs partial refund once, and checks provider balance", async () => {
    const { prisma, state } = createInMemoryPrisma(providerUrl, 2000);
    const registry = createProviderRegistry({
      encryptionKey: ENC_KEY,
      defaultTimeoutMs: 2000,
    });
    const logger = createLogger("silent");
    const orderService = new OrderService({
      prisma,
      providerRegistry: registry,
      logger,
      duplicateOrderWindowSeconds: 60,
    });
    const syncService = new OrderSyncService(prisma, registry, logger);

    const added = await orderService.addOrder({
      accountId: state.account.id,
      currency: "USD",
      serviceId: 10,
      link: "https://instagram.com/audit-target",
      quantity: 1000,
      requestId: "audit-req-1",
      rawPayload: { action: "add", service: 10, link: "https://instagram.com/audit-target", quantity: 1000 },
    });

    expect(lastReceivedParams?.get("service")).toBe("ext-900");
    expect(state.account.balanceMicro).toBe(48_000_000n); // $50 - $2
    expect(state.ledgerEntries).toHaveLength(1);
    expect(state.ledgerEntries[0].type).toBe("RESERVE");

    // Idempotent retry returns same order ID without double-charging
    const replayed = await orderService.addOrder({
      accountId: state.account.id,
      currency: "USD",
      serviceId: 10,
      link: "https://instagram.com/audit-target",
      quantity: 1000,
      requestId: "audit-req-1",
      rawPayload: { action: "add", service: 10, link: "https://instagram.com/audit-target", quantity: 1000 },
    });
    expect(replayed).toEqual(added);
    expect(state.account.balanceMicro).toBe(48_000_000n);

    // Mismatched request_id payload rejected
    await expect(
      orderService.addOrder({
        accountId: state.account.id,
        currency: "USD",
        serviceId: 10,
        link: "https://instagram.com/different",
        quantity: 1000,
        requestId: "audit-req-1",
        rawPayload: { action: "add", service: 10, link: "https://instagram.com/different", quantity: 1000 },
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    // Duplicate without request_id blocked
    await expect(
      orderService.addOrder({
        accountId: state.account.id,
        currency: "USD",
        serviceId: 10,
        link: "https://INSTAGRAM.COM/audit-target",
        quantity: 1000,
        rawPayload: { action: "add", service: 10, link: "https://INSTAGRAM.COM/audit-target", quantity: 1000 },
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_ORDER" });

    // Provider reports Partial with 250 remaining -> $0.50 refund
    const stored = state.orders.get(added.order)!;
    providerOrders.set(stored.providerOrderId, {
      status: "Partial",
      start_count: 100,
      remains: 250,
      charge: "2.00",
    });

    const summary = await syncService.syncPendingOrders(10);
    expect(summary).toEqual({ checked: 1, updated: 1, refunded: 1, errors: 0 });
    expect(state.account.balanceMicro).toBe(48_500_000n);
    expect(state.orders.get(added.order)?.status).toBe("PARTIAL" as OrderStatus);

    // Second sync does not double-refund
    await syncService.syncPendingOrders(10);
    expect(state.account.balanceMicro).toBe(48_500_000n);

    // Provider balance sync over real HTTP
    const balUpdated = await syncService.syncProviderBalances();
    expect(balUpdated).toBe(1);
    expect(state.provider.lastBalanceMicro).toBe(250_750_000n);
  });

  it("auto-refunds on HTTP 200 provider { error } rejection", async () => {
    behavior = "http200_error";
    const { prisma, state } = createInMemoryPrisma(providerUrl, 2000);
    const orderService = new OrderService({
      prisma,
      providerRegistry: createProviderRegistry({ encryptionKey: ENC_KEY, defaultTimeoutMs: 2000 }),
      logger: createLogger("silent"),
      duplicateOrderWindowSeconds: 60,
    });

    await expect(
      orderService.addOrder({
        accountId: state.account.id,
        currency: "USD",
        serviceId: 10,
        link: "https://instagram.com/rejected",
        quantity: 1000,
        rawPayload: { action: "add", service: 10, link: "https://instagram.com/rejected", quantity: 1000 },
      }),
    ).rejects.toBeInstanceOf(ApiError);

    expect(state.account.balanceMicro).toBe(50_000_000n); // fully refunded
    expect(state.ledgerEntries.map((e) => e.type)).toEqual(["RESERVE", "REFUND"]);
  });

  it("marks timed-out submissions SUBMISSION_UNKNOWN without auto-refunding", async () => {
    behavior = "timeout";
    const { prisma, state } = createInMemoryPrisma(providerUrl, 150);
    const orderService = new OrderService({
      prisma,
      providerRegistry: createProviderRegistry({ encryptionKey: ENC_KEY, defaultTimeoutMs: 150 }),
      logger: createLogger("silent"),
      duplicateOrderWindowSeconds: 60,
    });

    const res = await orderService.addOrder({
      accountId: state.account.id,
      currency: "USD",
      serviceId: 10,
      link: "https://instagram.com/timeout",
      quantity: 1000,
      rawPayload: { action: "add", service: 10, link: "https://instagram.com/timeout", quantity: 1000 },
    });

    expect(state.orders.get(res.order)?.status).toBe("SUBMISSION_UNKNOWN");
    expect(state.account.balanceMicro).toBe(48_000_000n); // still reserved
    expect(state.ledgerEntries).toHaveLength(1);
  });

  it("detects nested { cancel: { error } } rejection from provider", async () => {
    const { prisma, state } = createInMemoryPrisma(providerUrl, 2000);
    const orderService = new OrderService({
      prisma,
      providerRegistry: createProviderRegistry({ encryptionKey: ENC_KEY, defaultTimeoutMs: 2000 }),
      logger: createLogger("silent"),
      duplicateOrderWindowSeconds: 60,
    });

    const added = await orderService.addOrder({
      accountId: state.account.id,
      currency: "USD",
      serviceId: 10,
      link: "https://instagram.com/cancel-test",
      quantity: 1000,
      rawPayload: { action: "add", service: 10, link: "https://instagram.com/cancel-test", quantity: 1000 },
    });

    await expect(orderService.requestCancel(state.account.id, added.order)).rejects.toMatchObject({
      code: "ORDER_NOT_CANCELABLE",
    });
  });
});
