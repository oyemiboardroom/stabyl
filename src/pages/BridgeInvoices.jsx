// Bridge invoices: Bridge's transaction history and monthly invoices, reconciled line by line
// against each other and the order form (the br2 workpaper), with the month's ledger beside it.
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useApi } from "@/lib/useApi";
import { api } from "@/lib/api";
import { notify } from "@/lib/toast";
import { formatNumber } from "@/lib/format";
import { Panel, Loading, ErrorNote } from "@/components/Panel";
import { StatusBadge } from "@/components/ControlRow";

const money = (n) => (n === null || n === undefined ? "—" : formatNumber(n, 2));

// "name,qty,rate,amount" per line, as printed on the invoice (a header line is skipped)
function parseInvoiceLines(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const cells = raw.split(/\t|,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((c) => c.trim().replace(/^"|"$/g, ""));
    if (cells.length < 2 || !cells[0]) continue;
    const n = (v) => Number(String(v ?? "").replace(/[$,%\s]/g, ""));
    const amount = n(cells[cells.length - 1]);
    if (!Number.isFinite(amount) || cells[cells.length - 1] === "") continue;
    out.push({ name: cells[0], qty: cells.length > 3 ? n(cells[1]) : 1, rate: cells.length > 3 ? n(cells[2]) : amount, amount });
  }
  return out;
}

export default function BridgeInvoices() {
  const invoices = useApi("/bridge/invoices");
  const activity = useApi("/bridge/activity");
  const periods = [...new Set([...(invoices.data?.data || []).map((i) => i.period), ...(activity.data?.periods || [])])].sort().reverse();
  const [period, setPeriod] = useState("");
  const p = period || periods[0] || "";
  const recon = useApi(p ? `/bridge/invoices/${p}/recon` : null);
  const reload = () => (invoices.reload(), activity.reload(), recon.reload());

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
      <div className="space-y-6">
        <Panel
          eyebrow="Invoice vs transaction history vs order form"
          title={p ? `Bridge ${p}` : "Bridge invoices"}
          action={
            <select value={p} onChange={(e) => setPeriod(e.target.value)} className="field">
              {periods.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          }
        >
          <ErrorNote error={recon.error} />
          {!p ? (
            <p className="px-5 py-4 text-[12px] text-muted-foreground">Import Bridge's transaction history and key an invoice to start.</p>
          ) : !recon.data ? (
            <Loading />
          ) : (
            <Recon r={recon.data} onStaged={reload} />
          )}
        </Panel>
      </div>
      <div className="space-y-6">
        <ImportActivity onDone={reload} />
        <KeyInvoice onDone={reload} />
      </div>
    </div>
  );
}

function Recon({ r, onStaged }) {
  const disputes = r.variances.filter((v) => v.direction === "DISPUTE");
  const favour = r.variances.filter((v) => v.direction === "IN_FAVOUR");
  const l = r.ledger || {};
  const biPosted = (l.invoice_journals || []).length > 0;

  async function stage() {
    try {
      const j = await api(`/bridge/invoices/${encodeURIComponent(r.invoice_no)}/stage`, { method: "POST", body: {} });
      notify(`${j.id} staged (${j.status})`);
      onStaged();
    } catch (e) {
      notify(e.message, "bad");
    }
  }

  return (
    <div className="space-y-5 px-5 py-4 text-[12px]">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label={r.invoice_no ? `Invoice ${r.invoice_no}` : "Invoice"} value={r.invoice ? money(r.invoice.total) : "Not keyed"} />
        <Stat label="Order form says" value={money(r.expected_fees)} />
        <Stat label="To dispute" value={money(r.dispute_total)} tone={r.dispute_total > 0 ? "bad" : undefined} />
        <Stat label="Underbilled (may follow)" value={money(-(r.in_favour_total || 0))} />
        <Stat label="Monthly minimum" value={money(r.minimum)} />
        <Stat label="Minimum not billed" value={money(r.minimum_shortfall)} tone={r.minimum_shortfall > 0 ? "warn" : undefined} />
        <Stat label="Transactions" value={`${r.activity_count ?? r.transactions?.total ?? 0}`} />
        <Stat label="Open on 20120" value={money(l.open_20120)} />
      </div>

      {r.lines?.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-[12px] tabular">
            <thead>
              <tr className="border-b border-border text-left text-[11px] text-muted-foreground">
                <th className="py-1.5 pr-2 font-normal">Invoice line</th>
                <th className="py-1.5 pr-2 text-right font-normal">Billed qty</th>
                <th className="py-1.5 pr-2 text-right font-normal">History qty</th>
                <th className="py-1.5 pr-2 text-right font-normal">Billed</th>
                <th className="py-1.5 pr-2 text-right font-normal">Order form</th>
                <th className="py-1.5 text-right font-normal">Difference</th>
              </tr>
            </thead>
            <tbody>
              {r.lines.map((x) => (
                <tr key={x.key} className={`border-b border-border/60 ${x.key === "ORCH_NET" ? "font-medium" : ""}`}>
                  <td className="py-1.5 pr-2">{x.name}</td>
                  <td className="py-1.5 pr-2 text-right font-mono">{x.invoice_qty === undefined ? "" : formatNumber(x.invoice_qty, x.basis === "Volume" ? 2 : 0)}</td>
                  <td className={`py-1.5 pr-2 text-right font-mono ${x.qty_difference ? "text-[hsl(var(--warn,30_90%_45%))]" : ""}`}>
                    {x.schedule_qty === undefined ? "" : formatNumber(x.schedule_qty, x.basis === "Volume" ? 2 : 0)}
                  </td>
                  <td className="py-1.5 pr-2 text-right font-mono">{money(x.billed)}</td>
                  <td className="py-1.5 pr-2 text-right font-mono">{money(x.expected)}</td>
                  <td className="py-1.5 text-right font-mono">{x.difference ? money(x.difference) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {r.variances?.length > 0 && (
        <div className="grid gap-4 md:grid-cols-2">
          <VarianceList title="Raise with Bridge" items={disputes} status="fail" />
          <VarianceList title="In Stabyl's favour (accrue, Bridge may catch up)" items={favour} status="alert" />
        </div>
      )}
      {r.transactions?.misclassified?.length > 0 && (
        <p className="text-[11.5px] text-muted-foreground">
          OUSD payouts billed as Standard: <span className="font-mono">{r.transactions.misclassified.join(", ")}</span>
        </p>
      )}
      {r.transactions?.ousd_onramp?.length > 0 && (
        <p className="text-[11.5px] text-muted-foreground">
          OUSD on-ramps (orchestration 0.5%, capped at $0.01 each): <span className="font-mono">{r.transactions.ousd_onramp.join(", ")}</span>
        </p>
      )}

      <div className="rounded-sm border border-border p-3">
        <p className="mb-2 font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">Ledger for {r.period}</p>
        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
          <Stat label="Fees accrued (50130 / 20120)" value={money(l.fees_accrued)} />
          <Stat label="Minimum accrued (BM)" value={money(l.minimum_accrued)} />
          <Stat label="Invoice true-up" value={money(l.true_up)} />
          <Stat label="Minimum still to accrue" value={money(Math.max(0, (l.expected_minimum_accrual || 0) - (l.minimum_accrued || 0)))} />
        </div>
        <ul className="mt-3 space-y-1 text-[11.5px]">
          {[...(l.minimum_journals || []).map((j) => ({ ...j, what: `BM minimum ${money(j.accrued)}` })), ...(l.invoice_journals || []).map((j) => ({ ...j, what: `BI ${j.invoice_no} ${money(j.total)}` })), ...(l.paid || []).map((j) => ({ ...j, what: `BP debited ${money(j.amount)}`, status: "posted" }))].map((j) => (
            <li key={j.journal_id} className="flex items-center gap-2">
              <Link to="/transactions/$transactionId" params={{ transactionId: j.journal_id }} className="font-mono underline-offset-2 hover:underline">
                {j.journal_id}
              </Link>
              <span>{j.what}</span>
              <span className="text-muted-foreground">{j.value_date}</span>
              {j.status && <StatusBadge status={j.status === "posted" ? "pass" : "info"} label={j.status} />}
            </li>
          ))}
        </ul>
        {r.invoice && !biPosted && (
          <button type="button" onClick={stage} className="btn btn-primary mt-3">
            Stage the invoice journal (BI)
          </button>
        )}
      </div>
    </div>
  );
}

function Stat({ label, value, tone }) {
  return (
    <div>
      <p className="font-mono text-[9.5px] uppercase tracking-[0.14em] text-muted-foreground">{label}</p>
      <p className={`mt-0.5 font-mono text-[13px] tabular ${tone === "bad" ? "text-destructive" : tone === "warn" ? "text-amber-600" : ""}`}>{value}</p>
    </div>
  );
}

function VarianceList({ title, items, status }) {
  return (
    <div>
      <p className="mb-1.5 font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">{title}</p>
      {!items.length ? (
        <p className="text-[11.5px] text-muted-foreground">None.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((v, i) => (
            <li key={i} className="text-[11.5px]">
              <div className="flex items-center justify-between gap-2">
                <span>
                  <StatusBadge status={status} label={v.category} /> {v.line}
                </span>
                <span className="font-mono">{money(Math.abs(v.amount))}</span>
              </div>
              <p className="mt-0.5 text-muted-foreground">{v.explain}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ImportActivity({ onDone }) {
  const [csv, setCsv] = useState("");
  async function run(e) {
    e.preventDefault();
    try {
      const out = await api("/bridge/activity", { method: "POST", body: { csv } });
      notify(`${out.id}: ${out.imported} transaction(s) for ${out.periods.join(", ")}${out.replaced ? ` (${out.replaced} replaced)` : ""}`);
      setCsv("");
      onDone();
    } catch (err) {
      notify(err.message, "bad");
    }
  }
  async function file(e) {
    const f = e.target.files?.[0];
    if (f) setCsv(await f.text());
  }
  return (
    <Panel eyebrow="Bridge → Transactions → Export" title="Import transaction history">
      <form onSubmit={run} className="space-y-3 px-5 py-4 text-[12px]">
        <input type="file" accept=".csv,text/csv" onChange={file} className="block w-full text-[11.5px]" />
        <textarea value={csv} onChange={(e) => setCsv(e.target.value)} rows={5} className="field w-full font-mono" placeholder={"Transaction ID,Txn date,Type,Product,Status,Source currency,Source rail,Source amount,Destination currency,Destination rail,Destination amount,Developer fee"} />
        <button type="submit" disabled={!csv.trim()} className="btn btn-primary w-full justify-center">
          Import
        </button>
        <p className="text-[10.5px] text-muted-foreground">
          Each row is tagged as the br2 workpaper does: excluded, OUSD-discounted or standard, and the invoice line it drives. A transaction ID imported again replaces the earlier row.
        </p>
      </form>
    </Panel>
  );
}

function KeyInvoice({ onDone }) {
  const [f, setF] = useState({ invoice_no: "", period: "", invoice_date: "", total: "", lines: "" });
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const lines = f.lines.trim() ? parseInvoiceLines(f.lines) : [];
  const sum = lines.reduce((s, l) => s + l.amount, 0);
  async function save(e) {
    e.preventDefault();
    try {
      const inv = await api("/bridge/invoices", {
        method: "POST",
        body: { invoice_no: f.invoice_no, period: f.period, invoice_date: f.invoice_date || undefined, total: f.total === "" ? undefined : Number(f.total), lines },
      });
      notify(`${inv.invoice_no} keyed for ${inv.period}${inv.replaced?.length ? ` (replaces ${inv.replaced.join(", ")})` : ""}`);
      setF({ invoice_no: "", period: "", invoice_date: "", total: "", lines: "" });
      onDone();
    } catch (err) {
      notify(err.message, "bad");
    }
  }
  const label = (t) => <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">{t}</span>;
  return (
    <Panel eyebrow="As printed" title="Key an invoice">
      <form onSubmit={save} className="space-y-3 px-5 py-4 text-[12px]">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            {label("Invoice no.")}
            <input value={f.invoice_no} onChange={set("invoice_no")} className="field w-full" placeholder="INV25757" />
          </label>
          <label className="block">
            {label("Billing month")}
            <input type="month" value={f.period} onChange={set("period")} className="field w-full" />
          </label>
          <label className="block">
            {label("Invoice date")}
            <input type="date" value={f.invoice_date} onChange={set("invoice_date")} className="field w-full" />
          </label>
          <label className="block">
            {label("Total (USD)")}
            <input type="number" step="any" value={f.total} onChange={set("total")} className="field w-full text-right font-mono" />
          </label>
        </div>
        <label className="block">
          {label("Lines: name, qty, rate, amount")}
          <textarea value={f.lines} onChange={set("lines")} rows={7} className="field w-full font-mono" placeholder={"Wire Fee,16,10,160\nSWIFT Volume Fee,894543.55,0.05,447.27"} />
        </label>
        {lines.length > 0 && (
          <p className="text-[10.5px] text-muted-foreground">
            {lines.length} line(s), adding up to {money(sum)}
            {f.total !== "" && Math.abs(sum - Number(f.total)) > 0.01 && <span className="text-destructive"> — not the total</span>}
          </p>
        )}
        <button type="submit" disabled={!lines.length} className="btn btn-primary w-full justify-center">
          Save the invoice
        </button>
      </form>
    </Panel>
  );
}
