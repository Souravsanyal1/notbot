import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildOrderDedupKey,
  buildPayloadHash,
  decryptSecret,
  encryptSecret,
  generateApiKey,
  hashApiKey,
  safeEqualHex,
} from "../src/lib/crypto.js";

describe("crypto utilities", () => {
  const pepper = "test-pepper-at-least-16-chars-long";
  const encKey = crypto.randomBytes(32).toString("hex");

  it("hashes API keys deterministically with pepper", () => {
    const { rawKey, keyPrefix } = generateApiKey();
    expect(rawKey.startsWith(keyPrefix)).toBe(true);
    const h1 = hashApiKey(rawKey, pepper);
    const h2 = hashApiKey(rawKey, pepper);
    const hOther = hashApiKey(rawKey, "different-pepper-16+");
    expect(h1).toBe(h2);
    expect(h1).not.toBe(hOther);
    expect(safeEqualHex(h1, h2)).toBe(true);
    expect(safeEqualHex(h1, hOther)).toBe(false);
  });

  it("encrypts and decrypts provider secrets with AES-256-GCM", () => {
    const secret = "provider_secret_example_for_testing_only";
    const encrypted = encryptSecret(secret, encKey);
    expect(encrypted).not.toContain(secret);
    expect(encrypted.split(":")).toHaveLength(3);
    expect(decryptSecret(encrypted, encKey)).toBe(secret);
  });

  it("fails decryption on tampered ciphertext", () => {
    const encrypted = encryptSecret("sensitive-value", encKey);
    const parts = encrypted.split(":");
    parts[2] = Buffer.from("tampered").toString("base64");
    expect(() => decryptSecret(parts.join(":"), encKey)).toThrow();
  });

  it("normalizes links for duplicate order detection", () => {
    const a = buildOrderDedupKey("acct1", 10, "https://Example.COM/user", 100);
    const b = buildOrderDedupKey("acct1", 10, "  https://example.com/user  ", 100);
    const c = buildOrderDedupKey("acct1", 10, "https://example.com/user", 200);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("excludes key and request_id from idempotency payload hash", () => {
    const h1 = buildPayloadHash({ key: "k1", request_id: "r1", action: "add", service: 1 });
    const h2 = buildPayloadHash({ service: 1, action: "add", key: "k2", request_id: "r2" });
    expect(h1).toBe(h2);
  });
});
