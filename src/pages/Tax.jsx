import { useEffect, useState } from "react";
import { CheckCircle2, Download } from "lucide-react";
import { useAuth } from "@/lib/AuthContext";
import { useApi } from "@/lib/useApi";
import { api } from "@/lib/api";
import { notify } from "@/lib/toast";
import { formatDate, formatMoney } from "@/lib/format";
import { Panel, PageHeader, Tabs, Loading, ErrorNote } from "@/components/Panel";
import { COMPANY_TABS } from "@/pages/Ledger";
import { cn } from "@/lib/utils";

// Dates in the user's time zone (toISOString would give UTC's date)
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function presets() {
  const t = new Date();
  const y = t.getFullYear(), m = t.getMonth();
  const q = Math.floor(m / 3) * 3;
  return [
    { key: "mtd", label: "This month", from: iso(new Date(y, m, 1)), to: iso(t) },
    { key: "last", label: "Last month", from: iso(new Date(y, m - 1, 1)), to: iso(new Date(y, m, 0)) },
    { key: "lastq", label: "Last quarter", from: iso(new Date(y, q - 3, 1)), to: iso(new Date(y, q, 0)) },
    { key: "ytd", label: "Year to date", from: iso(new Date(y, 0, 1)), to: iso(t) },
  ];
}
const money = (v, ccy) => (v < 0 ? `(${formatMoney(-v, ccy)})` : formatMoney(v, ccy));
const pct = (r) => (r === null || r === undefined ? "" : `${Math.round(r * 1000) / 10}%`);

const COLS = [
  ["supplies", "Supplies"],
  ["output_tax", "Output tax"],
  ["purchases", "Purchases"],
  ["input_tax", "Input tax"],
  ["wht_base", "WHT base"],
  ["wht_deducted", "WHT deducted"],
  ["wht_suffered", "WHT suffered"],
];
const ROLE = { supply: "Supply", output_tax: "Output tax", purchase: "Purchase", input_tax: "Input tax", wht_deducted: "WHT deducted", wht_suffered: "WHT suffered" };

export default function Tax() {
  const [company, setCompany] = useState("STABYL-PAY");
  const ytd = presets().find((p) => p.key === "ytd");
  const [period, setPeriod] = useState({ from: ytd.from, to: ytd.to });
  const { data, error } = useApi(`/tax/report?company=${company}&from=${period.from}&to=${period.to}`);
  const preset = presets().find((p) => p.from === period.from && p.to === period.to)?.key;
  const rc = data?.return_currency;
  const [view, setView] = useState("lcy");
  const shown = rc && view === rc.toLowerCase() ? rc : data?.lcy;
  const field = shown === data?.lcy ? "lcy" : rc?.toLowerCase();

  return (
    <div>
      <PageHeader
        eyebrow="Tax"
        title="Tax report"
        description="Tax by tax code for each company and period, from the tax lines the engine posts: taxable and exempt supplies with their output tax, purchases with their input tax, and withholding tax. Amounts are in the company's LCY; Stabyl Payments' GST/HST return is filed in CAD, so its figures also come in CAD at each line's posting-date rate. It is the source for the returns Business Central doesn't produce (Nigeria; Canada if not from BC's GST/HST report)."
        actions={<Tabs value={company} onChange={(c) => { setCompany(c); setView("lcy"); }} options={COMPANY_TABS} />}
      />

      <div className="mb-5 flex flex-wrap items-end gap-3">
        <div className="inline-flex flex-wrap gap-0.5 rounded-sm border border-border bg-card p-0.5">
          {presets().map((p) => (
            <button
              key={p.key}
              type="button"
              onClick={() => setPeriod({ from: p.from, to: p.to })}
              className={cn("rounded-[3px] px-3 py-1.5 text-[12px] tracking-tight", preset === p.key ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground")}
            >
              {p.label}
            </button>
          ))}
        </div>
        <DateField label="From" value={period.from} max={period.to} onChange={(from) => from && setPeriod((p) => ({ ...p, from }))} />
        <DateField label="To" value={period.to} min={period.from} onChange={(to) => to && setPeriod((p) => ({ ...p, to }))} />
      </div>

      <ErrorNote error={error} />
      {!data ? (
        <Loading />
      ) : (
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_300px]">
          <div className="space-y-6">
            <Panel
              eyebrow={`${data.company_name} · ${shown}`}
              title="By tax code"
              action={
                <div className="flex flex-wrap items-center gap-2">
                  {rc && <Tabs value={view} onChange={setView} options={[{ value: "lcy", label: data.lcy }, { value: rc.toLowerCase(), label: rc }]} />}
                  <button type="button" className="btn btn-ghost" onClick={() => downloadCsv(data)} title="Every tax line in the period, as CSV">
                    <Download className="h-3.5 w-3.5" /> CSV
                  </button>
                </div>
              }
            >
              <p className="border-b border-border px-5 py-2.5 font-mono text-[10.5px] uppercase tracking-[0.14em] text-muted-foreground">
                {formatDate(data.from)} – {formatDate(data.to)}
              </p>
              {data.codes.length ? (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[860px] border-collapse text-[12.5px]">
                    <thead>
                      <tr className="border-b border-border bg-secondary/40 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                        <th className="px-5 py-2.5 text-left font-normal">Tax code</th>
                        <th className="px-3 py-2.5 text-right font-normal">Rate</th>
                        {COLS.map(([k, label]) => (
                          <th key={k} className="px-3 py-2.5 text-right font-normal">{label}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.codes.map((c) => (
                        <tr key={c.code} className="border-b border-border/60">
                          <td className="px-5 py-2.5">
                            <span className="font-mono">{c.code}</span> <span className="text-muted-foreground">{c.name}</span>
                            {c.exempt && <span className="ml-1.5 border px-1 py-[1px] font-mono text-[9px] uppercase tracking-[0.12em] text-muted-foreground">exempt</span>}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular">{pct(c.rate)}</td>
                          {COLS.map(([k]) => (
                            <td key={k} className="px-3 py-2.5 text-right font-mono tabular">{c[field]?.[k] ? money(c[field][k], shown) : "—"}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="px-5 py-6 text-[12.5px] text-muted-foreground">No posted tax lines in this period.</p>
              )}
              {data.note && <p className="border-t border-border px-5 py-2.5 text-[11px] text-muted-foreground">{data.note}</p>}
            </Panel>
            <Reconcile company={company} />
            <Defaults company={company} />
          </div>
          <Summary data={data} field={field} ccy={shown} />
        </div>
      )}
    </div>
  );
}

function Summary({ data, field, ccy }) {
  const t = data.totals[field] || data.totals.lcy;
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-border bg-card p-5">
        <p className="eyebrow">Return</p>
        <dl className="mt-3 space-y-2.5 text-[12.5px]">
          {[
            ["Taxable supplies", t.taxable_supplies],
            ["Exempt supplies", t.exempt_supplies],
            ["Output tax", t.output_tax],
            ["Input tax", t.input_tax],
            ["Net tax payable", t.net_tax_payable],
            ["WHT deducted (to remit)", t.wht_deducted],
            ["WHT suffered (credit notes)", t.wht_suffered],
          ].map(([k, v]) => (
            <div key={k} className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="font-mono tabular">{money(v, ccy)}</dd>
            </div>
          ))}
        </dl>
      </div>
      {data.unposted > 0 && (
        <div className="rounded-lg border border-border bg-card p-5 text-[12px] text-[hsl(32_60%_30%)]">
          {data.unposted} journal{data.unposted === 1 ? "" : "s"} with tax lines in this period {data.unposted === 1 ? "isn't" : "aren't"} posted yet, so {data.unposted === 1 ? "it isn't" : "they aren't"} in these figures.
        </div>
      )}
    </div>
  );
}

// Month-end: the engine's tax lines against BC's tax entries and WHT balances (live mode)
function Reconcile({ company }) {
  const t = new Date();
  const last = new Date(t.getFullYear(), t.getMonth() - 1, 1);
  const [month, setMonth] = useState(`${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, "0")}`);
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState(null);
  async function run() {
    setBusy(true);
    try {
      const r = await api(`/controls/tax-reconciliation?month=${month}`);
      setRes(r);
      if (r.skipped) notify(r.message);
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }
  const rows = (res?.rows || []).filter((r) => r.company === company);
  return (
    <Panel eyebrow="Month-end control" title="Reconcile with Business Central">
      <div className="flex flex-wrap items-end gap-2 px-5 py-3.5">
        <label className="block">
          <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">Month</span>
          <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="field" />
        </label>
        <button type="button" onClick={run} disabled={busy} className="btn btn-ghost">
          Reconcile with BC
        </button>
        <p className="w-full text-[10.5px] text-muted-foreground">
          GST/HST and VAT: the console's supplies and tax by code and document against BC's tax entries. WHT: against BC's net change on the WHT accounts. The tax.lines control (OTC controls, monthly) checks the console's own tax lines.
        </p>
        {res && !res.skipped && (
          <div className="w-full border-t border-border/60 pt-2 text-[11px]">
            {res.notes?.map((n) => (
              <p key={n} className="mb-1 text-muted-foreground">{n}</p>
            ))}
            {!rows.length ? (
              <p className="text-muted-foreground">Nothing to reconcile for this company in {res.month}.</p>
            ) : rows.every((r) => r.pass) ? (
              <p className="inline-flex items-center gap-1 border tone-ok px-1.5 py-[2px] font-mono text-[9.5px] uppercase tracking-[0.12em]">
                <CheckCircle2 className="h-2.5 w-2.5" /> {rows.length} tax code{rows.length === 1 ? "" : "s"} match BC for {res.month}
              </p>
            ) : (
              <ul className="space-y-1">
                {rows
                  .filter((r) => !r.pass)
                  .map((r) => (
                    <li key={`${r.code}-${r.account_no || ""}`} className="text-[hsl(32_60%_30%)]">
                      <span className="font-mono">{r.code || "unmapped"}{r.account_no ? ` · ${r.account_no}` : ""}</span>: {r.issues.join("; ")}
                      {r.documents?.length > 0 && (
                        <span className="text-muted-foreground"> · documents: {r.documents.slice(0, 6).map((d) => `${d.document_no} (${d.issue})`).join(", ")}{r.documents.length > 6 ? "…" : ""}</span>
                      )}
                    </li>
                  ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </Panel>
  );
}

// Default tax code per account: the code a line carries when its rule line doesn't set one. Revenue
// accounts start on the company's exempt code; the advisors' matrix switches them to taxable ones.
function Defaults({ company }) {
  const { can } = useAuth();
  const editable = can("settings");
  const { data, error, reload } = useApi(`/tax/defaults?company=${company}`);
  const [draft, setDraft] = useState({});
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    setDraft({});
    setNote("");
  }, [company]);
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  const pending = Object.entries(draft).filter(([no, code]) => (data.accounts.find((a) => a.account_no === no)?.tax_code || "") !== code);
  const rateOf = (code) => data.codes.find((c) => c.code === code);
  const label = (code) => (code ? `${code}${rateOf(code) ? ` · ${pct(rateOf(code).rate)}` : ""}` : "No default");
  async function save() {
    setBusy(true);
    try {
      const r = await api("/tax/defaults", { method: "PUT", body: { company, note: note.trim() || undefined, changes: pending.map(([account_no, code]) => ({ account_no, tax_code: code || null })) } });
      notify(r.changed.length ? `Saved ${r.changed.length} default${r.changed.length === 1 ? "" : "s"}: journals built from now on use them` : "Nothing changed");
      setDraft({});
      setNote("");
      reload();
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }
  const history = showAll ? data.history : data.history.slice(0, 8);
  return (
    <Panel eyebrow={`${data.company_name} · settings`} title="Default tax codes">
      <p className="border-b border-border px-5 py-2.5 text-[11px] text-muted-foreground">
        The code a line on each account carries when its rule doesn't set one. A GST/HST or VAT code carves the tax out of the line's tax-inclusive amount; an exempt code only tags it; no default leaves it untaxed. Revenue accounts give output tax, expense accounts input tax. A change applies to journals built after it, not to ones already staged.
        {!editable && " Changing them needs the settings permission (an admin)."}
      </p>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] border-collapse text-[12.5px]">
          <thead>
            <tr className="border-b border-border bg-secondary/40 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
              <th className="px-5 py-2.5 text-left font-normal">Account</th>
              <th className="px-3 py-2.5 text-left font-normal">Built in</th>
              <th className="px-3 py-2.5 text-left font-normal">Default</th>
            </tr>
          </thead>
          <tbody>
            {["revenue", "expense"].map((cat) => [
              <tr key={cat} className="border-b border-border/60 bg-secondary/20">
                <td colSpan={3} className="px-5 py-1.5 font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">{cat === "revenue" ? "Revenue · output tax" : "Expense · input tax"}</td>
              </tr>,
              ...data.accounts
                .filter((a) => a.category === cat)
                .map((a) => {
                  const value = draft[a.account_no] ?? (a.tax_code || "");
                  const changed = value !== (a.tax_code || "");
                  return (
                    <tr key={a.account_no} className={cn("border-b border-border/60", changed && "bg-primary/5")}>
                      <td className="px-5 py-2">
                        <span className="font-mono">{a.account_no}</span> <span className="text-muted-foreground">{a.name}</span>
                      </td>
                      <td className="px-3 py-2 font-mono text-[11.5px] text-muted-foreground">{label(a.built_in)}</td>
                      <td className="px-3 py-2">
                        {editable ? (
                          <select value={value} onChange={(e) => setDraft((d) => ({ ...d, [a.account_no]: e.target.value }))} className="field py-1 font-mono text-[11.5px]" aria-label={`Default tax code for ${a.account_no}`}>
                            <option value="">No default</option>
                            {data.codes.map((c) => (
                              <option key={c.code} value={c.code}>{label(c.code)}</option>
                            ))}
                          </select>
                        ) : (
                          <span className="font-mono text-[11.5px]">{label(a.tax_code)}</span>
                        )}
                        {a.source === "setting" && !changed && <span className="ml-1.5 border px-1 py-[1px] font-mono text-[9px] uppercase tracking-[0.12em] text-muted-foreground">set here</span>}
                      </td>
                    </tr>
                  );
                }),
            ])}
          </tbody>
        </table>
      </div>
      {editable && (
        <div className="flex flex-wrap items-end gap-2 border-t border-border px-5 py-3">
          <label className="block min-w-[240px] flex-1">
            <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">Note (why, e.g. the matrix version)</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} className="field w-full" />
          </label>
          <button type="button" className="btn btn-ghost" disabled={!pending.length || busy} onClick={() => setDraft({})}>
            Discard
          </button>
          <button type="button" className="btn btn-primary" disabled={!pending.length || busy} onClick={save}>
            Save {pending.length || ""} change{pending.length === 1 ? "" : "s"}
          </button>
        </div>
      )}
      {data.history.length > 0 && (
        <div className="border-t border-border px-5 py-3 text-[11px]">
          <p className="mb-1.5 font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">Changes</p>
          <ul className="space-y-1">
            {history.map((h, i) => (
              <li key={`${h.at}-${h.account_no}-${i}`} className="text-muted-foreground">
                {formatDate(h.at)} · <span className="font-mono text-foreground">{h.account_no}</span> {label(h.from)} → <span className="font-mono text-foreground">{label(h.to)}</span>
                {h.by ? ` · ${h.by}` : ""}
                {h.note ? ` · “${h.note}”` : ""}
              </li>
            ))}
          </ul>
          {data.history.length > 8 && (
            <button type="button" className="mt-1.5 text-[11px] underline underline-offset-2" onClick={() => setShowAll((v) => !v)}>
              {showAll ? "Show fewer" : `Show all ${data.history.length}`}
            </button>
          )}
        </div>
      )}
    </Panel>
  );
}

function DateField({ label, value, onChange, min, max }) {
  return (
    <label className="block">
      <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">{label}</span>
      <input type="date" value={value} min={min} max={max} onChange={(e) => onChange(e.target.value)} className="field" />
    </label>
  );
}

function downloadCsv(data) {
  const q = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;
  const rc = data.return_currency;
  const head = ["Posting date", "Document No.", "Event", "Tax code", "Role", "Account", "Description", `Amount (${data.lcy})`, "WHT base"];
  if (rc) head.push(`Amount (${rc})`, `${rc} per ${data.lcy}`, "Rate date");
  const out = [[`Tax report`, data.company_name, `${data.from} to ${data.to}`].map(q).join(","), head.map(q).join(",")];
  for (const l of data.lines) {
    const row = [l.posting_date, l.document_no, l.event_type, l.tax_code, ROLE[l.role] || l.role, l.account_no, l.description, l.amount, l.wht_base ?? ""];
    if (rc) row.push(l.return_amount ?? "", l.return_rate ?? "", l.return_rate_date ?? "");
    out.push(row.map(q).join(","));
  }
  const url = URL.createObjectURL(new Blob([out.join("\n")], { type: "text/csv" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: `tax-${data.company}-${data.from}-${data.to}.csv` });
  link.click();
  URL.revokeObjectURL(url);
}
