// Owner-only admin panel (English only, per AGENTS.md). The server checks the owner's Telegram ID on every /api/admin call.
// Same primitives as the customer screens (spec §5.13): Screen + LargeTitle + Section/List/Row, saves on the MainButton.
import type { ComponentChildren, JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { platformName } from "../../shared/platforms";
import type { OrderView } from "../../shared/types";
import { api, ApiError, clearApiCache } from "../api";
import { balanceStars, MAX_STARS_PER_PAYMENT, shownStars } from "../../shared/stars";
import { dateTime, num, starsRate } from "../format";
import { Icon, type IconName } from "../icons";
import { refreshMe } from "../me";
import { back as goBack, enc, navigate } from "../router";
import { confirmDialog, haptic, type ButtonSpec } from "../tg";
import { AdminBranding } from "./Branding";
import { AdminsSection, NotPanelKeySection, type Owners } from "./Access";
import {
  BackNav,
  BottomButtons,
  Chip,
  EmptyState,
  ErrorState,
  Field,
  LargeTitle,
  List,
  Notice,
  Num,
  PlatformLogo,
  Presets,
  Progress,
  Row,
  Screen,
  SearchField,
  Section,
  Seg,
  Sheet,
  Skeleton,
  SkeletonList,
  StatusPill,
  Switch,
  errText,
  toast,
  useAsync,
} from "../ui";

export function AdminRoutes({ parts, query }: { parts: string[]; query: URLSearchParams }) {
  const [a, b, c] = parts;
  if (!a) return <AdminHome />;
  if (a === "prices" && b && c) return <AdminCategory platform={b} category={c} />;
  if (a === "prices" && b) return <AdminPlatform platform={b} />;
  if (a === "prices") return <AdminPrices q={query.get("q") ?? ""} />;
  if (a === "changes") return <AdminChanges />;
  if (a === "payments") return <AdminPayments />;
  if (a === "bkash") return <AdminBkash />;
  if (a === "mining") return <AdminMining />;
  if (a === "users") return <AdminUsers />;
  if (a === "referrals") return <AdminReferrals />;
  if (a === "orders") return <AdminOrders />;
  if (a === "branding") return <AdminBranding />;
  if (a === "settings") return <AdminSettings />;
  return <AdminHome />;
}

// ---------------- helpers ----------------


const MAX_MARKUP = 1000;
const ONE_USD = 1_000_000;

const pct = (n: number) => `+${+n.toFixed(1)}%`;
/** Signed change with a real minus sign, e.g. "+2.1%" / "−1.4%". */
const delta = (d: number) => `${d > 0 ? "+" : d < 0 ? "−" : ""}${Math.abs(d).toFixed(1)}%`;
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** Same rounding as the worker's sellRate(): cost plus markup, rounded up to the next 100 micro-USD per 1K. */
const sellFor = (cost: number, markupPct: number) => Math.ceil((cost * (1 + Math.max(0, markupPct) / 100)) / 100 - 1e-9) * 100;
/** micro-USD → "$1.23" (3-4 decimals under $0.10). Admin keeps its own copy: the user screens no longer show USD. */
function money(micro: number): string {
  const v = Math.abs(micro) / 1e6;
  const digits = v === 0 || v >= 0.1 ? 2 : v >= 0.01 ? 3 : 4;
  let t = v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (digits > 2) t = t.replace(/(\.\d\d\d*?)0+$/, "$1");
  return `${micro < 0 ? "−" : ""}$${t}`;
}
/** Whole Telegram Stars, e.g. "1,250 ⭐" (Stars paid in Telegram, settings in Stars). */
const starsText = (n: number) => `${num(Math.round(n))} ⭐`;
/** A micro-USD amount as users see it in Stars (rounded up). Money is stored in micro-USD everywhere. */
const usdStars = (micro: number) => starsText(shownStars(micro, starsRate()));
/** A micro-USD balance, or a sum of credits, as users see it in Stars (rounded down). */
const balStars = (micro: number) => starsText(balanceStars(micro, starsRate()));
const invalidate = () => clearApiCache();
export const fail = (e: unknown) => toast(errText(e), "error");

export function Page({
  back,
  title,
  sub,
  size = "title",
  lead,
  overlay,
  main = null,
  children,
}: {
  back: string;
  title: string;
  sub?: ComponentChildren;
  size?: "large" | "title" | "title2";
  lead?: ComponentChildren;
  overlay?: ComponentChildren;
  /** Primary bottom action (Save…); a Back button is always shown next to it */
  main?: ButtonSpec | null;
  children: ComponentChildren;
}) {
  return (
    <>
      <BackNav to={back} />
      <Screen
        bottom="native"
        overlay={
          <>
            {overlay}
            <BottomButtons main={main} secondary={{ text: "Back", onClick: () => goBack(back) }} />
          </>
        }
      >
        <LargeTitle size={size} title={title} sub={sub} lead={lead} />
        {children}
      </Screen>
    </>
  );
}

function Loader<T>({ res, skeleton, children }: { res: { data: T | undefined; error: unknown; reload: () => void }; skeleton?: ComponentChildren; children: (d: T) => ComponentChildren }) {
  if (res.error) return <ErrorState error={res.error} onRetry={res.reload} />;
  if (res.data === undefined) return <>{skeleton ?? <SkeletonList rows={4} lead="none" />}</>;
  return <>{children(res.data)}</>;
}

interface Paged<T> {
  items: T[];
  next: string | number | null;
}

/**
 * Cursor-paged admin list: loads `url` (debounced, newest request wins), then "Show more" appends the next page
 * with `&<cursorKey>=<next>`. `extra` is the first response (e.g. cached totals). `url === null` keeps it idle.
 */
function usePaged<T, X = unknown>(url: string | null, delay = 0, cursorKey = "before") {
  const [items, setItems] = useState<T[] | null>(null);
  const [next, setNext] = useState<Paged<T>["next"]>(null);
  const [extra, setExtra] = useState<(Paged<T> & X) | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    if (url === null) {
      seq.current++;
      setItems(null);
      return;
    }
    const n = ++seq.current;
    setErr(null);
    const id = setTimeout(
      () =>
        api<Paged<T> & X>(url).then(
          (r) => {
            if (n !== seq.current) return;
            setItems(r.items);
            setNext(r.next);
            setExtra(r);
            setBusy(false);
          },
          (e) => {
            if (n !== seq.current) return;
            setItems(null);
            setErr(e);
          },
        ),
      delay,
    );
    return () => clearTimeout(id);
  }, [url, tick]);
  const more = async () => {
    if (url === null || next === null || busy) return;
    const n = seq.current;
    setBusy(true);
    try {
      const r = await api<Paged<T>>(`${url}${url.includes("?") ? "&" : "?"}${cursorKey}=${enc(String(next))}`);
      if (n === seq.current) {
        setItems((l) => [...(l ?? []), ...r.items]);
        setNext(r.next);
      }
    } catch (e) {
      fail(e);
    }
    setBusy(false);
  };
  /** Reload from the first page, keeping the current rows on screen meanwhile. */
  const reload = () => setTick((t) => t + 1);
  /** Clears the rows so the skeleton shows (used when a filter chip changes). */
  const reset = () => setItems(null);
  return { items, next, extra, err, busy, more, reload, reset };
}

function ShowMore({ next, busy, onClick }: { next: unknown; busy: boolean; onClick: () => void }) {
  return next !== null && next !== undefined ? (
    <Chip label="Show more" disabled={busy} onClick={onClick}>
      {busy ? "Loading…" : "Show more"}
    </Chip>
  ) : null;
}

/** One key/value line in a `dl.card`. With `id`, the label focuses that input. */
export function Kv({ label, id, children }: { label: string; id?: string; children: ComponentChildren }) {
  return (
    <div class="kv">
      <dt>{id ? <label for={id}>{label}</label> : label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Stat({ label, ok, sub, wide, children }: { label: string; ok?: boolean; sub?: ComponentChildren; wide?: boolean; children: ComponentChildren }) {
  return (
    <div class="stat" style={wide ? { gridColumn: "1 / -1" } : undefined}>
      <span>{label}</span>
      <b class={ok ? "ok-text" : undefined}>{children}</b>
      {sub ? <span>{sub}</span> : null}
    </div>
  );
}

/** "Example: a $1.00 API service sells for $1.40." */
function Example({ markup }: { markup: number }) {
  return (
    <>
      Example: a <Num>{money(ONE_USD)}</Num> API service sells for <Num>{money(sellFor(ONE_USD, markup))}</Num>.
    </>
  );
}

/** Markup stepper used for default, platform, category and service markups. */
function MarkupEditor({ value, onChange, presets = [20, 30, 50, 100], class: cls }: { value: number; onChange: (n: number) => void; presets?: number[]; class?: string }) {
  // Raw text while the field has focus; "40%" otherwise.
  const [text, setText] = useState<string | null>(null);
  const shown = String(+value.toFixed(2));
  const step = (dir: 1 | -1) => {
    const next = Math.max(0, Math.min(MAX_MARKUP, Math.round(value + dir * 5)));
    if ((dir < 0 && next === 0) || (dir > 0 && next === MAX_MARKUP)) haptic.edge();
    else haptic.select();
    if (next !== value) onChange(next);
  };
  return (
    <div class={cls ? `card qty-card ${cls}` : "card qty-card"}>
      <div class="qty">
        <button type="button" class="iconbtn lg qty-btn" aria-label="Lower markup by 5%" onClick={() => step(-1)}>
          <Icon name="minus" size={20} stroke={2.4} />
        </button>
        <div class="qty-mid">
          <input
            class="qty-input num-l"
            aria-label="Markup percent"
            inputMode="decimal"
            enterKeyHint="done"
            dir="ltr"
            autoComplete="off"
            value={text ?? `${shown}%`}
            onFocus={(e) => {
              const el = e.currentTarget;
              setText(shown);
              requestAnimationFrame(() => el.select());
            }}
            onBlur={() => setText(null)}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            onInput={(e) => {
              const raw = e.currentTarget.value.replace(/[^\d.]/g, "");
              setText(raw);
              onChange(Math.max(0, Math.min(MAX_MARKUP, Number(raw) || 0)));
            }}
          />
          <span class="qty-unit">on top of API prices</span>
        </div>
        <button type="button" class="iconbtn lg qty-btn" aria-label="Raise markup by 5%" onClick={() => step(1)}>
          <Icon name="plus" size={20} stroke={2.4} />
        </button>
      </div>
      <Presets value={presets.includes(value) ? value : null} options={presets.map((p): [number, string] => [p, `${p}%`])} onChange={onChange} label="Markup presets" />
    </div>
  );
}

// ---------------- Home ----------------

interface Overview {
  npBalance: number | null;
  npError: string | null;
  apiBalancePool?: number;
  apiBalanceEnforce?: boolean;
  lowBalance: number;
  today: { orders: number; salesStars: number; sales: number; profit: number };
  users: number;
  referralsJoined?: number;
  openOrders: number;
  needsAttention: number;
  defaultMarkup: number;
  lastSync: { at: number; total: number; added: number; updated: number; removed: number; priceUp: number; priceDown: number; unchanged?: boolean; error?: string } | null;
}

const MANAGE: [string, IconName, string, string][] = [
  ["Services & prices", "sliders", "var(--lavender-strong)", "/admin/prices"],
  ["Price changes", "chart", "var(--sky)", "/admin/changes"],
  ["Payments", "wallet", "var(--lime)", "/admin/payments"],
  ["bKash (BDT ৳)", "wallet", "var(--pink)", "/admin/bkash"],
  ["EFORCE Mining", "spark", "var(--lime)", "/admin/mining"],
  ["Users", "users", "var(--pink)", "/admin/users"],
  ["Referrals", "star", "var(--cream)", "/admin/referrals"],
  ["All orders", "list", "var(--sky)", "/admin/orders"],
  ["Branding", "spark", "var(--pink)", "/admin/branding"],
  ["Settings & connection", "plug", "var(--lavender)", "/admin/settings"],
];

function syncLine(l: NonNullable<Overview["lastSync"]>) {
  const what = l.error ? `failed: ${l.error}` : l.unchanged ? "no changes" : `${plural(l.total, "service")}, ${num(l.priceUp)} prices up, ${num(l.priceDown)} down`;
  return `Last price sync ${dateTime(l.at)} · ${what}`;
}

function ApiBalancePoolCard({ pool, enforce, onChange }: { pool: number; enforce: boolean; onChange: () => void }) {
  const [amt, setAmt] = useState("");
  const [busy, setBusy] = useState(false);

  const update = async (mode: "add" | "set", nextEnforce?: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      const body: { mode?: "add" | "set"; amountUsd?: number; enforce?: boolean } = {};
      if (nextEnforce !== undefined) body.enforce = nextEnforce;
      if (amt.trim() !== "" && nextEnforce === undefined) {
        body.mode = mode;
        body.amountUsd = Number(amt);
      }
      await api("/admin/api-balance", { method: "POST", body });
      setAmt("");
      toast("API balance updated", "ok");
      onChange();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="card pad" style="margin-top:12px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <div>
          <span class="t-footnote hint">Admin API balance pool (deducted per order)</span>
          <div class="num-m" style="font-weight:800">{money(pool)}</div>
        </div>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px">
          <span>Enforce</span>
          <Switch on={enforce} onChange={(v) => update("set", v)} label="Enforce API balance" />
        </label>
      </div>
      <div style="display:flex;gap:8px;margin-top:10px">
        <input
          type="number"
          step="any"
          placeholder="USD amount (e.g. 50)"
          value={amt}
          onInput={(e) => setAmt((e.currentTarget as HTMLInputElement).value)}
          style="flex:1;min-width:0;padding:8px 10px;border-radius:10px;border:1px solid var(--line);background:var(--bg2);color:var(--fg)"
        />
        <button type="button" class="btn soft sm inline press" disabled={busy || !amt.trim()} onClick={() => update("add")}>Add</button>
        <button type="button" class="btn primary sm inline press" disabled={busy || !amt.trim()} onClick={() => update("set")}>Set</button>
      </div>
    </div>
  );
}

function AdminMining() {
  const res = useAsync(() => api<{ items: { id: number; user_id: number; amount_eforce: number; amount_usd: number; status: string; created_at: number; first_name?: string; username?: string }[] }>("/admin/mining"), []);
  const settings = useAsync(() => api<Record<string, number>>("/admin/settings"), []);
  const [busyId, setBusyId] = useState<number | null>(null);

  const act = async (id: number, action: "approve" | "reject") => {
    setBusyId(id);
    try {
      await api(`/admin/mining/${id}/${action}`, { method: "POST", body: {} });
      toast(action === "approve" ? "Approved & credited" : "Rejected & refunded", "ok");
      res.reload();
    } catch (e) {
      fail(e);
    } finally {
      setBusyId(null);
    }
  };

  const toggle = async (key: string, val: number) => {
    try {
      await api("/admin/settings", { method: "PUT", body: { [key]: val } });
      toast("Saved", "ok");
      settings.reload();
    } catch (e) {
      fail(e);
    }
  };

  return (
    <Page back="/admin" title="EFORCE Mining" sub="Withdrawals & settings">
      <Section header="Settings">
        <List>
          <Row
            title="Mining enabled"
            meta="Show EFORCE mining card on Home"
            control={<Switch on={!!settings.data?.mining_enabled} onChange={(v) => toggle("mining_enabled", v ? 1 : 0)} label="Mining enabled" />}
          />
          <Row
            title="Auto-approve withdrawals"
            meta="Credit wallet instantly when users withdraw"
            control={<Switch on={!!settings.data?.mining_withdraw_auto} onChange={(v) => toggle("mining_withdraw_auto", v ? 1 : 0)} label="Auto approve" />}
          />
          <Row title="Rate per hour" value={`${settings.data?.mining_rate_per_hour ?? 10} EFORCE/hr`} />
          <Row title="Cycle length" value={`${settings.data?.mining_cycle_hours ?? 4} hours`} />
          <Row title="Conversion" value={`${settings.data?.eforce_per_usd ?? 1000} EFORCE = $1`} />
          <Row title="Min withdraw" value={`${settings.data?.min_mining_withdraw ?? 50} EFORCE`} />
        </List>
      </Section>

      <Section header="Withdrawals">
        <Loader res={res} skeleton={<SkeletonList rows={3} />}>
          {(data) =>
            !data.items.length ? (
              <div class="card"><EmptyState compact art="wallet" title="No withdrawals yet" body="EFORCE mining withdrawals will appear here." /></div>
            ) : (
              <List>
                {data.items.map((w) => (
                  <Row
                    key={w.id}
                    title={`${w.amount_eforce} EFORCE · ${money(w.amount_usd)}`}
                    meta={`${w.first_name ?? "User"} (${w.user_id}) · ${dateTime(w.created_at)} · ${w.status}`}
                    control={
                      w.status === "pending" ? (
                        <div style="display:flex;gap:6px">
                          <Chip tint onClick={() => busyId === null && act(w.id, "approve")}>Approve</Chip>
                          <Chip onClick={() => busyId === null && act(w.id, "reject")}>Reject</Chip>
                        </div>
                      ) : undefined
                    }
                  />
                ))}
              </List>
            )
          }
        </Loader>
      </Section>
    </Page>
  );
}

function AdminHome() {
  const res = useAsync(() => api<Overview>("/admin/overview"), []);
  return (
    <Page back="/profile" title="Admin" sub="Only you can see this" size="large">
      <Loader
        res={res}
        skeleton={
          <>
            <Skeleton h={152} radius={20} />
            <Skeleton h={76} radius={16} />
            <SkeletonList rows={6} />
          </>
        }
      >
        {(o) => {
          const low = o.npBalance !== null && o.npBalance < o.lowBalance;
          const value = (href: string) =>
            href === "/admin/prices" ? <Num>{pct(o.defaultMarkup)}</Num> : href === "/admin/users" ? num(o.users) : href === "/admin/referrals" ? num(o.referralsJoined ?? 0) : href === "/admin/orders" && o.openOrders ? `${num(o.openOrders)} open` : undefined;
          const n = o.needsAttention;
          return (
            <>
              <div class="card pad svc-card rise">
                <div class="head">
                  <span class="tile md brand" aria-hidden="true">
                    <Icon name="plug" size={20} stroke={1.8} />
                  </span>
                  <div>
                    <b class="t-headline">Your smm-api-v3 account</b>
                  </div>
                  <span class={`status ${o.npError ? "st-cancel" : "st-done"}`}>{o.npError ? "Error" : "Connected"}</span>
                </div>
                <div class="head">
                  <div>
                    <span>API balance</span>
                    <b class="num-m">{o.npBalance !== null ? <Num>{money(o.npBalance)}</Num> : "—"}</b>
                  </div>
                  <Chip tint label="API settings" onClick={() => navigate("/admin/settings")}>
                    API settings
                  </Chip>
                </div>
                {o.npError ? <Notice tone="error">{o.npError}</Notice> : null}
                {low ? <Notice tone="warn">Low balance: orders will fail when your API balance runs out.</Notice> : null}
                {!o.npError && !low ? <span class="t-footnote hint">Every order is paid from this balance.</span> : null}
              </div>

              <ApiBalancePoolCard pool={o.apiBalancePool ?? 0} enforce={!!o.apiBalanceEnforce} onChange={res.reload} />

              <Section header="Today">
                <div class="grid2 stagger">
                  <Stat label="Orders">
                    <Num>{num(o.today.orders)}</Num>
                  </Stat>
                  <Stat
                    label="Sales"
                    sub={
                      <>
                        ≈ <Num>{money(o.today.sales)}</Num>
                      </>
                    }
                  >
                    <Num>{starsText(o.today.salesStars)}</Num>
                  </Stat>
                  <Stat label="Profit (USD)" ok wide>
                    <Num>{money(o.today.profit)}</Num>
                  </Stat>
                </div>
              </Section>

              {n ? (
                <Notice tone="warn" onClick={() => navigate("/admin/prices?q=attention")}>
                  {plural(n, "service")} {n === 1 ? "is" : "are"} hidden because {n === 1 ? "its" : "their"} fixed price is below API cost. <b>Review</b>
                </Notice>
              ) : null}

              <Section header="Manage" footer={o.lastSync ? syncLine(o.lastSync) : undefined}>
                <List stagger>
                  {MANAGE.map(([title, icon, plate, href]) => (
                    <Row key={href} icon={icon} plate={plate} title={title} href={href} value={value(href)} />
                  ))}
                </List>
              </Section>
            </>
          );
        }}
      </Loader>
    </Page>
  );
}

// ---------------- Prices ----------------

interface AdminPlatformRow {
  slug: string;
  name: string;
  count: number;
  enabledServices: number;
  enabled: boolean;
  markupPct: number | null;
}
interface AdminCategoryRow {
  name: string;
  count: number;
  enabledServices: number;
  enabled: boolean;
  markupPct: number | null;
}
interface AdminServiceRow {
  id: number;
  name: string;
  customName: string | null;
  platform: string;
  category: string;
  cost: number;
  prevCost: number | null;
  sell: number;
  sellStars: number;
  starsPerUsd: number;
  markup: number;
  markupPct: number | null;
  fixedRate: number | null;
  min: number;
  max: number;
  enabled: boolean;
}

const FEATURED_PLATFORMS: { slug: string; name: string }[] = [
  { slug: "telegram", name: "Telegram" },
  { slug: "tiktok", name: "TikTok" },
  { slug: "instagram", name: "Instagram" },
  { slug: "twitter-x", name: "Twitter / X" },
  { slug: "youtube", name: "YouTube" },
  { slug: "facebook", name: "Facebook" },
  { slug: "whatsapp", name: "WhatsApp" },
  { slug: "kick", name: "Kick" },
  { slug: "twitch", name: "Twitch" },
  { slug: "website-traffic", name: "Website Traffic" },
  { slug: "spotify", name: "Spotify" },
  { slug: "soundcloud", name: "SoundCloud" },
  { slug: "reddit", name: "Reddit" },
  { slug: "potato-chat", name: "Potato Chat" },
  { slug: "linkedin", name: "LinkedIn" },
  { slug: "discord", name: "Discord" },
  { slug: "roblox", name: "Roblox" },
  { slug: "rumble", name: "Rumble" },
  { slug: "substack", name: "Substack" },
];

const onSale = (x: { enabledServices: number; count: number; enabled: boolean }) => `${num(x.enabledServices)} of ${num(x.count)} on sale${x.enabled ? "" : " · hidden"}`;

function AdminPrices({ q: initialQ }: { q: string }) {
  const attention = initialQ === "attention";
  const settings = useAsync(() => api<{ default_markup_pct: number }>("/admin/settings"), []);
  const platforms = useAsync(() => (attention ? Promise.resolve([] as AdminPlatformRow[]) : api<AdminPlatformRow[]>("/admin/platforms")), []);
  const [markup, setMarkup] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [q, setQ] = useState(attention ? "" : initialQ);
  const [selPlatform, setSelPlatform] = useState("");
  const [selCategory, setSelCategory] = useState("");
  const [selServiceId, setSelServiceId] = useState("");
  const [edit, setEdit] = useState<AdminServiceRow | null>(null);
  const [adding, setAdding] = useState(false);

  const categories = useAsync(
    () => (attention || !selPlatform ? Promise.resolve([] as AdminCategoryRow[]) : api<AdminCategoryRow[]>(`/admin/categories?platform=${enc(selPlatform)}`)),
    [selPlatform, attention],
  );

  const servicesUrl = useMemo(() => {
    if (attention) return "/admin/services?attention=1";
    const params = new URLSearchParams();
    if (q.trim().length >= 2) params.set("q", q.trim());
    if (selPlatform) params.set("platform", selPlatform);
    if (selCategory) params.set("category", selCategory);
    const qs = params.toString();
    return qs ? `/admin/services?${qs}` : null;
  }, [attention, q, selPlatform, selCategory]);

  // Search/filter pages of 50 via "Show more".
  const pg = usePaged<AdminServiceRow>(servicesUrl, q.trim().length >= 2 && !selPlatform && !selCategory ? 300 : 0, "offset");
  const results = pg.items;
  const search = pg.reload;

  const platformChoices = useMemo(() => {
    const bySlug = new Map<string, AdminPlatformRow>();
    for (const row of platforms.data ?? []) bySlug.set(row.slug, row);
    const merged: { slug: string; name: string; row?: AdminPlatformRow }[] = [];
    for (const fp of FEATURED_PLATFORMS) {
      const row = bySlug.get(fp.slug);
      merged.push({ slug: fp.slug, name: row?.name ?? fp.name, row });
      bySlug.delete(fp.slug);
    }
    for (const row of bySlug.values()) merged.push({ slug: row.slug, name: row.name, row });
    return merged;
  }, [platforms.data]);

  useEffect(() => {
    if (settings.data) setMarkup(settings.data.default_markup_pct);
  }, [settings.data]);

  const dirty = markup !== null && !!settings.data && markup !== settings.data.default_markup_pct;
  const save = async () => {
    if (markup === null || !settings.data) return;
    setSaving(true);
    try {
      await api("/admin/settings", { method: "PUT", body: { default_markup_pct: markup } });
      invalidate();
      settings.set({ ...settings.data, default_markup_pct: markup });
      toast(`Default markup saved: ${pct(markup)}`, "ok");
      if (results) search(); // sell prices in the list just changed
    } catch (e) {
      fail(e);
    }
    setSaving(false);
  };

  const selectPlatform = (slug: string) => {
    setSelPlatform(slug);
    setSelCategory("");
    setSelServiceId("");
  };

  const selectStyle = {
    width: "100%",
    background: "var(--surface-2, #181a20)",
    color: "var(--text, #fff)",
    border: "1px solid var(--border, rgba(255,255,255,0.12))",
    borderRadius: "12px",
    padding: "10px 12px",
    fontSize: "14px",
  } as const;

  const list =
    attention || servicesUrl ? (
      <Section header={attention ? undefined : "Services"}>
        {results ? (
          <>
            <AdminServiceList
              items={results}
              onEdit={setEdit}
              onChanged={search}
              empty={
                attention
                  ? { title: "Nothing needs attention", body: "Every fixed price is above API cost." }
                  : {
                      title: q.trim() ? `No services match “${q.trim()}”` : "No services found",
                      body: "Sync services first or choose another platform/category.",
                    }
              }
            />
            <ShowMore next={pg.next} busy={pg.busy} onClick={pg.more} />
          </>
        ) : pg.err ? (
          <ErrorState error={pg.err} onRetry={search} />
        ) : (
          <SkeletonList rows={5} lead="none" />
        )}
      </Section>
    ) : (
      <Section header="Synced platforms">
        <Loader res={platforms} skeleton={<SkeletonList rows={4} lead="logo" />}>
          {(rows) =>
            rows.length ? (
              <List stagger>
                {rows.map((p) => (
                  <Row
                    key={p.slug}
                    lead={<PlatformLogo slug={p.slug} size={36} radius={10} />}
                    title={p.name}
                    meta={onSale(p)}
                    value={p.markupPct !== null ? <Num>{pct(p.markupPct)}</Num> : undefined}
                    href={`/admin/prices/${enc(p.slug)}`}
                  />
                ))}
              </List>
            ) : (
              <EmptyState compact art="search" title="No platforms synced yet" body="Connect your API in Settings & connection and run a sync." />
            )
          }
        </Loader>
      </Section>
    );

  return (
    <Page
      back="/admin"
      title={attention ? "Hidden services" : "Services & prices"}
      sub={attention ? "Their fixed price is below API cost. Tap one to change its price." : "Sell price = API cost + markup"}
      main={dirty ? { text: `Save markup ${pct(markup!)}`, onClick: save, progress: saving } : null}
      overlay={
        adding ? (
          <AddServiceSheet
            initialPlatform={selPlatform || "twitter-x"}
            onClose={() => setAdding(false)}
            onAdded={() => {
              setAdding(false);
              platforms.reload();
              categories.reload();
              if (servicesUrl) search();
              invalidate();
            }}
          />
        ) : edit ? (
          <ServiceEditSheet s={edit} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), search())} />
        ) : null
      }
    >
      {!attention ? (
        <Section
          header="Choose platform"
          footer="Tap any platform to filter services below, or tap + Add service to add a service manually for any platform (X, TikTok, YouTube, etc.)."
        >
          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: "8px" }}>
            <button type="button" class="btn sm" onClick={() => setAdding(true)}>
              + Add service
            </button>
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(128px, 1fr))",
              gap: "8px",
            }}
          >
            <button
              type="button"
              onClick={() => selectPlatform("")}
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                padding: "10px 12px",
                borderRadius: "12px",
                border: selPlatform === "" ? "1.5px solid var(--accent, #2457ff)" : "1px solid var(--border, rgba(255,255,255,0.1))",
                background: selPlatform === "" ? "rgba(36,87,255,0.16)" : "var(--surface-2, #181a20)",
                color: "var(--text, #fff)",
                fontWeight: 600,
                fontSize: "13px",
                textAlign: "left",
                cursor: "pointer",
              }}
            >
              <span
                style={{
                  width: "26px",
                  height: "26px",
                  borderRadius: "8px",
                  display: "grid",
                  placeItems: "center",
                  background: "rgba(255,255,255,0.08)",
                  flexShrink: 0,
                }}
              >
                <Icon name="globe" size={16} />
              </span>
              <span class="ellipsis">All platforms</span>
            </button>
            {platformChoices.map((p) => {
              const active = selPlatform === p.slug;
              return (
                <button
                  key={p.slug}
                  type="button"
                  onClick={() => selectPlatform(p.slug)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    padding: "10px 12px",
                    borderRadius: "12px",
                    border: active ? "1.5px solid var(--accent, #2457ff)" : "1px solid var(--border, rgba(255,255,255,0.1))",
                    background: active ? "rgba(36,87,255,0.16)" : "var(--surface-2, #181a20)",
                    color: "var(--text, #fff)",
                    fontWeight: 500,
                    fontSize: "13px",
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                >
                  <PlatformLogo slug={p.slug} size={26} radius={8} />
                  <span class="ellipsis">{p.name}</span>
                </button>
              );
            })}
          </div>
        </Section>
      ) : null}

      {!attention ? (
        <Section header="Find a service">
          <div
            class="card"
            style={{
              display: "grid",
              gap: "12px",
              padding: "14px",
            }}
          >
            <SearchField value={q} onInput={setQ} placeholder="Search by service name or ID" />
            <div class="grid2" style={{ gap: "10px" }}>
              <label style={{ display: "grid", gap: "6px", fontSize: "12px", fontWeight: 600 }}>
                <span>Platform</span>
                <select value={selPlatform} onChange={(e) => selectPlatform(e.currentTarget.value)} style={selectStyle}>
                  <option value="">All platforms</option>
                  {platformChoices.map((p) => (
                    <option key={p.slug} value={p.slug}>
                      {p.name}
                      {p.row ? ` (${p.row.count})` : ""}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ display: "grid", gap: "6px", fontSize: "12px", fontWeight: 600 }}>
                <span>Category</span>
                <select
                  value={selCategory}
                  disabled={!selPlatform || !(categories.data?.length)}
                  onChange={(e) => {
                    setSelCategory(e.currentTarget.value);
                    setSelServiceId("");
                  }}
                  style={selectStyle}
                >
                  <option value="">All categories</option>
                  {(categories.data ?? []).map((c) => (
                    <option key={c.name} value={c.name}>
                      {c.name} ({c.count})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label style={{ display: "grid", gap: "6px", fontSize: "12px", fontWeight: 600 }}>
              <span>Service</span>
              <select
                value={selServiceId}
                disabled={!(results?.length)}
                onChange={(e) => {
                  const id = e.currentTarget.value;
                  setSelServiceId(id);
                  const found = results?.find((item) => String(item.id) === id);
                  if (found) setEdit(found);
                }}
                style={selectStyle}
              >
                <option value="">{results?.length ? "Select a service" : "No services available yet"}</option>
                {(results ?? []).map((item) => (
                  <option key={item.id} value={String(item.id)}>
                    #{item.id} · {item.customName || item.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </Section>
      ) : null}

      {!attention ? (
        <Section
          header="Default markup"
          footer={
            markup !== null ? (
              <>
                <Example markup={markup} /> Platforms, categories and services can set their own.
              </>
            ) : undefined
          }
        >
          {settings.error ? (
            <ErrorState compact error={settings.error} onRetry={settings.reload} />
          ) : markup !== null ? (
            <>
              <MarkupEditor class="rise" value={markup} onChange={setMarkup} />
              {dirty ? (
                <button type="button" class="btn sm" disabled={saving} aria-busy={saving ? "true" : undefined} onClick={save}>
                  {saving ? <span class="spin" aria-hidden="true" /> : null}
                  Save markup {pct(markup)}
                </button>
              ) : null}
            </>
          ) : (
            <Skeleton h={156} radius={20} />
          )}
        </Section>
      ) : null}
      {list}
    </Page>
  );
}

type RuleSrc = { enabled: boolean; markupPct: number | null };

/**
 * Platform or category rule: "Show this …" and "Own markup" toggles plus the markup editor.
 * Visibility and removing an own markup save at once; a new markup saves on the MainButton (`main`).
 */
function useRule(platform: string, category: string | undefined, src: RuleSrc | undefined, defaultMarkup: number | undefined, onSaved: () => void): { body: JSX.Element; main: ButtonSpec | null } {
  const what = category ? "category" : "platform";
  const [show, setShow] = useState<boolean | null>(null);
  const [own, setOwn] = useState<boolean | null>(null);
  const [value, setValue] = useState<number | null>(null);
  // A markup we saved that the reloaded data hasn't confirmed yet (keeps the MainButton from flashing back).
  const [pending, setPending] = useState<{ v: number | null } | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => setShow(null), [src?.enabled]);
  useEffect(() => {
    setOwn(null);
    setValue(null);
    setPending(null);
  }, [src?.markupPct]);

  if (!src || defaultMarkup === undefined) return { body: <Skeleton h={112} radius={20} />, main: null };

  const base = pending ? pending.v : src.markupPct;
  const ownOn = own ?? base !== null;
  const val = value ?? base ?? defaultMarkup;
  const shown = show ?? src.enabled;
  const put = (body: Record<string, unknown>) =>
    api("/admin/rule", { method: "PUT", body: { platform, category: category ?? "", ...body } }).then(() => {
      invalidate();
      onSaved();
    });

  const toggleShow = (v: boolean) => {
    setShow(v);
    put({ enabled: v }).catch((e) => {
      setShow(null);
      fail(e);
    });
  };
  const toggleOwn = (v: boolean) => {
    setOwn(v);
    if (v || base === null) return;
    put({ markupPct: null }).then(
      () => setPending({ v: null }),
      (e) => {
        setOwn(null);
        fail(e);
      },
    );
  };
  const save = async () => {
    setSaving(true);
    try {
      await put({ markupPct: val });
      setPending({ v: val });
      toast(`${cap(what)} markup saved: ${pct(val)}`, "ok");
    } catch (e) {
      fail(e);
    }
    setSaving(false);
  };

  const dirty = ownOn && (base === null || val !== base);
  const body = (
    <Section footer={ownOn ? <Example markup={val} /> : undefined}>
      <List>
        <Row toggle={{ on: shown, onChange: toggleShow }} title={`Show this ${what}`} meta={shown ? "Customers can order from it" : "Hidden from customers"} />
        <Row
          toggle={{ on: ownOn, onChange: toggleOwn }}
          title="Own markup"
          meta={ownOn ? `Overrides the ${category ? "platform and default" : "default"} markup` : category ? "Uses the platform or default markup" : "Uses the default markup"}
        />
      </List>
      {ownOn ? <MarkupEditor class="rise" value={val} onChange={setValue} /> : null}
    </Section>
  );
  return { body, main: dirty ? { text: `Save ${what} markup ${pct(val)}`, onClick: save, progress: saving } : null };
}

function AdminPlatform({ platform }: { platform: string }) {
  const settings = useAsync(() => api<{ default_markup_pct: number }>("/admin/settings"), []);
  const platforms = useAsync(() => api<AdminPlatformRow[]>("/admin/platforms"), []);
  const cats = useAsync(() => api<AdminCategoryRow[]>(`/admin/categories?platform=${enc(platform)}`), [platform]);
  const p = platforms.data?.find((x) => x.slug === platform);
  const rule = useRule(platform, undefined, p, settings.data?.default_markup_pct, platforms.reload);
  const ruleErr = platforms.error ?? settings.error;
  return (
    <Page
      back="/admin/prices"
      title={platformName(platform)}
      sub="Rules here apply to all its categories"
      lead={<PlatformLogo slug={platform} size={48} radius={14} />}
      main={rule.main}
    >
      {ruleErr ? (
        <ErrorState compact error={ruleErr} onRetry={() => (platforms.reload(), settings.reload())} />
      ) : platforms.data && !p ? (
        <Notice tone="warn">This platform is no longer in the API catalog.</Notice>
      ) : (
        rule.body
      )}
      <Section header="Categories">
        <Loader res={cats} skeleton={<SkeletonList rows={5} lead="none" />}>
          {(list) =>
            list.length ? (
              <List stagger>
                {list.map((c) => (
                  <Row
                    key={c.name}
                    wrap
                    title={c.name}
                    meta={onSale(c)}
                    value={c.markupPct !== null ? <Num>{pct(c.markupPct)}</Num> : undefined}
                    href={`/admin/prices/${enc(platform)}/${enc(c.name)}`}
                  />
                ))}
              </List>
            ) : (
              <EmptyState compact art="search" title="No categories yet" body="They appear after the next price sync." />
            )
          }
        </Loader>
      </Section>
    </Page>
  );
}

function AdminCategory({ platform, category }: { platform: string; category: string }) {
  const settings = useAsync(() => api<{ default_markup_pct: number }>("/admin/settings"), []);
  const cats = useAsync(() => api<AdminCategoryRow[]>(`/admin/categories?platform=${enc(platform)}`), [platform]);
  const services = usePaged<AdminServiceRow>(`/admin/services?platform=${enc(platform)}&category=${enc(category)}`, 0, "offset");
  const [edit, setEdit] = useState<AdminServiceRow | null>(null);
  const c = cats.data?.find((x) => x.name === category);
  const rule = useRule(platform, category, c, settings.data?.default_markup_pct, () => (cats.reload(), services.reload()));
  const ruleErr = cats.error ?? settings.error;
  return (
    <Page
      back={`/admin/prices/${enc(platform)}`}
      title={category}
      sub={platformName(platform)}
      size="title2"
      lead={<PlatformLogo slug={platform} size={48} radius={14} />}
      main={rule.main}
      overlay={edit ? <ServiceEditSheet s={edit} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), services.reload())} /> : null}
    >
      {ruleErr ? (
        <ErrorState compact error={ruleErr} onRetry={() => (cats.reload(), settings.reload())} />
      ) : cats.data && !c ? (
        <Notice tone="warn">This category is no longer in the API catalog.</Notice>
      ) : (
        rule.body
      )}
      <Section header="Services" footer="Tap a service to rename it or give it its own price.">
        {services.err && !services.items ? (
          <ErrorState compact error={services.err} onRetry={services.reload} />
        ) : !services.items ? (
          <SkeletonList rows={5} lead="none" />
        ) : (
          <>
            <AdminServiceList items={services.items} onEdit={setEdit} onChanged={services.reload} empty={{ title: "No services in this category" }} />
            <ShowMore next={services.next} busy={services.busy} onClick={services.more} />
          </>
        )}
      </Section>
    </Page>
  );
}

function priceDiff(s: AdminServiceRow): string | null {
  if (s.prevCost === null || s.prevCost === s.cost || !s.prevCost) return null;
  const d = ((s.cost - s.prevCost) / s.prevCost) * 100;
  return `${d > 0 ? "↑" : "↓"}${Math.abs(d).toFixed(1)}%`;
}

function AdminServiceList({ items, onEdit, onChanged, empty }: { items: AdminServiceRow[]; onEdit: (s: AdminServiceRow) => void; onChanged: () => void; empty: { title: string; body?: string } }) {
  // Switches flip at once; the reloaded list confirms them (or an error puts them back).
  const [flip, setFlip] = useState<Record<number, boolean>>({});
  useEffect(() => setFlip({}), [items]);
  const toggle = async (s: AdminServiceRow, on: boolean) => {
    setFlip((f) => ({ ...f, [s.id]: on }));
    try {
      await api(`/admin/services/${s.id}`, { method: "PUT", body: { enabled: on } });
      invalidate();
      onChanged();
    } catch (e) {
      setFlip((f) => {
        const next = { ...f };
        delete next[s.id];
        return next;
      });
      fail(e);
    }
  };
  if (!items.length) return <EmptyState compact art="search" title={empty.title} body={empty.body} />;
  return (
    <List stagger>
      {items.map((s) => {
        const diff = priceDiff(s);
        const below = s.fixedRate !== null && s.fixedRate < s.cost;
        return (
          <Row
            key={s.id}
            wrap
            title={s.customName ?? s.name}
            meta={
              <>
                <Num>#{s.id}</Num> · Costs <Num>{money(s.cost)}</Num>
                {diff ? (
                  <>
                    {" "}
                    <Num>{diff}</Num>
                  </>
                ) : null}{" "}
                · Sells{" "}
                <b class="acc">
                  <Num>{starsText(s.sellStars)}</Num>
                </b>{" "}
                (≈ <Num>{money(s.sell)}</Num>) / 1K
                {s.fixedRate !== null ? (
                  " (fixed)"
                ) : s.markupPct !== null ? (
                  <>
                    {" ("}
                    <Num>{pct(s.markupPct)}</Num>)
                  </>
                ) : (
                  ""
                )}
                {below ? (
                  <>
                    <br />
                    <span class="status st-cancel">Below cost: hidden</span>
                  </>
                ) : null}
              </>
            }
            onClick={() => onEdit(s)}
            control={<Switch on={flip[s.id] ?? s.enabled} label={`Sell ${s.customName ?? s.name}`} onChange={(v) => toggle(s, v)} />}
          />
        );
      })}
    </List>
  );
}

const CATEGORY_PRESETS: Record<string, string[]> = {
  instagram: ["Instagram Followers", "Instagram Likes", "Instagram Views", "Instagram Comments", "Instagram Reels Views", "Instagram Story Views"],
  telegram: ["Telegram Members", "Telegram Views", "Telegram Reactions", "Telegram Comments", "Telegram Shares"],
  tiktok: ["TikTok Followers", "TikTok Likes", "TikTok Views", "TikTok Comments", "TikTok Shares"],
  youtube: ["YouTube Views", "YouTube Subscribers", "YouTube Likes", "YouTube Comments", "YouTube Watch Hours"],
  "twitter-x": ["X Followers", "X Likes", "X Retweets", "X Views", "X Comments"],
  facebook: ["Facebook Followers", "Facebook Likes", "Facebook Views", "Facebook Comments", "Facebook Shares"],
  spotify: ["Spotify Plays", "Spotify Followers", "Spotify Monthly Listeners"],
  whatsapp: ["WhatsApp Channel Members", "WhatsApp Reactions"],
  discord: ["Discord Members", "Discord Online Members"],
};

function AddServiceSheet({
  initialPlatform,
  onClose,
  onAdded,
}: {
  initialPlatform: string;
  onClose: () => void;
  onAdded: () => void;
}) {
  const [platform, setPlatform] = useState(initialPlatform || "twitter-x");
  const [category, setCategory] = useState("");
  const [name, setName] = useState("");
  const [rateUsd, setRateUsd] = useState("1.50");
  const [min, setMin] = useState("100");
  const [max, setMax] = useState("10000");
  const [markupPct, setMarkupPct] = useState("");
  const [serviceId, setServiceId] = useState("");
  const [refill, setRefill] = useState(true);
  const [cancel, setCancel] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const selectStyle = {
    width: "100%",
    background: "var(--surface-2, #181a20)",
    color: "var(--text, #fff)",
    border: "1px solid var(--border, rgba(255,255,255,0.12))",
    borderRadius: "12px",
    padding: "10px 12px",
    fontSize: "14px",
  } as const;

  const submit = async () => {
    if (!category.trim()) return void setErr("Enter a category (e.g. X Followers).");
    if (!name.trim()) return void setErr("Enter a service name.");
    const r = Number(rateUsd);
    if (!Number.isFinite(r) || r <= 0) return void setErr("Rate per 1,000 (USD) must be above 0.");
    const minN = Math.floor(Number(min));
    const maxN = Math.floor(Number(max));
    if (!Number.isInteger(minN) || minN < 1 || !Number.isInteger(maxN) || maxN < minN) return void setErr("Enter valid Min and Max quantities.");
    setBusy(true);
    setErr(null);
    try {
      await api("/admin/services", {
        body: {
          ...(serviceId.trim() ? { id: Number(serviceId.trim()) } : {}),
          platform,
          category: category.trim(),
          name: name.trim(),
          rate_usd: r,
          min: minN,
          max: maxN,
          markup_pct: markupPct.trim() ? Number(markupPct.trim()) : null,
          refill,
          cancel,
          enabled: true,
        },
      });
      toast("Service added", "ok");
      onAdded();
    } catch (e) {
      if (e instanceof ApiError && typeof e.details?.message === "string") setErr(e.details.message);
      else fail(e);
      setBusy(false);
    }
  };

  const presets = CATEGORY_PRESETS[platform] ?? [];

  return (
    <Sheet title="Add service" sub="Add a service to any platform directly from Admin" onClose={onClose}>
      <label style={{ display: "grid", gap: "6px", fontSize: "12px", fontWeight: 600 }}>
        <span>Platform</span>
        <select value={platform} onChange={(e) => setPlatform(e.currentTarget.value)} style={selectStyle}>
          {FEATURED_PLATFORMS.map((p) => (
            <option key={p.slug} value={p.slug}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {presets.length ? (
        <div class="chips scroll" role="group" aria-label="Quick category presets">
          {presets.map((c) => (
            <Chip
              key={c}
              selected={category === c}
              onClick={() => {
                setCategory(c);
                if (!name.trim()) setName(`${c} - Standard`);
                setErr(null);
              }}
            >
              {c}
            </Chip>
          ))}
        </div>
      ) : null}
      <Field id="add-svc-cat" label="Category" placeholder="e.g. Instagram Likes" value={category} onInput={(v) => (setCategory(v), setErr(null))} />
      <Field id="add-svc-name" label="Service name" placeholder="e.g. X Followers - Real" value={name} onInput={(v) => (setName(v), setErr(null))} />
      <div class="grid2" style={{ gap: "10px" }}>
        <Field id="add-svc-rate" label="Cost per 1K ($)" inputMode="decimal" dir="ltr" value={rateUsd} onInput={(v) => setRateUsd(v.replace(/[^\d.]/g, ""))} />
        <Field id="add-svc-markup" label="Markup % (optional)" inputMode="decimal" dir="ltr" placeholder="Default" value={markupPct} onInput={(v) => setMarkupPct(v.replace(/[^\d.]/g, ""))} />
      </div>
      <div class="grid2" style={{ gap: "10px" }}>
        <Field id="add-svc-min" label="Min qty" inputMode="numeric" dir="ltr" value={min} onInput={(v) => setMin(v.replace(/\D/g, ""))} />
        <Field id="add-svc-max" label="Max qty" inputMode="numeric" dir="ltr" value={max} onInput={(v) => setMax(v.replace(/\D/g, ""))} />
      </div>
      <Field
        id="add-svc-id"
        label="External / API service ID (optional)"
        inputMode="numeric"
        dir="ltr"
        placeholder="Auto if empty"
        value={serviceId}
        onInput={(v) => setServiceId(v.replace(/\D/g, ""))}
        error={err}
      />
      <List>
        <Row toggle={{ on: refill, onChange: setRefill }} title="Refill supported" />
        <Row toggle={{ on: cancel, onChange: setCancel }} title="Cancel supported" />
      </List>
      <button type="button" class="btn sm" disabled={busy} onClick={submit}>
        {busy ? <span class="spin" aria-hidden="true" /> : null}
        Add service
      </button>
    </Sheet>
  );
}

function ServiceEditSheet({ s, onClose, onSaved }: { s: AdminServiceRow; onClose: () => void; onSaved: () => void }) {
  const [mode, setMode] = useState<"inherit" | "markup" | "fixed">(s.fixedRate !== null ? "fixed" : s.markupPct !== null ? "markup" : "inherit");
  const [markup, setMarkup] = useState(s.markupPct ?? s.markup);
  const rate = s.starsPerUsd;
  // The fixed price is typed in whole Stars per 1K; it is stored as micro-USD at today's Stars-per-$1 rate
  const [fixed, setFixed] = useState(String(s.fixedRate !== null ? shownStars(s.fixedRate, rate) : s.sellStars));
  const [fixedErr, setFixedErr] = useState<string | null>(null);
  const [name, setName] = useState(s.customName ?? "");
  const [busy, setBusy] = useState(false);
  const fixedStars = Math.floor(Number(fixed) || 0);
  // Rounded down so converting back (rounding up to whole Stars) lands on exactly the Stars typed
  const fixedMicro = rate > 0 ? Math.floor((fixedStars * 1e6) / rate) : 0;
  const preview = mode === "fixed" ? (fixedMicro > 0 ? fixedMicro : null) : mode === "markup" ? sellFor(s.cost, markup) : null;
  const previewStars = preview === null ? 0 : shownStars(preview, rate);
  const diff = priceDiff(s);

  const save = async () => {
    if (busy) return;
    if (mode === "fixed" && !(fixedMicro > 0)) {
      haptic.error();
      setFixedErr("Enter a whole number of Stars above 0");
      return;
    }
    setBusy(true);
    try {
      await api(`/admin/services/${s.id}`, {
        method: "PUT",
        body: {
          customName: name.trim() || null,
          markupPct: mode === "markup" ? markup : null,
          fixedRate: mode === "fixed" ? fixedMicro : null,
        },
      });
      invalidate();
      toast(`Service #${s.id} saved`, "ok");
      onSaved();
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };

  return (
    <Sheet
      title={`Service #${s.id}`}
      sub={s.name}
      onClose={onClose}
      footer={
        <button type="button" class="btn" disabled={busy} aria-busy={busy ? "true" : undefined} onClick={save}>
          {busy ? <span class="spin" aria-hidden="true" /> : null}
          Save
        </button>
      }
    >
      <dl class="card">
        <Kv label="API cost">
          <Num>{money(s.cost)}</Num> per 1K{diff ? <> · {diff}</> : null}
        </Kv>
        <Kv label="Sells now">
          <b>
            <Num>{starsText(s.sellStars)}</Num> per 1K
          </b>{" "}
          (≈ <Num>{money(s.sell)}</Num>)
        </Kv>
      </dl>
      <Field id="svc-name" label="Name shown to customers" value={name} onInput={setName} placeholder={s.name} help="Leave empty to use the API service name." />
      <Section header="Price">
        <Seg
          label="Price"
          value={mode}
          onChange={setMode}
          options={[
            ["inherit", "Default"],
            ["markup", "Own markup"],
            ["fixed", "Fixed price"],
          ]}
        />
        {mode === "markup" ? <MarkupEditor value={markup} onChange={setMarkup} /> : null}
        {mode === "fixed" ? (
          <Field
            id="svc-fixed"
            lead="⭐"
            trailing={<span class="field-trail">Stars per 1K</span>}
            inputMode="numeric"
            enterKeyHint="done"
            dir="ltr"
            value={fixed}
            error={fixedErr}
            onInput={(v) => {
              setFixed(v.replace(/\D/g, ""));
              setFixedErr(null);
            }}
          />
        ) : null}
        {preview === null ? (
          mode === "inherit" ? (
            <p class="note">Uses the category, platform or default markup.</p>
          ) : null
        ) : preview < s.cost ? (
          <Notice tone="error">
            <Num>{starsText(previewStars)}</Num> (≈ <Num>{money(preview)}</Num>) per 1K is below API cost of <Num>{money(s.cost)}</Num>. The service will be hidden from customers.
          </Notice>
        ) : (
          <p class="note">
            New price <Num>{starsText(previewStars)}</Num> / 1K · profit <Num>{money(preview - s.cost)}</Num> per 1K
          </p>
        )}
      </Section>
    </Sheet>
  );
}

// ---------------- Price changes ----------------

interface PriceChange {
  id: number;
  service_id: number;
  old_rate: number;
  new_rate: number;
  changed_at: number;
  name: string | null;
  platform: string | null;
  category: string | null;
}

function AdminChanges() {
  const [q, setQ] = useState("");
  const pg = usePaged<PriceChange>(`/admin/price-changes?q=${enc(q.trim())}`, q ? 300 : 0);
  const list = pg.items;
  return (
    <Page back="/admin" title="Price changes" sub="API cost changes found by the automatic sync">
      <SearchField value={q} onInput={setQ} placeholder="Service name or ID" />
      {pg.err && !list ? (
        <ErrorState error={pg.err} onRetry={pg.reload} />
      ) : !list ? (
        <SkeletonList rows={6} lead="logo" />
      ) : list.length ? (
        <>
          <List stagger>
            {list.map((c) => {
              const d = c.old_rate ? ((c.new_rate - c.old_rate) / c.old_rate) * 100 : 0;
              return (
                <Row
                  key={c.id}
                  wrap
                  lead={<PlatformLogo slug={c.platform ?? ""} size={36} radius={10} />}
                  title={c.name ?? `Service #${c.service_id}`}
                  meta={
                    <>
                      <Num>#{c.service_id}</Num> ·{" "}
                      <Num>
                        {money(c.old_rate)} → {money(c.new_rate)}
                      </Num>{" "}
                      · {dateTime(c.changed_at)}
                    </>
                  }
                  value={
                    <span class={`status ${d > 0 ? "st-cancel" : d < 0 ? "st-done" : "st-pending"}`}>
                      <Num>{delta(d)}</Num>
                    </span>
                  }
                  chevron={false}
                />
              );
            })}
          </List>
          <ShowMore next={pg.next} busy={pg.busy} onClick={pg.more} />
        </>
      ) : q.trim() ? (
        <EmptyState compact art="search" title="No price changes found" body="Try a service name or ID." />
      ) : (
        <EmptyState compact art="search" title="No price changes yet" body="They appear here after each sync." />
      )}
    </Page>
  );
}

// ---------------- bKash (BDT ৳) ----------------

interface BkashTxRow {
  id: number;
  user_id: number;
  first_name: string | null;
  username: string | null;
  amount_bdt: number;
  amount_usd: number;
  bdt_per_usd: number;
  mode: string;
  status: string;
  trx_id: string | null;
  sender_number: string | null;
  note: string | null;
  created_at: number;
  paid_at: number | null;
}

const BKASH_FILTERS: [string, string][] = [
  ["", "All"],
  ["pending", "Pending"],
  ["paid", "Paid"],
  ["rejected", "Rejected"],
  ["failed", "Failed"],
];

function AdminBkash() {
  const [status, setStatus] = useState("pending");
  const [q, setQ] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);
  const res = useAsync(() => api<{ items: BkashTxRow[] }>(`/admin/bkash?status=${enc(status)}&q=${enc(q.trim())}`), [status, q]);

  const act = async (id: number, action: "approve" | "reject") => {
    if (busyId !== null) return;
    if (action === "reject" && !(await confirmDialog(`Reject bKash payment #${id}?`, "Reject", "Cancel", true))) return;
    setBusyId(id);
    try {
      await api(`/admin/bkash/${id}/${action}`, { method: "POST", body: {} });
      toast(action === "approve" ? `Payment #${id} approved & credited` : `Payment #${id} rejected`, "ok");
      res.reload();
    } catch (e) {
      fail(e);
    }
    setBusyId(null);
  };

  return (
    <Page back="/admin" title="bKash (BDT ৳)" sub="Approve or reject bKash top-up transactions">
      <div class="chips scroll" role="group" aria-label="Filter bKash payments">
        {BKASH_FILTERS.map(([v, l]) => (
          <Chip key={v} selected={status === v} onClick={() => setStatus(v)}>
            {l}
          </Chip>
        ))}
      </div>
      <SearchField value={q} onInput={setQ} placeholder="TrxID, phone number, user ID or #" />
      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <a href="#/admin/settings" class="btn sm soft">
          bKash settings
        </a>
      </div>
      <Loader res={res} skeleton={<SkeletonList rows={5} lead="none" />}>
        {({ items }) =>
          items.length ? (
            <List stagger>
              {items.map((r) => (
                <Row
                  key={r.id}
                  wrap
                  title={
                    <>
                      <Num>৳{r.amount_bdt}</Num> · <Num>{money(r.amount_usd)}</Num>
                    </>
                  }
                  meta={
                    <>
                      #{r.id} · {r.first_name ?? `User ${r.user_id}`}
                      {r.username ? ` @${r.username}` : ""} (ID {r.user_id})
                      <br />
                      {r.trx_id ? `TrxID: ${r.trx_id}` : `Mode: ${r.mode}`}
                      {r.sender_number ? ` · ${r.sender_number}` : ""} · {dateTime(r.created_at)}
                      {r.note ? ` · ${r.note}` : ""}
                    </>
                  }
                  control={
                    r.status === "pending" ? (
                      <div style={{ display: "flex", gap: "6px" }}>
                        <Chip tint disabled={busyId === r.id} onClick={() => act(r.id, "approve")}>
                          Approve
                        </Chip>
                        <Chip disabled={busyId === r.id} onClick={() => act(r.id, "reject")}>
                          Reject
                        </Chip>
                      </div>
                    ) : (
                      <span class={`status ${r.status === "paid" ? "st-done" : "st-cancel"}`}>{r.status}</span>
                    )
                  }
                />
              ))}
            </List>
          ) : (
            <EmptyState compact art="search" title="No bKash transactions" body="Switch filter or enable bKash in Settings." />
          )
        }
      </Loader>
    </Page>
  );
}

// ---------------- Payments ----------------

interface PaymentRow {
  id: number;
  user_id: number;
  stars: number;
  amount: number;
  status: string;
  order_id: number | null;
  paid_at: number | null;
  first_name: string | null;
  username: string | null;
}

const PAY_FILTERS: [string, string][] = [
  ["", "All"],
  ["paid", "Paid"],
  ["refunded", "Refunded"],
];

function AdminPayments() {
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const pg = usePaged<PaymentRow, { totals: { stars: number; amount: number }; starsPerUsd: number }>(`/admin/payments?status=${enc(status)}&q=${enc(q.trim())}`, q ? 300 : 0);
  const list = pg.items;
  const totals = pg.extra?.totals;
  const [refunding, setRefunding] = useState<number | null>(null);
  const refund = async (p: PaymentRow) => {
    haptic.warn();
    const ok = await confirmDialog(`Refund ${starsText(p.stars)} to ${p.first_name ?? p.user_id}? ${money(p.amount)} (${usdStars(p.amount)}) is taken from their balance.`, "Refund", "Cancel", true);
    if (!ok) return;
    setRefunding(p.id);
    try {
      await api(`/admin/payments/${p.id}/refund`, { method: "POST" });
      toast("Refunded", "ok");
      pg.reload();
    } catch (e) {
      fail(e);
    }
    setRefunding(null);
  };
  return (
    <Page back="/admin" title="Payments" sub="Telegram Stars">
      {totals ? (
        <div class="grid2 stagger">
          <Stat label="Stars received">
            <Num>{starsText(totals.stars)}</Num>
          </Stat>
          <Stat label="Credited (USD)">
            <Num>{money(totals.amount)}</Num>
          </Stat>
        </div>
      ) : !pg.err ? (
        <Skeleton h={76} radius={16} />
      ) : null}
      <div class="chips scroll" role="group" aria-label="Filter by status">
        {PAY_FILTERS.map(([v, l]) => (
          <Chip
            key={v}
            selected={status === v}
            onClick={() => {
              if (status === v) return;
              pg.reset();
              setStatus(v);
            }}
          >
            {l}
          </Chip>
        ))}
      </div>
      <SearchField value={q} onInput={setQ} placeholder="Payment ID, user ID, @username or charge ID" />
      {pg.err && !list ? (
        <ErrorState error={pg.err} onRetry={pg.reload} />
      ) : !list ? (
        <SkeletonList rows={5} />
      ) : (
        <Section footer={list.length ? "A refund is possible while the user still has that much unspent balance." : undefined}>
          {list.length ? (
            <>
              <List stagger>
                {list.map((p) => (
                  <Row
                    key={p.id}
                    icon="star"
                    plate="var(--cream)"
                    title={`${p.first_name ?? p.user_id}${p.username ? ` @${p.username}` : ""}`}
                    meta={
                      <>
                        <Num>{starsText(p.stars)}</Num> · <Num>{money(p.amount)}</Num>
                        {p.order_id ? (
                          <>
                            {" "}
                            · order <Num>#{p.order_id}</Num>
                          </>
                        ) : null}
                        {p.paid_at ? ` · ${dateTime(p.paid_at)}` : ""}
                      </>
                    }
                    control={
                      p.status === "paid" ? (
                        <Chip label={`Refund ${p.first_name ?? p.user_id}`} disabled={refunding === p.id} onClick={() => refund(p)}>
                          Refund
                        </Chip>
                      ) : (
                        <span class="status st-cancel">Refunded</span>
                      )
                    }
                  />
                ))}
              </List>
              <ShowMore next={pg.next} busy={pg.busy} onClick={pg.more} />
            </>
          ) : (
            <EmptyState compact art="wallet" title={q.trim() || status ? "No payments found" : "No payments yet."} body={q.trim() || status ? "Try another filter or search." : undefined} />
          )}
        </Section>
      )}
    </Page>
  );
}

// ---------------- Referrals ----------------

interface RefPerson {
  first: string | null;
  last: string | null;
  user: string | null;
}
interface RefTopRow {
  id: number;
  first_name: string | null;
  last_name: string | null;
  username: string | null;
  invited: number;
  joined: number;
  earned: number;
}
interface RefRecentRow {
  referred_id: number;
  referrer_id: number;
  status: "pending" | "rewarded" | "capped";
  reward: number;
  created_at: number;
  rewarded_at: number | null;
  f_first: string | null;
  f_last: string | null;
  f_user: string | null;
  r_first: string | null;
  r_last: string | null;
  r_user: string | null;
}
interface RefData {
  totals: { invited: number; joined: number; rewarded: number; pending: number; capped: number; paid: number; todayInvited: number; todayPaid: number };
  top: RefTopRow[];
  recent: RefRecentRow[];
  next: number | null;
  settings: { enabled: boolean; rewardStars: number; dailyCap: number; starsPerUsd: number };
}

const refName = (id: number, p: RefPerson) => {
  const n = `${p.first ?? ""} ${p.last ?? ""}`.trim();
  return n || (p.user ? `@${p.user}` : `User ${id}`);
};
const REF_STATUS: Record<RefRecentRow["status"], [string, string]> = {
  pending: ["Waiting", "st-pending"],
  rewarded: ["Paid", "st-done"],
  capped: ["Daily limit", "st-cancel"],
};

function AdminReferrals() {
  const [q, setQ] = useState("");
  const [data, setData] = useState<RefData | null>(null);
  const [more, setMore] = useState<RefRecentRow[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const url = (before?: number) => `/admin/referrals?q=${enc(q.trim())}${before ? `&before=${before}` : ""}`;
  const load = () => {
    const n = ++seq.current;
    setErr(null);
    api<RefData>(url()).then(
      (r) => {
        if (n !== seq.current) return;
        setData(r);
        setMore([]);
        setNext(r.next);
      },
      (e) => n === seq.current && setErr(e),
    );
  };
  useEffect(() => {
    const id = setTimeout(load, q ? 300 : 0);
    return () => clearTimeout(id);
  }, [q]);
  const showMore = async () => {
    if (!next || busy) return;
    const n = seq.current;
    setBusy(true);
    try {
      const r = await api<RefData>(url(next));
      if (n === seq.current) {
        setMore((m) => [...m, ...r.recent]);
        setNext(r.next);
      }
    } catch (e) {
      fail(e);
    }
    setBusy(false);
  };
  const recent = data ? [...data.recent, ...more] : [];
  return (
    <Page back="/admin" title="Referrals" sub="Friends invited with a link">
      {err && !data ? (
        <ErrorState error={err} onRetry={load} />
      ) : !data ? (
        <>
          <Skeleton h={76} radius={16} />
          <Skeleton h={76} radius={16} />
          <SkeletonList rows={5} lead="none" />
        </>
      ) : (
        <>
          <div class="grid3 stagger">
            <Stat label="Invited">
              <Num>{num(data.totals.invited)}</Num>
            </Stat>
            <Stat label="Joined">
              <Num>{num(data.totals.joined)}</Num>
            </Stat>
            <Stat
              label="Paid out"
              ok
              sub={
                <>
                  <Num>{money(data.totals.paid)}</Num>
                </>
              }
            >
              <Num>{balStars(data.totals.paid)}</Num>
            </Stat>
            <Stat label="Waiting">
              <Num>{num(data.totals.pending)}</Num>
            </Stat>
            <Stat label="Over daily limit">
              <Num>{num(data.totals.capped)}</Num>
            </Stat>
            <Stat label={`Today · ${balStars(data.totals.todayPaid)} paid`}>
              <Num>{num(data.totals.todayInvited)}</Num>
            </Stat>
          </div>

          <SearchField value={q} onInput={setQ} placeholder="Name, @username or Telegram ID" />

          <Section header="Top referrers">
            {data.top.length ? (
              <List stagger>
                {data.top.map((t) => (
                  <Row
                    key={t.id}
                    title={refName(t.id, { first: t.first_name, last: t.last_name, user: t.username })}
                    meta={`${t.username ? `@${t.username} · ` : ""}${num(t.invited)} invited · ${num(t.joined)} joined`}
                    value={<Num>{balStars(t.earned)}</Num>}
                    onClick={() => setQ(String(t.id))}
                  />
                ))}
              </List>
            ) : (
              <EmptyState compact art="search" title="No referrers yet" />
            )}
          </Section>

          <Section
            header="Recent referrals"
            footer={`A referral counts when a new user opens the bot from a link, picks a language, joins the update channel (confirmed by Telegram) and reaches the home screen. ${
              data.settings.enabled ? `Reward ${starsText(data.settings.rewardStars)} (≈ ${money(Math.round((data.settings.rewardStars * 1e6) / data.settings.starsPerUsd))}), at most ${num(data.settings.dailyCap)} paid per referrer per day.` : "The referral program is currently off."
            }`}
          >
            {recent.length ? (
              <>
                <List stagger>
                  {recent.map((r) => {
                    const [label, cls] = REF_STATUS[r.status];
                    return (
                      <Row
                        key={r.referred_id}
                        title={`${refName(r.referred_id, { first: r.f_first, last: r.f_last, user: r.f_user })} ← ${refName(r.referrer_id, { first: r.r_first, last: r.r_last, user: r.r_user })}`}
                        meta={
                          <>
                            <span class={`status ${cls}`}>{label}</span>
                            {r.status === "rewarded" ? (
                              <>
                                {" "}
                                <Num>{usdStars(r.reward)}</Num>
                              </>
                            ) : null}{" "}
                            · {dateTime(r.rewarded_at ?? r.created_at)}
                          </>
                        }
                        onClick={() => setQ(String(r.referrer_id))}
                      />
                    );
                  })}
                </List>
                {next ? (
                  <Chip label="Show more" disabled={busy} onClick={showMore}>
                    {busy ? "Loading…" : "Show more"}
                  </Chip>
                ) : null}
              </>
            ) : (
              <EmptyState compact art="search" title="No referrals found" body={q.trim() ? "Try a name, @username or Telegram ID." : undefined} />
            )}
          </Section>
        </>
      )}
    </Page>
  );
}

// ---------------- Users ----------------

interface UserRow {
  id: number;
  first_name: string;
  last_name: string;
  username: string | null;
  balance: number;
  banned: number;
  orders: number;
  paid: number;
  last_seen_at: number;
}

const fullName = (u: UserRow) => `${u.first_name} ${u.last_name}`.trim() || `User ${u.id}`;

function AdminUsers() {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState<UserRow | null>(null);
  const [adding, setAdding] = useState(false);
  const [owners, setOwners] = useState<Owners>({ env: [], added: [] });
  const pg = usePaged<UserRow>(`/admin/users?q=${enc(q.trim())}`, q ? 300 : 0);
  const list = pg.items;

  useEffect(() => {
    api<{ owners?: Owners }>("/admin/settings").then((d) => {
      if (d.owners) setOwners(d.owners);
    }, () => undefined);
  }, []);

  const isUserAdmin = (id: number) => owners.env.includes(id) || owners.added.includes(id);

  return (
    <Page
      back="/admin"
      title="Users"
      overlay={
        adding ? (
          <AddUserSheet
            onClose={() => setAdding(false)}
            onAdded={() => {
              setAdding(false);
              pg.reload();
            }}
          />
        ) : sel ? (
          <UserSheet
            u={sel}
            owners={owners}
            onOwnersChanged={setOwners}
            onClose={() => setSel(null)}
            onSaved={() => (setSel(null), pg.reload())}
            onChanged={pg.reload}
          />
        ) : null
      }
    >
      <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
        <div style={{ flex: 1 }}>
          <SearchField value={q} onInput={setQ} placeholder="Name, @username or Telegram ID" />
        </div>
        <button type="button" class="btn sm soft" onClick={() => setAdding(true)}>
          + Add user
        </button>
      </div>
      {pg.err && !list ? (
        <ErrorState error={pg.err} onRetry={pg.reload} />
      ) : !list ? (
        <SkeletonList rows={6} lead="none" />
      ) : list.length ? (
        <>
          <List stagger>
            {list.map((u) => (
              <Row
                key={u.id}
                title={fullName(u)}
                meta={`${u.username ? `@${u.username} · ` : ""}ID ${u.id}${isUserAdmin(u.id) ? " · admin" : ""} · ${plural(u.orders, "order")} · paid ${balStars(u.paid)}${u.banned ? " · blocked" : ""}`}
                value={<Num>{balStars(u.balance)}</Num>}
                onClick={() => setSel(u)}
              />
            ))}
          </List>
          <ShowMore next={pg.next} busy={pg.busy} onClick={pg.more} />
        </>
      ) : (
        <EmptyState compact art="search" title="No users found" body={q.trim() ? "Try a name, @username or Telegram ID." : undefined} />
      )}
    </Page>
  );
}

function AddUserSheet({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [id, setId] = useState("");
  const [firstName, setFirstName] = useState("");
  const [username, setUsername] = useState("");
  const [stars, setStars] = useState("");
  const [note, setNote] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const uid = Number(id.trim());
    if (!Number.isSafeInteger(uid) || uid <= 0) {
      haptic.error();
      setErr("Enter a valid positive Telegram user ID.");
      return;
    }
    const bal = stars.trim() ? Number(stars.trim()) : 0;
    if (!Number.isInteger(bal) || bal < 0) {
      haptic.error();
      setErr("Starting balance must be a whole number of Stars.");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await api("/admin/users", {
        body: {
          id: uid,
          first_name: firstName.trim(),
          username: username.trim().replace(/^@/, ""),
          balance_stars: bal,
          note: note.trim(),
        },
      });
      toast("User added", "ok");
      onAdded();
    } catch (e) {
      if (e instanceof ApiError && e.code === "USER_EXISTS") setErr("That user ID already exists.");
      else fail(e);
      setBusy(false);
    }
  };

  return (
    <Sheet title="Add user" sub="Create a user entry manually by Telegram ID" onClose={onClose}>
      <Field
        id="add-user-id"
        label="Telegram user ID"
        inputMode="numeric"
        dir="ltr"
        placeholder="e.g. 123456789"
        value={id}
        error={err}
        onInput={(v) => {
          setId(v.replace(/\D/g, ""));
          setErr(null);
        }}
      />
      <Field id="add-user-name" label="First name (optional)" value={firstName} onInput={setFirstName} placeholder="Name" />
      <Field id="add-user-username" label="Username (optional)" dir="ltr" value={username} onInput={setUsername} placeholder="@username" />
      <Field
        id="add-user-stars"
        label="Starting balance in Stars (optional)"
        lead="⭐"
        inputMode="numeric"
        dir="ltr"
        placeholder="0"
        value={stars}
        onInput={(v) => setStars(v.replace(/\D/g, ""))}
      />
      <Field id="add-user-note" label="Note (optional)" value={note} onInput={setNote} placeholder="Reason / reference" />
      <button type="button" class="btn sm" disabled={busy || !id.trim()} onClick={submit}>
        {busy ? <span class="spin" aria-hidden="true" /> : null}
        Add user
      </button>
    </Sheet>
  );
}

function UserSheet({
  u,
  owners,
  onOwnersChanged,
  onClose,
  onSaved,
  onChanged,
}: {
  u: UserRow;
  owners: Owners;
  onOwnersChanged: (o: Owners) => void;
  onClose: () => void;
  onSaved: () => void;
  onChanged: () => void;
}) {
  const name = fullName(u);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [amountErr, setAmountErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(!!u.banned);
  const isEnvOwner = owners.env.includes(u.id);
  const [isAdmin, setIsAdmin] = useState(isEnvOwner || owners.added.includes(u.id));
  const adjust = async (sign: 1 | -1) => {
    const v = Number(amount);
    if (!Number.isInteger(v) || !(v > 0)) {
      haptic.error();
      setAmountErr("Enter a whole number of Stars above 0");
      return;
    }
    setBusy(true);
    try {
      await api(`/admin/users/${u.id}/balance`, { body: { amount: sign * v, note: note.trim() || "admin" } });
      const stars = starsText(v);
      toast(sign > 0 ? `Added ${stars} to ${name}` : `Removed ${stars} from ${name}`, "ok");
      onSaved();
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  const toggleAdmin = async (v: boolean) => {
    if (isEnvOwner) {
      toast("This admin is fixed in OWNER_IDS on the host.", "error");
      return;
    }
    setIsAdmin(v);
    try {
      const r = await api<{ ok: boolean; owners: Owners }>(`/admin/users/${u.id}/admin`, { body: { admin: v } });
      onOwnersChanged(r.owners);
      toast(v ? `${name} is now an admin` : `Removed admin from ${name}`, "ok");
      onChanged();
    } catch (e) {
      setIsAdmin(!v);
      fail(e);
    }
  };
  const block = async (v: boolean) => {
    if (v) {
      haptic.warn();
      if (!(await confirmDialog(`Block ${name}? They won't be able to open the app.`, "Block", "Cancel", true))) return;
    }
    setBlocked(v);
    try {
      await api(`/admin/users/${u.id}/ban`, { body: { banned: v } });
      onChanged();
    } catch (e) {
      setBlocked(!v);
      fail(e);
    }
  };
  return (
    <Sheet title={name} sub={`${u.username ? `@${u.username} · ` : ""}ID ${u.id}`} onClose={onClose}>
      <dl class="card">
        <Kv label="Balance">
          <b>
            <Num>{balStars(u.balance)}</Num>
          </b>
          {" · "}
          <Num>{money(u.balance)}</Num>
        </Kv>
        <Kv label="Orders">{num(u.orders)}</Kv>
        <Kv label="Paid with Stars">
          <Num>{money(u.paid)}</Num>
        </Kv>
        <Kv label="Last seen">{dateTime(u.last_seen_at)}</Kv>
      </dl>
      <Field
        id="user-adjust"
        label="Adjust balance (Stars)"
        lead="⭐"
        inputMode="numeric"
        enterKeyHint="done"
        dir="ltr"
        placeholder="0"
        value={amount}
        error={amountErr}
        onInput={(v) => {
          setAmount(v.replace(/\D/g, ""));
          setAmountErr(null);
        }}
      />
      <Field id="user-adjust-note" label="Note (optional)" placeholder="e.g. bonus / refund" value={note} onInput={setNote} />
      <div class="grid2">
        <button type="button" class="btn sm danger" disabled={busy} onClick={() => adjust(-1)}>
          Remove
        </button>
        <button type="button" class="btn sm" disabled={busy} onClick={() => adjust(1)}>
          Add
        </button>
      </div>
      <List>
        <Row
          toggle={{ on: isAdmin, onChange: toggleAdmin }}
          title="Admin access"
          meta={isEnvOwner ? "Set on the host (OWNER_IDS)" : "Can manage API, pricing, users and settings"}
        />
        <Row toggle={{ on: blocked, onChange: block }} title="Block this user" meta="Blocked users can't open the app" />
      </List>
    </Sheet>
  );
}

// ---------------- Orders ----------------

type AdminOrder = OrderView & { npOrderId: number | null; cost: number | null; rate: number | null; userId: number; userName: string; username: string | null; error: string | null };

const ORDER_FILTERS: [string, string][] = [
  ["", "All"],
  ["open", "Open"],
  ["completed", "Completed"],
  ["partial", "Partial"],
  ["cancelled", "Canceled"],
  ["failed", "Failed"],
];

function AdminOrders() {
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const pg = usePaged<AdminOrder, { starsPerUsd: number }>(`/admin/orders?status=${enc(status)}&q=${enc(q.trim())}`, q ? 300 : 0);
  const list = pg.items;
  return (
    <Page back="/admin" title="All orders">
      <div class="chips scroll" role="group" aria-label="Filter by status">
        {ORDER_FILTERS.map(([v, l]) => (
          <Chip
            key={v}
            selected={status === v}
            onClick={() => {
              if (status === v) return;
              pg.reset();
              setStatus(v);
            }}
          >
            {l}
          </Chip>
        ))}
      </div>
      <SearchField value={q} onInput={setQ} placeholder="Order #, API #, user ID or link" />
      {pg.err ? (
        <ErrorState error={pg.err} onRetry={pg.reload} />
      ) : !list ? (
        <SkeletonList rows={5} lead="logo" />
      ) : list.length ? (
        <>
          <List stagger>
            {list.map((o) => {
              const paid = o.charge - o.refund;
              return (
                <Row
                  key={o.id}
                  wrap
                  lead={<PlatformLogo slug={o.platform} size={36} radius={10} />}
                  title={o.serviceName}
                  meta={
                    <>
                      internal <Num>#{o.id}</Num>
                      {o.npOrderId ? (
                        <>
                          {" "}
                          · API <Num>#{o.npOrderId}</Num>
                        </>
                      ) : null}{" "}
                      · {o.userName}
                      {o.username ? ` @${o.username}` : ""} · <Num>{num(o.quantity)}</Num> · {dateTime(o.createdAt)}
                      <br />
                      Paid <Num>{usdStars(paid)}</Num> (<Num>{money(paid)}</Num>) · cost {o.cost !== null ? <Num>{money(o.cost)}</Num> : "—"}
                      {o.cost !== null ? (
                        <>
                          {" "}
                          · profit <Num>{money(paid - o.cost)}</Num>
                        </>
                      ) : null}
                      {o.error ? ` · ${o.error}` : ""}
                    </>
                  }
                  control={<StatusPill status={o.status} />}
                />
              );
            })}
          </List>
          <ShowMore next={pg.next} busy={pg.busy} onClick={pg.more} />
        </>
      ) : (
        <EmptyState compact art="orders" title="No orders" body={q.trim() || status ? "Try another filter or search." : undefined} />
      )}
    </Page>
  );
}

// ---------------- Settings ----------------

interface AdminSettingsData {
  default_markup_pct: number;
  stars_per_usd: number;
  min_topup_stars: number;
  max_topup_stars: number;
  bkash_enabled: number;
  bdt_per_usd: number;
  min_topup_bdt: number;
  max_topup_bdt: number;
  bkash_mode: "trx" | "checkout";
  bkash_number: string;
  bkash_auto_approve: number;
  bkash_sandbox: number;
  bkash_app_key: string;
  bkash_app_secret: string;
  bkash_username: string;
  bkash_password: string;
  sync_enabled: number;
  sync_every_hours: number;
  auto_enable_new: number;
  only_timed: number;
  low_balance: number;
  support_username: string;
  channel_url: string;
  channel_id: string;
  channel_gate: number;
  referral_enabled: number;
  referral_reward_stars: number;
  referral_daily_cap: number;
  terms_text: string;
  last_sync_at: number;
  last_sync_summary: Overview["lastSync"];
  sync: { running: boolean; page: number; totalPages: number };
  webhook_connected: boolean;
  app_url: string;
  bot_username: string;
  key_hint: string | null;
  notpanel_key_source?: "env" | "saved";
  api_url?: string;
  api_url_saved?: string;
  api_url_source?: "env" | "saved" | "default";
  owners?: Owners;
}

/**
 * What's wrong with a settings value, in plain words (same rules as the server's PUT /admin/settings), or null.
 * `v` is the settings with the unsaved changes applied.
 */
function settingProblem(key: string, v: AdminSettingsData): string | null {
  const whole = (n: number) => Number.isInteger(n);
  switch (key) {
    case "stars_per_usd":
      return v.stars_per_usd >= 1 && v.stars_per_usd <= 1000 ? null : "Stars per $1 must be between 1 and 1,000.";
    case "min_topup_stars":
    case "max_topup_stars":
      if (!whole(v.min_topup_stars) || v.min_topup_stars < 1) return "Smallest top-up must be at least 1 ⭐.";
      if (!whole(v.max_topup_stars) || v.max_topup_stars > MAX_STARS_PER_PAYMENT)
        return `Largest top-up can be at most ${num(MAX_STARS_PER_PAYMENT)} ⭐ (Telegram's limit for one Stars payment).`;
      return v.max_topup_stars >= v.min_topup_stars ? null : "Largest top-up must be at least the smallest top-up.";
    case "referral_reward_stars":
      return whole(v.referral_reward_stars) && v.referral_reward_stars >= 0 && v.referral_reward_stars <= 100
        ? null
        : "Reward per friend must be a whole number from 0 to 100 ⭐.";
    case "referral_daily_cap":
      return v.referral_daily_cap >= 0 && v.referral_daily_cap <= 10_000 ? null : "Max paid referrals per day must be between 0 and 10,000.";
    case "sync_every_hours":
      return v.sync_every_hours >= 1 && v.sync_every_hours <= 168 ? null : "Check every must be between 1 and 168 hours.";
    case "low_balance":
      return v.low_balance >= 0 ? null : "The balance alert can't be negative.";
    case "channel_url":
      return !v.channel_url || /^https:\/\/t\.me\//.test(v.channel_url) ? null : "Channel link must start with https://t.me/";
    case "channel_id":
      return !v.channel_id || /^-100\d{5,}$/.test(v.channel_id) ? null : "Channel ID must look like -1001234567890.";
    default:
      return null;
  }
}

type NumKey = "default_markup_pct" | "stars_per_usd" | "min_topup_stars" | "max_topup_stars" | "bdt_per_usd" | "min_topup_bdt" | "max_topup_bdt" | "low_balance" | "referral_reward_stars" | "referral_daily_cap";
const USD_KEYS: NumKey[] = ["low_balance"];

function AdminSettings() {
  const res = useAsync(() => api<AdminSettingsData>("/admin/settings"), []);
  const [draft, setDraft] = useState<Partial<AdminSettingsData>>({});
  // What the number fields show while typing ("1." must survive until the next digit).
  const [texts, setTexts] = useState<Partial<Record<NumKey, string>>>({});
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const s = res.data ? { ...res.data, ...draft } : null;
  const dirty = !!res.data && (Object.keys(draft) as (keyof AdminSettingsData)[]).some((k) => draft[k] !== res.data![k]);

  // Watch a running sync
  useEffect(() => {
    if (!res.data?.sync.running) return;
    const id = setInterval(() => api<AdminSettingsData>("/admin/settings").then(res.set, () => undefined), 5000);
    return () => clearInterval(id);
  }, [res.data?.sync.running]);

  const set = <K extends keyof AdminSettingsData>(k: K, v: AdminSettingsData[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const save = async () => {
    if (!res.data) return;
    // Say exactly what's wrong instead of a generic error
    const next = { ...res.data, ...draft };
    const problem = Object.keys(draft).map((k) => settingProblem(k, next)).find(Boolean);
    if (problem) {
      toast(problem, "error");
      return;
    }
    setBusy(true);
    try {
      await api("/admin/settings", { method: "PUT", body: draft });
      invalidate();
      // The app converts USD to Stars with the rate from /me
      if (draft.stars_per_usd !== undefined) void refreshMe().catch(() => {});
      res.set({ ...res.data, ...draft });
      setDraft({});
      setTexts({});
      toast("Settings saved", "ok");
      res.reload();
    } catch (e) {
      const key = e instanceof ApiError && e.code === "INVALID_VALUE" ? String(e.details?.key ?? "") : "";
      const problem = key ? settingProblem(key, { ...res.data, ...draft }) : null;
      if (problem || key) toast(problem ?? `That value isn't allowed (${key}).`, "error");
      else fail(e);
    }
    setBusy(false);
  };
  const syncNow = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const r = await api<{ running: boolean }>("/admin/sync", { method: "POST" });
      toast(r.running ? "Sync started. It runs in the background." : "Sync complete!", "ok");
      res.reload();
    } catch (e) {
      if (e instanceof ApiError && typeof e.details?.message === "string") toast(`Sync failed: ${e.details.message}`, "error");
      else fail(e);
    }
    setSyncing(false);
  };
  const [previewing, setPreviewing] = useState(false);
  const previewMessages = async () => {
    if (previewing) return;
    setPreviewing(true);
    try {
      const r = await api<{ sent: number }>("/admin/preview-messages", { body: {} });
      toast(`Sent ${r.sent} message previews to your chat with the bot`, "ok");
    } catch (e) {
      fail(e);
    }
    setPreviewing(false);
  };
  const reconnect = async () => {
    if (connecting) return;
    setConnecting(true);
    try {
      const r = await api<{ bot: string; notpanelWebhook: true | string }>("/admin/connect", { method: "POST" });
      // Command menu, About text and description in every language, in batches
      for (let batch: number | null = 0; batch !== null; ) batch = (await api<{ next: number | null }>(`/admin/bot-texts/${batch}`, { method: "POST" })).next;
      if (r.notpanelWebhook === true) toast(`Connected @${r.bot} and API updates`, "ok");
      else toast(`Bot connected; API webhook: ${r.notpanelWebhook}`);
      res.reload();
    } catch (e) {
      fail(e);
    }
    setConnecting(false);
  };

  const numInput = (k: NumKey, id: string) => {
    const usd = USD_KEYS.includes(k);
    const shown = texts[k] ?? (usd ? String(s![k] / 1e6) : String(s![k]));
    return (
      <input
        id={id}
        inputMode={usd ? "decimal" : "numeric"}
        enterKeyHint="done"
        dir="ltr"
        autoComplete="off"
        // Hug the digits so the "$" sits right next to them (the field is end-aligned).
        size={Math.max(1, shown.length)}
        value={shown}
        onInput={(e) => {
          const raw = e.currentTarget.value.replace(usd ? /[^\d.]/g : /\D/g, "");
          setTexts((t) => ({ ...t, [k]: raw }));
          set(k, usd ? Math.round((Number(raw) || 0) * 1e6) : Number(raw) || 0);
        }}
      />
    );
  };

  const sum = s?.last_sync_summary;
  const lastLine = s?.last_sync_at
    ? `Last: ${dateTime(s.last_sync_at)}${sum?.error ? ` · ${sum.error}` : sum?.unchanged ? " · no changes" : sum ? ` · ${plural(sum.total, "service")}` : ""}`
    : "Never synced";

  return (
    <Page back="/admin" title="Settings & connection" main={dirty ? { text: "Save", onClick: save, progress: busy } : null}>
      {!s ? (
        res.error ? (
          <ErrorState error={res.error} onRetry={res.reload} />
        ) : (
          <>
            <SkeletonList rows={3} lead="none" />
            <SkeletonList rows={5} lead="none" />
          </>
        )
      ) : (
        <>
          {dirty ? (
            <Section>
              <Notice tone="warn">You have unsaved settings changes.</Notice>
              <div class="grid2">
                <button
                  type="button"
                  class="btn sm soft"
                  disabled={busy}
                  onClick={() => {
                    setDraft({});
                    setTexts({});
                  }}
                >
                  Discard
                </button>
                <button type="button" class="btn sm" disabled={busy} aria-busy={busy ? "true" : undefined} onClick={save}>
                  {busy ? <span class="spin" aria-hidden="true" /> : null}
                  Save settings
                </button>
              </div>
            </Section>
          ) : null}
          <Section header="Telegram Stars" footer="Telegram pays out roughly $0.013 per Star, so 77 Stars per $1 is about break-even. Your markup is the profit. Top-ups are whole Stars, at most 10,000 per payment (Telegram's limit). Money is kept in USD; Stars are only how users see it. Changing the rate re-prices everything: every price, balance and past amount is shown at the new rate (100 ⭐ bought at 77 shows as 130 ⭐ at 100).">
            <dl class="card">
              <Kv label="Default markup (%)" id="set-markup">
                <Num>{numInput("default_markup_pct", "set-markup")} %</Num>
              </Kv>
              <Kv label="Stars per $1 (sets prices)" id="set-stars">
                {numInput("stars_per_usd", "set-stars")}
              </Kv>
              <Kv label="Smallest top-up" id="set-min">
                <Num>
                  {numInput("min_topup_stars", "set-min")} ⭐
                </Num>
              </Kv>
              <Kv label="Largest top-up" id="set-max">
                <Num>
                  {numInput("max_topup_stars", "set-max")} ⭐
                </Num>
              </Kv>
            </dl>
          </Section>

          <Section
            header="bKash (Bangla Taka ৳)"
            footer="Enable bKash so users can add funds in BDT (৳) alongside Telegram Stars. Use 'Send Money + TrxID' for personal/merchant numbers or 'Auto Checkout API' for automatic bKash Tokenized Checkout."
          >
            <List>
              <Row
                toggle={{ on: !!s.bkash_enabled, onChange: (v) => set("bkash_enabled", v ? 1 : 0) }}
                wrap
                title="Enable bKash (BDT ৳) payments"
                meta="Shows the bKash tab on the Add funds screen"
              />
              <Row
                toggle={{ on: !!s.bkash_auto_approve, onChange: (v) => set("bkash_auto_approve", v ? 1 : 0) }}
                wrap
                title="Auto-approve TrxID submissions"
                meta="Off (recommended): approve pending TrxIDs in Admin → bKash"
              />
            </List>
            <dl class="card">
              <Kv label="BDT per $1" id="set-bdt-rate">
                <Num>৳ {numInput("bdt_per_usd", "set-bdt-rate")}</Num>
              </Kv>
              <Kv label="Smallest top-up (৳)" id="set-bdt-min">
                <Num>৳ {numInput("min_topup_bdt", "set-bdt-min")}</Num>
              </Kv>
              <Kv label="Largest top-up (৳)" id="set-bdt-max">
                <Num>৳ {numInput("max_topup_bdt", "set-bdt-max")}</Num>
              </Kv>
            </dl>
            <div class="chips" role="group" aria-label="bKash mode">
              <Chip selected={s.bkash_mode === "trx"} onClick={() => set("bkash_mode", "trx")}>
                Send Money + TrxID
              </Chip>
              <Chip selected={s.bkash_mode === "checkout"} onClick={() => set("bkash_mode", "checkout")}>
                Auto Checkout API
              </Chip>
            </div>
            <Field
              id="set-bkash-num"
              label="bKash number (shown to users)"
              dir="ltr"
              placeholder="01XXXXXXXXX"
              value={s.bkash_number}
              onInput={(v) => set("bkash_number", v.replace(/[^\d+]/g, ""))}
            />
            {s.bkash_mode === "checkout" ? (
              <>
                <List>
                  <Row
                    toggle={{ on: !!s.bkash_sandbox, onChange: (v) => set("bkash_sandbox", v ? 1 : 0) }}
                    title="bKash Sandbox mode"
                    meta="Turn off for live production payments"
                  />
                </List>
                <Field id="set-bk-key" label="bKash App Key" dir="ltr" value={s.bkash_app_key} onInput={(v) => set("bkash_app_key", v)} />
                <Field id="set-bk-secret" label="bKash App Secret" type="password" dir="ltr" value={s.bkash_app_secret} onInput={(v) => set("bkash_app_secret", v)} />
                <Field id="set-bk-user" label="bKash Username" dir="ltr" value={s.bkash_username} onInput={(v) => set("bkash_username", v)} />
                <Field id="set-bk-pass" label="bKash Password" type="password" dir="ltr" value={s.bkash_password} onInput={(v) => set("bkash_password", v)} />
              </>
            ) : null}
            <a href="#/admin/bkash" class="btn sm soft">
              Manage bKash transactions
            </a>
          </Section>

          <Section header="Price sync">
            <List>
              <Row toggle={{ on: !!s.sync_enabled, onChange: (v) => set("sync_enabled", v ? 1 : 0) }} wrap title="Update prices automatically" meta="Checks smm-api-v3 for new prices and services" />
              <Row
                toggle={{ on: !!s.only_timed, onChange: (v) => set("only_timed", v ? 1 : 0) }}
                wrap
                title="Only services with an average time"
                meta="Keep OFF for smm-api-v3"
              />
              <Row toggle={{ on: !!s.auto_enable_new, onChange: (v) => set("auto_enable_new", v ? 1 : 0) }} wrap title="Put new services on sale" meta="Off: new API services arrive hidden" />
              {s.sync.running ? (
                <Row
                  title="Syncing prices…"
                  meta={
                    <>
                      Page <Num>{s.sync.page}</Num> of <Num>{s.sync.totalPages || "?"}</Num> · runs in the background
                      {s.sync.totalPages ? <Progress value={s.sync.page} max={s.sync.totalPages} label="Sync progress" /> : null}
                    </>
                  }
                  control={
                    <Chip tint label="Retry sync now" disabled={syncing} onClick={syncNow}>
                      {syncing ? "Syncing…" : "Run now"}
                    </Chip>
                  }
                />
              ) : (
                <Row accent title="Sync now" meta={lastLine} onClick={syncNow} disabled={syncing} chevron={false} />
              )}
            </List>
            {sum?.error ? <Notice tone="error">{sum.error}</Notice> : null}
          </Section>

          {/* Full width, so each of the five segments is a comfortable tap target. */}
          <Section header="Check every">
            <Seg
              label="Sync interval"
              value={String(s.sync_every_hours)}
              onChange={(v) => set("sync_every_hours", Number(v))}
              options={[
                ["1", "1h"],
                ["3", "3h"],
                ["6", "6h"],
                ["12", "12h"],
                ["24", "24h"],
              ]}
            />
          </Section>

          <Section header="Alerts & support" footer="Admin warns you when your API balance drops below the alert. The customers' Support button opens the support chat (empty: the bot).">
            <dl class="card">
              <Kv label="Warn when API balance is below" id="set-low">
                <Num>
                  {"$"}
                  {numInput("low_balance", "set-low")}
                </Num>
              </Kv>
              <Kv label="Support username" id="set-support">
                <Num>
                  @
                  <input
                    id="set-support"
                    dir="ltr"
                    autoComplete="off"
                    autoCapitalize="off"
                    spellcheck={false}
                    enterKeyHint="done"
                    size={14}
                    value={s.support_username}
                    placeholder="your_support"
                    onInput={(e) => set("support_username", e.currentTarget.value.replace(/^@/, ""))}
                  />
                </Num>
              </Kv>
            </dl>
          </Section>

          <Section header="Update channel" footer="The bot must be an admin in this channel.">
            <dl class="card">
              <Row toggle={{ on: !!s.channel_gate, onChange: (v) => set("channel_gate", v ? 1 : 0) }} wrap title="Require joining before using the app" />
              <Kv label="Channel link" id="set-channel-url">
                <Num>
                  <input
                    id="set-channel-url"
                    dir="ltr"
                    autoComplete="off"
                    autoCapitalize="off"
                    spellcheck={false}
                    enterKeyHint="done"
                    size={22}
                    value={s.channel_url}
                    placeholder="https://t.me/your_channel"
                    onInput={(e) => set("channel_url", e.currentTarget.value.trim())}
                  />
                </Num>
              </Kv>
              <Kv label="Channel ID" id="set-channel-id">
                <Num>
                  <input
                    id="set-channel-id"
                    dir="ltr"
                    class="mono"
                    style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellcheck={false}
                    enterKeyHint="done"
                    size={16}
                    value={s.channel_id}
                    placeholder="-1001234567890"
                    onInput={(e) => set("channel_id", e.currentTarget.value.trim())}
                  />
                </Num>
              </Kv>
            </dl>
          </Section>

          <Section
            header="Referrals"
            footer={`≈ $${(s.stars_per_usd > 0 ? s.referral_reward_stars / s.stars_per_usd : 0).toFixed(3)} at ${s.stars_per_usd} Stars per $1. A referral counts when a new user opens the bot from the link, picks a language, joins the update channel (checked with Telegram) and reaches the home screen.`}
          >
            <dl class="card">
              <Row toggle={{ on: !!s.referral_enabled, onChange: (v) => set("referral_enabled", v ? 1 : 0) }} wrap title="Referral program" />
              <Kv label="Reward per friend (Stars)" id="set-ref-reward">
                <Num>{numInput("referral_reward_stars", "set-ref-reward")}</Num>
              </Kv>
              <Kv label="Max paid referrals per user per day" id="set-ref-cap">
                <Num>{numInput("referral_daily_cap", "set-ref-cap")}</Num>
              </Kv>
            </dl>
          </Section>

          <Field
            id="set-terms"
            label="Terms of service"
            multiline
            rows={6}
            value={s.terms_text}
            onInput={(v) => set("terms_text", v)}
            help="Shown in the app and by /terms. Telegram requires terms for Stars payments."
          />

          <NotPanelKeySection
            hint={s.key_hint}
            source={s.notpanel_key_source}
            apiUrl={s.api_url}
            apiUrlSaved={s.api_url_saved}
            apiUrlSource={s.api_url_source}
            onSaved={(r) =>
              res.set({
                ...res.data!,
                ...(r.key_hint !== undefined ? { key_hint: r.key_hint } : {}),
                ...(r.key_source ? { notpanel_key_source: r.key_source } : {}),
                ...(r.api_url ? { api_url: r.api_url } : {}),
                ...(r.api_url_saved !== undefined ? { api_url_saved: r.api_url_saved } : {}),
                ...(r.api_url_source ? { api_url_source: r.api_url_source } : {}),
              })
            }
          />

          {s.owners ? <AdminsSection owners={s.owners} onChanged={(owners) => res.set({ ...res.data!, owners })} /> : null}

          <Section header="Connection">
            <dl class="card">
              <Kv label="Bot">{s.bot_username ? `@${s.bot_username}` : "not connected"}</Kv>
              <Kv label="Order updates">{s.webhook_connected ? "Instant" : "Every minute (webhook off)"}</Kv>
              <Kv label="Mini App URL">
                <span class="mono" dir="ltr">
                  {s.app_url || "—"}
                </span>
              </Kv>
            </dl>
            <List>
              <Row accent title={connecting ? "Reconnecting…" : "Reconnect bot & API updates"} onClick={reconnect} disabled={connecting} chevron={false} />
              <Row
                accent
                title={previewing ? "Sending previews…" : "Preview bot messages"}
                meta="Sends every bot message to your chat in your app language (or type /preview ru in the bot)"
                onClick={previewMessages}
                disabled={previewing}
                chevron={false}
              />
            </List>
          </Section>
        </>
      )}
    </Page>
  );
}
