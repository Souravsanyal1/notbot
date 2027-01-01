// Admin > Settings: replace the NotPanel API key, and manage who is an admin. English only.
import { useState } from "preact/hooks";
import { looksLikeNotPanelKey } from "../../shared/brand";
import { api, ApiError } from "../api";
import { Icon } from "../icons";
import { meStore } from "../store";
import { confirmDialog } from "../tg";
import { Chip, Field, List, Notice, Row, Section, toast } from "../ui";
import { Kv, fail } from "./AdminRoutes";

export interface Owners {
  env: number[];
  added: number[];
}

function keyProblem(e: unknown): string | null {
  if (!(e instanceof ApiError)) return null;
  const d = typeof e.details?.message === "string" ? e.details.message : "";
  if (e.code === "INVALID_URL") return d || "Enter a valid http:// or https:// API URL.";
  if (e.code === "NOT_NOTPANEL_KEY") return `This isn't a valid API key.${d ? ` ${d}` : ""}`;
  if (e.code === "NOTPANEL_REJECTED") return d || "The API didn't accept this key or URL. Check both and try again.";
  return null;
}

export interface ApiSavedResult {
  key_hint?: string | null;
  key_source?: "env" | "saved";
  api_url?: string;
  api_url_saved?: string;
  api_url_source?: "env" | "saved" | "default";
}

export function NotPanelKeySection({
  hint,
  source,
  apiUrl,
  apiUrlSaved,
  apiUrlSource,
  onSaved,
}: {
  hint: string | null;
  source: "env" | "saved" | undefined;
  apiUrl?: string;
  apiUrlSaved?: string;
  apiUrlSource?: "env" | "saved" | "default";
  onSaved: (r: ApiSavedResult) => void;
}) {
  const [urlValue, setUrlValue] = useState(apiUrlSaved ?? "");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [testInfo, setTestInfo] = useState<string | null>(null);
  const key = value.trim();
  const nextUrl = urlValue.trim();

  const testConn = async () => {
    if (testing || busy) return;
    if (key && !looksLikeNotPanelKey(key)) return void setErr("This isn't a valid API key. It starts with np_live_ or smm_live_.");
    if (nextUrl && !/^https?:\/\/.+/i.test(nextUrl)) return void setErr("API URL must start with http:// or https://");
    setTesting(true);
    setErr(null);
    setTestInfo(null);
    try {
      const r = await api<{ ok: true; balance: string; currency: string; total: number; api_url: string }>("/admin/api-test", {
        method: "POST",
        body: {
          ...(key ? { key } : {}),
          apiUrl: nextUrl,
        },
      });
      setTestInfo(`Connected: ${r.balance} ${r.currency} · ${r.total} service${r.total === 1 ? "" : "s"} (${r.api_url})`);
      toast("API connection OK", "ok");
    } catch (e) {
      const p = keyProblem(e);
      if (p) setErr(p);
      else fail(e);
    }
    setTesting(false);
  };

  const save = async () => {
    if (busy || testing) return;
    if (key && !looksLikeNotPanelKey(key)) return void setErr("This isn't a valid API key. It starts with np_live_ or smm_live_.");
    if (nextUrl && !/^https?:\/\/.+/i.test(nextUrl)) return void setErr("API URL must start with http:// or https://");
    if (!key && nextUrl === (apiUrlSaved ?? "")) return void setErr("Enter a new API URL or API key to update.");
    if (key && hint && !(await confirmDialog("Only switch to an account that can track your open orders (or save when starting fresh). Save the new API settings?", "Save", "Cancel"))) return;
    setBusy(true);
    setErr(null);
    setTestInfo(null);
    try {
      const r = await api<{ ok: boolean } & ApiSavedResult>("/admin/notpanel-key", {
        method: "PUT",
        body: {
          ...(key ? { key } : {}),
          apiUrl: nextUrl,
        },
      });
      setValue("");
      onSaved(r);
      toast("API settings saved", "ok");
    } catch (e) {
      const p = keyProblem(e);
      if (p) setErr(p);
      else fail(e);
    }
    setBusy(false);
  };

  return (
    <Section
      header="API setup (smm-api-v3)"
      footer="Point this to your smm-api-v3 endpoint (e.g. http://localhost:3000/api/v3 or your deployed URL). Both the URL and API key are verified with balance + catalog before saving."
    >
      <dl class="card">
        <Kv label="Current API URL">
          <span class="mono" dir="ltr">
            {apiUrl ?? "http://localhost:3000/api/v3"}
          </span>
        </Kv>
        {apiUrlSource ? <Kv label="URL source">{apiUrlSource === "saved" ? "Saved in the app" : apiUrlSource === "env" ? "Set on the host" : "Default"}</Kv> : null}
        <Kv label="Current key">
          <span class="mono">{hint ?? "missing"}</span>
        </Kv>
        {source ? <Kv label="Key stored">{source === "saved" ? "Saved in the app" : "Set on the host"}</Kv> : null}
      </dl>
      {testInfo ? <Notice tone="info">{testInfo}</Notice> : null}
      <div class="chips scroll" role="group" aria-label="Quick API URL presets">
        <Chip
          onClick={() => {
            setUrlValue("http://localhost:3000/api/v3");
            setErr(null);
          }}
        >
          Use local smm-api-v3 (:3000)
        </Chip>
      </div>
      <Field
        id="np-url"
        label="API endpoint URL"
        lead="globe"
        dir="ltr"
        value={urlValue}
        onInput={(v) => (setUrlValue(v), setErr(null))}
        placeholder="https://your-smm-api.example/api/v3"
        enterKeyHint="next"
      />
      <Field
        id="np-key"
        label="API key (blank = keep current key)"
        type="password"
        lead="plug"
        dir="ltr"
        value={value}
        onInput={(v) => (setValue(v), setErr(null))}
        placeholder="smm_live_..."
        error={err}
        enterKeyHint="go"
      />
      <div class="grid2">
        <button type="button" class="btn sm soft" disabled={testing || busy} aria-busy={testing ? "true" : undefined} onClick={testConn}>
          {testing ? <span class="spin" aria-hidden="true" /> : null}
          Test connection
        </button>
        <button type="button" class="btn sm" disabled={busy || testing || (!key && nextUrl === (apiUrlSaved ?? ""))} aria-busy={busy ? "true" : undefined} onClick={save}>
          {busy ? <span class="spin" aria-hidden="true" /> : null}
          Check and save
        </button>
      </div>
      <div class="grid2">
        <a href="#/admin/prices" class="btn sm soft">
          Open pricing
        </a>
        <a href="#/admin/users" class="btn sm soft">
          Manage users
        </a>
      </div>
    </Section>
  );
}

export function AdminsSection({ owners, onChanged }: { owners: Owners; onChanged: (o: Owners) => void }) {
  const myId = meStore.get()?.id;
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const write = async (added: number[]) => {
    setBusy(true);
    try {
      await api("/admin/owners", { method: "PUT", body: { added } });
      onChanged({ ...owners, added });
      return true;
    } catch (e) {
      if (e instanceof ApiError && (e.code === "LAST_OWNER" || e.code === "INVALID_VALUE")) toast("You can't remove the last admin.", "error");
      else fail(e);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    const id = Number(value.trim());
    if (!/^\d{5,15}$/.test(value.trim())) return void setErr("A Telegram ID is a number of 5 to 15 digits. People can find theirs with @userinfobot.");
    if (owners.env.includes(id) || owners.added.includes(id)) return void setErr("That person is already an admin.");
    setErr(null);
    if (await write([...owners.added, id])) {
      setValue("");
      toast("Admin added", "ok");
    }
  };
  const remove = async (id: number) => {
    const self = id === myId;
    const ok = await confirmDialog(self ? "Remove yourself as an admin? You will lose access to this panel." : `Remove ${id} as an admin?`, "Remove", "Cancel", true);
    if (ok && (await write(owners.added.filter((x) => x !== id)))) toast("Admin removed", "ok");
  };

  return (
    <Section header="Admins" footer="Admins can change prices, branding and settings. Admins set on your host (OWNER_IDS) can only be changed there.">
      {owners.env.length || owners.added.length ? (
        <List>
          {owners.env.map((id) => (
            <Row key={`e${id}`} title={<span class="num">{id}</span>} meta={id === myId ? "You · set on the host" : "Set on the host"} chevron={false} />
          ))}
          {owners.added.map((id) => (
            <Row
              key={`a${id}`}
              title={<span class="num">{id}</span>}
              meta={id === myId ? "You" : "Added here"}
              control={
                <Chip label={`Remove admin ${id}`} disabled={busy} onClick={() => remove(id)}>
                  <Icon name="close" size={14} stroke={2.4} />
                  Remove
                </Chip>
              }
            />
          ))}
        </List>
      ) : (
        <Notice tone="warn">No admins found.</Notice>
      )}
      <Field
        id="admin-add"
        label="Add an admin"
        inputMode="numeric"
        dir="ltr"
        lead="users"
        value={value}
        onInput={(v) => (setValue(v.replace(/\D/g, "")), setErr(null))}
        placeholder="Telegram ID, e.g. 123456789"
        error={err}
        enterKeyHint="done"
      />
      <button type="button" class="btn sm soft inline" disabled={busy || !value.trim()} onClick={add}>
        Add admin
      </button>
    </Section>
  );
}
