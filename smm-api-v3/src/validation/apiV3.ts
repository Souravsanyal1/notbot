import { z } from "zod";

export const API_ACTIONS = [
  "services",
  "catalog",
  "add",
  "status",
  "order_details",
  "balance",
  "refill",
  "refill_status",
  "cancel",
  "webhook.add",
  "webhook.remove",
  "webhook.list",
] as const;
export type ApiAction = (typeof API_ACTIONS)[number];

export const baseRequestSchema = z.object({
  key: z.string().trim().min(1, "API key is required").max(256),
  action: z
    .string()
    .trim()
    .transform((v) => v.toLowerCase())
    .pipe(z.enum(API_ACTIONS)),
  request_id: z.string().trim().min(1).max(128).optional(),
});

export const servicesSchema = z.object({
  service: z.string().trim().min(1).max(2000).optional(),
});

export const catalogSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(200).default(100),
  service: z.string().trim().min(1).max(2000).optional(),
  platform: z.string().trim().min(1).max(64).optional(),
  category: z.string().trim().min(1).max(128).optional(),
  search: z.string().trim().min(1).max(128).optional(),
  lang: z.string().trim().max(16).optional(),
  language: z.string().trim().max(16).optional(),
});

export const webhookAddSchema = z.object({
  url: z
    .string()
    .trim()
    .min(1, "url is required")
    .max(2048, "url is too long")
    .refine((v) => {
      try {
        const u = new URL(v);
        return u.protocol === "https:" || u.protocol === "http:";
      } catch {
        return false;
      }
    }, "url must be a valid http or https URL"),
  events: z.string().trim().max(1000).optional(),
});

export const webhookRemoveSchema = z.object({
  id: z.string().trim().min(1, "id is required").max(128),
});

export const orderDetailsSchema = z.object({
  order: z.coerce.number().int().positive("order must be a positive integer").optional(),
  request_id: z.string().trim().min(1).max(128).optional(),
});

export const refillStatusSchema = z.object({
  refill: z.coerce.number().int().positive("refill must be a positive integer"),
});

const BARE_DOMAIN_RE = /^(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}(?:[/:?#].*)?$/;

function normalizeOrderLink(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed)) return trimmed;
  if (BARE_DOMAIN_RE.test(trimmed)) return `https://${trimmed}`;
  return trimmed;
}

export const addOrderSchema = z
  .object({
    service: z.coerce.number().int().positive("service must be a positive integer"),
    link: z.preprocess(
      normalizeOrderLink,
      z
        .string()
        .trim()
        .min(1, "link is required")
        .max(2048, "link is too long")
        .refine((v) => {
          try {
            const url = new URL(v);
            return url.protocol === "http:" || url.protocol === "https:";
          } catch {
            return false;
          }
        }, "link must be a valid http or https URL"),
    ),
    quantity: z.coerce.number().int().positive("quantity must be a positive integer"),
    comments: z.string().max(10_000).optional(),
    runs: z.coerce.number().int().positive().max(1000).optional(),
    interval: z.coerce.number().int().positive().max(10080).optional(),
    drip_feed_total_minutes: z.coerce.number().int().positive().max(100800).optional(),
    request_id: z.string().trim().min(1).max(128).optional(),
  })
  .refine(
    (data) => (data.runs === undefined) === (data.interval === undefined),
    "runs and interval must both be provided for drip-feed orders",
  );

export const statusSchema = z.object({
  order: z.coerce.number().int().positive("order must be a positive integer").optional(),
  orders: z.string().trim().min(1).max(2000).optional(),
});

export const orderIdActionSchema = z.object({
  order: z.coerce.number().int().positive("order must be a positive integer"),
  request_id: z.string().trim().min(1).max(128).optional(),
});

export function parseOrderIdsCsv(raw: string): number[] {
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return [];
  if (parts.length > 100) {
    throw new Error("A maximum of 100 order IDs can be queried at once");
  }
  const ids: number[] = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) {
      throw new Error(`Invalid order ID: ${p}`);
    }
    const id = Number(p);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new Error(`Invalid order ID: ${p}`);
    }
    ids.push(id);
  }
  return Array.from(new Set(ids));
}
