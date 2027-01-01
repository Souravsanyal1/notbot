import type { Provider, ProviderAdapterType } from "@prisma/client";
import type { EnvProviderConfig } from "../config.js";
import { decryptSecret } from "../lib/crypto.js";
import { NotPanelV3ProviderAdapter } from "./notpanelV3Adapter.js";
import { StandardV2ProviderAdapter } from "./standardV2Adapter.js";
import type { ProviderAdapter } from "./types.js";

export interface ProviderRegistry {
  getAdapterForProvider(provider: Provider): ProviderAdapter | null;
}

export function buildAdapter(params: {
  code: string;
  name: string;
  adapterType: ProviderAdapterType;
  apiUrl: string;
  apiKey: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}): ProviderAdapter {
  if (params.adapterType === "NOTPANEL_V3") {
    return new NotPanelV3ProviderAdapter(params);
  }
  return new StandardV2ProviderAdapter(params);
}

/**
 * Resolves a Provider DB record into an adapter instance.
 * API key resolution order:
 * 1. Matching `code` in `PROVIDERS_JSON` env var
 * 2. AES-256-GCM decrypted `provider.apiKeyEncrypted` stored in PostgreSQL
 */
export function createProviderRegistry(options: {
  encryptionKey: string;
  defaultTimeoutMs: number;
  envProviders?: EnvProviderConfig[];
  fetchImpl?: typeof fetch;
}): ProviderRegistry {
  const envMap = new Map<string, EnvProviderConfig>();
  for (const p of options.envProviders ?? []) {
    envMap.set(p.code, p);
  }

  return {
    getAdapterForProvider(provider: Provider): ProviderAdapter | null {
      const envCfg = envMap.get(provider.code);
      let apiKey = envCfg?.apiKey ?? "";
      if (!apiKey && provider.apiKeyEncrypted) {
        try {
          apiKey = decryptSecret(provider.apiKeyEncrypted, options.encryptionKey);
        } catch {
          return null;
        }
      }

      if (!apiKey) {
        return null;
      }

      const apiUrl = envCfg?.apiUrl ?? provider.apiUrl;
      const adapterType: ProviderAdapterType = envCfg
        ? envCfg.adapter === "notpanel_v3"
          ? "NOTPANEL_V3"
          : "STANDARD_V2"
        : provider.adapter;
      const timeoutMs = envCfg?.timeoutMs ?? provider.timeoutMs ?? options.defaultTimeoutMs;

      return buildAdapter({
        code: provider.code,
        name: envCfg?.name ?? provider.name,
        adapterType,
        apiUrl,
        apiKey,
        timeoutMs,
        fetchImpl: options.fetchImpl,
      });
    },
  };
}
