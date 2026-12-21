import { useState } from "react";
import AmountInput from "@/components/AmountInput";
import { Link, useSearch } from "@tanstack/react-router";
import { Trash2 } from "lucide-react";
import { useApi } from "@/lib/useApi";
import { api } from "@/lib/api";
import { notify } from "@/lib/toast";
import { formatDateTime, formatNumber } from "@/lib/format";
import { Panel, PageHeader, Loading, ErrorNote, Tabs } from "@/components/Panel";
import BridgeInvoices from "./BridgeInvoices";
import { StatusBadge } from "@/components/ControlRow";

const today = () => new Date().toISOString().slice(0, 10);

// "ref,amount" per line (a header line and quotes are fine): pasted from a CSV export
function parseItems(text) {
  const items = [];
  for (const raw of text.split(/\r?\n/)) {
    const cells = raw.split(/[,;\t]/).map((c) => c.trim().replace(/^"|"$/g, ""));
    if (cells.length < 2 || !cells[0]) continue;
    const amount = Number(cells[cells.length - 1].replace(/[^0-9.-]/g, ""));
    if (!Number.isFinite(amount) || cells[cells.length - 1] === "") continue; // header row
    items.push({ ref: cells[0], amount });
  }
  return items;
}

export default function Statements() {
  const search = useSearch({ strict: false });
  const [asOf, setAsOf] = useState(search?.as_of || today());
  const [tab, setTab] = useState(search?.tab === "bridge" ? "bridge" : "daily");
  const types = useApi("/statements/types");
  const needed = useApi(`/statements/needed?as_of=${asOf}`);
  const list = useApi(`/statements?as_of=${asOf}`);
  const reload = () => (needed.reload(), list.reload());
  const [form, setForm] = useState({ type: "PLATFORM_UNCONVERTED", source: "", account: "", balance: "", interest: "", items: "", reference: "" });
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const spec = types.data?.[form.type];

  function pick(n) {
    setForm((f) => ({ ...f, type: n.type, source: n.source || "", account: n.account || "", balance: "", interest: "", items: "" }));
  }

  async function save(e) {
    e.preventDefault();
    const items = spec?.items && form.items.trim() ? parseItems(form.items) : undefined;
    try {
      const st = await api("/statements", {
        method: "POST",
        body: {
          type: form.type,
          as_of: asOf,
          source: form.source || undefined,
          account: form.account || undefined,
          balance: form.balance === "" ? undefined : Number(form.balance),
          interest: spec?.interest ? Number(form.interest || 0) : undefined,
          items,
          reference: form.reference || undefined,
        },
      });
      notify(`${st.id} saved${st.replaced?.length ? ` (replaces ${st.replaced.join(", ")})` : ""}`);
      setForm((f) => ({ ...f, balance: "", interest: "", items: "", reference: "" }));
      reload();
    } catch (err) {
      notify(err.message, "bad");
    }
  }

  async function remove(id) {
    try {
      await api(`/statements/${id}`, { method: "DELETE" });
      notify(`${id} deleted`);
      reload();
    } catch (err) {
      notify(err.message, "bad");
    }
  }

  return (
    <div>
      <PageHeader
        eyebrow="OTC guide §13 · The outside side"
        title="Statements"
        description="Key in each outside balance for the day: the platform's unconverted deposits, pending-payout lists from Bridge, IFX, Mercury and the LPs, LP confirmations, the desk ledger, on-chain wallets, Bridge and the KongaPay facility. The controls reconcile only against a statement dated the same day."
        actions={
          <>
            <label className="block">
              <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">As of</span>
              <input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} className="field" />
            </label>
            <Link to="/matching" search={{ as_of: asOf }} className="btn btn-ghost">
              Matching
            </Link>
            <Link to="/controls" className="btn btn-ghost">
              Controls
            </Link>
          </>
        }
      />

      <div className="mb-5">
        <Tabs value={tab} onChange={setTab} options={[{ value: "daily", label: "Daily balances" }, { value: "bridge", label: "Bridge invoices" }]} />
      </div>

      {tab === "bridge" ? (
        <BridgeInvoices />
      ) : (
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="space-y-6">
          <Panel eyebrow={asOf} title="Needed for the reconciliations" bodyClassName="divide-y divide-border">
            <ErrorNote error={needed.error} />
            {!needed.data ? (
              <Loading />
            ) : (
              needed.data.needed.map((n, i) => (
                <button key={i} type="button" onClick={() => pick(n)} className="flex w-full items-center justify-between gap-3 px-5 py-2.5 text-left hover:bg-secondary/40">
                  <span className="text-[12px]">
                    {n.label}
                    <span className="ml-2 font-mono text-[10.5px] text-muted-foreground">{n.source || n.account}</span>
                  </span>
                  <StatusBadge status={n.keyed ? "pass" : "fail"} label={n.keyed ? n.keyed : "Missing"} />
                </button>
              ))
            )}
          </Panel>

          <Panel eyebrow={asOf} title="Keyed statements" bodyClassName="divide-y divide-border">
            {!list.data ? (
              <Loading />
            ) : !list.data.data.length ? (
              <p className="px-5 py-4 text-[12px] text-muted-foreground">Nothing keyed for this date.</p>
            ) : (
              list.data.data.map((s) => (
                <div key={s.id} className="flex items-start justify-between gap-3 px-5 py-3">
                  <div>
                    <p className="text-[12.5px]">
                      {types.data?.[s.type]?.label || s.type} · <span className="font-mono">{s.source}</span>
                      {s.account && <span className="font-mono text-muted-foreground"> ({s.account})</span>}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] tabular">
                      {formatNumber(s.balance, 2)} {s.currency}
                      {s.interest != null && ` · interest ${formatNumber(s.interest, 2)}`}
                      {s.items && ` · ${s.items.length} item(s)`}
                    </p>
                    <p className="mt-0.5 text-[10.5px] text-muted-foreground">
                      {s.id} · {s.entered_by}, {formatDateTime(s.entered_at)}
                      {s.reference && ` · ${s.reference}`}
                    </p>
                  </div>
                  <button type="button" onClick={() => remove(s.id)} className="btn btn-ghost" title="Delete">
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))
            )}
          </Panel>
        </div>

        <Panel eyebrow="Key in" title="Add a statement">
          <form onSubmit={save} className="space-y-3 px-5 py-4 text-[12px]">
            <Field label="Type">
              <select value={form.type} onChange={set("type")} className="field w-full">
                {Object.entries(types.data || {}).map(([k, t]) => (
                  <option key={k} value={k}>
                    {t.label}
                  </option>
                ))}
              </select>
            </Field>
            {form.type === "WALLET" ? (
              <>
                <Field label="Wallet account">
                  <select value={form.account} onChange={set("account")} className="field w-full">
                    <option value="">Choose…</option>
                    {["10321", "10322", "10323", "10340"].map((a) => (
                      <option key={a}>{a}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Wallet (name or address)">
                  <input value={form.source} onChange={set("source")} className="field w-full" placeholder="DFNS-HOT-01" />
                </Field>
              </>
            ) : form.type === "KONGAPAY" ? (
              <Field label="KongaPay account">
                <select value={form.account} onChange={set("account")} className="field w-full">
                  <option value="">Choose…</option>
                  <option value="10130">10130 settlement</option>
                  <option value="10131">10131 manual settlement</option>
                </select>
              </Field>
            ) : form.type === "BANK" ? (
              // Settyl's NGN collection banks: the source (WEMA, PROVIDUS) follows the account (server: controls/otc.js BANK_ACCOUNTS)
              <Field label="Bank account">
                <select value={form.account} onChange={set("account")} className="field w-full">
                  <option value="">Choose…</option>
                  <option value="10140">10140 Wema 0127645623</option>
                  <option value="10141">10141 Providus 5400721735</option>
                </select>
              </Field>
            ) : (
              spec &&
              // Ask for the source unless the type has one fixed source (a pattern like LP01…LP99 is not fixed)
              (spec.sources.length > 1 || /…|\s/.test(spec.sources[0] || "")) && (
                <Field label={form.type === "LP_STATEMENT" ? "LP code" : "Source"}>
                  <input value={form.source} onChange={set("source")} className="field w-full" placeholder={form.type === "LP_STATEMENT" ? "LP01" : spec.sources.join(", ")} />
                </Field>
              )
            )}
            <Field label={`Balance${spec?.currency ? ` (${spec.currency})` : ""}${spec?.items ? " — blank to total the items" : ""}`}>
              <AmountInput value={form.balance} onChange={(v) => setForm((f) => ({ ...f, balance: v }))} signed className="field w-full" />
            </Field>
            {spec?.interest && (
              <Field label="Accrued interest (NGN)">
                <AmountInput value={form.interest} onChange={(v) => setForm((f) => ({ ...f, interest: v }))} className="field w-full" />
              </Field>
            )}
            {spec?.items && (
              <Field label="Items: paste CSV, one “ticket / trade ID, amount” per line">
                <textarea value={form.items} onChange={set("items")} rows={5} className="field w-full font-mono" placeholder={"trade_id,amount\nTRD-20261208-0051,34482.76"} />
                {form.items.trim() && <p className="mt-1 text-[10.5px] text-muted-foreground">{parseItems(form.items).length} item(s) read</p>}
              </Field>
            )}
            <Field label="Reference (optional)">
              <input value={form.reference} onChange={set("reference")} className="field w-full" />
            </Field>
            <button type="submit" className="btn btn-primary w-full justify-center">
              Save for {asOf}
            </button>
            <p className="text-[10.5px] text-muted-foreground">A second statement for the same source and date replaces the first.</p>
          </form>
        </Panel>
      </div>
      )}
    </div>
  );
}

function Field({ label, children }) {
  return (
    <label className="block">
      <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}
