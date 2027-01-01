import { Fragment, type ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, pollDelay } from "../api";
import { ArtTopUpSuccess } from "../art";
import { balanceStars } from "../../shared/stars";
import { balance, num, stars, starsRate } from "../format";
import { t, type Key } from "../i18n";
import { Icon, StarIcon } from "../icons";
import { refreshMe } from "../me";
import { Confetti, reducedMotion, useCountUp } from "../motion";
import { back, navigate, useRoute } from "../router";
import { meStore } from "../store";
import { haptic, openInvoice } from "../tg";
import { BackNav, BottomButtons, Chip, Field, LargeTitle, List, Notice, Num, Presets, Row, Screen, Section, errText, toast } from "../ui";

const PRESETS = [50, 100, 250, 500, 1000, 2500, 5000, 10000];
const BDT_PRESETS = [50, 100, 250, 500, 1000, 2500, 5000];
/** The "Custom" chip: clears the field for any amount within the limits */
const CUSTOM = -1;
/** Pre-selected amount when the route has no `?amount=`. */
const DEFAULT_STARS = 250;

/** Entrance delay for `.rise` (spec §7.8 timeline). */
const at = (ms: number) => `--d:${ms}ms`;

/** t() with nodes (e.g. <Num>) dropped into the sentence, so each language keeps its own word order. */
function tn(key: Key, vars: Record<string, ComponentChildren>): ComponentChildren {
  const marks: Record<string, string> = {};
  for (const k in vars) marks[k] = `\u0001${k}\u0001`;
  return t(key, marks)
    .split("\u0001")
    .map((part, i) => (i % 2 ? <Fragment key={i}>{vars[part]}</Fragment> : part));
}

/** `?amount=` prefill in whole Stars (OrderForm "Add {amount}"), else a default, kept within the top-up limits. */
function prefill(v: string | null, min: number, max: number): string {
  const n = v && /^\d{1,7}$/.test(v) ? Number(v) : DEFAULT_STARS;
  return String(Math.min(Math.max(n, min), max > 0 ? max : n));
}

/** `?ret=` in-app route to go back to after paying; anything that isn't an app path is ignored. */
function safeRet(v: string | null): string | null {
  return v && v.startsWith("/") && !v.startsWith("//") ? v : null;
}

type Done = { added: number; oldBalance: number; paymentId: number; confirmed: boolean };

/** Add funds with Telegram Stars or bKash (BDT ৳). After paying, the same route shows the success view. */
export function TopUp() {
  const { query } = useRoute();
  const me = meStore.use()!;
  const ret = safeRet(query.get("ret"));
  const [done, setDone] = useState<Done | null>(null);
  const [method, setMethod] = useState<"stars" | "bkash">(query.get("bkash") ? "bkash" : "stars");

  useEffect(() => {
    const bk = query.get("bkash");
    if (bk === "paid") {
      void refreshMe().catch(() => {});
      toast("bKash payment confirmed!", "ok");
    } else if (bk === "failed" || bk === "cancelled") {
      toast(bk === "cancelled" ? "bKash payment cancelled." : "bKash payment failed.", "error");
    }
  }, []);

  return (
    <>
      <BackNav to={ret ?? "/wallet"} />
      {done ? (
        <TopUpSuccess {...done} ret={ret} />
      ) : method === "bkash" && me.bkashEnabled ? (
        <BkashTopUpForm initialBdt={query.get("amountBdt")} onSwitchStars={() => setMethod("stars")} backTo={ret ?? "/wallet"} />
      ) : (
        <TopUpForm
          initial={query.get("amount")}
          onDone={setDone}
          backTo={ret ?? "/wallet"}
          onSwitchBkash={me.bkashEnabled ? () => setMethod("bkash") : undefined}
        />
      )}
    </>
  );
}

function BkashTopUpForm({ initialBdt, onSwitchStars, backTo }: { initialBdt: string | null; onSwitchStars: () => void; backTo: string }) {
  const me = meStore.use()!;
  const [amountText, setAmountText] = useState(() => {
    const n = initialBdt && /^\d+(\.\d{1,2})?$/.test(initialBdt) ? Number(initialBdt) : 250;
    return String(Math.min(Math.max(Math.ceil(n), me.minTopupBdt), me.maxTopupBdt > 0 ? me.maxTopupBdt : Math.ceil(n)));
  });
  const [sender, setSender] = useState("");
  const [trxId, setTrxId] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "info" | "error"; text: string } | null>(null);
  const [recent, setRecent] = useState<{ id: number; amount_bdt: number; status: string; trx_id: string | null; created_at: number }[]>([]);

  const loadRecent = () => {
    api<{ items: typeof recent }>("/wallet/bkash").then((r) => setRecent(r.items), () => undefined);
  };
  useEffect(() => {
    loadRecent();
  }, []);

  const amountBdt = Number(amountText) || 0;
  const approxUsd = me.bdtPerUsd > 0 ? amountBdt / me.bdtPerUsd : 0;
  const approxStars = Math.floor(approxUsd * me.starsPerUsd);
  const presets = BDT_PRESETS.filter((p) => p >= me.minTopupBdt && p <= me.maxTopupBdt);

  const submit = async () => {
    if (busy) return;
    if (!Number.isFinite(amountBdt) || amountBdt < me.minTopupBdt || amountBdt > me.maxTopupBdt) {
      setMsg({ tone: "error", text: `Enter an amount between ৳${me.minTopupBdt} and ৳${me.maxTopupBdt}.` });
      return;
    }
    if (me.bkashMode === "trx") {
      if (!sender.trim()) return void setMsg({ tone: "error", text: "Enter your bKash sender number (01XXXXXXXXX)." });
      if (!trxId.trim()) return void setMsg({ tone: "error", text: "Enter the bKash TrxID." });
    }
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ mode: "checkout" | "trx"; status?: string; bkashURL?: string; amountBdt: number }>("/wallet/bkash/create", {
        body: {
          amountBdt,
          senderNumber: sender.trim(),
          trxId: trxId.trim().toUpperCase(),
        },
      });
      if (r.mode === "checkout" && r.bkashURL) {
        location.href = r.bkashURL;
        return;
      }
      if (r.status === "paid") {
        await refreshMe().catch(() => {});
        setMsg({ tone: "info", text: `৳${r.amountBdt} credited to your balance!` });
        toast("Balance added via bKash!", "ok");
      } else {
        setMsg({ tone: "info", text: `৳${r.amountBdt} submitted (TrxID: ${trxId.trim().toUpperCase()}). Waiting for verification.` });
        toast("bKash request submitted", "ok");
      }
      setTrxId("");
      loadRecent();
    } catch (e) {
      const text = e instanceof ApiError && typeof e.details?.message === "string" ? e.details.message : errText(e);
      setMsg({ tone: "error", text });
    }
    setBusy(false);
  };

  return (
    <Screen
      bottom="native"
      overlay={
        <BottomButtons
          main={{
            text: me.bkashMode === "checkout" ? `Pay ৳${amountBdt || me.minTopupBdt} with bKash` : `Submit ৳${amountBdt || me.minTopupBdt} bKash`,
            onClick: submit,
            progress: busy,
            shine: true,
          }}
          secondary={{ text: t("common.back"), onClick: () => back(backTo) }}
        />
      }
    >
      <LargeTitle size="title" title="Add funds" sub={tn("topup.balance", { amount: <Num>{balance(me.balance)}</Num> })} />

      <div class="chips" role="group" aria-label="Payment method" style={{ marginBottom: "12px" }}>
        <Chip onClick={onSwitchStars}>⭐ Telegram Stars</Chip>
        <Chip selected onClick={() => undefined}>
          ৳ bKash (BDT)
        </Chip>
      </div>

      <Section
        header="Amount (Bangla Taka ৳)"
        footer={`Rate: ৳${me.bdtPerUsd} = $1 · Min ৳${me.minTopupBdt} · Max ৳${me.maxTopupBdt}${approxStars > 0 ? ` · You get ≈ ${approxStars} ⭐ ($${approxUsd.toFixed(2)})` : ""}`}
      >
        <div class="card amount-card">
          <div class="row1" dir="ltr">
            <span class="stars-eq" aria-hidden="true" style={{ fontWeight: 700, fontSize: "24px", color: "#e2136e" }}>
              ৳
            </span>
            <input
              id="amt-bdt"
              class="num-l"
              inputMode="decimal"
              dir="ltr"
              autoComplete="off"
              placeholder={String(me.minTopupBdt)}
              value={amountText}
              onInput={(e) => {
                setAmountText(e.currentTarget.value.replace(/[^\d.]/g, ""));
                setMsg(null);
              }}
            />
          </div>
          {presets.length ? (
            <Presets
              value={presets.includes(amountBdt) ? amountBdt : CUSTOM}
              options={[...presets.map((p): [number, string] => [p, `৳${p}`]), [CUSTOM, "Custom"]]}
              label="BDT amount"
              onChange={(v) => {
                setMsg(null);
                setAmountText(v === CUSTOM ? "" : String(v));
              }}
            />
          ) : null}
        </div>
      </Section>

      {me.bkashMode === "trx" ? (
        <Section header="bKash Send Money / TrxID" footer="Send the exact amount in BDT, then paste your sender number and TrxID below.">
          {me.bkashNumber ? (
            <div class="card pad" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "8px" }}>
              <div>
                <div class="t-footnote hint">bKash Number</div>
                <b class="mono" dir="ltr">
                  {me.bkashNumber}
                </b>
              </div>
              <Chip
                tint
                onClick={() => {
                  void navigator.clipboard?.writeText(me.bkashNumber!);
                  toast("bKash number copied", "ok");
                }}
              >
                Copy
              </Chip>
            </div>
          ) : (
            <Notice tone="warn">Admin has not set a bKash number yet.</Notice>
          )}
          <Field
            id="bkash-sender"
            label="Your bKash number"
            inputMode="tel"
            dir="ltr"
            placeholder="01XXXXXXXXX"
            value={sender}
            onInput={(v) => (setSender(v.replace(/[^\d+]/g, "")), setMsg(null))}
          />
          <Field
            id="bkash-trx"
            label="Transaction ID (TrxID)"
            dir="ltr"
            placeholder="e.g. BL78K2X9PQ"
            value={trxId}
            onInput={(v) => (setTrxId(v.toUpperCase().replace(/[^A-Z0-9]/g, "")), setMsg(null))}
          />
        </Section>
      ) : (
        <Section header="Auto Checkout">
          <Notice tone="info">Tap the button below to pay securely via bKash Tokenized Checkout. Your balance will be credited automatically.</Notice>
        </Section>
      )}

      {msg ? <Notice tone={msg.tone === "error" ? "error" : "info"}>{msg.text}</Notice> : null}

      <button type="button" class="btn sm" disabled={busy} onClick={submit} style={{ background: "#e2136e", color: "#fff" }}>
        {busy ? <span class="spin" aria-hidden="true" /> : null}
        {me.bkashMode === "checkout" ? `Pay ৳${amountBdt || me.minTopupBdt} with bKash` : `Submit ৳${amountBdt || me.minTopupBdt} bKash`}
      </button>

      {recent.length ? (
        <Section header="Recent bKash payments">
          <List>
            {recent.map((r) => (
              <Row
                key={r.id}
                title={`৳${r.amount_bdt}`}
                meta={`${r.trx_id ? `TrxID ${r.trx_id} · ` : ""}${r.status}`}
                value={<span class={`status ${r.status === "paid" ? "st-done" : r.status === "pending" ? "st-wait" : "st-cancel"}`}>{r.status}</span>}
              />
            ))}
          </List>
        </Section>
      ) : null}
    </Screen>
  );
}

function TopUpForm({ initial, onDone, backTo, onSwitchBkash }: { initial: string | null; onDone: (d: Done) => void; backTo: string; onSwitchBkash?: () => void }) {
  const me = meStore.use()!;
  const [text, setText] = useState(() => prefill(initial, me.minTopup, me.maxTopup));
  const [busy, setBusy] = useState(false);
  /** The amount error shows after blur or a Pay tap, never while typing. */
  const [showErr, setShowErr] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const amount = Number(text) || 0;
  const valid = Number.isInteger(amount) && amount >= me.minTopup && amount <= me.maxTopup;
  const err = showErr && !valid;
  const limits = { min: <Num>{stars(me.minTopup)}</Num>, max: <Num>{stars(me.maxTopup)}</Num> };
  const presets = PRESETS.filter((p) => p >= me.minTopup && p <= me.maxTopup);

  const pay = async () => {
    if (busy) return;
    if (!valid) {
      setShowErr(true);
      haptic.error();
      const el = input.current;
      el?.focus();
      el?.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
      return;
    }
    haptic.press();
    setBusy(true);
    const oldBalance = me.balance;
    try {
      const r = await api<{ invoice: string; stars: number; paymentId: number }>("/wallet/topup", { body: { stars: amount } });
      const status = await openInvoice(r.invoice);
      if (status === "paid") {
        // The bot credits the balance when Telegram confirms; poll briefly.
        let confirmed = false;
        for (let i = 0; i < 5; i++) {
          const p = await api<{ status: string }>(`/payments/${r.paymentId}`).catch(() => null);
          if (p?.status === "paid") {
            confirmed = true;
            break;
          }
          if (i === 1) toast(t("topup.waiting")); // only when it isn't instant
          await new Promise((res) => setTimeout(res, pollDelay(i)));
        }
        await refreshMe().catch(() => {});
        onDone({ added: amount, oldBalance, paymentId: r.paymentId, confirmed });
        return;
      }
    } catch (e) {
      toast(errText(e), "error");
    }
    setBusy(false);
  };

  const onInput = (e: Event) => {
    const el = e.currentTarget as HTMLInputElement;
    const clean = el.value.replace(/\D/g, "").replace(/^0+(?=\d)/, "").slice(0, 7);
    if (clean !== el.value) el.value = clean; // keep rejected characters out even when the state doesn't change
    setText(clean);
    setShowErr(false);
  };

  return (
    <Screen bottom="native" overlay={<BottomButtons main={{ text: t("topup.pay", { stars: num(amount > 0 ? amount : me.minTopup) }), onClick: pay, progress: busy, shine: true }} secondary={{ text: t("common.back"), onClick: () => back(backTo) }} />}>
      <LargeTitle size="title" title={t("topup.title")} sub={tn("topup.balance", { amount: <Num>{balance(me.balance)}</Num> })} />

      {onSwitchBkash ? (
        <div class="chips" role="group" aria-label="Payment method" style={{ marginBottom: "12px" }}>
          <Chip selected onClick={() => undefined}>
            ⭐ Telegram Stars
          </Chip>
          <Chip onClick={onSwitchBkash}>৳ bKash (BDT)</Chip>
        </div>
      ) : null}

      <Section
        labelFor="amt"
        header={t("topup.amount")}
        footer={tn("topup.limits", limits)}
      >
        <div class={err ? "card amount-card invalid" : "card amount-card"}>
          {/* Amounts read left to right in every language: the star, then the number. */}
          <div class="row1" dir="ltr">
            <span class="stars-eq" aria-hidden="true">
              <StarIcon size={26} />
            </span>
            <input
              ref={input}
              id="amt"
              class="num-l"
              inputMode="numeric"
              pattern="[0-9]*"
              enterKeyHint="done"
              dir="ltr"
              autoComplete="off"
              placeholder={num(me.minTopup)}
              aria-label={t("topup.amount")}
              value={text}
              aria-invalid={err ? true : undefined}
              aria-describedby={err ? "amt-err" : undefined}
              onInput={onInput}
              onBlur={() => setShowErr(!!text && !valid)}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
          </div>
          <Presets
            value={presets.includes(amount) ? amount : CUSTOM}
            options={[...presets.map((p): [number, string] => [p, stars(p)]), [CUSTOM, t("topup.custom")]]}
            label={t("topup.amount")}
            onChange={(v) => {
              setShowErr(false);
              if (v === CUSTOM) {
                setText("");
                input.current?.focus();
              } else setText(String(v));
            }}
          />
        </div>
        {err ? (
          <p class="field-error" id="amt-err" role="alert">
            <Icon name="alert" size={15} stroke={2.2} />
            <span>{tn("err.INVALID_AMOUNT", limits)}</span>
          </p>
        ) : null}
      </Section>

      <div class="card info">
        <span class="tile cream">
          <StarIcon size={18} />
        </span>
        <span>{t("topup.note")}</span>
      </div>
    </Screen>
  );
}

function TopUpSuccess({ added, oldBalance, paymentId, confirmed, ret }: Done & { ret: string | null }) {
  const me = meStore.use()!;
  // Count from the balance before paying to the new one (once, at mount); follows a late credit too. Whole Stars.
  const now = balanceStars(me.balance, starsRate());
  const shown = useCountUp(now, { from: balanceStars(oldBalance, starsRate()), duration: 900, delay: 300 });

  useEffect(() => {
    window.scrollTo(0, 0);
    // The success haptic lands with the coin (spec §7.8).
    const h = setTimeout(() => haptic.success(), 480);
    return () => clearTimeout(h);
  }, []);

  // Telegram said "paid" but the bot hadn't credited the balance yet: keep checking quietly for up to 3 minutes.
  useEffect(() => {
    if (confirmed) return;
    let live = true;
    let tries = 0;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      const p = await api<{ status: string }>(`/payments/${paymentId}`).catch(() => null);
      if (!live) return;
      if (p?.status === "paid") await refreshMe().catch(() => {});
      else if (Date.now() - started < 180_000) timer = setTimeout(check, pollDelay(tries++));
    };
    timer = setTimeout(check, pollDelay(tries++));
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);

  // OrderForm already wrote `ret` into its own history entry before opening Top up, so going back lands on the
  // filled form (replacing would leave two identical entries and a Back press that does nothing). Cold start: replace.
  const main = ret
    ? { text: t("topup.backToOrder"), onClick: () => back(ret) }
    : { text: t("common.done"), onClick: () => navigate("/wallet", { replace: true }) };

  return (
    <Screen
      bottom="native"
      center
      overlay={
        <>
          <Confetti n={10} delay={520} />
          <BottomButtons main={main} />
        </>
      }
    >
      <div class="success-art celebrate">
        <ArtTopUpSuccess />
      </div>
      <div class="rise" style={at(240)} role="status">
        <LargeTitle align="center" size="title" title={t("topup.successTitle")} sub={tn("topup.done", { amount: <Num>{stars(added, { sign: true })}</Num> })} />
      </div>
      <div class="card pad new-balance rise" style={at(340)}>
        <span>{t("topup.newBalance")}</span>
        <b class="num-xl count" dir="ltr" aria-hidden="true">
          {stars(shown)}
        </b>
        <span class="sr">{stars(now)}</span>
      </div>
    </Screen>
  );
}
