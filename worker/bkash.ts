// bKash (BDT ৳) payment integration:
// 1. Tokenized Checkout API (automatic grant token -> create -> callback -> execute -> atomic credit)
// 2. Send Money / TrxID mode (user submits sender number + TrxID; instant auto-credit or admin approval)
import type { Env } from "./env";
import type { Settings } from "./settings";

export const BKASH_SANDBOX_BASE = "https://tokenized.sandbox.bka.sh/v1.2.0-beta";
export const BKASH_LIVE_BASE = "https://tokenized.pay.bka.sh/v1.2.0-beta";

export function bkashBaseUrl(s: Pick<Settings, "bkash_sandbox">): string {
  return s.bkash_sandbox ? BKASH_SANDBOX_BASE : BKASH_LIVE_BASE;
}

/** Converts BDT amount (e.g. 120) to integer micro-USD at the locked bdt_per_usd rate. */
export function bdtToMicroUsd(amountBdt: number, bdtPerUsd: number): number {
  if (!Number.isFinite(amountBdt) || amountBdt <= 0 || !Number.isFinite(bdtPerUsd) || bdtPerUsd <= 0) return 0;
  return Math.floor((amountBdt / bdtPerUsd) * 1_000_000);
}

/** Checks basic bKash TrxID format (8-16 uppercase alphanumeric chars). */
export function validTrxId(raw: string): boolean {
  return /^[A-Z0-9]{6,20}$/.test(raw.trim().toUpperCase());
}

/** Checks Bangladesh mobile number format (01XXXXXXXXX or +8801XXXXXXXXX). */
export function normalizeBdPhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  if (/^01[3-9]\d{8}$/.test(digits)) return digits;
  if (/^8801[3-9]\d{8}$/.test(digits)) return digits.slice(2);
  return null;
}

export function bkashConfigured(s: Pick<Settings, "bkash_app_key" | "bkash_app_secret" | "bkash_username" | "bkash_password">): boolean {
  return !!(s.bkash_app_key.trim() && s.bkash_app_secret.trim() && s.bkash_username.trim() && s.bkash_password.trim());
}

export class BkashError extends Error {
  constructor(message: string, public code = "BKASH_ERROR", public status = 502) {
    super(message);
  }
}

export async function bkashGrantToken(s: Settings): Promise<string> {
  if (!bkashConfigured(s)) throw new BkashError("bKash API credentials are not configured.", "BKASH_NOT_CONFIGURED", 400);
  const res = await fetch(`${bkashBaseUrl(s)}/tokenized/checkout/token/grant`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      username: s.bkash_username.trim(),
      password: s.bkash_password.trim(),
    },
    body: JSON.stringify({
      app_key: s.bkash_app_key.trim(),
      app_secret: s.bkash_app_secret.trim(),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => null)) as { id_token?: string; statusMessage?: string; statusCode?: string } | null;
  if (!res.ok || !data?.id_token) {
    throw new BkashError(data?.statusMessage || `bKash token failed (${res.status})`, "BKASH_AUTH_FAILED", 502);
  }
  return data.id_token;
}

export async function bkashCreateCheckout(
  s: Settings,
  opts: { idToken: string; amountBdt: number; merchantInvoiceNumber: string; callbackURL: string; payerReference: string },
): Promise<{ paymentID: string; bkashURL: string }> {
  const res = await fetch(`${bkashBaseUrl(s)}/tokenized/checkout/create`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: opts.idToken,
      "X-App-Key": s.bkash_app_key.trim(),
    },
    body: JSON.stringify({
      mode: "0011",
      payerReference: opts.payerReference,
      callbackURL: opts.callbackURL,
      amount: opts.amountBdt.toFixed(2),
      currency: "BDT",
      intent: "sale",
      merchantInvoiceNumber: opts.merchantInvoiceNumber,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => null)) as { paymentID?: string; bkashURL?: string; statusCode?: string; statusMessage?: string } | null;
  if (!res.ok || !data?.paymentID || !data?.bkashURL) {
    throw new BkashError(data?.statusMessage || `bKash checkout failed (${res.status})`, "BKASH_CREATE_FAILED", 502);
  }
  return { paymentID: data.paymentID, bkashURL: data.bkashURL };
}

export async function bkashExecutePayment(
  s: Settings,
  opts: { idToken: string; paymentID: string },
): Promise<{ trxID: string; transactionStatus: string; amount: string; customerMsisdn?: string }> {
  const res = await fetch(`${bkashBaseUrl(s)}/tokenized/checkout/execute`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: opts.idToken,
      "X-App-Key": s.bkash_app_key.trim(),
    },
    body: JSON.stringify({ paymentID: opts.paymentID }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => null)) as {
    trxID?: string;
    transactionStatus?: string;
    amount?: string;
    customerMsisdn?: string;
    statusCode?: string;
    statusMessage?: string;
  } | null;
  if (!res.ok || !data?.trxID || data.transactionStatus !== "Completed") {
    throw new BkashError(data?.statusMessage || `bKash execute failed (${data?.transactionStatus ?? res.status})`, "BKASH_EXECUTE_FAILED", 400);
  }
  return {
    trxID: data.trxID,
    transactionStatus: data.transactionStatus,
    amount: String(data.amount ?? ""),
    customerMsisdn: data.customerMsisdn,
  };
}

export interface BkashPaymentRow {
  id: number;
  user_id: number;
  amount_bdt: number;
  amount_usd: number;
  bdt_per_usd: number;
  mode: string;
  status: string;
  bkash_payment_id: string | null;
  trx_id: string | null;
  sender_number: string | null;
  note: string | null;
  created_at: number;
  paid_at: number | null;
}

/**
 * Atomically marks a pending bKash payment as paid and credits the user's micro-USD balance ONCE.
 * Returns true if this call credited the balance, false if it was already paid/rejected.
 */
export async function creditBkashPayment(
  env: Env,
  paymentId: number,
  extra: { trxId?: string | null; senderNumber?: string | null; note?: string | null } = {},
): Promise<boolean> {
  const row = await env.DB.prepare("SELECT * FROM bkash_payments WHERE id = ?1").bind(paymentId).first<BkashPaymentRow>();
  if (!row || row.status !== "pending") return false;
  const now = Math.floor(Date.now() / 1000);
  const [upd] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE bkash_payments
       SET status = 'paid',
           paid_at = ?2,
           trx_id = COALESCE(?3, trx_id),
           sender_number = COALESCE(?4, sender_number),
           note = COALESCE(?5, note)
       WHERE id = ?1 AND status = 'pending'`,
    ).bind(paymentId, now, extra.trxId ?? null, extra.senderNumber ?? null, extra.note ?? null),
    env.DB.prepare("UPDATE users SET balance = balance + ?2 WHERE id = ?1 AND changes() = 1").bind(row.user_id, row.amount_usd),
    env.DB.prepare(
      "INSERT INTO ledger (user_id, delta, kind, ref, note, created_at) SELECT ?1, ?2, 'topup', ?3, ?4, ?5 WHERE changes() = 1",
    ).bind(row.user_id, row.amount_usd, paymentId, `bKash ৳${row.amount_bdt}${extra.trxId || row.trx_id ? ` · ${extra.trxId || row.trx_id}` : ""}`, now),
  ]);
  return !!upd.meta.changes;
}
