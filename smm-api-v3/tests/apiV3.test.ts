import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { ApiError } from "../src/errors.js";
import { hashApiKey } from "../src/lib/crypto.js";
import type { RateLimiter } from "../src/lib/redis.js";
import { createLogger } from "../src/logger.js";
import type { ApiKeyRepository } from "../src/middleware/auth.js";
import type { OrderService } from "../src/services/orderService.js";

const PEPPER = "integration-test-pepper-123456";
const KEY_1 = "smm_test_account1_key1";
const KEY_2 = "smm_test_account1_key2";

function buildTestHarness(options?: { maxPerWindow?: number }) {
  const maxPerWindow = options?.maxPerWindow ?? 120;
  const counts = new Map<string, number>();

  const keyRecords = new Map([
    [
      hashApiKey(KEY_1, PEPPER),
      {
        id: "key-1",
        accountId: "acct-1",
        keyPrefix: "smm_test_1",
        isActive: true,
        expiresAt: null,
        revokedAt: null,
        account: { id: "acct-1", isActive: true, currency: "USD" },
      },
    ],
    [
      hashApiKey(KEY_2, PEPPER),
      {
        id: "key-2",
        accountId: "acct-1",
        keyPrefix: "smm_test_2",
        isActive: true,
        expiresAt: null,
        revokedAt: null,
        account: { id: "acct-1", isActive: true, currency: "USD" },
      },
    ],
  ]);

  const apiKeyRepo: ApiKeyRepository = {
    findActiveByHash: vi.fn(async (hash) => keyRecords.get(hash) ?? null),
    touchLastUsed: vi.fn(async () => {}),
  };

  const rateLimiter: RateLimiter = {
    check: vi.fn(async (accountId) => {
      const next = (counts.get(accountId) ?? 0) + 1;
      counts.set(accountId, next);
      const allowed = next <= maxPerWindow;
      return {
        allowed,
        limit: maxPerWindow,
        remaining: Math.max(0, maxPerWindow - next),
        resetAtUnix: Math.floor(Date.now() / 1000) + 60,
        retryAfterSeconds: allowed ? 0 : 60,
      };
    }),
  };

  const orderService = {
    listServices: vi.fn(async () => [
      {
        service: 1,
        name: "Instagram Followers - Standard",
        type: "Default",
        category: "Instagram Followers",
        rate: "2.50",
        min: 100,
        max: 10000,
        refill: true,
        cancel: true,
        dripfeed: false,
      },
    ]),
    getCatalog: vi.fn(async () => ({
      catalog_updated_at: "2026-12-29T00:00:00.000Z",
      total: 1,
      page: 1,
      total_pages: 1,
      items: [
        {
          service: "1",
          name: "Instagram Followers - Standard",
          description: null,
          type: "Default",
          rate: "2.50",
          min: "100",
          max: "10000",
          platform: { slug: "instagram", name: "Instagram" },
          category: { slug: "instagram-followers", name: "Instagram Followers" },
          refill: true,
          dripfeed: false,
          available: true,
          cancel: true,
          average_time_minutes: null,
          input_fields: [],
        },
      ],
    })),
    getBalance: vi.fn(async () => ({ balance: "100.00", currency: "USD" })),
    addOrder: vi.fn(async () => ({ order: 12345 })),
    getOrderStatus: vi.fn(async () => ({
      charge: "2.50",
      start_count: "1000",
      status: "In progress",
      remains: "500",
      currency: "USD",
    })),
    getOrderDetails: vi.fn(async () => ({
      order: 12345,
      charge: "2.50",
      start_count: "1000",
      status: "In progress",
      status_key: "in_progress",
      remains: "500",
      currency: "USD",
    })),
    getRefillStatus: vi.fn(async () => ({ refill: 77, status_key: "completed" })),
    getMultipleOrderStatuses: vi.fn(async (_acct, ids: number[]) =>
      Object.fromEntries(
        ids.map((id) => [
          String(id),
          {
            charge: "2.50",
            start_count: "1000",
            status: "Completed",
            remains: "0",
            currency: "USD",
          },
        ]),
      ),
    ),
    requestRefill: vi.fn(async () => ({ refill: 77 })),
    requestCancel: vi.fn(async () => ({ cancel: 88, status: "Submitted" })),
  } as unknown as OrderService;

  const app = createApp({
    apiKeyRepo,
    apiKeyPepper: PEPPER,
    rateLimiter,
    orderService,
    logger: createLogger("silent"),
  });

  return { app, orderService, rateLimiter };
}

describe("POST /api/v3 integration", () => {
  it("supports JSON requests for services, balance, add, status, refill, cancel", async () => {
    const { app } = buildTestHarness();

    const servicesRes = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "services" });
    expect(servicesRes.status).toBe(200);
    expect(servicesRes.body[0]).toMatchObject({
      service: 1,
      category: "Instagram Followers",
      rate: "2.50",
      min: 100,
      max: 10000,
    });

    const balanceRes = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "balance" });
    expect(balanceRes.status).toBe(200);
    expect(balanceRes.body).toEqual({ balance: "100.00", currency: "USD" });

    const addRes = await request(app).post("/api/v3").send({
      key: KEY_1,
      action: "add",
      service: 1,
      link: "https://instagram.com/example",
      quantity: 1000,
      request_id: "req-abc-123",
    });
    expect(addRes.status).toBe(200);
    expect(addRes.body).toEqual({ order: 12345 });

    const statusRes = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "status", order: 12345 });
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toMatchObject({
      charge: "2.50",
      start_count: "1000",
      status: "In progress",
      remains: "500",
    });

    const multiStatusRes = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "status", orders: "12345,12346" });
    expect(multiStatusRes.status).toBe(200);
    expect(multiStatusRes.body["12345"].status).toBe("Completed");
    expect(multiStatusRes.body["12346"].status).toBe("Completed");

    const refillRes = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "refill", order: 12345 });
    expect(refillRes.status).toBe(200);
    expect(refillRes.body).toEqual({ refill: 77 });

    const cancelRes = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "cancel", order: 12345 });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body).toEqual({ cancel: 88, status: "Submitted" });

    const catalogRes = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "catalog", page: 1, limit: 1 });
    expect(catalogRes.status).toBe(200);
    expect(catalogRes.body.total_pages).toBe(1);
    expect(catalogRes.body.items[0].platform.slug).toBe("instagram");

    const detailsRes = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "order_details", request_id: "req-1" });
    expect(detailsRes.status).toBe(200);
    expect(detailsRes.body.order).toBe(12345);
    expect(detailsRes.body.status_key).toBe("in_progress");

    const refillStatusRes = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "refill_status", refill: 77 });
    expect(refillStatusRes.status).toBe(200);
    expect(refillStatusRes.body).toEqual({ refill: 77, status_key: "completed" });

    const whAddRes = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "webhook.add", url: "https://example.com/hooks/notpanel", events: "order.completed" });
    expect(whAddRes.status).toBe(200);
    expect(whAddRes.body.id).toMatch(/^wh_/);
    expect(whAddRes.body.secret).toMatch(/^whsec_/);

    const whListRes = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "webhook.list" });
    expect(whListRes.status).toBe(200);
    expect(whListRes.body.items.length).toBe(1);
    expect(whListRes.body.items[0].id).toBe(whAddRes.body.id);

    const whDelRes = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "webhook.remove", id: whAddRes.body.id });
    expect(whDelRes.status).toBe(200);
    expect(whDelRes.body).toEqual({ ok: true, id: whAddRes.body.id, deleted: true });
  });

  it("supports application/x-www-form-urlencoded requests", async () => {
    const { app } = buildTestHarness();
    const res = await request(app)
      .post("/api/v3")
      .type("form")
      .send({ key: KEY_1, action: "balance" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ balance: "100.00", currency: "USD" });
  });

  it("rejects missing and invalid API keys with 401 JSON", async () => {
    const { app } = buildTestHarness();
    const missing = await request(app).post("/api/v3").send({ action: "balance" });
    expect(missing.status).toBe(401);
    expect(missing.body.error_code).toBe("INVALID_KEY");

    const invalid = await request(app)
      .post("/api/v3")
      .send({ key: "wrong_key", action: "balance" });
    expect(invalid.status).toBe(401);
    expect(invalid.body.error_code).toBe("INVALID_KEY");
  });

  it("shares the account rate limit across multiple API keys", async () => {
    const { app } = buildTestHarness({ maxPerWindow: 2 });

    const r1 = await request(app).post("/api/v3").send({ key: KEY_1, action: "balance" });
    const r2 = await request(app).post("/api/v3").send({ key: KEY_2, action: "balance" });
    const r3 = await request(app).post("/api/v3").send({ key: KEY_1, action: "balance" });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.body.error_code).toBe("RATE_LIMITED");
    expect(r3.headers["retry-after"]).toBeDefined();
  });

  it("returns consistent validation errors", async () => {
    const { app } = buildTestHarness();

    const badAction = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "unknown" });
    expect(badAction.status).toBe(400);
    expect(badAction.body.error_code).toBe("VALIDATION_ERROR");

    const badAdd = await request(app).post("/api/v3").send({
      key: KEY_1,
      action: "add",
      service: 1,
      link: "not-a-url",
      quantity: 100,
    });
    expect(badAdd.status).toBe(400);
    expect(badAdd.body.error_code).toBe("VALIDATION_ERROR");

    const missingOrder = await request(app)
      .post("/api/v3")
      .send({ key: KEY_1, action: "status" });
    expect(missingOrder.status).toBe(400);
    expect(missingOrder.body.error_code).toBe("VALIDATION_ERROR");
  });

  it("propagates ApiError cleanly from OrderService", async () => {
    const { app, orderService } = buildTestHarness();
    vi.mocked(orderService.addOrder).mockRejectedValueOnce(
      new ApiError("Insufficient balance", "INSUFFICIENT_BALANCE", 402),
    );

    const res = await request(app).post("/api/v3").send({
      key: KEY_1,
      action: "add",
      service: 1,
      link: "https://instagram.com/example",
      quantity: 500,
    });
    expect(res.status).toBe(402);
    expect(res.body).toEqual({
      error: "Insufficient balance",
      error_code: "INSUFFICIENT_BALANCE",
      retryable: false,
    });
  });

  it("exposes /health endpoint", async () => {
    const { app } = buildTestHarness();
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});
