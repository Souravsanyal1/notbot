import crypto from "node:crypto";

/**
 * HMAC-SHA256 hash of a raw API key using a server-side pepper.
 * Stored in PostgreSQL so raw API keys are never persisted in plaintext.
 */
export function hashApiKey(rawKey: string, pepper: string): string {
  return crypto.createHmac("sha256", pepper).update(rawKey.trim(), "utf8").digest("hex");
}

export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Generates a new random customer API key along with its non-sensitive prefix.
 */
export function generateApiKey(prefix: string = "smm_live_"): {
  rawKey: string;
  keyPrefix: string;
} {
  const random = crypto.randomBytes(24).toString("base64url");
  const rawKey = `${prefix}${random}`;
  return { rawKey, keyPrefix: rawKey.slice(0, prefix.length + 6) };
}

/**
 * AES-256-GCM encryption for third-party provider API keys stored in PostgreSQL.
 * Output format: `base64(iv):base64(authTag):base64(ciphertext)`
 */
export function encryptSecret(plaintext: string, hexKey: string): string {
  const key = Buffer.from(hexKey, "hex");
  if (key.length !== 32) {
    throw new Error("Encryption key must be 32 bytes (64 hex chars)");
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

export function decryptSecret(payload: string, hexKey: string): string {
  const key = Buffer.from(hexKey, "hex");
  if (key.length !== 32) {
    throw new Error("Encryption key must be 32 bytes (64 hex chars)");
  }
  const parts = payload.split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted secret format");
  }
  const [ivB64, tagB64, dataB64] = parts;
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const data = Buffer.from(dataB64, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

/**
 * Deterministic SHA-256 hash used for duplicate-order detection and idempotency payload matching.
 */
export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function buildOrderDedupKey(
  accountId: string,
  serviceId: number,
  link: string,
  quantity: number,
  options?: { runs?: number; intervalMinutes?: number; comments?: string },
): string {
  const normalizedLink = link.trim().toLowerCase();
  const runs = options?.runs ?? "";
  const interval = options?.intervalMinutes ?? "";
  const comments = options?.comments?.trim() ?? "";
  return sha256Hex(
    `${accountId}|${serviceId}|${normalizedLink}|${quantity}|${runs}|${interval}|${comments}`,
  );
}

export function buildPayloadHash(payload: Record<string, unknown>): string {
  const sortedKeys = Object.keys(payload).sort();
  const canonical: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    if (k === "key" || k === "request_id") continue;
    canonical[k] = payload[k];
  }
  return sha256Hex(JSON.stringify(canonical));
}
