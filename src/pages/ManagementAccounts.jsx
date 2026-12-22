import { Fragment, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronRight, Download } from "lucide-react";
import { useApi } from "@/lib/useApi";
import { formatDate, formatMoney } from "@/lib/format";
import { Panel, PageHeader, Tabs, Loading, ErrorNote } from "@/components/Panel";
import { COMPANY_TABS } from "@/pages/Ledger";
import { cn } from "@/lib/utils";

const ENTITIES = [...COMPANY_TABS, { value: "GROUP", label: "Group · USD", lcy: "USD" }];
const STATEMENTS = [
  { value: "income", label: "Income statement" },
  { value: "balance", label: "Balance sheet" },
  { value: "cashflow", label: "Cash flow" },
];

// Dates in the user's time zone (toISOString would give UTC's date)
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function presets() {
  const t = new Date();
  const y = t.getFullYear(), m = t.getMonth();
  const q = Math.floor(m / 3) * 3;
  return [
    { key: "mtd", label: "This month", from: iso(new Date(y, m, 1)), to: iso(t) },
    { key: "last", label: "Last month", from: iso(new Date(y, m - 1, 1)), to: iso(new Date(y, m, 0)) },
    { key: "qtd", label: "Quarter to date", from: iso(new Date(y, q, 1)), to: iso(t) },
    { key: "ytd", label: "Year to date", from: iso(new Date(y, 0, 1)), to: iso(t) },
  ];
}

// Accounting style: negatives in brackets
const money = (v, ccy) => (v < 0 ? `(${formatMoney(-v, ccy)})` : formatMoney(v, ccy));

export default function ManagementAccounts() {
  const [company, setCompany] = useState("STABYL-PAY");
  const [statement, setStatement] = useState("income");
  const ytd = presets().find((p) => p.key === "ytd");
  const [period, setPeriod] = useState({ from: ytd.from, to: ytd.to });
  const { data, error } = useApi(`/management-accounts?company=${company}&from=${period.from}&to=${period.to}`);
  const preset = presets().find((p) => p.from === period.from && p.to === period.to)?.key;

  return (
    <div>
      <PageHeader
        eyebrow="Management accounts"
        title="Financial statements"
        description="Income statement, balance sheet and cash flow for each entity in its own currency, and for the group in USD. Built from journals posted to Business Central plus opening balances, on the same statement lines BC reports on. The group is a management view: translated at today's closing rate, with intercompany balances and recharges eliminated."
        actions={<Tabs value={company} onChange={setCompany} options={ENTITIES} />}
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
          <Panel
            eyebrow={`${data.company_name} · ${data.currency}`}
            title={STATEMENTS.find((s) => s.value === statement).label}
            action={
              <div className="flex flex-wrap items-center gap-2">
                <Tabs value={statement} onChange={setStatement} options={STATEMENTS} />
                <button type="button" className="btn btn-ghost" onClick={() => downloadCsv(data, statement)} title="Download this statement as CSV">
                  <Download className="h-3.5 w-3.5" /> CSV
                </button>
              </div>
            }
          >
            <p className="border-b border-border px-5 py-2.5 font-mono text-[10.5px] uppercase tracking-[0.14em] text-muted-foreground">
              {statement === "balance" ? `As at ${formatDate(data.to)}` : `${formatDate(data.from)} – ${formatDate(data.to)}`}
            </p>
            <StatementTable rows={rowsFor(data, statement)} currency={data.currency} company={data.company} />
          </Panel>
          <Summary data={data} />
        </div>
      )}
    </div>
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

// The statement as rows: { kind: "heading" | "line" | "subtotal" | "total" | "note", label, amount, accounts }
function rowsFor(d, statement) {
  const rows = [];
  const block = (heading, sec, totalLabel) => {
    rows.push({ kind: "heading", label: heading });
    if (!sec.lines.length) rows.push({ kind: "note", label: "Nothing in this period" });
    for (const l of sec.lines) rows.push({ kind: "line", label: l.name, amount: l.amount, accounts: l.accounts, exception: l.exception });
    rows.push({ kind: "subtotal", label: totalLabel, amount: sec.total });
  };
  if (statement === "income") {
    const is = d.income_statement;
    block("Revenue", is.revenue, "Total revenue");
    block("Cost of sales", is.cost_of_sales, "Total cost of sales");
    rows.push({ kind: "total", label: "Gross profit", amount: is.gross_profit });
    block("Operating and other expenses", is.expenses, "Total expenses");
    rows.push({ kind: "total", label: "Net profit for the period", amount: is.net_profit });
  } else if (statement === "balance") {
    const bs = d.balance_sheet;
    block("Assets", bs.assets, "Total assets");
    block("Liabilities", bs.liabilities, "Total liabilities");
    block("Equity", bs.equity, "Total equity");
    rows.push({ kind: "total", label: "Total liabilities and equity", amount: bs.total_liabilities_and_equity });
  } else {
    const cf = d.cash_flow;
    block("Operating activities", cf.operating, "Net cash from operating activities");
    if (cf.investing.lines.length) block("Investing activities", cf.investing, "Net cash from investing activities");
    block("Financing activities", cf.financing, "Net cash from financing activities");
    rows.push({ kind: "total", label: "Net change in cash", amount: cf.net_change });
    rows.push({ kind: "line", label: "Cash at the start of the period", amount: cf.cash_start });
    rows.push({ kind: "total", label: "Cash at the end of the period", amount: cf.cash_end });
  }
  return rows;
}

function StatementTable({ rows, currency, company }) {
  const [open, setOpen] = useState({});
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[480px] border-collapse text-[12.5px]">
        <tbody>
          {rows.map((r, i) => {
            if (r.kind === "heading") {
              return (
                <tr key={i} className="border-b border-border bg-secondary/40">
                  <td colSpan={2} className="px-5 pb-2 pt-4 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
                    {r.label}
                  </td>
                </tr>
              );
            }
            if (r.kind === "note") {
              return (
                <tr key={i} className="border-b border-border/60">
                  <td colSpan={2} className="px-5 py-2.5 text-muted-foreground">{r.label}</td>
                </tr>
              );
            }
            const strong = r.kind === "subtotal" || r.kind === "total";
            const canOpen = r.accounts?.length > 0;
            const key = `${r.label}-${i}`;
            return (
              <Fragment key={i}>
                <tr className={cn("border-b border-border/60", r.kind === "total" && "border-t-2 border-t-border bg-secondary/30", r.exception && "tone-warn")}>
                  <td className={cn("px-5 py-2.5", strong && "font-medium")}>
                    {canOpen ? (
                      <button type="button" onClick={() => setOpen((o) => ({ ...o, [key]: !o[key] }))} className="inline-flex items-center gap-1.5 text-left hover:text-primary">
                        <ChevronRight className={cn("h-3 w-3 shrink-0 text-muted-foreground transition-transform", open[key] && "rotate-90")} />
                        {r.label}
                      </button>
                    ) : (
                      <span className={cn(r.kind === "line" && "pl-[18px]")}>{r.label}</span>
                    )}
                  </td>
                  <td className={cn("px-5 py-2.5 text-right font-mono tabular", strong && "font-medium")}>{money(r.amount, currency)}</td>
                </tr>
                {canOpen &&
                  open[key] &&
                  r.accounts.map((a) => (
                    <tr key={a.account_no} className="border-b border-border/40 bg-secondary/15 text-[12px]">
                      <td className="py-1.5 pl-12 pr-5 text-muted-foreground">
                        {company !== "GROUP" ? (
                          <Link to="/ledger/$accountNo" params={{ accountNo: a.account_no }} search={{ company }} className="hover:text-primary">
                            <span className="font-mono text-[11px]">{a.account_no}</span> {a.name}
                          </Link>
                        ) : (
                          <>
                            <span className="font-mono text-[11px]">{a.account_no}</span> {a.name}
                          </>
                        )}
                      </td>
                      <td className="px-5 py-1.5 text-right font-mono tabular text-muted-foreground">{money(a.amount, currency)}</td>
                    </tr>
                  ))}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Summary({ data }) {
  const ccy = data.currency;
  const bs = data.balance_sheet;
  const cf = data.cash_flow;
  const checks = [
    { ok: bs.balanced, label: "Balance sheet balances", detail: bs.balanced ? "Assets equal liabilities and equity" : `Off by ${money(bs.difference, ccy)}` },
    { ok: cf.reconciles, label: "Cash flow explains the change in cash", detail: cf.reconciles ? `${money(cf.cash_start, ccy)} → ${money(cf.cash_end, ccy)}` : `Off by ${money(cf.difference, ccy)}` },
  ];
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-border bg-card p-5">
        <p className="eyebrow">Headlines</p>
        <dl className="mt-3 space-y-2.5 text-[12.5px]">
          {[
            ["Revenue", data.income_statement.revenue.total],
            ["Net profit", data.income_statement.net_profit],
            ["Total assets", bs.total_assets],
            ["Cash at the end", cf.cash_end],
          ].map(([k, v]) => (
            <div key={k} className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="font-mono tabular">{money(v, ccy)}</dd>
            </div>
          ))}
        </dl>
      </div>
      <div className="rounded-lg border border-border bg-card p-5 text-[12px]">
        <p className="eyebrow">Checks</p>
        <ul className="mt-3 space-y-2.5">
          {checks.map((c) => (
            <li key={c.label}>
              <p className={c.ok ? "text-foreground" : "text-[hsl(0_60%_40%)]"}>
                {c.ok ? "✓" : "✗"} {c.label}
              </p>
              <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">{c.detail}</p>
            </li>
          ))}
        </ul>
      </div>
      {(data.unposted_in_period > 0 || data.unmapped_accounts?.length > 0) && (
        <div className="rounded-lg border tone-warn p-5 text-[12px]">
          {data.unposted_in_period > 0 && (
            <p>
              {data.unposted_in_period} journal(s) in this period are staged or approved but not posted, so they aren't in these figures.{" "}
              <Link to="/transactions" className="underline">Staging queue</Link>
            </p>
          )}
          {data.unmapped_accounts?.length > 0 && <p className="mt-2">Accounts on no statement line: {data.unmapped_accounts.join(", ")}</p>}
        </div>
      )}
      <p className="px-1 text-[11.5px] leading-relaxed text-muted-foreground">{data.note}</p>
    </div>
  );
}

function downloadCsv(data, statement) {
  const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const out = [[STATEMENTS.find((s) => s.value === statement).label, data.company_name, data.currency].map(q).join(",")];
  out.push(statement === "balance" ? `As at,${data.to}` : `From,${data.from},To,${data.to}`);
  out.push("Line,Account,Amount");
  for (const r of rowsFor(data, statement)) {
    if (r.kind === "heading" || r.kind === "note") {
      out.push(q(r.label));
      continue;
    }
    out.push(`${q(r.label)},,${r.amount}`);
    for (const a of r.accounts || []) out.push(`${q(`  ${a.name}`)},${a.account_no},${a.amount}`);
  }
  const url = URL.createObjectURL(new Blob([out.join("\n")], { type: "text/csv" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: `${statement}-${data.company}-${data.from}-${data.to}.csv` });
  link.click();
  URL.revokeObjectURL(url);
}
