import { useEffect, useState } from "preact/hooks";
import type { LedgerItem } from "../../shared/types";
import { api } from "../api";
import { ArtBalanceCard } from "../art";
import { balanceStars, underOneStar } from "../../shared/stars";
import { amount as amountText, balance as balanceText, dateTime, isoIds, stars, starsRate } from "../format";
import { t } from "../i18n";
import { Icon, StarIcon, type IconName } from "../icons";
import { useCountUp } from "../motion";
import { refreshMe } from "../me";
import { navigate } from "../router";
import { meStore } from "../store";
import { haptic } from "../tg";
import { EmptyState, ErrorState, LargeTitle, List, Num, Row, Screen, Section, SkeletonList, errText, toast, useAsync } from "../ui";

/** Ledger page size (the API returns 30 per page). */
const PAGE = 30;

/** Balance shown on the last Wallet visit in this app launch. A credit since then counts up from it (spec §7.7). */
let lastSeenBalance: number | undefined;

/** Leading tile per ledger kind (spec §5.10). No icon = the gold Telegram Stars icon. */
const KIND: Record<LedgerItem["kind"], { icon?: IconName; plate: string }> = {
  order: { icon: "receipt", plate: "var(--lavender)" },
  refund: { icon: "refill", plate: "var(--lime)" },
  topup: { plate: "var(--cream)" },
  admin: { icon: "sliders", plate: "var(--sky)" },
  referral: { icon: "users", plate: "var(--lime)" },
  stars_refund: { icon: "star", plate: "var(--pink)" },
};

/** Cream plate with the gold Stars icon. */
function StarsTile() {
  return (
    <span class="tile cream">
      <StarIcon size={18} />
    </span>
  );
}

function ledgerTitle(i: LedgerItem): string {
  if (i.kind === "order") return isoIds(t("ledger.order", { id: i.orderNumber ?? i.ref ?? "" }));
  if (i.kind === "refund") return isoIds(t("ledger.refund", { id: i.orderNumber ?? i.ref ?? "" }));
  return t(`ledger.${i.kind}`);
}

function LedgerRow({ item }: { item: LedgerItem }) {
  const k = KIND[item.kind] ?? KIND.admin;
  const opensOrder = !!item.ref && (item.kind === "order" || item.kind === "refund");
  // The sign is always shown; green only reinforces money coming in (never colour alone).
  const amount = (
    <b class={item.delta > 0 ? "num-s ok-text" : "num-s fg-text"}>
      <Num>{amountText(item.delta, { sign: true })}</Num>
    </b>
  );
  return (
    <Row
      icon={k.icon}
      plate={k.plate}
      lead={k.icon ? undefined : <StarsTile />}
      title={ledgerTitle(item)}
      meta={dateTime(item.createdAt)}
      value={amount}
      onClick={opensOrder ? () => navigate(`/order/${item.ref}`) : undefined}
    />
  );
}

function BalanceCard({ balance: micro }: { balance: number }) {
  // Stored in micro-USD, shown as whole Stars (rounded down)
  const balance = balanceStars(micro, starsRate());
  // Less than one Star left: "<1 ⭐", not a misleading 0
  const tiny = underOneStar(micro, starsRate());
  // Count up only when the balance went up since the last visit. `from` is read once, at mount.
  const [from] = useState(() => (lastSeenBalance !== undefined && balance > lastSeenBalance ? lastSeenBalance : undefined));
  const shown = useCountUp(balance, { from, delay: 200, step: 1 });
  useEffect(() => {
    lastSeenBalance = balance;
  }, [balance]);

  return (
    <div class="balance-card">
      <ArtBalanceCard />
      <div class="lbl">
        <span>{t("wallet.balance")}</span>
        <b class="num-xl count" aria-hidden="true">
          <Num>{tiny ? balanceText(micro) : stars(shown)}</Num>
        </b>
        <span class="sr">{balanceText(micro)}</span>
      </div>
      <button type="button" class="white-pill press" onClick={() => (haptic.tap(), navigate("/topup"))}>
        <Icon name="plus" size={16} stroke={2.6} />
        {t("wallet.add")}
      </button>
    </div>
  );
}

interface MiningWithdrawal {
  id: number;
  amount_eforce: number;
  amount_usd: number;
  status: "pending" | "approved" | "rejected";
  note: string | null;
  created_at: number;
}

interface MiningInfo {
  enabled: boolean;
  balance: number;
  totalEarned: number;
  startedAt: number | null;
  ratePerHour: number;
  cycleHours: number;
  eforcePerUsd: number;
  minWithdraw: number;
  autoApprove: boolean;
  withdrawals: MiningWithdrawal[];
}

function MiningWithdrawSection({ onDone }: { onDone: () => void }) {
  const me = meStore.use()!;
  const info = useAsync(() => api<MiningInfo>("/mining"), []);
  const [rawAmt, setRawAmt] = useState("");
  const [busy, setBusy] = useState(false);

  const bal = info.data?.balance ?? me.miningBalance;
  const minW = info.data?.minWithdraw ?? me.minMiningWithdraw;
  const rate = Math.max(1, info.data?.eforcePerUsd ?? me.eforcePerUsd);
  const auto = info.data?.autoApprove ?? me.miningWithdrawAuto;
  const parsed = Number(rawAmt);
  const estUsdMicro = Number.isFinite(parsed) && parsed > 0 ? Math.floor((parsed / rate) * 1_000_000) : 0;

  const submit = async () => {
    if (busy) return;
    if (!Number.isFinite(parsed) || parsed < minW) {
      haptic.error();
      toast(`Minimum withdraw is ${minW} EFORCE`, "error");
      return;
    }
    if (parsed > bal) {
      haptic.error();
      toast("Not enough EFORCE balance", "error");
      return;
    }
    setBusy(true);
    haptic.press();
    try {
      const r = await api<{ status: string; amountEforce: number; amountUsd: number }>("/mining/withdraw", {
        method: "POST",
        body: { amount: parsed },
      });
      setRawAmt("");
      haptic.success();
      toast(
        r.status === "approved"
          ? `Withdrew ${r.amountEforce} EFORCE to your wallet!`
          : `Withdraw request #${r.amountEforce} EFORCE submitted (pending approval).`,
        "ok",
      );
      info.reload();
      void refreshMe();
      onDone();
    } catch (e) {
      haptic.error();
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  if (!me.miningEnabled && bal <= 0 && !(info.data?.withdrawals?.length)) return null;

  return (
    <Section header="EFORCE Mining Withdraw">
      <div class="card pad">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <div>
            <div style="font-size:12px;opacity:.7">Available EFORCE</div>
            <div style="font-size:22px;font-weight:800;font-variant-numeric:tabular-nums">
              {bal.toFixed(2)} <span style="font-size:13px;font-weight:700;opacity:.75">EFORCE</span>
            </div>
          </div>
          <div style="text-align:right;font-size:12px;opacity:.75">
            <div>{rate} EFORCE = $1</div>
            <div>Min: {minW} EFORCE</div>
          </div>
        </div>

        <div style="display:flex;gap:8px;margin-top:12px;align-items:center">
          <input
            type="number"
            inputMode="decimal"
            min={minW}
            step="any"
            placeholder={`Amount (min ${minW})`}
            value={rawAmt}
            onInput={(e) => setRawAmt((e.currentTarget as HTMLInputElement).value)}
            style="flex:1;min-width:0;padding:10px 12px;border-radius:12px;border:1px solid var(--line);background:var(--bg2);color:var(--fg);font-size:15px"
          />
          <button
            type="button"
            class="btn soft sm inline press"
            onClick={() => (haptic.tap(), setRawAmt(String(Math.floor(bal * 10000) / 10000)))}
          >
            MAX
          </button>
        </div>

        {estUsdMicro > 0 ? (
          <div style="margin-top:8px;font-size:12px;opacity:.78">
            You will receive ≈ <b>{amountText(estUsdMicro)}</b> (${(estUsdMicro / 1_000_000).toFixed(4)})
            {auto ? " instantly" : " after approval"}
          </div>
        ) : null}

        <button
          type="button"
          class="btn primary press"
          style="width:100%;margin-top:10px"
          disabled={busy || bal < minW}
          onClick={submit}
        >
          {busy ? "Withdrawing…" : "Withdraw EFORCE to Balance"}
        </button>

        {info.data?.withdrawals?.length ? (
          <div style="margin-top:12px;border-top:1px solid var(--line);padding-top:10px;display:flex;flex-direction:column;gap:6px">
            {info.data.withdrawals.slice(0, 5).map((w) => (
              <div key={w.id} style="display:flex;justify-content:space-between;align-items:center;font-size:12px">
                <span>
                  <b>{w.amount_eforce} EFORCE</b> · {dateTime(w.created_at)}
                </span>
                <span style={w.status === "approved" ? "color:#10b981;font-weight:700" : w.status === "rejected" ? "color:#ef4444;font-weight:700" : "color:#f59e0b;font-weight:700"}>
                  {w.status}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </Section>
  );
}

export function Wallet() {
  const me = meStore.use()!;
  const res = useAsync(() => api<{ balance: number; items: LedgerItem[] }>("/wallet"), []);
  const [extra, setExtra] = useState<LedgerItem[]>([]);
  const [more, setMore] = useState(true);
  const [busy, setBusy] = useState(false);
  const items = [...(res.data?.items ?? []), ...extra];
  const canMore = !!res.data && items.length >= PAGE && more;

  const loadMore = async () => {
    if (busy || !items.length) return;
    setBusy(true);
    try {
      const r = await api<{ items: LedgerItem[] }>(`/wallet?before=${items[items.length - 1].id}`);
      setExtra((x) => [...x, ...r.items]);
      setMore(r.items.length === PAGE);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const balance = res.data?.balance ?? me.balance;

  return (
    <Screen>
      <LargeTitle title={t("wallet.title")} />

      <BalanceCard balance={balance} />

      <Section header={t("wallet.addWith")}>
        <List>
          <Row lead={<StarsTile />} title={t("wallet.stars")} meta={t("wallet.starsSub")} href="/topup" />
        </List>
      </Section>

      <MiningWithdrawSection onDone={res.reload} />

      <Section header={t("wallet.history")} class="day">
        {res.error ? (
          <div class="card">
            <ErrorState compact error={res.error} onRetry={res.reload} />
          </div>
        ) : !res.data ? (
          <SkeletonList rows={3} lead="tile" />
        ) : !items.length ? (
          <div class="card">
            <EmptyState compact art="wallet" title={t("wallet.empty")} body={t("wallet.emptySub")} />
          </div>
        ) : (
          <List stagger>
            {items.map((i) => (
              <LedgerRow key={i.id} item={i} />
            ))}
            {canMore ? <Row key="more" center title={busy ? t("common.loading") : t("common.showMore")} onClick={loadMore} disabled={busy} /> : null}
          </List>
        )}
      </Section>
    </Screen>
  );
}
