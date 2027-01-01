import { OrderStatus, type PrismaClient } from "@prisma/client";
import pino from "pino";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { hashApiKey } from "../src/lib/crypto.js";
import {
  listRegisteredAdapterTypes,
  NotPanelV3ProviderAdapter,
  ProviderError,
  registerAdapterFactory,
  StandardV2ProviderAdapter,
  buildAdapter,
  type ProviderRegistry,
} from "../src/providers/index.js";
import { OrderService } from "../src/services/orderService.js";
import { createInMemoryWebhookRepository } from "../src/services/webhookRepository.js";

const logger = pino({ level: "silent" });

describe("Provider getServices() and adapter extensibility", () => {
  it("fetches and parses services from STANDARD_V2 provider", async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify([
          {
            service: 101,
            name: "Instagram Followers HQ",
            type: "Default",
            category: "Instagram Followers",
            rate: "1.95",
            min: 100,
            max: 10000,
            refill: true,
            cancel: false,
            dripfeed: false,
          },
          {
            // Malformed entry (missing name/rate) should be skipped safely
            service: 999,
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const adapter = new StandardV2ProviderAdapter({
      code: "std_test",
      name: "Standard Test",
      apiUrl: "https://provider.example/api/v2",
      apiKey: "secret-key",
      timeoutMs: 5000,
      fetchImpl: mockFetch as typeof fetch,
    });

    const services = await adapter.getServices();
    expect(services).toHaveLength(1);
    expect(services[0]).toEqual({
      externalServiceId: "101",
      name: "Instagram Followers HQ",
      category: "Instagram Followers",
      type: "Default",
      rate: "1.95",
      min: 100,
      max: 10000,
      refill: true,
      cancel: false,
      dripfeed: false,
    });
  });

  it("rejects non-array services responses", async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const adapter = new NotPanelV3ProviderAdapter({
      code: "np_test",
      name: "NotPanel Test",
      apiUrl: "https://notpanel.example/api/v3",
      apiKey: "secret-key",
      timeoutMs: 5000,
      fetchImpl: mockFetch as typeof fetch,
    });

    await expect(adapter.getServices()).rejects.toThrow(ProviderError);
  });

  it("supports registering custom adapter factories", () => {
    registerAdapterFactory("CUSTOM_TEST", (params) => new StandardV2ProviderAdapter(params));
    expect(listRegisteredAdapterTypes()).toContain("CUSTOM_TEST");
    const adapter = buildAdapter({
      code: "custom1",
      name: "Custom 1",
      adapterType: "CUSTOM_TEST" as "STANDARD_V2",
      apiUrl: "https://custom.example/api",
      apiKey: "abc",
      timeoutMs: 5000,
    });
    expect(adapter.code).toBe("custom1");
  });
});

describe("Honest catalog availability and order status fields", () => {
  it("hides services whose active provider has no usable credentials", async () => {
    const fakePrisma = {
      service: {
        findMany: vi.fn(async () => [
          {
            id: 1,
            name: "Unconfigured Provider Service",
            type: "Default",
            ratePer1000Micro: 2_000_000n,
            minQuantity: 100,
            maxQuantity: 1000,
            supportsRefill: false,
            supportsCancel: false,
            supportsDripfeed: false,
            updatedAt: new Date(),
            category: { name: "Instagram Followers", slug: "instagram-followers", sortOrder: 1 },
            mappings: [
              {
                isActive: true,
                provider: {
                  id: "p1",
                  code: "no_key_provider",
                  name: "No Key",
                  adapter: "STANDARD_V2",
                  apiUrl: "https://example.com",
                  apiKeyEncrypted: null,
                  timeoutMs: 5000,
                  isActive: true,
                  lastBalanceMicro: null,
                  lastBalanceAt: null,
                  createdAt: new Date(),
                  updatedAt: new Date(),
                },
              },
            ],
          },
        ]),
        findFirst: vi.fn(async () => ({ updatedAt: new Date() })),
      },
    } as unknown as PrismaClient;

    const emptyRegistry: ProviderRegistry = {
      getAdapterForProvider: () => null,
    };

    const service = new OrderService({
      prisma: fakePrisma,
      providerRegistry: emptyRegistry,
      logger,
      duplicateOrderWindowSeconds: 60,
    });

    const list = await service.listServices();
    const catalog = await service.getCatalog();
    expect(list).toEqual([]);
    expect(catalog.total).toBe(0);
    expect(catalog.items).toEqual([]);
  });

  it("exposes Submission Unknown and delivered quantity honestly", async () => {
    const fakePrisma = {
      order: {
        findFirst: vi.fn(async ({ where }: { where: { id: number } }) => {
          if (where.id === 10) {
            return {
              id: 10,
              chargeMicro: 2_500_000n,
              refundedMicro: 0n,
              startCount: 50,
              status: OrderStatus.SUBMISSION_UNKNOWN,
              remains: 1000,
              quantity: 1000,
              account: { currency: "USD" },
              service: { supportsCancel: false, supportsRefill: false },
            };
          }
          return {
            id: 11,
            chargeMicro: 2_500_000n,
            refundedMicro: 1_000_000n,
            startCount: 100,
            status: OrderStatus.PARTIAL,
            remains: 400,
            quantity: 1000,
            account: { currency: "USD" },
            service: { supportsCancel: false, supportsRefill: true },
          };
        }),
      },
    } as unknown as PrismaClient;

    const service = new OrderService({
      prisma: fakePrisma,
      providerRegistry: { getAdapterForProvider: () => null },
      logger,
      duplicateOrderWindowSeconds: 60,
    });

    const unknownStatus = await service.getOrderStatus("acct_1", 10);
    expect(unknownStatus.status).toBe("Submission Unknown");
    expect(unknownStatus.status_key).toBe("submission_unknown");
    expect(unknownStatus.delivered).toBe("0");

    const partialStatus = await service.getOrderStatus("acct_1", 11);
    expect(partialStatus.status).toBe("Partial");
    expect(partialStatus.delivered).toBe("600");
    expect(partialStatus.remains).toBe("400");
    expect(partialStatus.refund).toBe("1.00");
  });
});

describe("Webhook repository integration via /api/v3", () => {
  it("supports webhook.add, webhook.list, and webhook.remove", async () => {
    const pepper = "test-pepper-1234567890";
    const rawKey = "smm_live_webhook_test_key";
    const keyHash = hashApiKey(rawKey, pepper);
    const webhookRepo = createInMemoryWebhookRepository();

    const app = createApp({
      apiKeyPepper: pepper,
      apiKeyRepo: {
        findActiveByHash: async (hash: string) =>
          hash === keyHash
            ? {
                id: "k1",
                accountId: "acct_1",
                keyPrefix: "smm_live_wh",
                isActive: true,
                expiresAt: null,
                revokedAt: null,
                account: { id: "acct_1", isActive: true, currency: "USD" },
              }
            : null,
        touchLastUsed: async () => {},
      },
      rateLimiter: {
        check: async () => ({
          allowed: true,
          limit: 120,
          remaining: 119,
          resetAtUnix: Math.floor(Date.now() / 1000) + 60,
          retryAfterSeconds: 0,
        }),
      },
      orderService: {} as OrderService,
      webhookRepo,
      logger,
    });

    const addRes = await request(app)
      .post("/api/v3")
      .send({ key: rawKey, action: "webhook.add", url: "https://example.com/hook", events: "order.completed" });
    expect(addRes.status).toBe(200);
    expect(addRes.body.id).toMatch(/^wh_/);
    expect(addRes.body.events).toEqual(["order.completed"]);

    const listRes = await request(app).post("/api/v3").send({ key: rawKey, action: "webhook.list" });
    expect(listRes.status).toBe(200);
    expect(listRes.body.items).toHaveLength(1);
    expect(listRes.body.items[0].id).toBe(addRes.body.id);

    const rmRes = await request(app)
      .post("/api/v3")
      .send({ key: rawKey, action: "webhook.remove", id: addRes.body.id });
    expect(rmRes.status).toBe(200);
    expect(rmRes.body.deleted).toBe(true);

    const listAfter = await request(app).post("/api/v3").send({ key: rawKey, action: "webhook.list" });
    expect(listAfter.body.items).toEqual([]);
  });
});
