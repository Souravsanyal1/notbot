export const MICRO_USD_PER_USD = 1_000_000n;

/**
 * Calculates order charge in integer micro-USD, rounded UP to the nearest micro-USD
 * so the reseller never undercharges on fractional quantities.
 *
 * formula: ceil((ratePer1000Micro * quantity) / 1000)
 */
export function calculateOrderChargeMicro(ratePer1000Micro: bigint, quantity: number): bigint {
  if (ratePer1000Micro < 0n) {
    throw new Error("Rate cannot be negative");
  }
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new Error("Quantity must be a positive integer");
  }
  const qty = BigInt(quantity);
  return (ratePer1000Micro * qty + 999n) / 1000n;
}

/**
 * Calculates proportional refund in integer micro-USD for a PARTIAL order.
 * Clamped to [0, maxRefundable].
 */
export function calculatePartialRefundMicro(
  chargeMicro: bigint,
  alreadyRefundedMicro: bigint,
  quantity: number,
  remains: number,
): bigint {
  if (quantity <= 0 || remains <= 0) return 0n;
  const maxRefundable = chargeMicro - alreadyRefundedMicro;
  if (maxRefundable <= 0n) return 0n;

  const clampedRemains = Math.min(remains, quantity);
  const rawRefund = (chargeMicro * BigInt(clampedRemains)) / BigInt(quantity);
  if (rawRefund <= 0n) return 0n;
  return rawRefund > maxRefundable ? maxRefundable : rawRefund;
}

/**
 * Formats integer micro-USD to a decimal USD string (e.g. 100_000_000n -> "100.00").
 * Always keeps at least `minDecimals` digits after decimal point and strips extra trailing zeros.
 */
export function formatMicroUsd(micro: bigint, minDecimals: number = 2): string {
  const negative = micro < 0n;
  const abs = negative ? -micro : micro;
  const whole = abs / MICRO_USD_PER_USD;
  const frac = abs % MICRO_USD_PER_USD;
  let fracStr = frac.toString().padStart(6, "0").replace(/0+$/, "");
  if (fracStr.length < minDecimals) {
    fracStr = fracStr.padEnd(minDecimals, "0");
  }
  return `${negative ? "-" : ""}${whole.toString()}.${fracStr}`;
}

/**
 * Parses a decimal USD string or number (e.g. "12.3456") into integer micro-USD.
 * Returns null if invalid or non-finite.
 */
export function parseUsdToMicro(value: string | number | null | undefined): bigint | null {
  if (value === null || value === undefined || value === "") return null;
  const raw = String(value).trim();
  const match = raw.match(/^(-)?(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const sign = match[1] ? -1n : 1n;
  const whole = BigInt(match[2]);
  const fracRaw = (match[3] ?? "").slice(0, 6).padEnd(6, "0");
  const frac = BigInt(fracRaw);
  return sign * (whole * MICRO_USD_PER_USD + frac);
}
