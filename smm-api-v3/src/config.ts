import { z } from "zod";

const envProviderSchema = z.object({
  code: z.string().min(1).max(64),
  name: z.string().min(1).max(128),
  adapter: z.enum(["standard_v2", "notpanel_v3"]).default("standard_v2"),
  apiUrl: z.string().url(),
  apiKey: z.string().min(1),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
  isActive: z.boolean().optional(),
});

export type EnvProviderConfig = z.infer<typeof envProviderSchema>;

const configSchema = z.object({
  NODE_ENV: z.string().trim().pipe(z.enum(["development", "test", "production"])).default("development"),
  PORT: z.coerce.number().int().positive().max(65535).default(3000),
  LOG_LEVEL: z.string().trim().pipe(z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])).default("info"),
  TRUST_PROXY: z
    .string()
    .optional()
    .transform((v) => {
      const t = v?.trim();
      return t === "true" || t === "1";
    }),
  DATABASE_URL: z.string().trim().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().trim().min(1, "REDIS_URL is required"),
  API_KEY_PEPPER: z.string().trim().min(16, "API_KEY_PEPPER must be at least 16 characters"),
  PROVIDER_ENCRYPTION_KEY: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{64}$/, "PROVIDER_ENCRYPTION_KEY must be a 64-character hex string (32 bytes)"),
  RATE_LIMIT_MAX_PER_MIN: z.coerce.number().int().positive().default(120),
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().max(120_000).default(25_000),
  ORDER_SYNC_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  ORDER_SYNC_BATCH_SIZE: z.coerce.number().int().positive().max(500).default(50),
  ORDER_SYNC_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== "false" && v !== "0"),
  DUPLICATE_ORDER_WINDOW_SECONDS: z.coerce.number().int().nonnegative().default(60),
  PROVIDERS_JSON: z.string().optional(),
});

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  port: number;
  logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
  trustProxy: boolean;
  databaseUrl: string;
  redisUrl: string;
  apiKeyPepper: string;
  providerEncryptionKey: string;
  rateLimitMaxPerMin: number;
  rateLimitWindowSeconds: number;
  providerTimeoutMs: number;
  orderSyncIntervalMs: number;
  orderSyncBatchSize: number;
  orderSyncEnabled: boolean;
  duplicateOrderWindowSeconds: number;
  envProviders: EnvProviderConfig[];
}

export function parseEnvProviders(raw: string | undefined): EnvProviderConfig[] {
  if (!raw || !raw.trim()) return [];
  const parsed: unknown = JSON.parse(raw);
  return z.array(envProviderSchema).parse(parsed);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = configSchema.parse(env);
  return {
    nodeEnv: parsed.NODE_ENV,
    port: parsed.PORT,
    logLevel: parsed.LOG_LEVEL,
    trustProxy: parsed.TRUST_PROXY,
    databaseUrl: parsed.DATABASE_URL,
    redisUrl: parsed.REDIS_URL,
    apiKeyPepper: parsed.API_KEY_PEPPER,
    providerEncryptionKey: parsed.PROVIDER_ENCRYPTION_KEY,
    rateLimitMaxPerMin: parsed.RATE_LIMIT_MAX_PER_MIN,
    rateLimitWindowSeconds: parsed.RATE_LIMIT_WINDOW_SECONDS,
    providerTimeoutMs: parsed.PROVIDER_TIMEOUT_MS,
    orderSyncIntervalMs: parsed.ORDER_SYNC_INTERVAL_MS,
    orderSyncBatchSize: parsed.ORDER_SYNC_BATCH_SIZE,
    orderSyncEnabled: parsed.ORDER_SYNC_ENABLED,
    duplicateOrderWindowSeconds: parsed.DUPLICATE_ORDER_WINDOW_SECONDS,
    envProviders: parseEnvProviders(parsed.PROVIDERS_JSON),
  };
}
