import { describe, expect, it } from "vitest";
import {
  calculateOrderChargeMicro,
  calculatePartialRefundMicro,
  formatMicroUsd,
  parseUsdToMicro,
} from "../src/lib/money.js";

describe("money utilities (integer micro-USD)", () => {
  it("calculates order charges rounded up to nearest micro-USD", () => {
    // $2.50 per 1000 * 1000 = $2.50
    expect(calculateOrderChargeMicro(2_500_000n, 1000)).toBe(2_500_000n);
    // $1.00 per 1000 * 1 = $0.001
    expect(calculateOrderChargeMicro(1_000_000n, 1)).toBe(1_000n);
    // $0.000001 per 1000 * 1 = rounds UP to 1 micro-USD
    expect(calculateOrderChargeMicro(1n, 1)).toBe(1n);
    // $1.234567 per 1000 * 333 = ceil(411110.811) = 411111
    expect(calculateOrderChargeMicro(1_234_567n, 333)).toBe(411_111n);
  });

  it("rejects negative rates and non-positive quantities", () => {
    expect(() => calculateOrderChargeMicro(-1n, 100)).toThrow();
    expect(() => calculateOrderChargeMicro(1000n, 0)).toThrow();
    expect(() => calculateOrderChargeMicro(1000n, -5)).toThrow();
    expect(() => calculateOrderChargeMicro(1000n, 1.5)).toThrow();
  });

  it("calculates proportional partial refunds safely clamped", () => {
    expect(calculatePartialRefundMicro(10_000_000n, 0n, 1000, 250)).toBe(2_500_000n);
    expect(calculatePartialRefundMicro(10_000_000n, 9_000_000n, 1000, 500)).toBe(1_000_000n);
    expect(calculatePartialRefundMicro(10_000_000n, 10_000_000n, 1000, 500)).toBe(0n);
    expect(calculatePartialRefundMicro(10_000_000n, 0n, 1000, 0)).toBe(0n);
    expect(calculatePartialRefundMicro(10_000_000n, 0n, 1000, 2000)).toBe(10_000_000n);
  });

  it("formats micro-USD values with at least 2 decimal places", () => {
    expect(formatMicroUsd(100_000_000n)).toBe("100.00");
    expect(formatMicroUsd(0n)).toBe("0.00");
    expect(formatMicroUsd(1_250_000n)).toBe("1.25");
    expect(formatMicroUsd(1_250_500n)).toBe("1.2505");
    expect(formatMicroUsd(-500_000n)).toBe("-0.50");
  });

  it("parses decimal USD strings into micro-USD", () => {
    expect(parseUsdToMicro("100.00")).toBe(100_000_000n);
    expect(parseUsdToMicro("0.40625")).toBe(406_250n);
    expect(parseUsdToMicro(12.5)).toBe(12_500_000n);
    expect(parseUsdToMicro("invalid")).toBeNull();
    expect(parseUsdToMicro("")).toBeNull();
  });
});
