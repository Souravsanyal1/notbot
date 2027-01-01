import { StandardV2ProviderAdapter, type HttpProviderConfig } from "./standardV2Adapter.js";
import {
  normalizeProviderStatus,
  parseOptionalInt,
  type ProviderStatusResult,
} from "./types.js";

/**
 * Adapter for NotPanel-compatible API v3 providers.
 * Uses the same form-urlencoded POST protocol while respecting `status_key` and `request_id`.
 */
export class NotPanelV3ProviderAdapter extends StandardV2ProviderAdapter {
  public override readonly adapterType: "STANDARD_V2" | "NOTPANEL_V3" = "NOTPANEL_V3";

  constructor(config: HttpProviderConfig) {
    super(config);
  }

  override async getStatus(providerOrderId: string): Promise<ProviderStatusResult> {
    const data = await this.call<Record<string, unknown>>({
      action: "status",
      order: providerOrderId,
    });

    const rawStatus =
      typeof data.status_key === "string"
        ? data.status_key
        : typeof data.status === "string"
          ? data.status
          : "pending";

    return {
      status: normalizeProviderStatus(rawStatus),
      rawStatus: typeof data.status === "string" ? data.status : rawStatus,
      startCount: parseOptionalInt(data.start_count),
      remains: parseOptionalInt(data.remains),
      charge: data.charge !== undefined ? String(data.charge) : undefined,
    };
  }
}
