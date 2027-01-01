import { Hono } from "hono";
import { notpanelSignature, timingSafeEqual } from "../auth";
import { bkashExecutePayment, bkashGrantToken, creditBkashPayment } from "../bkash";
import type { Env } from "../env";
import type { NpStatus } from "../notpanel";
import { applyStatus, type OrderRow } from "../orders";
import { getSettings } from "../settings";

export const hooks = new Hono<{ Bindings: Env }>();

/** Deletes webhook de-duplication rows older than 7 days. Called hourly from the cron job (not per request). */
export async function cleanupWebhookEvents(env: Env): Promise<void> {
  const cutoff = Math.floor(Date.now() / 1000) - 7 * 86400;
  await env.DB.prepare("DELETE FROM webhook_events WHERE received_at < ?1").bind(cutoff).run();
}

/** NotPanel order events. Signed with the secret we got from webhook.add; delivered at least once. */
hooks.post("/notpanel", async (c) => {
  const body = await c.req.text();
  const ts = c.req.header("x-webhook-timestamp") ?? "";
  const sig = (c.req.header("x-webhook-signature") ?? "").replace(/^sha256=/, "");
  const s = await getSettings(c.env);
  if (!s.np_webhook_secret || !ts || !sig) return c.text("forbidden", 403);
  const expected = await notpanelSignature(s.np_webhook_secret, ts, body);
  if (!timingSafeEqual(expected, sig)) return c.text("forbidden", 403);
  if (!(Math.abs(Date.now() / 1000 - Number(ts)) <= 3600)) return c.text("stale", 400);

  let evt: { id: string; type: string; data?: { order?: NpStatus & { order: number }; refill?: { refill: number; order: number; status_key: string } } };
  try {
    evt = JSON.parse(body);
  } catch {
    return c.text("bad request", 400);
  }
  if (!evt || typeof evt !== "object" || typeof evt.id !== "string" || !evt.id) return c.text("bad request", 400);
  const now = Math.floor(Date.now() / 1000);
  const fresh = await c.env.DB.prepare("INSERT INTO webhook_events (id, received_at) VALUES (?1, ?2) ON CONFLICT DO NOTHING")
    .bind(evt.id, now)
    .run();
  if (!fresh.meta.changes) return c.text("duplicate");

  const work = async () => {
    if (evt.data?.order?.order) {
      const o = await c.env.DB.prepare("SELECT * FROM orders WHERE np_order_id = ?1").bind(evt.data.order.order).first<OrderRow>();
      if (o) await applyStatus(c.env, o, evt.data.order);
    }
    if (evt.data?.refill?.refill) {
      const st = evt.data.refill.status_key === "completed" || evt.data.refill.status_key === "rejected" ? evt.data.refill.status_key : "pending";
      await c.env.DB.prepare("UPDATE orders SET refill_status = ?2 WHERE refill_id = ?1").bind(evt.data.refill.refill, st).run();
    }
  };
  c.executionCtx.waitUntil(work().catch((e) => console.error("webhook failed", e)));
  return c.text("ok");
});

/** bKash Tokenized Checkout callback: executes payment and atomically credits user balance once. */
hooks.get("/bkash/callback", async (c) => {
  const paymentIdParam = Number(c.req.query("id") ?? 0);
  const bkashPaymentID = c.req.query("paymentID") ?? "";
  const status = (c.req.query("status") ?? "").toLowerCase();
  const origin = new URL(c.req.url).origin;
  const redirect = (state: string, extra = "") => c.redirect(`${origin}/#/topup?bkash=${encodeURIComponent(state)}${extra}`);

  if (!paymentIdParam) return redirect("failed");
  if (status !== "success" || !bkashPaymentID) {
    await c.env.DB.prepare("UPDATE bkash_payments SET status = 'failed', note = ?2 WHERE id = ?1 AND status = 'pending'")
      .bind(paymentIdParam, `bKash callback: ${status || "cancelled"}`)
      .run();
    return redirect(status === "cancel" ? "cancelled" : "failed");
  }

  const s = await getSettings(c.env, { fresh: true });
  try {
    const idToken = await bkashGrantToken(s);
    const exec = await bkashExecutePayment(s, { idToken, paymentID: bkashPaymentID });
    await creditBkashPayment(c.env, paymentIdParam, {
      trxId: exec.trxID,
      senderNumber: exec.customerMsisdn ?? null,
      note: `bKash checkout auto-verified`,
    });
    return redirect("paid", `&pid=${paymentIdParam}`);
  } catch (e) {
    const msg = (e as Error).message.slice(0, 200);
    await c.env.DB.prepare("UPDATE bkash_payments SET status = 'failed', note = ?2 WHERE id = ?1 AND status = 'pending'")
      .bind(paymentIdParam, msg)
      .run();
    return redirect("failed");
  }
});
