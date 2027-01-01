import { describe, expect, it, vi } from "vitest";
import {
  NotPanelV3ProviderAdapter,
  ProviderError,
  StandardV2ProviderAdapter,
  normalizeProviderStatus,
} from "../src/providers/index.js";

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("provider adapters (using mock fetch for automated testing)", () => {
  it("normalizes common provider statuses", () => {
    expect(normalizeProviderStatus("Pending")).toBe("PENDING");
    expect(normalizeProviderStatus("In progress")).toBe("IN_PROGRESS");
    expect(normalizeProviderStatus("Processing")).toBe("PROCESSING");
    expect(normalizeProviderStatus("Completed")).toBe("COMPLETED");
    expect(normalizeProviderStatus("Partial")).toBe("PARTIAL");
    expect(normalizeProviderStatus("Cancelled")).toBe("CANCELED");
    expect(normalizeProviderStatus("Failed")).toBe("FAILED");
  });

  it("forwards add, status, balance, refill, and cancel via StandardV2ProviderAdapter", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(mockJsonResponse({ order: 99001, charge: "1.50" }))
      .mockResolvedValueOnce(
        mockJsonResponse({ status: "Partial", start_count: "100", remains: "25", charge: "1.50" }),
      )
      .mockResolvedValueOnce(mockJsonResponse({ balance: "42.10", currency: "USD" }))
      .mockResolvedValueOnce(mockJsonResponse({ refill: 551 }))
      .mockResolvedValueOnce(mockJsonResponse({ cancel: true }));

    const adapter = new StandardV2ProviderAdapter({
      code: "mock_provider",
      name: "Mock Provider",
      apiUrl: "https://mock-provider.test/api/v2",
      apiKey: "test-only-key",
      timeoutMs: 5000,
      fetchImpl: fetchMock,
    });

    const added = await adapter.addOrder({
      externalServiceId: "ext-101",
      link: "https://example.com/profile",
      quantity: 100,
    });
    expect(added).toEqual({ providerOrderId: "99001", charge: "1.50" });

    const status = await adapter.getStatus("99001");
    expect(status).toEqual({
      status: "PARTIAL",
      rawStatus: "Partial",
      startCount: 100,
      remains: 25,
      charge: "1.50",
    });

    const balance = await adapter.getBalance();
    expect(balance).toEqual({ balance: "42.10", currency: "USD" });

    const refill = await adapter.requestRefill("99001");
    expect(refill).toEqual({ providerRefillId: "551" });

    const cancel = await adapter.requestCancel("99001");
    expect(cancel.accepted).toBe(true);
  });

  it("uses redirect: 'manual' and rejects redirects without leaking keys", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "https://evil.test" } }),
    );

    const adapter = new StandardV2ProviderAdapter({
      code: "mock_provider",
      name: "Mock Provider",
      apiUrl: "https://mock-provider.test/api/v2",
      apiKey: "test-only-key",
      timeoutMs: 5000,
      fetchImpl: fetchMock,
    });

    await expect(adapter.getBalance()).rejects.toMatchObject({
      code: "PROVIDER_REDIRECT",
      definitiveFailure: true,
    });
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("marks network timeout errors as retryable and NOT definitive", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("timeout"));
    const adapter = new NotPanelV3ProviderAdapter({
      code: "mock_np",
      name: "Mock NotPanel",
      apiUrl: "https://mock-notpanel.test/api/v3",
      apiKey: "test-only-key",
      timeoutMs: 100,
      fetchImpl: fetchMock,
    });

    try {
      await adapter.addOrder({
        externalServiceId: "ext-202",
        link: "https://example.com/v",
        quantity: 500,
      });
      expect.fail("Expected ProviderError");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderError);
      const pe = err as ProviderError;
      expect(pe.retryable).toBe(true);
      expect(pe.definitiveFailure).toBe(false);
    }
  });
});
