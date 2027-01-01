import type { Provider, ProviderAdapterType } from "@prisma/client";
import type { EnvProviderConfig } from "../config.js";
import { decryptSecret } from "../lib/crypto.js";
import { NotPanelV3ProviderAdapter } from "./notpanelV3Adapter.js";
import { StandardV2ProviderAdapter } from "./standardV2Adapter.js";
import type { ProviderAdapter } from "./types.js";

export interface ProviderRegistry {
  getAdapterForProvider(provider: Provider): ProviderAdapter | null;
}

export type AdapterFactoryParams = {
  code: string;
  name: string;
  adapterType: ProviderAdapterType;
  apiUrl: string;
  apiKey: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
};

export type AdapterFactory = (params: AdapterFactoryParams) => ProviderAdapter;

const adapterFactories = new Map<string, AdapterFactory>([
  ["STANDARD_V2", (params) => new StandardV2ProviderAdapter(params)],
  ["NOTPANEL_V3", (params) => new NotPanelV3ProviderAdapter(params)],
]);

/**
 * Register a custom provider adapter factory so additional adapters can be added
 * without modifying the core registry lookup logic.
 */
export function registerAdapterFactory(adapterType: string, factory: AdapterFactory): void {
  adapterFactories.set(adapterType.toUpperCase(), factory);
}

export function listRegisteredAdapterTypes(): string[] {
  return Array.from(adapterFactories.keys());
}

export function buildAdapter(params: AdapterFactoryParams): ProviderAdapter {
  const factory = adapterFactories.get(params.adapterType.toUpperCase());
  if (!factory) {
    throw new Error(`Unsupported provider adapter type: ${params.adapterType}`);
  }
  return factory(params);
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
