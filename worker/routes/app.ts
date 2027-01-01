import { Hono, type Context } from "hono";
import { type LedgerItem, type Me, type OrderDraft, pickLang, type Lang, LANGS } from "../../shared/types";
import { validateInitData, type TgUser } from "../auth";
import { getService, listCategories, listPlatforms, listServices, searchServices } from "../catalog";
import { type Env, isOwner } from "../env";
import { MAX_STARS_PER_PAYMENT, starsToCover } from "../../shared/stars";
import { starsText } from "../botMessages";
import { botPlain } from "../i18n";
import { cancelOrder, getOrderRow, OrderError, orderView, placeOrder, refillOrder, refreshOrder, type OrderRow } from "../orders";
import { createInvoice, TooManyInvoices } from "../payments";
import { attachReferral, channelGateRequired, onHomeReached, parseRef, referralStats, RetryLater, rewardStars, verifyChannel } from "../growth";
import { bdtToMicroUsd, bkashConfigured, bkashCreateCheckout, BkashError, bkashGrantToken, creditBkashPayment, normalizeBdPhone, validTrxId } from "../bkash";
import { checkDraft, orderCharge } from "../pricing";
import { brandInfo } from "../brand";
import { getSettings, type Settings } from "../settings";

export interface UserRow {
  id: number;
  first_name: string;
  last_name: string;
  username: string | null;
  photo_url: string | null;
  language_code: string | null;
  lang: string | null;
  balance: number;
  notify: number;
  can_message: number;
  terms_accepted_at: number | null;
  banned: number;
  channel_ok: number;
  channel_checked_at: number | null;
  home_at: number | null;
  mining_balance: number;
  mining_started_at: number | null;
  mining_total_earned: number;
}

type Vars = { tgUser: TgUser; user: UserRow; settings: Settings; lang: Lang; startParam: string | null };
export type AppEnv = { Bindings: Env; Variables: Vars };
type C = Context<AppEnv>;

export const err = (c: C, status: number, code: string, details?: Record<string, unknown>) =>
  c.json({ error: code, code, details }, status as 400);

/** Parses a JSON request body; null unless it is a plain object (not an array, null or a primitive). */
export async function readBody<T extends object>(c: Context): Promise<T | null> {
  const b: unknown = await c.req.json().catch(() => null);
  return b !== null && typeof b === "object" && !Array.isArray(b) ? (b as T) : null;
}

/** Non-negative page number from a query value: NaN/Infinity/huge values fall back to 0 or the 0..1000 clamp. */
export function pageParam(v: string | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.min(1000, Math.max(0, Math.trunc(n))) : 0;
}

/** Cursor query value (`before=`): a finite positive number, else "no cursor". */
const cursorParam = (v: string | undefined): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 2 ** 53) : 2 ** 53;
};

/**
 * Creates the user (order updates on by default) or refreshes their Telegram profile. To keep D1 writes low with many
 * users, an existing row is only rewritten when the profile changed or last_seen_at is over a day old.
 */
async function upsertUser(env: Env, u: TgUser): Promise<UserRow> {
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    `INSERT INTO users (id, first_name, last_name, username, photo_url, language_code, notify, created_at, last_seen_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?7)
     ON CONFLICT(id) DO UPDATE SET first_name = excluded.first_name, last_name = excluded.last_name, username = excluded.username,
       photo_url = excluded.photo_url, language_code = excluded.language_code, last_seen_at = excluded.last_seen_at
     WHERE users.first_name IS NOT excluded.first_name OR users.last_name IS NOT excluded.last_name
       OR users.username IS NOT excluded.username OR users.photo_url IS NOT excluded.photo_url
       OR users.language_code IS NOT excluded.language_code OR users.last_seen_at < excluded.last_seen_at - 86400
     RETURNING *`,
  )
    .bind(u.id, u.first_name ?? "", u.last_name ?? "", u.username ?? null, u.photo_url ?? null, u.language_code ?? null, now)
    .first<UserRow>();
  return row ?? (await env.DB.prepare("SELECT * FROM users WHERE id = ?1").bind(u.id).first<UserRow>())!;
}

export const app = new Hono<AppEnv>();

// Auth: every /api request carries Telegram's signed initData.
const LOCAL_HOSTS = ["localhost", "127.0.0.1"];
let warnedDevBypass = false;

app.use("*", async (c, next) => {
  const auth = c.req.header("authorization") ?? "";
  let tgUser: TgUser | null = null;
  let startParam: string | null = null;
  if (auth.startsWith("tma ")) {
    const data = await validateInitData(auth.slice(4), c.env.BOT_TOKEN);
    tgUser = data?.user ?? null;
    startParam = data?.startParam ?? null;
  } else if (c.env.DEV_FAKE_USER_ID && !LOCAL_HOSTS.includes(new URL(c.req.url).hostname)) {
    // Never honour the dev bypass on a real host, even if the variable is set by mistake
    if (!warnedDevBypass) {
      warnedDevBypass = true;
      console.error("DEV_FAKE_USER_ID is set but the request host is not local; ignoring it. Remove it from this environment.");
    }
  } else if (c.env.DEV_FAKE_USER_ID) {
    const cookieUser = /(?:^|;\s*)dev_user=(\d+)/.exec(c.req.header("cookie") ?? "")?.[1];
    const devId = Number(c.req.header("x-dev-user") || cookieUser || c.env.DEV_FAKE_USER_ID);
    tgUser = { id: devId, first_name: devId === Number(c.env.DEV_FAKE_USER_ID) ? "Dev" : `Tester${devId}`, last_name: "User", username: "dev", language_code: "en" };
    startParam = c.req.header("x-dev-start") ?? null;
  }
  if (!tgUser) return err(c, 401, "UNAUTHORIZED");
  const isMe = c.req.path.endsWith("/api/me") && c.req.method === "GET";
  let user = isMe ? null : await c.env.DB.prepare("SELECT * FROM users WHERE id = ?1").bind(tgUser.id).first<UserRow>();
  if (!user) user = await upsertUser(c.env, tgUser);
  if (user.banned) return err(c, 403, "BANNED");
  const settings = await getSettings(c.env);
  c.set("tgUser", tgUser);
  c.set("user", user);
  c.set("settings", settings);
  c.set("lang", pickLang(user.lang ?? user.language_code));
  c.set("startParam", startParam);
  await next();
});

async function meView(c: C, background?: (p: Promise<unknown>) => void): Promise<Me> {
  const u = c.get("user");
  const s = c.get("settings");
  const { results } = await c.env.DB.prepare(
    `SELECT o.id, o.service_id, o.service_name, o.platform, o.link, o.quantity FROM orders o
     WHERE o.id IN (SELECT MAX(id) FROM (SELECT id, service_id, link FROM orders WHERE user_id = ?1 AND status != 'failed' ORDER BY id DESC LIMIT 30) GROUP BY service_id, link)
     ORDER BY o.id DESC LIMIT 3`,
  )
    .bind(u.id)
    .all<{ id: number; service_id: number; service_name: string; platform: string; link: string; quantity: number }>();
  return {
    id: u.id,
    firstName: u.first_name,
    lastName: u.last_name,
    username: u.username,
    photoUrl: u.photo_url,
    lang: c.get("lang"),
    langChosen: u.lang !== null,
    balance: u.balance,
    notify: !!u.notify,
    canMessage: !!u.can_message,
    termsAccepted: !!u.terms_accepted_at,
    isAdmin: isOwner(c.env, s, u.id),
    starsPerUsd: s.stars_per_usd,
    minTopup: s.min_topup_stars,
    maxTopup: Math.min(s.max_topup_stars, MAX_STARS_PER_PAYMENT),
    bkashEnabled: !!s.bkash_enabled,
    bdtPerUsd: s.bdt_per_usd,
    minTopupBdt: s.min_topup_bdt,
    maxTopupBdt: s.max_topup_bdt,
    bkashMode: s.bkash_mode === "checkout" && bkashConfigured(s) ? "checkout" : "trx",
    bkashNumber: s.bkash_number || null,
    miningEnabled: !!s.mining_enabled,
    miningBalance: Number(u.mining_balance ?? 0),
    miningStartedAt: u.mining_started_at ?? null,
    miningRatePerHour: s.mining_rate_per_hour,
    miningCycleHours: s.mining_cycle_hours,
    eforcePerUsd: s.eforce_per_usd,
    minMiningWithdraw: s.min_mining_withdraw,
    miningWithdrawAuto: !!s.mining_withdraw_auto,
    supportUsername: s.support_username || null,
    channelUrl: s.channel_url || null,
    channelRequired: await channelGateRequired(c.env, s, u, { background }),
    referralEnabled: !!s.referral_enabled,
    referralReward: rewardStars(s),
    botUsername: s.bot_username || null,
    brand: brandInfo(s),
    recent: results.map((r) => ({ id: r.id, serviceId: r.service_id, serviceName: r.service_name, platform: r.platform, link: r.link, quantity: r.quantity })),
  };
}

app.get("/me", async (c) => {
  // Mini App opened from a referral link (t.me/<bot>/app?startapp=ref_<id>): link the new user to the referrer
  const ref = parseRef(c.get("startParam"));
  if (ref) await attachReferral(c.env, c.get("settings"), c.get("user").id, ref);
  return c.json(await meView(c, (p) => c.executionCtx.waitUntil(p)));
});

/** The Verify button on the join-channel step */
app.post("/channel/verify", async (c) => {
  let result;
  try {
    result = await verifyChannel(c.env, c.get("settings"), c.get("user").id);
  } catch (e) {
    if (e instanceof RetryLater) return err(c, 429, "TRY_AGAIN");
    throw e;
  }
  const user = await c.env.DB.prepare("SELECT * FROM users WHERE id = ?1").bind(c.get("user").id).first<UserRow>();
  c.set("user", user!);
  // "unavailable" is stored as passed-unconfirmed, so meView no longer requires the step (and no referral is paid)
  return c.json({ result, me: await meView(c) });
});

/** Called once when the home screen first shows: completes a pending referral */
app.post("/me/home", async (c) => {
  const s = c.get("settings");
  const u = c.get("user");
  if (u.lang === null || !u.terms_accepted_at) return c.json({ ok: false });
  if (await channelGateRequired(c.env, s, u)) return err(c, 403, "CHANNEL_REQUIRED");
  await onHomeReached(c.env, s, (p) => c.executionCtx.waitUntil(p), u.id);
  return c.json({ ok: true });
});

app.get("/referrals", async (c) => c.json(await referralStats(c.env, c.get("settings"), c.get("user").id)));

app.get("/terms", (c) => c.json({ terms: c.get("settings").terms_text }));

app.patch("/me", async (c) => {
  const b = await readBody<{ lang?: string | null; notify?: boolean; canMessage?: boolean; acceptTerms?: boolean }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  const u = c.get("user");
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (b.lang !== undefined) {
    if (b.lang !== null && !(LANGS as readonly string[]).includes(b.lang)) return err(c, 400, "INVALID_LANG");
    sets.push("lang = ?");
    vals.push(b.lang);
  }
  if (b.notify !== undefined) sets.push(`notify = ${b.notify ? 1 : 0}`);
  if (b.canMessage) sets.push("can_message = 1");
  if (b.acceptTerms) sets.push(`terms_accepted_at = COALESCE(terms_accepted_at, ${Math.floor(Date.now() / 1000)})`);
  if (sets.length) {
    const row = await c.env.DB.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ? RETURNING *`).bind(...vals, u.id).first<UserRow>();
    c.set("user", row!);
    c.set("lang", pickLang(row!.lang ?? row!.language_code));
  }
  return c.json(await meView(c));
});

// ---- Catalog ----

const cacheable = (c: C) => c.header("cache-control", "private, max-age=60");

app.get("/catalog/platforms", async (c) => {
  cacheable(c);
  return c.json(await listPlatforms(c.env, c.get("settings")));
});

app.get("/catalog/categories", async (c) => {
  cacheable(c);
  return c.json(await listCategories(c.env, c.get("settings"), c.req.query("platform") ?? ""));
});

app.get("/catalog/services", async (c) => {
  cacheable(c);
  const page = pageParam(c.req.query("page"));
  return c.json(await listServices(c.env, c.get("settings"), c.get("lang"), c.req.query("platform") ?? "", c.req.query("category") ?? "", page));
});

app.get("/catalog/search", async (c) => {
  c.header("cache-control", "private, max-age=120");
  return c.json(await searchServices(c.env, c.get("settings"), c.get("lang"), c.req.query("q") ?? ""));
});

app.get("/catalog/service/:id", async (c) => {
  const svc = await getService(c.env, c.get("settings"), c.get("lang"), Number(c.req.param("id")));
  if (!svc) return err(c, 404, "SERVICE_NOT_FOUND");
  const { cost: _cost, ...pub } = svc;
  return c.json(pub);
});

// ---- Orders ----

async function draftFor(c: C, draft: OrderDraft) {
  const svc = await getService(c.env, c.get("settings"), c.get("lang"), Number(draft.serviceId));
  if (!svc) throw new OrderError("SERVICE_NOT_FOUND");
  const check = checkDraft({ ...svc, type_key: svc.typeKey, dripfeed: !!svc.dripFeed, dripMax: svc.dripFeed?.max_total_minutes ?? null }, draft);
  if ("error" in check) throw new OrderError(check.error, check.details);
  return { svc, check, charge: orderCharge(svc.rate, check.quantity, svc.quantityMode) };
}

function orderErr(c: C, e: unknown) {
  if (e instanceof TooManyInvoices) return err(c, 429, "TOO_MANY_REQUESTS");
  if (e instanceof OrderError) return err(c, e.code === "INSUFFICIENT_FUNDS" ? 402 : 400, e.code, e.details);
  console.error("Unhandled order error", e);
  return err(c, 500, "INTERNAL_ERROR", { message: (e as Error)?.message || "Order failed" });
}

app.post("/orders", async (c) => {
  if (await channelGateRequired(c.env, c.get("settings"), c.get("user"))) return err(c, 403, "CHANNEL_REQUIRED");
  const draft = await readBody<OrderDraft & { payWith?: "balance" | "stars" }>(c);
  if (!draft || typeof draft.link !== "string") return err(c, 400, "INVALID_BODY");
  try {
    const { svc, check, charge } = await draftFor(c, draft);
    const link = draft.link.trim();
    if (draft.payWith === "stars") {
      const lang = c.get("lang");
      const label = botPlain(lang, "invoiceOrder", { service: svc.name, quantity: check.quantity.toLocaleString("en-US") });
      // Fewest whole Stars whose dollar value covers the charge; any change stays on the balance
      const rate = c.get("settings").stars_per_usd;
      const stars = starsToCover(charge, rate);
      if (stars > MAX_STARS_PER_PAYMENT) return err(c, 400, "INVALID_AMOUNT", { min: starsText(1), max: starsText(MAX_STARS_PER_PAYMENT) });
      const inv = await createInvoice(c.env, c.get("user").id, lang, stars, rate, {
        serviceId: svc.id,
        link,
        quantity: check.quantity,
        fields: check.fields,
        dripMinutes: draft.dripMinutes,
        label,
      });
      return c.json({ invoice: inv.link, stars: inv.stars, paymentId: inv.paymentId, charge });
    }
    const o = await placeOrder(c.env, c.get("user").id, svc, link, check.quantity, check.fields, draft.dripMinutes);
    return c.json({ order: orderView(o) });
  } catch (e) {
    return orderErr(c, e);
  }
});

app.get("/orders", async (c) => {
  const u = c.get("user");
  const filter = c.req.query("filter") ?? "all";
  const q = (c.req.query("q") ?? "").trim();
  const before = cursorParam(c.req.query("before"));
  const where = ["user_id = ?1", "id < ?2"];
  const vals: unknown[] = [u.id, before];
  if (filter === "active") where.push("status IN ('submitting','pending','processing','in_progress')");
  if (filter === "finished") where.push("status IN ('completed','partial','cancelled','failed')");
  if (q) {
    vals.push(`%${q.replace(/^#/, "")}%`);
    where.push(`(CAST(COALESCE(np_order_id, id) AS TEXT) LIKE ?3 OR link LIKE ?3 OR service_name LIKE ?3)`);
  }
  const { results } = await c.env.DB.prepare(`SELECT * FROM orders WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT 30`)
    .bind(...vals)
    .all<OrderRow>();
  const starIds = await paidWithStars(c.env, results.map((o) => o.id));
  return c.json(results.map((o) => orderView(o, starIds.has(o.id))));
});

async function paidWithStars(env: Env, ids: number[]): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const { results } = await env.DB.prepare("SELECT order_id FROM payments WHERE order_id IN (SELECT value FROM json_each(?1))")
    .bind(JSON.stringify(ids))
    .all<{ order_id: number }>();
  return new Set(results.map((r) => r.order_id));
}

async function ownOrder(c: C): Promise<OrderRow | null> {
  const o = await getOrderRow(c.env, Number(c.req.param("id")));
  return o && o.user_id === c.get("user").id ? o : null;
}

app.get("/orders/:id", async (c) => {
  let o = await ownOrder(c);
  if (!o) return err(c, 404, "ORDER_NOT_FOUND");
  // Re-ask NotPanel at most every 90 s (20 s while the order is still being submitted); webhooks and cron cover the rest
  if (Date.now() / 1000 - o.checked_at > (o.status === "submitting" ? 20 : 90)) o = await refreshOrder(c.env, o);
  const stars = await paidWithStars(c.env, [o.id]);
  return c.json(orderView(o, stars.has(o.id)));
});

app.post("/orders/:id/cancel", async (c) => {
  const o = await ownOrder(c);
  if (!o) return err(c, 404, "ORDER_NOT_FOUND");
  try {
    return c.json(orderView(await cancelOrder(c.env, o)));
  } catch (e) {
    return orderErr(c, e);
  }
});

app.post("/orders/:id/refill", async (c) => {
  const o = await ownOrder(c);
  if (!o) return err(c, 404, "ORDER_NOT_FOUND");
  try {
    return c.json(orderView(await refillOrder(c.env, o)));
  } catch (e) {
    return orderErr(c, e);
  }
});

// ---- Wallet ----

app.get("/wallet", async (c) => {
  const u = c.get("user");
  const before = cursorParam(c.req.query("before"));
  const { results } = await c.env.DB.prepare(
    `SELECT l.id, l.delta, l.kind, l.ref, l.note, l.created_at, COALESCE(o.np_order_id, o.id) AS order_number
     FROM ledger l LEFT JOIN orders o ON o.id = l.ref AND l.kind IN ('order','refund')
     WHERE l.user_id = ?1 AND l.id < ?2 ORDER BY l.id DESC LIMIT 30`,
  )
    .bind(u.id, before)
    .all<{ id: number; delta: number; kind: LedgerItem["kind"]; ref: number | null; note: string | null; created_at: number; order_number: number | null }>();
  return c.json({
    balance: u.balance,
    items: results.map((r) => ({ id: r.id, delta: r.delta, kind: r.kind, ref: r.ref, orderNumber: r.kind === "order" || r.kind === "refund" ? r.order_number ?? r.ref : null, note: r.note, createdAt: r.created_at })),
  });
});

app.post("/wallet/topup", async (c) => {
  if (await channelGateRequired(c.env, c.get("settings"), c.get("user"))) return err(c, 403, "CHANNEL_REQUIRED");
  const b = await readBody<{ stars: number }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  const s = c.get("settings");
  // Whole Stars only
  const stars = Number(b.stars);
  const max = Math.min(s.max_topup_stars, MAX_STARS_PER_PAYMENT);
  if (!Number.isInteger(stars) || stars < s.min_topup_stars || stars > max)
    return err(c, 400, "INVALID_AMOUNT", { min: starsText(s.min_topup_stars), max: starsText(max) });
  try {
    const inv = await createInvoice(c.env, c.get("user").id, c.get("lang"), stars, s.stars_per_usd, null);
    return c.json({ invoice: inv.link, stars: inv.stars, paymentId: inv.paymentId });
  } catch (e) {
    if (e instanceof TooManyInvoices) return err(c, 429, "TOO_MANY_REQUESTS");
    throw e;
  }
});

app.get("/payments/:id", async (c) => {
  const p = await c.env.DB.prepare("SELECT id, status, order_id FROM payments WHERE id = ?1 AND user_id = ?2")
    .bind(Number(c.req.param("id")), c.get("user").id)
    .first<{ id: number; status: string; order_id: number | null }>();
  if (!p) return err(c, 404, "NOT_FOUND");
  return c.json({ id: p.id, status: p.status, orderId: p.order_id, balance: c.get("user").balance });
});

// ---- bKash (BDT ৳) top-ups ----

app.get("/wallet/bkash", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT id, amount_bdt, amount_usd, bdt_per_usd, mode, status, trx_id, sender_number, note, created_at, paid_at
     FROM bkash_payments WHERE user_id = ?1 ORDER BY id DESC LIMIT 20`,
  )
    .bind(c.get("user").id)
    .all();
  return c.json({ items: results });
});

app.get("/wallet/bkash/status/:id", async (c) => {
  const p = await c.env.DB.prepare("SELECT id, status, amount_bdt, amount_usd, trx_id FROM bkash_payments WHERE id = ?1 AND user_id = ?2")
    .bind(Number(c.req.param("id")), c.get("user").id)
    .first<{ id: number; status: string; amount_bdt: number; amount_usd: number; trx_id: string | null }>();
  if (!p) return err(c, 404, "NOT_FOUND");
  return c.json({ ...p, balance: c.get("user").balance });
});

app.post("/wallet/bkash/create", async (c) => {
  if (await channelGateRequired(c.env, c.get("settings"), c.get("user"))) return err(c, 403, "CHANNEL_REQUIRED");
  const s = c.get("settings");
  if (!s.bkash_enabled) return err(c, 400, "BKASH_DISABLED", { message: "bKash payments are currently disabled." });
  const b = await readBody<{ amountBdt?: unknown; trxId?: unknown; senderNumber?: unknown }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  const amountBdt = Number(b.amountBdt);
  if (!Number.isFinite(amountBdt) || amountBdt < s.min_topup_bdt || amountBdt > s.max_topup_bdt) {
    return err(c, 400, "INVALID_AMOUNT", { min: s.min_topup_bdt, max: s.max_topup_bdt });
  }
  const roundedBdt = Math.round(amountBdt * 100) / 100;
  const amountUsd = bdtToMicroUsd(roundedBdt, s.bdt_per_usd);
  if (amountUsd <= 0) return err(c, 400, "INVALID_AMOUNT");
  const u = c.get("user");
  const now = Math.floor(Date.now() / 1000);
  const useCheckout = s.bkash_mode === "checkout" && bkashConfigured(s);

  if (useCheckout) {
    const ins = await c.env.DB.prepare(
      `INSERT INTO bkash_payments (user_id, amount_bdt, amount_usd, bdt_per_usd, mode, status, created_at)
       VALUES (?1, ?2, ?3, ?4, 'checkout', 'pending', ?5)`,
    )
      .bind(u.id, roundedBdt, amountUsd, s.bdt_per_usd, now)
      .run();
    const paymentId = Number(ins.meta.last_row_id);
    try {
      const idToken = await bkashGrantToken(s);
      const origin = new URL(c.req.url).origin;
      const checkout = await bkashCreateCheckout(s, {
        idToken,
        amountBdt: roundedBdt,
        merchantInvoiceNumber: `NB-${paymentId}`,
        callbackURL: `${origin}/hooks/bkash/callback?id=${paymentId}`,
        payerReference: String(u.id),
      });
      await c.env.DB.prepare("UPDATE bkash_payments SET bkash_payment_id = ?2 WHERE id = ?1").bind(paymentId, checkout.paymentID).run();
      return c.json({ ok: true, mode: "checkout", paymentId, bkashURL: checkout.bkashURL, amountBdt: roundedBdt, amountUsd });
    } catch (e) {
      const msg = e instanceof BkashError ? e.message : (e as Error).message;
      await c.env.DB.prepare("UPDATE bkash_payments SET status = 'failed', note = ?2 WHERE id = ?1").bind(paymentId, msg.slice(0, 200)).run();
      return err(c, 502, "BKASH_ERROR", { message: msg });
    }
  }

  // Send Money / TrxID mode
  const trxId = typeof b.trxId === "string" ? b.trxId.trim().toUpperCase() : "";
  const senderRaw = typeof b.senderNumber === "string" ? b.senderNumber.trim() : "";
  const senderNumber = normalizeBdPhone(senderRaw);
  if (!validTrxId(trxId)) return err(c, 400, "INVALID_TRX_ID", { message: "Enter a valid bKash TrxID (6-20 letters/digits)." });
  if (!senderNumber) return err(c, 400, "INVALID_PHONE", { message: "Enter a valid Bangladesh bKash number (01XXXXXXXXX)." });

  const dup = await c.env.DB.prepare("SELECT id FROM bkash_payments WHERE trx_id = ?1").bind(trxId).first<{ id: number }>();
  if (dup) return err(c, 409, "DUPLICATE_TRX_ID", { message: "This TrxID has already been used." });

  const ins = await c.env.DB.prepare(
    `INSERT INTO bkash_payments (user_id, amount_bdt, amount_usd, bdt_per_usd, mode, status, trx_id, sender_number, created_at)
     VALUES (?1, ?2, ?3, ?4, 'trx', 'pending', ?5, ?6, ?7)`,
  )
    .bind(u.id, roundedBdt, amountUsd, s.bdt_per_usd, trxId, senderNumber, now)
    .run();
  const paymentId = Number(ins.meta.last_row_id);

  let autoCredited = false;
  if (s.bkash_auto_approve) {
    autoCredited = await creditBkashPayment(c.env, paymentId, { trxId, senderNumber, note: "auto-approved" });
  }
  return c.json({
    ok: true,
    mode: "trx",
    paymentId,
    status: autoCredited ? "paid" : "pending",
    amountBdt: roundedBdt,
    amountUsd,
    trxId,
  });
});

// ---- EFORCE Mining & Withdraw ----

function miningClaimable(startedAt: number | null, ratePerHour: number, cycleHours: number, nowSec: number): number {
  if (!startedAt || startedAt <= 0 || ratePerHour <= 0 || cycleHours <= 0) return 0;
  const elapsedHours = Math.max(0, Math.min((nowSec - startedAt) / 3600, cycleHours));
  return Math.round(elapsedHours * ratePerHour * 10_000) / 10_000;
}

app.get("/mining", async (c) => {
  const u = c.get("user");
  const s = c.get("settings");
  const now = Math.floor(Date.now() / 1000);
  const { results } = await c.env.DB.prepare(
    `SELECT id, amount_eforce, amount_usd, status, note, created_at, processed_at
     FROM mining_withdrawals WHERE user_id = ?1 ORDER BY id DESC LIMIT 20`,
  )
    .bind(u.id)
    .all();
  return c.json({
    enabled: !!s.mining_enabled,
    balance: Number(u.mining_balance ?? 0),
    totalEarned: Number(u.mining_total_earned ?? 0),
    startedAt: u.mining_started_at ?? null,
    ratePerHour: s.mining_rate_per_hour,
    cycleHours: s.mining_cycle_hours,
    eforcePerUsd: s.eforce_per_usd,
    minWithdraw: s.min_mining_withdraw,
    autoApprove: !!s.mining_withdraw_auto,
    claimable: miningClaimable(u.mining_started_at ?? null, s.mining_rate_per_hour, s.mining_cycle_hours, now),
    now,
    withdrawals: results,
  });
});

app.post("/mining/start", async (c) => {
  const s = c.get("settings");
  if (!s.mining_enabled) return err(c, 400, "MINING_DISABLED", { message: "EFORCE mining is currently paused." });
  const u = c.get("user");
  const now = Math.floor(Date.now() / 1000);
  const res = await c.env.DB.prepare(
    "UPDATE users SET mining_started_at = ?2 WHERE id = ?1 AND mining_started_at IS NULL",
  )
    .bind(u.id, now)
    .run();
  const startedAt = res.meta.changes ? now : u.mining_started_at;
  return c.json({
    ok: true,
    startedAt,
    ratePerHour: s.mining_rate_per_hour,
    cycleHours: s.mining_cycle_hours,
    now,
  });
});

app.post("/mining/claim", async (c) => {
  const s = c.get("settings");
  const u = c.get("user");
  const now = Math.floor(Date.now() / 1000);
  if (!u.mining_started_at) return err(c, 400, "NOT_MINING", { message: "Start mining first." });
  const earned = miningClaimable(u.mining_started_at, s.mining_rate_per_hour, s.mining_cycle_hours, now);
  if (earned <= 0) return err(c, 400, "NOTHING_TO_CLAIM", { message: "Nothing to claim yet." });
  const [upd] = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE users SET mining_balance = ROUND(mining_balance + ?2, 4),
         mining_total_earned = ROUND(mining_total_earned + ?2, 4),
         mining_started_at = NULL
       WHERE id = ?1 AND mining_started_at = ?3`,
    ).bind(u.id, earned, u.mining_started_at),
  ]);
  if (!upd.meta.changes) return err(c, 409, "ALREADY_CLAIMED", { message: "Already claimed. Please refresh." });
  const fresh = await c.env.DB.prepare("SELECT mining_balance, mining_total_earned FROM users WHERE id = ?1")
    .bind(u.id)
    .first<{ mining_balance: number; mining_total_earned: number }>();
  return c.json({
    ok: true,
    earned,
    balance: Number(fresh?.mining_balance ?? 0),
    totalEarned: Number(fresh?.mining_total_earned ?? 0),
    startedAt: null,
  });
});

app.post("/mining/withdraw", async (c) => {
  const s = c.get("settings");
  const u = c.get("user");
  const b = await readBody<{ amount?: unknown }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  const amount = Math.round(Number(b.amount) * 10_000) / 10_000;
  if (!Number.isFinite(amount) || amount < s.min_mining_withdraw) {
    return err(c, 400, "INVALID_AMOUNT", { message: `Minimum withdraw is ${s.min_mining_withdraw} EFORCE.` });
  }
  const rate = Math.max(1, s.eforce_per_usd);
  const amountUsd = Math.floor((amount / rate) * 1_000_000);
  if (amountUsd <= 0) return err(c, 400, "INVALID_AMOUNT", { message: "Amount is too small." });
  const now = Math.floor(Date.now() / 1000);
  const auto = !!s.mining_withdraw_auto;

  const stmts = [
    c.env.DB.prepare(
      "UPDATE users SET mining_balance = ROUND(mining_balance - ?2, 4) WHERE id = ?1 AND mining_balance >= ?2",
    ).bind(u.id, amount),
    c.env.DB.prepare(
      `INSERT INTO mining_withdrawals (user_id, amount_eforce, amount_usd, status, note, created_at, processed_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE changes() = 1`,
    ).bind(u.id, amount, amountUsd, auto ? "approved" : "pending", auto ? "auto-credited" : null, now, auto ? now : null),
  ];
  if (auto) {
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO ledger (user_id, delta, kind, ref, note, created_at)
         SELECT ?1, ?2, 'admin', last_insert_rowid(), 'EFORCE mining withdraw', ?3 WHERE changes() = 1`,
      ).bind(u.id, amountUsd, now),
      c.env.DB.prepare(
        "UPDATE users SET balance = balance + ?2 WHERE id = ?1 AND changes() = 1",
      ).bind(u.id, amountUsd),
    );
  }
  const [debit] = await c.env.DB.batch(stmts);
  if (!debit.meta.changes) return err(c, 400, "INSUFFICIENT_MINING", { message: "Not enough EFORCE balance." });
  const fresh = await c.env.DB.prepare("SELECT balance, mining_balance FROM users WHERE id = ?1")
    .bind(u.id)
    .first<{ balance: number; mining_balance: number }>();
  return c.json({
    ok: true,
    status: auto ? "approved" : "pending",
    amountEforce: amount,
    amountUsd,
    balance: Number(fresh?.balance ?? 0),
    miningBalance: Number(fresh?.mining_balance ?? 0),
  });
});
