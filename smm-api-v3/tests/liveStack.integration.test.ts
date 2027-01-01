import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRedisClient, createRedisRateLimiter } from "../src/lib/redis.js";
import { reserveBalanceTx } from "../src/services/ledger.js";

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
const HAS_LIVE_STACK = Boolean(TEST_DB_URL && TEST_REDIS_URL);

/**
 * Real PostgreSQL + Redis integration test suite.
 * Run against Docker Compose services with:
 *   TEST_DATABASE_URL=postgresql://... TEST_REDIS_URL=redis://... npm test
 */
describe.skipIf(!HAS_LIVE_STACK)("live PostgreSQL + Redis integration tests", () => {
  let prisma: PrismaClient;
  let redis: ReturnType<typeof createRedisClient>;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    redis = createRedisClient(TEST_REDIS_URL!);
    await prisma.$connect();
    await redis.connect();
  });

  afterAll(async () => {
    await redis.quit();
    await prisma.$disconnect();
  });

  it("enforces shared Redis rate limiting across multiple requests for the same account", async () => {
    const accountId = `live-rl-${Date.now()}`;
    const limiter = createRedisRateLimiter(redis, 3, 60);

    const r1 = await limiter.check(accountId);
    const r2 = await limiter.check(accountId);
    const r3 = await limiter.check(accountId);
    const r4 = await limiter.check(accountId);

    expect([r1.allowed, r2.allowed, r3.allowed, r4.allowed]).toEqual([true, true, true, false]);
    expect(r4.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("enforces atomic balance reservation under concurrent PostgreSQL transactions", async () => {
    const email = `concurrent-${Date.now()}@example.test`;
    const account = await prisma.account.create({
      data: { email, name: "Concurrent Test", currency: "USD", balanceMicro: 5_000_000n },
    });

    const cat = await prisma.serviceCategory.upsert({
      where: { slug: "instagram-followers" },
      update: {},
      create: { name: "Instagram Followers", slug: "instagram-followers", sortOrder: 1 },
    });

    const service = await prisma.service.create({
      data: {
        categoryId: cat.id,
        name: "Live Integration Test Service",
        ratePer1000Micro: 2_000_000n,
        minQuantity: 100,
        maxQuantity: 10_000,
      },
    });

    const orders = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        prisma.order.create({
          data: {
            accountId: account.id,
            serviceId: service.id,
            link: `https://example.test/${i}`,
            quantity: 1000,
            chargeMicro: 2_000_000n,
            status: "SUBMITTING",
          },
        }),
      ),
    );

    const results = await Promise.allSettled(
      orders.map((o) =>
        prisma.$transaction((tx) =>
          reserveBalanceTx(tx, {
            accountId: account.id,
            orderId: o.id,
            chargeMicro: 2_000_000n,
            currency: "USD",
            description: `Live reserve #${o.id}`,
          }),
        ),
      ),
    );

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(2);

    const refreshed = await prisma.account.findUniqueOrThrow({ where: { id: account.id } });
    expect(refreshed.balanceMicro).toBe(1_000_000n);
  });
});
