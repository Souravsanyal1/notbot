import {
  normalizeProviderStatus,
  parseOptionalInt,
  ProviderError,
  type ProviderAdapter,
  type ProviderAddOrderInput,
  type ProviderAddOrderResult,
  type ProviderBalanceResult,
  type ProviderCancelResult,
  type ProviderRefillResult,
  type ProviderServiceItem,
  type ProviderStatusResult,
} from "./types.js";

export interface HttpProviderConfig {
  code: string;
  name: string;
  apiUrl: string;
  apiKey: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

/**
 * Adapter for standard SMM panel API v2 providers (form-urlencoded POST with `key` and `action`).
 */
export class StandardV2ProviderAdapter implements ProviderAdapter {
  public readonly code: string;
  public readonly name: string;
  public readonly adapterType: "STANDARD_V2" | "NOTPANEL_V3" = "STANDARD_V2";

  protected readonly apiUrl: string;
  protected readonly apiKey: string;
  protected readonly timeoutMs: number;
  protected readonly fetchImpl: typeof fetch;

  constructor(config: HttpProviderConfig) {
    this.code = config.code;
    this.name = config.name;
    this.apiUrl = config.apiUrl;
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  protected async call<T>(params: Record<string, string | number | undefined>): Promise<T> {
    const body = new URLSearchParams({ key: this.apiKey });
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== "") {
        body.set(k, String(v));
      }
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.apiUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body,
        // Never follow redirects so provider API keys cannot be leaked to another origin.
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ProviderError(`Provider unreachable (${this.code}): ${message}`, {
        code: "PROVIDER_NETWORK_ERROR",
        retryable: true,
        definitiveFailure: false,
      });
    }

    if (response.status >= 300 && response.status < 400) {
      throw new ProviderError(`Provider returned unexpected redirect (${response.status})`, {
        code: "PROVIDER_REDIRECT",
        retryable: false,
        definitiveFailure: true,
        httpStatus: response.status,
      });
    }

    const rawText = await response.text();
    let data: unknown;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new ProviderError(`Provider returned invalid JSON (${response.status})`, {
        code: "PROVIDER_BAD_RESPONSE",
        retryable: true,
        definitiveFailure: false,
        httpStatus: response.status,
      });
    }

    if (
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      typeof (data as Record<string, unknown>).error === "string"
    ) {
      const record = data as Record<string, unknown>;
      const retryable = record.retryable === true || response.status >= 500 || response.status === 429;
      throw new ProviderError(String(record.error), {
        code: typeof record.error_code === "string" ? record.error_code : "PROVIDER_REJECTED",
        retryable,
        // Standard SMM v2 providers frequently return HTTP 200 with { error: "..." } for definitive rejections.
        definitiveFailure: !retryable && response.status < 500,
        httpStatus: response.status,
      });
    }

    if (!response.ok) {
      const retryable = response.status >= 500 || response.status === 429;
      throw new ProviderError(`Provider HTTP error ${response.status}`, {
        code: `HTTP_${response.status}`,
        retryable,
        definitiveFailure: !retryable,
        httpStatus: response.status,
      });
    }

    return data as T;
  }

  async getServices(): Promise<ProviderServiceItem[]> {
    const data = await this.call<unknown>({ action: "services" });
    if (!Array.isArray(data)) {
      throw new ProviderError("Provider services response must be a JSON array", {
        code: "PROVIDER_BAD_RESPONSE",
        retryable: false,
      });
    }

    const items: ProviderServiceItem[] = [];
    for (const raw of data) {
      if (!raw || typeof raw !== "object") continue;
      const r = raw as Record<string, unknown>;
      const serviceId = r.service;
      if (serviceId === undefined || serviceId === null || String(serviceId).trim() === "") continue;
      const name = typeof r.name === "string" ? r.name.trim() : "";
      const category = typeof r.category === "string" ? r.category.trim() : "";
      const rate = r.rate !== undefined && r.rate !== null ? String(r.rate).trim() : "";
      const min = parseOptionalInt(r.min);
      const max = parseOptionalInt(r.max);
      if (!name || !category || !rate || min === null || max === null || min <= 0 || max < min) {
        continue;
      }
      items.push({
        externalServiceId: String(serviceId).trim(),
        name,
        category,
        type: typeof r.type === "string" && r.type.trim() ? r.type.trim() : "Default",
        rate,
        min,
        max,
        refill: Boolean(r.refill),
        cancel: Boolean(r.cancel),
        dripfeed: Boolean(r.dripfeed),
      });
    }
    return items;
  }

  async addOrder(input: ProviderAddOrderInput): Promise<ProviderAddOrderResult> {
    const data = await this.call<Record<string, unknown>>({
      action: "add",
      service: input.externalServiceId,
      link: input.link,
      quantity: input.quantity,
      comments: input.comments,
      runs: input.runs,
      interval: input.intervalMinutes,
      request_id: input.requestId,
    });

    if (data.order === undefined || data.order === null || String(data.order).trim() === "") {
      throw new ProviderError("Provider did not return an order ID", {
        code: "PROVIDER_MISSING_ORDER_ID",
        retryable: true,
        definitiveFailure: false,
      });
    }

    return {
      providerOrderId: String(data.order),
      charge: data.charge !== undefined ? String(data.charge) : undefined,
    };
  }

  async getStatus(providerOrderId: string): Promise<ProviderStatusResult> {
    const data = await this.call<Record<string, unknown>>({
      action: "status",
      order: providerOrderId,
    });

    const rawStatus = typeof data.status === "string" ? data.status : "Pending";
    return {
      status: normalizeProviderStatus(rawStatus),
      rawStatus,
      startCount: parseOptionalInt(data.start_count),
      remains: parseOptionalInt(data.remains),
      charge: data.charge !== undefined ? String(data.charge) : undefined,
    };
  }

  async getBalance(): Promise<ProviderBalanceResult> {
    const data = await this.call<Record<string, unknown>>({ action: "balance" });
    if (data.balance === undefined || data.currency === undefined) {
      throw new ProviderError("Provider balance response missing balance or currency", {
        code: "PROVIDER_BAD_RESPONSE",
        retryable: false,
      });
    }
    return {
      balance: String(data.balance),
      currency: String(data.currency),
    };
  }

  async requestRefill(providerOrderId: string): Promise<ProviderRefillResult> {
    const data = await this.call<Record<string, unknown>>({
      action: "refill",
      order: providerOrderId,
    });
    const refillId = data.refill ?? data.refill_id;
    if (refillId === undefined || refillId === null) {
      throw new ProviderError("Provider did not return a refill ID", {
        code: "PROVIDER_BAD_RESPONSE",
        retryable: false,
      });
    }
    return { providerRefillId: String(refillId) };
  }

  async requestCancel(providerOrderId: string): Promise<ProviderCancelResult> {
    const data = await this.call<Record<string, unknown>>({
      action: "cancel",
      orders: providerOrderId,
      order: providerOrderId,
    });
    if (
      data.cancel &&
      typeof data.cancel === "object" &&
      !Array.isArray(data.cancel) &&
      typeof (data.cancel as Record<string, unknown>).error === "string"
    ) {
      return {
        accepted: false,
        message: String((data.cancel as Record<string, unknown>).error),
      };
    }
    const accepted = data.cancel !== false && data.error === undefined;
    return {
      accepted,
      message: typeof data.message === "string" ? data.message : undefined,
    };
  }
}
