import { Hono } from "hono";
import { platformName } from "../../shared/platforms";
import { balanceStars, MAX_STARS_PER_PAYMENT, shownStars, starsCredit } from "../../shared/stars";
import { LANGS, type Lang } from "../../shared/types";
import { LIMITS } from "../../shared/brand";
import { checkImageUpload, deleteAssetStmts, detectImageMime, isAssetKind, putAssetStmts } from "../assets";
import { creditBkashPayment, type BkashPaymentRow } from "../bkash";
import { sendPreviews } from "../botMessages";
import { BRAND_KEYS, normalizeBrandSettings } from "../brandSettings";
import { MARKUP_SQL, rebuildSummaryStmts, RULE_JOINS } from "../catalog";
import { connectAll, registerNotPanelWebhook, syncBotTexts } from "../connect";
import { addedOwners, envOwners, isOwner } from "../env";
import { np, npBaseUrl, npCall, npKey, usdToMicro, verifyNotPanelKey } from "../notpanel";
import { orderView, type OrderRow } from "../orders";
import { refundPayment } from "../payments";
import { sellRate } from "../pricing";
import { bumpCatalogStmt, DEFAULTS, getSettings, setSettings, setSettingsStmts, type Settings } from "../settings";
import { startSync, syncProgress, syncTick } from "../sync";
import { type AppEnv, err, readBody } from "./app";

export const admin = new Hono<AppEnv>();

admin.use("*", async (c, next) => {
  if (!isOwner(c.env, c.get("settings"), c.get("user").id)) return err(c, 403, "FORBIDDEN");
  await next();
});

const dayStart = () => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
};

admin.get("/overview", async (c) => {
  const s = c.get("settings");
  const since = dayStart();
  const [today, users, pending, attention, joined] = await c.env.DB.batch([
    c.env.DB.prepare(
      // All micro-USD: what users paid (charge - refund) and NotPanel's cost
      `SELECT COUNT(*) AS orders, COALESCE(SUM(charge - refund), 0) AS sales, COALESCE(SUM(charge - refund - COALESCE(cost, 0)), 0) AS profit
       FROM orders WHERE created_at >= ?1 AND status != 'failed'`,
    ).bind(since),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM users"),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE status IN ('submitting','pending','processing','in_progress')"),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM services WHERE present = 1 AND enabled = 1 AND fixed_rate IS NOT NULL AND fixed_rate < rate"),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM referrals WHERE status != 'pending'"),
  ]);
  let npBalance: number | null = null;
  let npError: string | null = null;
  try {
    npBalance = usdToMicro((await npCall<{ balance: string }>(c.env, "balance")).balance);
  } catch (e) {
    npError = (e as Error).message;
  }
  const r = today.results[0] as { orders: number; sales: number; profit: number };
  const t = { ...r, salesStars: shownStars(r.sales, s.stars_per_usd) };
  return c.json({
    npBalance,
    npError,
    apiBalancePool: s.admin_api_balance_micro,
    apiBalanceEnforce: !!s.api_balance_enforce,
    lowBalance: s.low_balance,
    today: t,
    users: (users.results[0] as { n: number }).n,
    referralsJoined: (joined.results[0] as { n: number }).n,
    openOrders: (pending.results[0] as { n: number }).n,
    needsAttention: (attention.results[0] as { n: number }).n,
    defaultMarkup: s.default_markup_pct,
    lastSync: s.last_sync_summary ? JSON.parse(s.last_sync_summary) : null,
  });
});

// ---- Settings ----

const EDITABLE: (keyof Settings)[] = [
  "default_markup_pct",
  "stars_per_usd",
  "min_topup_stars",
  "max_topup_stars",
  "bkash_enabled",
  "bdt_per_usd",
  "min_topup_bdt",
  "max_topup_bdt",
  "bkash_mode",
  "bkash_number",
  "bkash_auto_approve",
  "bkash_sandbox",
  "bkash_app_key",
  "bkash_app_secret",
  "bkash_username",
  "bkash_password",
  "admin_api_balance_micro",
  "api_balance_enforce",
  "mining_enabled",
  "mining_rate_per_hour",
  "mining_cycle_hours",
  "eforce_per_usd",
  "min_mining_withdraw",
  "mining_withdraw_auto",
  "sync_enabled",
  "sync_every_hours",
  "auto_enable_new",
  "only_timed",
  "low_balance",
  "support_username",
  "channel_url",
  "channel_id",
  "channel_gate",
  "referral_enabled",
  "referral_reward_stars",
  "referral_daily_cap",
  "terms_text",
  ...BRAND_KEYS,
];

/** Last 4 characters only, never the key */
const keyHint = (env: AppEnv["Bindings"], s: Settings) => {
  const k = npKey(env, s);
  return k ? "…" + k.slice(-4) : null;
};

admin.get("/settings", (c) => {
  const s = c.get("settings");
  return c.json({
    ...Object.fromEntries(EDITABLE.map((k) => [k, s[k]])),
    last_sync_at: s.last_sync_at,
    last_sync_summary: s.last_sync_summary ? JSON.parse(s.last_sync_summary) : null,
    sync: syncProgress(s),
    webhook_connected: !!s.np_webhook_id,
    app_url: s.app_url,
    bot_username: s.bot_username,
    key_hint: keyHint(c.env, s),
    notpanel_key_source: s.np_api_key ? "saved" : "env",
    api_url: s.np_api_url || c.env.NOTPANEL_API_URL || "http://localhost:3000/api/v3",
    api_url_saved: s.np_api_url,
    api_url_source: s.np_api_url ? "saved" : c.env.NOTPANEL_API_URL ? "env" : "default",
    owners: { env: envOwners(c.env), added: addedOwners(s) },
  });
});

admin.post("/api-balance", async (c) => {
  const b = await readBody<{ mode?: "add" | "set"; amountUsd?: number; enforce?: boolean }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  const s = await getSettings(c.env, { fresh: true });
  const patch: Partial<Settings> = {};
  if (typeof b.enforce === "boolean") patch.api_balance_enforce = b.enforce ? 1 : 0;
  if (b.amountUsd !== undefined) {
    const usd = Number(b.amountUsd);
    if (!Number.isFinite(usd)) return err(c, 400, "INVALID_AMOUNT");
    const micro = Math.round(usd * 1_000_000);
    patch.admin_api_balance_micro = b.mode === "set" ? Math.max(0, micro) : Math.max(0, s.admin_api_balance_micro + micro);
  }
  await setSettings(c.env, patch);
  const fresh = await getSettings(c.env, { fresh: true });
  return c.json({
    ok: true,
    apiBalancePool: fresh.admin_api_balance_micro,
    apiBalanceEnforce: !!fresh.api_balance_enforce,
  });
});

admin.get("/mining", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT w.id, w.user_id, w.amount_eforce, w.amount_usd, w.status, w.note, w.created_at, w.processed_at,
       u.first_name, u.username
     FROM mining_withdrawals w LEFT JOIN users u ON u.id = w.user_id
     ORDER BY w.id DESC LIMIT 50`,
  ).all();
  return c.json({ items: results });
});

admin.post("/mining/:id/approve", async (c) => {
  const id = Number(c.req.param("id"));
  const w = await c.env.DB.prepare("SELECT * FROM mining_withdrawals WHERE id = ?1")
    .bind(id)
    .first<{ id: number; user_id: number; amount_usd: number; status: string }>();
  if (!w) return err(c, 404, "NOT_FOUND");
  if (w.status !== "pending") return err(c, 400, "ALREADY_PROCESSED");
  const now = Math.floor(Date.now() / 1000);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE mining_withdrawals SET status = 'approved', processed_at = ?2 WHERE id = ?1 AND status = 'pending'").bind(id, now),
    c.env.DB.prepare(
      "INSERT INTO ledger (user_id, delta, kind, ref, note, created_at) SELECT ?1, ?2, 'admin', ?3, 'EFORCE mining withdraw', ?4 WHERE changes() = 1",
    ).bind(w.user_id, w.amount_usd, id, now),
    c.env.DB.prepare("UPDATE users SET balance = balance + ?2 WHERE id = ?1 AND changes() = 1").bind(w.user_id, w.amount_usd),
  ]);
  return c.json({ ok: true });
});

admin.post("/mining/:id/reject", async (c) => {
  const id = Number(c.req.param("id"));
  const w = await c.env.DB.prepare("SELECT * FROM mining_withdrawals WHERE id = ?1")
    .bind(id)
    .first<{ id: number; user_id: number; amount_eforce: number; status: string }>();
  if (!w) return err(c, 404, "NOT_FOUND");
  if (w.status !== "pending") return err(c, 400, "ALREADY_PROCESSED");
  const now = Math.floor(Date.now() / 1000);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE mining_withdrawals SET status = 'rejected', processed_at = ?2 WHERE id = ?1 AND status = 'pending'").bind(id, now),
    c.env.DB.prepare("UPDATE users SET mining_balance = ROUND(mining_balance + ?2, 4) WHERE id = ?1 AND changes() = 1").bind(w.user_id, w.amount_eforce),
  ]);
  return c.json({ ok: true });
});

admin.put("/settings", async (c) => {
  const body = await readBody<Partial<Settings>>(c);
  if (!body) return err(c, 400, "INVALID_BODY");
  const values: Partial<Settings> = {};
  for (const k of EDITABLE) {
    if (body[k] === undefined) continue;
    const v = body[k] as never;
    if (typeof DEFAULTS[k] === "number") {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return err(c, 400, "INVALID_VALUE", { key: k });
      (values as Record<string, unknown>)[k] = n;
    } else (values as Record<string, unknown>)[k] = (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v)).slice(0, 4000);
  }
  if (values.default_markup_pct !== undefined && values.default_markup_pct > 1000) return err(c, 400, "INVALID_VALUE", { key: "default_markup_pct" });
  const bad = (key: string) => err(c, 400, "INVALID_VALUE", { key });
  const inRange = (key: keyof Settings, lo: number, hi: number) => {
    const v = values[key] as number | undefined;
    return v === undefined || (v >= lo && v <= hi);
  };
  if (!inRange("stars_per_usd", 1, 1000)) return bad("stars_per_usd");
  if (!inRange("bdt_per_usd", 1, 10000)) return bad("bdt_per_usd");
  if (values.bkash_mode !== undefined && values.bkash_mode !== "trx" && values.bkash_mode !== "checkout") return bad("bkash_mode");
  if (!inRange("referral_reward_stars", 0, 100) || (values.referral_reward_stars !== undefined && !Number.isInteger(values.referral_reward_stars)))
    return bad("referral_reward_stars");
  if (!inRange("referral_daily_cap", 0, 10000)) return bad("referral_daily_cap");
  if (!inRange("sync_every_hours", 1, 168)) return bad("sync_every_hours");
  if (!inRange("low_balance", 0, Number.MAX_SAFE_INTEGER)) return bad("low_balance");
  // Top-up limits are compared against the merged current + new values
  const cur = c.get("settings");
  const minTopup = values.min_topup_stars ?? cur.min_topup_stars;
  const maxTopup = values.max_topup_stars ?? cur.max_topup_stars;
  if (!Number.isInteger(minTopup) || minTopup < 1) return bad("min_topup_stars");
  if (!Number.isInteger(maxTopup) || maxTopup < minTopup || maxTopup > MAX_STARS_PER_PAYMENT) return bad("max_topup_stars");
  const minBdt = values.min_topup_bdt ?? cur.min_topup_bdt;
  const maxBdt = values.max_topup_bdt ?? cur.max_topup_bdt;
  if (!Number.isFinite(minBdt) || minBdt < 1) return bad("min_topup_bdt");
  if (!Number.isFinite(maxBdt) || maxBdt < minBdt || maxBdt > 1_000_000) return bad("max_topup_bdt");
  if (values.support_username) values.support_username = values.support_username.replace(/^@/, "");
  if (values.channel_url && !/^https:\/\/t\.me\//.test(values.channel_url)) return err(c, 400, "INVALID_VALUE", { key: "channel_url" });
  if (values.channel_id && !/^-100\d{5,}$/.test(values.channel_id)) return err(c, 400, "INVALID_VALUE", { key: "channel_id" });
  const badBrand = normalizeBrandSettings(values);
  if (badBrand) return bad(badBrand);
  await c.env.DB.batch([...setSettingsStmts(c.env, values), bumpCatalogStmt(c.env)]);
  const s = await getSettings(c.env);
  if (values.default_markup_pct !== undefined) await c.env.DB.batch(rebuildSummaryStmts(c.env, s));
  // The listing filter changed: re-scan the catalog now and drop services that no longer qualify
  if (values.only_timed !== undefined && values.only_timed !== c.get("settings").only_timed) await startSync(c.env, { force: true, strict: true });
  return c.json({ ok: true });
});

/** Admins added in the app. Admins from the OWNER_IDS variable are fixed; the app always keeps at least one admin. */
admin.put("/owners", async (c) => {
  const b = await readBody<{ added?: unknown }>(c);
  if (!b || !Array.isArray(b.added) || b.added.length > 20) return err(c, 400, "INVALID_BODY");
  const ids: number[] = [];
  for (const v of b.added) {
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n <= 0) return err(c, 400, "INVALID_VALUE", { key: "added" });
    if (!ids.includes(n)) ids.push(n);
  }
  const fixed = envOwners(c.env);
  const added = ids.filter((n) => !fixed.includes(n));
  if (!fixed.length && !added.length) return err(c, 400, "LAST_OWNER");
  await setSettings(c.env, { owner_ids: added.join(",") });
  return c.json({ ok: true, owners: { env: fixed, added } });
});

/** Tests an API URL and key without saving them (returns balance and catalog service count). */
admin.post("/api-test", async (c) => {
  const b = await readBody<{ key?: unknown; apiUrl?: unknown }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  const old = c.get("settings");
  const rawUrl = typeof b.apiUrl === "string" ? b.apiUrl.trim() : old.np_api_url;
  const rawKey = typeof b.key === "string" && b.key.trim() ? b.key.trim() : npKey(c.env, old);
  if (!rawKey) return err(c, 400, "NOT_NOTPANEL_KEY", { message: "Enter an API key first." });
  let resolvedUrl: string;
  try {
    resolvedUrl = npBaseUrl(c.env, { np_api_url: rawUrl });
  } catch (e) {
    return err(c, 400, "INVALID_URL", { message: (e as Error).message });
  }
  const check = await verifyNotPanelKey(rawKey, resolvedUrl);
  if (!check.ok) return err(c, 400, check.code, { message: check.message });
  try {
    const [bal, cat] = await Promise.all([
      np<{ balance: string | number; currency: string }>(rawKey, "balance", {}, resolvedUrl),
      np<{ total?: number; total_pages: number; catalog_updated_at: string; items: unknown[] }>(rawKey, "catalog", { page: 1, limit: 1 }, resolvedUrl),
    ]);
    return c.json({
      ok: true,
      api_url: resolvedUrl,
      balance: String(bal.balance),
      currency: bal.currency,
      total: typeof cat.total === "number" ? cat.total : cat.items.length,
      total_pages: cat.total_pages,
      catalog_updated_at: cat.catalog_updated_at,
    });
  } catch (e) {
    return err(c, 400, "NOTPANEL_REJECTED", { message: (e as Error).message });
  }
});

/** Replaces the API key and/or API URL (NotPanel or smm-api-v3) after verifying it. The key is never returned, only its last 4 characters. */
admin.put("/notpanel-key", async (c) => {
  const b = await readBody<{ key?: unknown; apiUrl?: unknown }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  const old = c.get("settings");

  let nextApiUrl = old.np_api_url;
  let urlProvided = false;
  if (b.apiUrl !== undefined) {
    if (typeof b.apiUrl !== "string" || b.apiUrl.length > 300) return err(c, 400, "INVALID_URL");
    const trimmed = b.apiUrl.trim();
    urlProvided = true;
    if (!trimmed) {
      nextApiUrl = "";
    } else {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        return err(c, 400, "INVALID_URL", { message: "Enter a valid http:// or https:// API URL." });
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return err(c, 400, "INVALID_URL", { message: "API URL must start with http:// or https://." });
      }
      nextApiUrl = parsed.toString().replace(/\/+$/, "");
    }
  }

  let key = "";
  let keyProvided = false;
  if (b.key !== undefined && String(b.key).trim() !== "") {
    if (typeof b.key !== "string" || b.key.length > 200) return err(c, 400, "INVALID_BODY");
    key = b.key.trim();
    keyProvided = true;
  } else {
    key = npKey(c.env, old);
  }

  if (!key) return err(c, 400, "NOT_NOTPANEL_KEY", { message: "Enter an API key first." });

  const resolvedUrl = npBaseUrl(c.env, { np_api_url: nextApiUrl });
  const check = await verifyNotPanelKey(key, resolvedUrl);
  if (!check.ok) return err(c, 400, check.code, { message: check.message });

  const patch: Partial<Settings> = {};
  if (keyProvided) patch.np_api_key = key;
  if (urlProvided) {
    patch.np_api_url = nextApiUrl;
    // Custom API endpoints (like smm-api-v3) don't supply average_time_minutes, so auto-disable only_timed
    if (nextApiUrl && nextApiUrl !== "https://notpanel.com/api/v3") patch.only_timed = 0;
  }
  if (Object.keys(patch).length) await setSettings(c.env, patch);

  const nextSettings = { ...old, ...patch, np_webhook_id: "" };
  // Webhook only works on NotPanel (smm-api-v3 gracefully fails and cron polls instead)
  const wh = await registerNotPanelWebhook(c.env, nextSettings, new URL(c.req.url).origin);
  if (wh.values) await setSettings(c.env, wh.values);
  return c.json({
    ok: true,
    key_hint: "…" + key.slice(-4),
    key_source: patch.np_api_key !== undefined ? "saved" : old.np_api_key ? "saved" : "env",
    api_url: resolvedUrl,
    api_url_saved: nextApiUrl,
    api_url_source: nextApiUrl ? "saved" : c.env.NOTPANEL_API_URL ? "env" : "default",
    webhook: !wh.error,
  });
});

/** Logo / welcome banner: raw image body (PNG, JPEG or WebP, checked by content, not by name) */
admin.put("/assets/:kind", async (c) => {
  const kind = c.req.param("kind");
  if (!isAssetKind(kind)) return err(c, 404, "NOT_FOUND");
  const len = Number(c.req.header("content-length") ?? 0);
  if (len > LIMITS.imageBytes) return err(c, 413, "TOO_LARGE", { max: LIMITS.imageBytes });
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  const bad = checkImageUpload(c.req.header("content-type"), bytes);
  if (bad) return err(c, bad === "TOO_LARGE" ? 413 : 400, bad, bad === "TOO_LARGE" ? { max: LIMITS.imageBytes } : undefined);
  const s = await getSettings(c.env, { fresh: true });
  await c.env.DB.batch(putAssetStmts(c.env, s, kind, detectImageMime(bytes)!, bytes));
  const next = await getSettings(c.env, { fresh: true });
  return c.json({ ok: true, version: kind === "logo" ? next.logo_ver : next.banner_ver });
});

admin.delete("/assets/:kind", async (c) => {
  const kind = c.req.param("kind");
  if (!isAssetKind(kind)) return err(c, 404, "NOT_FOUND");
  await c.env.DB.batch(deleteAssetStmts(c.env, await getSettings(c.env, { fresh: true }), kind));
  return c.json({ ok: true });
});

admin.post("/sync", async (c) => {
  await startSync(c.env, { force: true });
  // Run one tick immediately so local dev and small catalogs (like smm-api-v3) finish right away instead of waiting for cron
  const result = await syncTick(c.env).catch((e) => ({ error: (e as Error).message }));
  const progress = syncProgress(await getSettings(c.env, { fresh: true }));
  if (result.error) return err(c, 502, "SYNC_FAILED", { message: result.error, ...progress });
  return c.json({ ok: true, ...progress });
});

// ---- Prices: platforms → categories → services ----

admin.get("/platforms", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT s.platform AS slug, COUNT(*) AS count, SUM(s.enabled) AS enabled, pr.enabled AS rule_enabled, pr.markup_pct
     FROM services s LEFT JOIN category_rules pr ON pr.platform = s.platform AND pr.category = ''
     WHERE s.present = 1 GROUP BY s.platform ORDER BY count DESC`,
  ).all<{ slug: string; count: number; enabled: number; rule_enabled: number | null; markup_pct: number | null }>();
  return c.json(
    results.map((r) => ({
      slug: r.slug,
      name: platformName(r.slug),
      count: r.count,
      enabledServices: r.enabled,
      enabled: r.rule_enabled !== 0,
      markupPct: r.markup_pct,
    })),
  );
});

admin.get("/categories", async (c) => {
  const platform = c.req.query("platform") ?? "";
  const { results } = await c.env.DB.prepare(
    `SELECT s.category AS name, COUNT(*) AS count, SUM(s.enabled) AS enabled, MIN(s.sort) AS sort, cr.enabled AS rule_enabled, cr.markup_pct
     FROM services s LEFT JOIN category_rules cr ON cr.platform = s.platform AND cr.category = s.category
     WHERE s.present = 1 AND s.platform = ?1 GROUP BY s.category ORDER BY sort`,
  )
    .bind(platform)
    .all<{ name: string; count: number; enabled: number; rule_enabled: number | null; markup_pct: number | null }>();
  return c.json(
    results.map((r) => ({ name: r.name, count: r.count, enabledServices: r.enabled, enabled: r.rule_enabled !== 0, markupPct: r.markup_pct })),
  );
});

/** Platform rule when category is "" — enable/disable or set a markup for a whole platform or category */
admin.put("/rule", async (c) => {
  const b = await readBody<{ platform: string; category?: string; enabled?: boolean; markupPct?: number | null }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  if (!b.platform || typeof b.platform !== "string") return err(c, 400, "MISSING_PLATFORM");
  const markup = b.markupPct === undefined ? undefined : b.markupPct === null ? null : Number(b.markupPct);
  if (markup !== undefined && markup !== null && (!Number.isFinite(markup) || markup < 0 || markup > 1000)) return err(c, 400, "INVALID_VALUE");
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO category_rules (platform, category, enabled, markup_pct) VALUES (?1, ?2, COALESCE(?3, 1), ?4)
       ON CONFLICT(platform, category) DO UPDATE SET enabled = COALESCE(?3, enabled), markup_pct = CASE WHEN ?5 THEN ?4 ELSE markup_pct END`,
    ).bind(b.platform, b.category ?? "", b.enabled === undefined ? null : b.enabled ? 1 : 0, markup ?? null, markup !== undefined ? 1 : 0),
    ...rebuildSummaryStmts(c.env, c.get("settings")),
    bumpCatalogStmt(c.env),
  ]);
  return c.json({ ok: true });
});

const PAGE = 50;
/** Escapes LIKE wildcards in user input */
const likeOf = (q: string) => `%${q.replace(/[\\%_]/g, "")}%`;
/** Positive integer query param, or null */
const intParam = (v: string | undefined) => {
  const n = Number(v);
  return v && Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
};
/** Trims the extra look-ahead row and builds the `{ items, next }` page */
function page<T>(rows: T[], cursor: (last: T) => string | number) {
  const more = rows.length > PAGE;
  const items = more ? rows.slice(0, PAGE) : rows;
  return { items, next: more ? cursor(items[PAGE - 1]) : null };
}

admin.post("/services", async (c) => {
  const b = await readBody<{
    id?: unknown;
    platform?: unknown;
    category?: unknown;
    name?: unknown;
    rate_usd?: unknown;
    min?: unknown;
    max?: unknown;
    refill?: unknown;
    cancel?: unknown;
    dripfeed?: unknown;
    enabled?: unknown;
    markup_pct?: unknown;
    description?: unknown;
  }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  const platform = typeof b.platform === "string" ? b.platform.trim().toLowerCase() : "";
  const category = typeof b.category === "string" ? b.category.trim().slice(0, 80) : "";
  const name = typeof b.name === "string" ? b.name.trim().slice(0, 200) : "";
  const rateUsd = Number(b.rate_usd);
  const min = Math.floor(Number(b.min));
  const max = Math.floor(Number(b.max));
  if (!platform || !/^[a-z0-9-]+$/.test(platform)) return err(c, 400, "INVALID_VALUE", { key: "platform", message: "Choose a valid platform." });
  if (!category) return err(c, 400, "INVALID_VALUE", { key: "category", message: "Enter a category name." });
  if (!name) return err(c, 400, "INVALID_VALUE", { key: "name", message: "Enter a service name." });
  if (!Number.isFinite(rateUsd) || rateUsd <= 0) return err(c, 400, "INVALID_VALUE", { key: "rate_usd", message: "Rate per 1,000 (USD) must be above 0." });
  if (!Number.isInteger(min) || min < 1 || !Number.isInteger(max) || max < min)
    return err(c, 400, "INVALID_VALUE", { key: "min", message: "Enter valid Min and Max quantities (Max >= Min)." });

  let id: number;
  if (b.id !== undefined && String(b.id).trim() !== "") {
    id = Math.floor(Number(b.id));
    if (!Number.isSafeInteger(id) || id <= 0) return err(c, 400, "INVALID_VALUE", { key: "id", message: "Service ID must be a positive integer." });
    const exists = await c.env.DB.prepare("SELECT id FROM services WHERE id = ?1").bind(id).first<{ id: number }>();
    if (exists) return err(c, 409, "SERVICE_EXISTS", { message: `Service #${id} already exists.` });
  } else {
    const row = await c.env.DB.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM services").first<{ next_id: number }>();
    id = Math.max(1000, row?.next_id ?? 1000);
  }

  const rateMicro = Math.round(rateUsd * 1_000_000);
  const categorySlug = category
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const markupPct =
    b.markup_pct !== undefined && b.markup_pct !== null && String(b.markup_pct).trim() !== "" ? Number(b.markup_pct) : null;
  if (markupPct !== null && (!Number.isFinite(markupPct) || markupPct < 0 || markupPct > 1000)) {
    return err(c, 400, "INVALID_VALUE", { key: "markup_pct", message: "Markup % must be between 0 and 1,000." });
  }
  const now = Math.floor(Date.now() / 1000);
  const s = c.get("settings");
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO services (id, platform, category, category_slug, name, type_key, rate, min, max, step, refill, cancel,
         dripfeed, drip_feed, fields, avg_minutes, description, sort, hash, present, missed, enabled, markup_pct, first_seen_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'default', ?6, ?7, ?8, 1, ?9, ?10, ?11, NULL, '[]', NULL, ?12, 0, 'manual', 1, 0, ?13, ?14, ?15, ?15)`,
    ).bind(
      id,
      platform,
      category,
      categorySlug,
      name,
      rateMicro,
      min,
      max,
      b.refill ? 1 : 0,
      b.cancel ? 1 : 0,
      b.dripfeed ? 1 : 0,
      typeof b.description === "string" && b.description.trim() ? b.description.trim().slice(0, 1000) : null,
      b.enabled === false ? 0 : 1,
      markupPct,
      now,
    ),
    ...rebuildSummaryStmts(c.env, s),
    bumpCatalogStmt(c.env),
  ]);
  return c.json({ ok: true, id });
});

admin.get("/services", async (c) => {
  const s = c.get("settings");
  const platform = c.req.query("platform");
  const category = c.req.query("category");
  const q = (c.req.query("q") ?? "").trim();
  const attention = c.req.query("attention") === "1";
  const where = ["s.present = 1"];
  const vals: unknown[] = [s.default_markup_pct];
  if (platform) {
    vals.push(platform);
    where.push(`s.platform = ?${vals.length}`);
  }
  if (category) {
    vals.push(category);
    where.push(`s.category = ?${vals.length}`);
  }
  if (q) {
    vals.push(/^\d+$/.test(q) ? Number(q) : -1, likeOf(q));
    where.push(`(s.id = ?${vals.length - 1} OR s.name LIKE ?${vals.length} OR s.custom_name LIKE ?${vals.length})`);
  }
  if (attention) where.push("s.fixed_rate IS NOT NULL AND s.fixed_rate < s.rate");
  const offset = Math.min(intParam(c.req.query("offset")) ?? 0, 100_000);
  const { results } = await c.env.DB.prepare(
    `SELECT s.id, s.name, s.custom_name, s.platform, s.category, s.rate, s.min, s.max, s.enabled, s.markup_pct, s.fixed_rate,
       ${MARKUP_SQL} AS markup, (SELECT old_rate FROM price_changes p WHERE p.service_id = s.id ORDER BY p.id DESC LIMIT 1) AS prev_rate
     FROM services s ${RULE_JOINS} WHERE ${where.join(" AND ")} ORDER BY s.sort, s.id LIMIT ${PAGE + 1} OFFSET ${offset}`,
  )
    .bind(...vals)
    .all<{
      id: number;
      name: string;
      custom_name: string | null;
      platform: string;
      category: string;
      rate: number;
      min: number;
      max: number;
      enabled: number;
      markup_pct: number | null;
      fixed_rate: number | null;
      markup: number;
      prev_rate: number | null;
    }>();
  const pg = page(results, () => offset + PAGE);
  return c.json({
    next: pg.next,
    items: pg.items.map((r) => ({
      id: r.id,
      name: r.name,
      customName: r.custom_name,
      platform: r.platform,
      category: r.category,
      cost: r.rate,
      prevCost: r.prev_rate,
      sell: sellRate(r.rate, r.markup, r.fixed_rate),
      sellStars: shownStars(sellRate(r.rate, r.markup, r.fixed_rate), s.stars_per_usd),
      starsPerUsd: s.stars_per_usd,
      markup: r.markup,
      markupPct: r.markup_pct,
      fixedRate: r.fixed_rate,
      min: r.min,
      max: r.max,
      enabled: !!r.enabled,
    })),
  });
});

admin.put("/services/:id", async (c) => {
  const b = await readBody<{ enabled?: boolean; markupPct?: number | null; fixedRate?: number | null; customName?: string | null }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  const sets: string[] = [];
  const vals: unknown[] = [];
  const set = (col: string, v: unknown) => {
    vals.push(v);
    sets.push(`${col} = ?${vals.length}`);
  };
  if (b.enabled !== undefined) set("enabled", b.enabled ? 1 : 0);
  if (b.markupPct !== undefined) {
    if (b.markupPct !== null && (!Number.isFinite(b.markupPct) || b.markupPct < 0 || b.markupPct > 1000)) return err(c, 400, "INVALID_VALUE");
    set("markup_pct", b.markupPct);
  }
  if (b.fixedRate !== undefined) {
    if (b.fixedRate !== null && (!Number.isFinite(b.fixedRate) || b.fixedRate <= 0)) return err(c, 400, "INVALID_VALUE");
    set("fixed_rate", b.fixedRate === null ? null : Math.round(b.fixedRate));
  }
  if (b.customName !== undefined) set("custom_name", b.customName?.trim() ? b.customName.trim().slice(0, 200) : null);
  if (!sets.length) return c.json({ ok: true });
  vals.push(Number(c.req.param("id")));
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE services SET ${sets.join(", ")} WHERE id = ?${vals.length}`).bind(...vals),
    ...rebuildSummaryStmts(c.env, c.get("settings")),
    bumpCatalogStmt(c.env),
  ]);
  return c.json({ ok: true });
});

admin.get("/price-changes", async (c) => {
  const q = (c.req.query("q") ?? "").trim().slice(0, 100);
  const before = intParam(c.req.query("before"));
  const where: string[] = [];
  const vals: unknown[] = [];
  if (before) {
    vals.push(before);
    where.push(`p.id < ?${vals.length}`);
  }
  if (q) {
    vals.push(/^\d+$/.test(q) ? Number(q) : -1, likeOf(q));
    where.push(`(p.service_id = ?${vals.length - 1} OR s.name LIKE ?${vals.length} OR s.custom_name LIKE ?${vals.length})`);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.service_id, p.old_rate, p.new_rate, p.changed_at, s.name, s.platform, s.category
     FROM price_changes p LEFT JOIN services s ON s.id = p.service_id
     ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY p.id DESC LIMIT ${PAGE + 1}`,
  )
    .bind(...vals)
    .all<{ id: number }>();
  return c.json(page(results, (r) => r.id));
});

// ---- bKash (BDT ৳) Payments ----

admin.get("/bkash", async (c) => {
  const status = c.req.query("status") ?? "";
  const q = (c.req.query("q") ?? "").trim();
  const where: string[] = [];
  const vals: unknown[] = [];
  if (status) {
    vals.push(status);
    where.push(`b.status = ?${vals.length}`);
  }
  if (q) {
    vals.push(q, likeOf(q));
    where.push(`(CAST(b.id AS TEXT) = ?${vals.length - 1} OR CAST(b.user_id AS TEXT) = ?${vals.length - 1} OR b.trx_id LIKE ?${vals.length} OR b.sender_number LIKE ?${vals.length})`);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT b.*, u.first_name, u.username FROM bkash_payments b LEFT JOIN users u ON u.id = b.user_id
     ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY b.id DESC LIMIT 50`,
  )
    .bind(...vals)
    .all<BkashPaymentRow & { first_name: string | null; username: string | null }>();
  return c.json({ items: results });
});

admin.post("/bkash/:id/approve", async (c) => {
  const id = Number(c.req.param("id"));
  const credited = await creditBkashPayment(c.env, id, { note: "approved by admin" });
  if (!credited) return err(c, 400, "CANNOT_APPROVE", { message: "Payment not found or already processed." });
  return c.json({ ok: true });
});

admin.post("/bkash/:id/reject", async (c) => {
  const id = Number(c.req.param("id"));
  const b = await readBody<{ note?: unknown }>(c);
  const note = typeof b?.note === "string" ? b.note.trim().slice(0, 200) : "rejected by admin";
  const r = await c.env.DB.prepare("UPDATE bkash_payments SET status = 'rejected', note = ?2 WHERE id = ?1 AND status = 'pending'")
    .bind(id, note)
    .run();
  if (!r.meta.changes) return err(c, 400, "CANNOT_REJECT", { message: "Payment not found or already processed." });
  return c.json({ ok: true });
});

// ---- Payments ----

// Lifetime paid totals scan the whole payments table, so cache them per isolate for 5 minutes.
let totalsMemo: { at: number; value: unknown } | null = null;
async function paymentTotals(env: AppEnv["Bindings"]): Promise<unknown> {
  if (totalsMemo && Date.now() - totalsMemo.at < 5 * 60_000) return totalsMemo.value;
  const value = await env.DB.prepare(
    "SELECT COALESCE(SUM(stars), 0) AS stars, COALESCE(SUM(amount), 0) AS amount FROM payments WHERE status = 'paid'",
  ).first();
  totalsMemo = { at: Date.now(), value };
  return value;
}

admin.get("/payments", async (c) => {
  const q = (c.req.query("q") ?? "").trim().replace(/^[@#]/, "").slice(0, 100);
  const status = c.req.query("status");
  const before = intParam(c.req.query("before"));
  const where: string[] = [];
  const vals: unknown[] = [];
  if (status === "paid" || status === "refunded") {
    vals.push(status);
    where.push(`p.status = ?${vals.length}`);
  } else where.push("p.status != 'pending'");
  if (before) {
    vals.push(before);
    where.push(`p.id < ?${vals.length}`);
  }
  if (q) {
    vals.push(q, likeOf(q));
    where.push(
      `(CAST(p.id AS TEXT) = ?${vals.length - 1} OR CAST(p.user_id AS TEXT) = ?${vals.length - 1} OR p.charge_id = ?${vals.length - 1} OR u.username LIKE ?${vals.length} OR u.first_name LIKE ?${vals.length})`,
    );
  }
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.user_id, p.stars, p.amount, p.status, p.order_id, p.paid_at, p.created_at, u.first_name, u.last_name, u.username
     FROM payments p LEFT JOIN users u ON u.id = p.user_id WHERE ${where.join(" AND ")} ORDER BY p.id DESC LIMIT ${PAGE + 1}`,
  )
    .bind(...vals)
    .all<{ id: number }>();
  // stars = Stars paid; amount = micro-USD credited for them
  return c.json({ ...page(results, (r) => r.id), totals: await paymentTotals(c.env), starsPerUsd: c.get("settings").stars_per_usd });
});

admin.post("/payments/:id/refund", async (c) => {
  const r = await refundPayment(c.env, Number(c.req.param("id")));
  return r.ok ? c.json(r) : err(c, 400, r.error ?? "REFUND_FAILED");
});

// ---- Referrals ----

interface RefTotals {
  invited: number;
  joined: number;
  rewarded: number;
  pending: number;
  capped: number;
  paid: number;
  todayInvited: number;
  todayPaid: number;
}
interface RefTop {
  id: number;
  first_name: string | null;
  last_name: string | null;
  username: string | null;
  invited: number;
  joined: number;
  earned: number;
  last_at: number;
}
let refCache: { at: number; totals: RefTotals; top: RefTop[] } | null = null;

const REF_TOTALS_SQL = `SELECT COUNT(*) AS invited,
    COALESCE(SUM(status != 'pending'), 0) AS joined,
    COALESCE(SUM(status = 'rewarded'), 0) AS rewarded,
    COALESCE(SUM(status = 'pending'), 0) AS pending,
    COALESCE(SUM(status = 'capped'), 0) AS capped,
    COALESCE(SUM(CASE WHEN status = 'rewarded' THEN reward END), 0) AS paid,
    COALESCE(SUM(created_at >= ?1), 0) AS todayInvited,
    COALESCE(SUM(CASE WHEN status = 'rewarded' AND rewarded_at >= ?1 THEN reward END), 0) AS todayPaid
  FROM referrals`;

const REF_TOP_SQL = (where: string) => `SELECT g.referrer_id AS id, u.first_name, u.last_name, u.username, g.invited, g.joined, g.earned, g.last_at
  FROM (SELECT referrer_id, COUNT(*) AS invited, SUM(status != 'pending') AS joined,
          COALESCE(SUM(CASE WHEN status = 'rewarded' THEN reward END), 0) AS earned, MAX(created_at) AS last_at
        FROM referrals ${where} GROUP BY referrer_id ORDER BY joined DESC, invited DESC LIMIT 20) g
  LEFT JOIN users u ON u.id = g.referrer_id ORDER BY g.joined DESC, g.invited DESC`;

admin.get("/referrals", async (c) => {
  const s = c.get("settings");
  const q = (c.req.query("q") ?? "").trim().replace(/^@/, "").slice(0, 64);
  const beforeN = Number(c.req.query("before"));
  const before = Number.isFinite(beforeN) && beforeN > 0 ? Math.floor(beforeN) : null;
  const now = Date.now();
  const cached = !q && refCache && now - refCache.at < 60_000 ? refCache : null;
  const like = `%${q.replace(/[\\%_]/g, "")}%`;
  const match = `SELECT id FROM users WHERE CAST(id AS TEXT) = ?1 OR username LIKE ?2 OR first_name LIKE ?2 OR last_name LIKE ?2 LIMIT 50`;

  const stmts: D1PreparedStatement[] = [];
  if (!cached) stmts.push(c.env.DB.prepare(REF_TOTALS_SQL).bind(dayStart()));
  if (!cached || q) {
    stmts.push(q ? c.env.DB.prepare(REF_TOP_SQL(`WHERE referrer_id IN (${match})`)).bind(q, like) : c.env.DB.prepare(REF_TOP_SQL("")));
  }
  const conds: string[] = [];
  const binds: unknown[] = [];
  if (q) {
    binds.push(q, like);
    conds.push(`(r.referrer_id IN (${match}) OR r.referred_id IN (${match}))`);
  }
  if (before) {
    binds.push(before);
    conds.push(`r.created_at < ?${binds.length}`);
  }
  stmts.push(
    c.env.DB.prepare(
      `SELECT r.referred_id, r.referrer_id, r.status, r.reward, r.created_at, r.rewarded_at,
         f.first_name AS f_first, f.last_name AS f_last, f.username AS f_user,
         u.first_name AS r_first, u.last_name AS r_last, u.username AS r_user
       FROM referrals r LEFT JOIN users f ON f.id = r.referred_id LEFT JOIN users u ON u.id = r.referrer_id
       ${conds.length ? `WHERE ${conds.join(" AND ")}` : ""} ORDER BY r.created_at DESC LIMIT 50`,
    ).bind(...binds),
  );
  const res = await c.env.DB.batch(stmts);
  let i = 0;
  let totals: RefTotals;
  let top: RefTop[];
  if (cached) {
    totals = cached.totals;
    top = cached.top;
  } else {
    totals = res[i++].results[0] as unknown as RefTotals;
    top = res[i++].results as unknown as RefTop[];
    if (!q) refCache = { at: now, totals, top };
  }
  const recent = res[i].results as Record<string, unknown>[];
  return c.json({
    totals,
    top,
    recent,
    next: recent.length === 50 ? recent[49].created_at : null,
    settings: { enabled: !!s.referral_enabled, rewardStars: s.referral_reward_stars, dailyCap: s.referral_daily_cap, starsPerUsd: s.stars_per_usd },
  });
});

// ---- Users ----

admin.get("/users", async (c) => {
  const q = (c.req.query("q") ?? "").trim().replace(/^@/, "").slice(0, 100);
  // Cursor "lastSeenAt_id" keeps paging stable when many users share a timestamp.
  const m = /^(\d+)_(\d+)$/.exec(c.req.query("before") ?? "");
  const where: string[] = [];
  const vals: unknown[] = [];
  if (q) {
    vals.push(q, likeOf(q));
    where.push(`(CAST(id AS TEXT) = ?1 OR username LIKE ?2 OR first_name LIKE ?2 OR last_name LIKE ?2)`);
  }
  if (m) {
    vals.push(Number(m[1]), Number(m[2]));
    where.push(`(last_seen_at < ?${vals.length - 1} OR (last_seen_at = ?${vals.length - 1} AND id < ?${vals.length}))`);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT u.*, (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS orders,
       (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.user_id = u.id AND p.status = 'paid') AS paid
     FROM (SELECT * FROM users ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY last_seen_at DESC, id DESC LIMIT ${PAGE + 1}) u
     ORDER BY u.last_seen_at DESC, u.id DESC`,
  )
    .bind(...vals)
    .all<{ id: number; last_seen_at: number }>();
  return c.json(page(results, (u) => `${u.last_seen_at}_${u.id}`));
});

admin.post("/users/:id/balance", async (c) => {
  const b = await readBody<{ amount: number; note?: string }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  const { amount, note } = b;
  // Entered in whole Stars, applied as their dollar value
  const stars = Number(amount);
  if (!Number.isInteger(stars) || stars === 0 || Math.abs(stars) > 1_000_000) return err(c, 400, "INVALID_AMOUNT");
  const id = Number(c.req.param("id"));
  const rate = c.get("settings").stars_per_usd;
  let delta = Math.sign(stars) * starsCredit(Math.abs(stars), rate);
  if (delta < 0) {
    // Removing exactly the shown balance clears it completely (no leftover fraction of a Star)
    const cur = await c.env.DB.prepare("SELECT balance FROM users WHERE id = ?1").bind(id).first<{ balance: number }>();
    if (cur && cur.balance > 0 && -stars === balanceStars(cur.balance, rate)) delta = -cur.balance;
  }
  const now = Math.floor(Date.now() / 1000);
  const [upd] = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET balance = balance + ?2 WHERE id = ?1 AND balance + ?2 >= 0").bind(id, delta),
    c.env.DB.prepare("INSERT INTO ledger (user_id, delta, kind, note, created_at) SELECT ?1, ?2, 'admin', ?3, ?4 WHERE changes() = 1").bind(
      id,
      delta,
      (note ?? "").slice(0, 200) || null,
      now,
    ),
  ]);
  if (!upd.meta.changes) return err(c, 400, "INVALID_AMOUNT");
  return c.json({ ok: true });
});

admin.post("/users", async (c) => {
  const b = await readBody<{ id?: unknown; first_name?: unknown; last_name?: unknown; username?: unknown; balance_stars?: unknown; note?: unknown }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  const id = Number(b.id);
  if (!Number.isSafeInteger(id) || id <= 0) return err(c, 400, "INVALID_VALUE", { key: "id", message: "Enter a valid Telegram user ID." });
  const firstName = typeof b.first_name === "string" ? b.first_name.trim().slice(0, 64) : "";
  const lastName = typeof b.last_name === "string" ? b.last_name.trim().slice(0, 64) : "";
  const username = typeof b.username === "string" ? b.username.trim().replace(/^@/, "").slice(0, 64) || null : null;
  const stars = b.balance_stars === undefined || b.balance_stars === "" ? 0 : Number(b.balance_stars);
  if (!Number.isInteger(stars) || stars < 0 || stars > 1_000_000) return err(c, 400, "INVALID_AMOUNT");
  const now = Math.floor(Date.now() / 1000);
  const existing = await c.env.DB.prepare("SELECT id FROM users WHERE id = ?1").bind(id).first<{ id: number }>();
  if (existing) return err(c, 409, "USER_EXISTS", { message: "That user ID already exists." });
  const delta = stars > 0 ? starsCredit(stars, c.get("settings").stars_per_usd) : 0;
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO users (id, first_name, last_name, username, photo_url, language_code, balance, notify, created_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, NULL, 'en', ?5, 1, ?6, ?6)`,
    ).bind(id, firstName || `User ${id}`, lastName, username, delta, now),
  ];
  if (delta > 0) {
    stmts.push(
      c.env.DB.prepare("INSERT INTO ledger (user_id, delta, kind, note, created_at) VALUES (?1, ?2, 'admin', ?3, ?4)").bind(
        id,
        delta,
        (typeof b.note === "string" ? b.note.trim().slice(0, 200) : "") || "added by admin",
        now,
      ),
    );
  }
  await c.env.DB.batch(stmts);
  return c.json({ ok: true, id });
});

admin.post("/users/:id/admin", async (c) => {
  const b = await readBody<{ admin?: unknown }>(c);
  if (!b || typeof b.admin !== "boolean") return err(c, 400, "INVALID_BODY");
  const id = Number(c.req.param("id"));
  if (!Number.isSafeInteger(id) || id <= 0) return err(c, 400, "INVALID_VALUE");
  const s = await getSettings(c.env, { fresh: true });
  const fixed = envOwners(c.env);
  if (!b.admin && fixed.includes(id)) return err(c, 400, "ENV_OWNER", { message: "This admin is set in OWNER_IDS on the host." });
  let added = addedOwners(s);
  if (b.admin) {
    if (!fixed.includes(id) && !added.includes(id)) added = [...added, id];
  } else {
    added = added.filter((x) => x !== id);
    if (!fixed.length && !added.length) return err(c, 400, "LAST_OWNER", { message: "You can't remove the last admin." });
  }
  await setSettings(c.env, { owner_ids: added.join(",") });
  return c.json({ ok: true, owners: { env: fixed, added } });
});

admin.post("/users/:id/ban", async (c) => {
  const b = await readBody<{ banned: boolean }>(c);
  if (!b) return err(c, 400, "INVALID_BODY");
  const { banned } = b;
  await c.env.DB.prepare("UPDATE users SET banned = ?2 WHERE id = ?1").bind(Number(c.req.param("id")), banned ? 1 : 0).run();
  return c.json({ ok: true });
});

// ---- Orders ----

admin.get("/orders", async (c) => {
  const status = c.req.query("status");
  const q = (c.req.query("q") ?? "").trim().replace(/^#/, "");
  const before = intParam(c.req.query("before"));
  const where: string[] = [];
  const vals: unknown[] = [];
  if (before) {
    vals.push(before);
    where.push(`o.id < ?${vals.length}`);
  }
  if (status === "open") where.push("o.status IN ('submitting','pending','processing','in_progress')");
  else if (status) {
    vals.push(status);
    where.push(`o.status = ?${vals.length}`);
  }
  if (q) {
    vals.push(q.slice(0, 200), likeOf(q.slice(0, 200)));
    where.push(`(CAST(o.id AS TEXT) = ?${vals.length - 1} OR CAST(o.np_order_id AS TEXT) = ?${vals.length - 1} OR CAST(o.user_id AS TEXT) = ?${vals.length - 1} OR o.link LIKE ?${vals.length})`);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT o.*, u.first_name, u.username FROM orders o LEFT JOIN users u ON u.id = o.user_id
     ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY o.id DESC LIMIT ${PAGE + 1}`,
  )
    .bind(...vals)
    .all<OrderRow & { rate: number | null; first_name: string; username: string | null }>();
  const pg = page(results, (o) => o.id);
  return c.json({
    next: pg.next,
    // charge/refund/cost are micro-USD; rate is Stars per $1 when the order was placed (null on very old rows)
    starsPerUsd: c.get("settings").stars_per_usd,
    items: pg.items.map((o) => ({ ...orderView(o), npOrderId: o.np_order_id, cost: o.cost, rate: o.rate, userId: o.user_id, userName: o.first_name, username: o.username, error: o.error })),
  });
});

// ---- Connection: NotPanel webhook + bot setup ----

/** Sends one of every bot message (sample data) to the owner's chat */
admin.post("/preview-messages", async (c) => {
  const lang = (await readBody<{ lang?: string }>(c))?.lang;
  const u = c.get("user");
  const l = (LANGS as readonly string[]).includes(lang ?? "") ? (lang as Lang) : c.get("lang");
  try {
    const sent = await sendPreviews(c.env, u.id, l, u.first_name, LANGS);
    return c.json({ ok: true, sent });
  } catch (e) {
    return err(c, 400, "SEND_FAILED", { message: (e as Error).message });
  }
});

admin.post("/connect", async (c) => {
  const url = new URL(c.req.url).origin;
  const result = await connectAll(c.env, url);
  return c.json(result);
});

admin.post("/bot-texts/:batch", async (c) => c.json({ next: await syncBotTexts(c.env, Number(c.req.param("batch")) || 0) }));
