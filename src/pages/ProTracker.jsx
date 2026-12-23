import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, ChevronDown, ChevronRight, Plus, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import { formatDate, formatMoney } from "@/lib/format";
import { cn } from "@/lib/utils";
import StatusPill from "@/components/StatusPill";
import { Panel, PageHeader, Tabs, Loading, ErrorNote } from "@/components/Panel";

// Stabyl Pro tracker (server: proTracker). Client trades post nothing (T1): TigerBeetle holds each
// client's balance. This follows what does post: client money in and out, credit-backed trades
// (T5 → T6 / T7) and the fees taken from client money until the sweep (T3).

const CLIENT_STATES = {
  active: { label: "Active", tone: "border-border bg-secondary/60 text-muted-foreground" },
  credit_open: { label: "Credit open", tone: "tone-warn" },
  credit_overdue: { label: "Credit overdue", tone: "tone-bad" },
};
const CREDIT_STATES = {
  open: { label: "Unfunded", tone: "tone-warn" },
  part_funded: { label: "Part funded", tone: "tone-info" },
  funded: { label: "Funded", tone: "tone-ok" },
  closed_out: { label: "Closed out", tone: "border-border bg-secondary/60 text-muted-foreground" },
  unmatched: { label: "No T5", tone: "tone-bad" },
};
// A step chip's look by its journal's status (as on the OTC tracker)
const CHIP = {
  posted: "tone-ok",
  queued: "tone-warn",
  draft: "tone-info",
  recorded: "border-border bg-secondary/40 text-muted-foreground",
  failed: "tone-bad",
};
const CHIP_TITLE = { posted: "Posted to BC", queued: "Approved · queued", draft: "Staged", recorded: "Memo · no entry", failed: "Failed" };

const money = (n, asset) => formatMoney(n, asset || "USD");
const signed = (n, asset) => (Math.abs(n) < 0.005 ? "—" : `${n > 0 ? "+" : "−"}${money(Math.abs(n), asset)}`);

export default function ProTracker() {
  const [view, setView] = useState("clients");
  const [q, setQ] = useState(() => new URLSearchParams(window.location.search).get("q") || "");
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  const query = useMemo(() => (q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""), [q]);
  async function load() {
    try {
      setData(await api(`/pro-tracker${query}`));
      setError(null);
    } catch (e) {
      setError(e);
    }
  }
  useEffect(() => {
    const t = setTimeout(load, 180);
    return () => clearTimeout(t);
  }, [query]);

  const c = data?.counts || {};
  const label = (text, n) => `${text}${n ? ` · ${n}` : ""}`;

  return (
    <div>
      <PageHeader
        eyebrow="Stabyl Pro"
        title="Pro tracker"
        description="Client money in and out of Stabyl Pro, credit-backed trades from execution to funding, and the fees waiting to leave client money. Each match on the order book posts (T1) between the two clients' balances, so a client's net here follows its trades; a match against the OTC desk books only the client's side (the desk's is its OTC step). Credit-backed orders run from the match to funding (T6) or, past the 48-hour terms, a close-out at spot (T7)."
        actions={
          <div className="flex items-center gap-2">
            <button type="button" className="btn btn-ghost" onClick={load}>
              <RefreshCw className="h-3.5 w-3.5" /> Refresh
            </button>
            <Link to="/new" search={{ rule: "pro.ngn_deposit" }} className="btn btn-primary">
              <Plus className="h-3.5 w-3.5" /> New Pro entry
            </Link>
          </div>
        }
      />

      <div className="mb-5 flex flex-wrap items-center gap-3">
        <Tabs
          value={view}
          onChange={setView}
          options={[
            { value: "clients", label: label("Clients", c.clients) },
            { value: "credit", label: label("Credit trades", c.credit_open ? `${c.credit_open} open` : c.credit) },
            { value: "fees", label: label("Fees & sweep", c.to_sweep ? `${c.to_sweep} to sweep` : null) },
          ]}
        />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Client, trade ref or document no." className="field w-full max-w-[280px]" />
        {c.credit_overdue > 0 && (
          <button type="button" onClick={() => setView("credit")} className="tone-bad inline-flex items-center gap-1 border px-2 py-[3px] font-mono text-[10px] uppercase tracking-[0.14em]">
            <AlertTriangle className="h-2.5 w-2.5" /> {c.credit_overdue} credit overdue
          </button>
        )}
        {c.issues > 0 && (
          <span className="tone-bad inline-flex items-center gap-1 border px-2 py-[3px] font-mono text-[10px] uppercase tracking-[0.14em]">
            <AlertTriangle className="h-2.5 w-2.5" /> {c.issues} failed
          </span>
        )}
      </div>

      <ErrorNote error={error} />

      {!data ? (
        <Panel>
          <Loading />
        </Panel>
      ) : view === "clients" ? (
        <Clients rows={data.clients} credit={data.credit} />
      ) : view === "credit" ? (
        <CreditTrades rows={data.credit} />
      ) : (
        <Fees rows={data.fees} days={data.fee_days} />
      )}
    </div>
  );
}

function Empty({ children }) {
  return (
    <Panel>
      <p className="px-5 py-12 text-center text-[12.5px] text-muted-foreground">{children}</p>
    </Panel>
  );
}

function StatePill({ s }) {
  return <span className={cn("whitespace-nowrap border px-2 py-[3px] font-mono text-[10px] uppercase tracking-[0.14em]", s.tone)}>{s.label}</span>;
}

// ── Clients ───────────────────────────────────────────────────────────────────────────────────

function Clients({ rows, credit }) {
  const [open, setOpen] = useState({});
  if (!rows.length) return <Empty>No Stabyl Pro clients in this view.</Empty>;
  return (
    <div className="space-y-3">
      {rows.map((c) => {
        const expanded = open[c.client_id] ?? c.state !== "active";
        return <ClientCard key={c.client_id} c={c} credit={credit} expanded={expanded} onToggle={() => setOpen((o) => ({ ...o, [c.client_id]: !expanded }))} />;
      })}
    </div>
  );
}

function ClientCard({ c, credit, expanded, onToggle }) {
  const st = CLIENT_STATES[c.state] || CLIENT_STATES.active;
  const trades = credit.filter((t) => c.credit_trades.includes(t.key));
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-card">
      <button type="button" onClick={onToggle} className="grid w-full grid-cols-[18px_minmax(0,1.3fr)_minmax(0,2fr)_auto] items-center gap-4 px-5 py-4 text-left hover:bg-secondary/40">
        {expanded ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
        <div className="min-w-0">
          <p className="truncate text-[13px]">{c.client_name || c.client_id}</p>
          <p className="mt-0.5 truncate font-mono text-[11.5px] text-muted-foreground">
            {c.client_id} · {c.movements.length} movement{c.movements.length === 1 ? "" : "s"} · last {formatDate(c.last_activity)}
          </p>
        </div>
        <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 font-mono text-[11.5px]">
          {(c.portal || []).map((p) => (
            <span key={p.currency} title={`Pro portal ${p.currency} balance: ${p.assets.join(" + ")} on 21110 for ${c.client_id}, at face value`}>
              <span className="text-muted-foreground">{p.currency} </span>
              <span className={cn(p.net < 0 && "text-destructive")}>{money(p.net, p.currency)}</span>
              {(p.assets.length > 1 || p.assets[0] !== p.currency) && <span className="text-muted-foreground"> · {p.assets.join("+")}</span>}
            </span>
          ))}
          {c.open_credit.map((o) => (
            <span key={o.key} className={o.overdue ? "text-destructive" : "text-[hsl(32_60%_30%)]"} title={`Credit trade ${o.key}: unfunded on 11710${o.reserved_left ? `; ${o.reserved_asset} ${o.reserved_left} reserved` : ""}`}>
              {money(o.open, o.asset)} on credit{o.hours_left != null ? ` · ${o.hours_left < 0 ? `${Math.abs(o.hours_left)}h overdue` : `${o.hours_left}h left`}` : o.age_days != null ? ` · ${o.age_days}d` : ""}
            </span>
          ))}
          {c.credit_line?.enabled && (
            <span className="text-muted-foreground" title="Credit privilege (Clients): open credit on 11710 against the USD limit">
              credit {money(c.credit_line.open_usd, "USD")} of {money(c.credit_line.limit_usd, "USD")}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {c.issues.length > 0 && (
            <span className="tone-bad inline-flex items-center gap-1 border px-2 py-[3px] font-mono text-[10px] uppercase tracking-[0.14em]">
              <AlertTriangle className="h-2.5 w-2.5" /> {c.issues.length} failed
            </span>
          )}
          <StatePill s={st} />
        </div>
      </button>

      {expanded && (
        <div className="border-t border-border">
          <BalanceGrid balances={c.balances} portal={c.portal || []} />
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border px-5 py-3">
            <span className="eyebrow mr-2">Enter</span>
            {c.actions.map((a) => (
              <StepButton key={a.kind} a={a} title={`${a.label}: enter ${a.code} for ${c.client_name || c.client_id}`} />
            ))}
            {trades.length > 0 && <span className="mx-2 h-4 w-px bg-border" />}
            {trades.map((t) => (
              <span key={t.key} className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
                {t.trade_ref || "credit"}: {t.steps.map((s) => <StepChip key={s.id} s={s} />)}
              </span>
            ))}
          </div>
          <Movements rows={c.movements} />
        </div>
      )}
    </section>
  );
}

// Per asset: what came in, went out, was credited before funding, and the fees taken; net is what's on 21110.
// Each Pro portal balance (NGN: NGN + cNGN; USD: USD + the coins) gets a total row under its assets.
function BalanceGrid({ balances, portal }) {
  const row = (b, label, total) => (
    <tr key={label} className={cn("border-b border-border/60 last:border-0", total && "bg-secondary/40")}>
      <td className={cn("px-3 py-2.5 font-mono", total && "font-medium")}>{label}</td>
      <td className="px-3 py-2.5 text-right font-mono">{money(b.deposited, b.asset || b.currency)}</td>
      <td className="px-3 py-2.5 text-right font-mono">{money(b.withdrawn, b.asset || b.currency)}</td>
      <td className="px-3 py-2.5 text-right font-mono">{signed(b.traded || 0, b.asset || b.currency)}</td>
      <td className="px-3 py-2.5 text-right font-mono">{signed(b.credit, b.asset || b.currency)}</td>
      <td className="px-3 py-2.5 text-right font-mono">{money(b.fees, b.asset || b.currency)}</td>
      <td className={cn("px-3 py-2.5 text-right font-mono font-medium", b.net < 0 && "text-destructive")}>{money(b.net, b.asset || b.currency)}</td>
    </tr>
  );
  const groups = portal.length ? portal : balances.map((b) => ({ currency: b.asset, assets: [b.asset] }));
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[720px] text-[12px]">
        <thead className="border-b border-border bg-secondary/30">
          <tr>
            <th className="th text-left">Asset</th>
            <th className="th text-right">Deposited</th>
            <th className="th text-right" title="Paid out, with the fees and charges debited with it">Withdrawn</th>
            <th className="th text-right" title="Order-book matches (T1): what the client bought (+) and paid or sold (−)">Traded</th>
            <th className="th text-right" title="Credit-backed trades (T5), less what a close-out (T7) took from the balance (the reserved asset, the default fee)">Credit</th>
            <th className="th text-right" title="Stabyl's fees on this client: its trading fees on each match (T1) and its deposit and withdrawal fees">Fees</th>
            <th className="th text-right" title="Net posted to 21110 Client Balances">Net on 21110</th>
          </tr>
        </thead>
        <tbody>
          {groups.flatMap((g) => [
            ...g.assets.map((a) => balances.find((b) => b.asset === a)).filter(Boolean).map((b) => row(b, b.asset)),
            ...(g.deposited != null && (g.assets.length > 1 || g.assets[0] !== g.currency) ? [row(g, `${g.currency} balance (portal)`, true)] : []),
          ])}
        </tbody>
      </table>
    </div>
  );
}

function Movements({ rows }) {
  return (
    <div className="overflow-x-auto border-t border-border">
      <table className="w-full min-w-[980px] text-[12px]">
        <thead className="border-b border-border bg-secondary/30">
          <tr>
            <th className="th text-left">Date</th>
            <th className="th text-left">Step</th>
            <th className="th text-left">Document</th>
            <th className="th text-left">Reference</th>
            <th className="th text-left">Asset</th>
            <th className="th text-right" title="What the movement did to the client's balance on 21110">Client balance</th>
            <th className="th text-right" title="Stabyl's revenue on the movement (4xxxx)">Fees</th>
            <th className="th text-right" title="Stabyl's own cost on the movement (5xxxx): rail, gas, Bridge">Costs</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => (
            <tr key={m.id} className="border-b border-border/60 last:border-0 align-top">
              <td className="whitespace-nowrap px-3 py-2.5">{formatDate(m.value_date)}</td>
              <td className="px-3 py-2.5">
                <StepChip s={m} />
                <span className="mt-1 block max-w-[260px] text-[11px] text-muted-foreground">{m.title}</span>
              </td>
              <td className="px-3 py-2.5">
                <Link to="/transactions/$transactionId" params={{ transactionId: m.id }} className="font-mono text-primary hover:underline">
                  {m.document_no || m.id}
                </Link>
                <div className="mt-1">
                  <StatusPill status={m.status} />
                </div>
              </td>
              <td className="px-3 py-2.5 font-mono text-[11.5px] text-muted-foreground">{m.trade_ref || m.withdrawal_ref || m.reference || "—"}</td>
              <td className="px-3 py-2.5 font-mono">{m.asset || "—"}</td>
              <td className={cn("px-3 py-2.5 text-right font-mono", m.client_change < 0 && "text-destructive", m.client_change > 0 && "text-[hsl(158_52%_21%)]")}>{signed(m.client_change, m.asset)}</td>
              <td className="px-3 py-2.5 text-right font-mono">
                <Amounts items={m.fees} />
              </td>
              <td className="px-3 py-2.5 text-right font-mono">
                <Amounts items={m.costs} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Amounts({ items }) {
  if (!items?.length) return <span className="text-muted-foreground">—</span>;
  return items.map((f, i) => (
    <span key={i} className="block" title={`${f.account_no} ${f.account_name || ""}`}>
      {money(f.amount, f.currency)} <span className="text-[10.5px] text-muted-foreground">{f.account_no}</span>
    </span>
  ));
}

// ── Credit trades ─────────────────────────────────────────────────────────────────────────────

function CreditTrades({ rows }) {
  if (!rows.length) return <Empty>No credit-backed trades in this view.</Empty>;
  return (
    <div className="space-y-3">
      {rows.map((t) => (
        <CreditCard key={t.key} t={t} />
      ))}
    </div>
  );
}

function CreditCard({ t }) {
  const st = CREDIT_STATES[t.state] || CREDIT_STATES.open;
  const pct = (n) => `${t.amount > 0 ? Math.max(0, Math.min(100, (n / t.amount) * 100)) : 0}%`;
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="grid grid-cols-[minmax(0,1.3fr)_minmax(0,2fr)_auto] items-center gap-4 px-5 py-4">
        <div className="min-w-0">
          <p className="font-mono text-[13px] tracking-tight">{t.trade_ref || "No trade ref"}</p>
          <p className="mt-0.5 truncate text-[12px] text-muted-foreground">
            {t.client_name || t.client_id || "No client"}
            {t.counterparty ? ` · counterparty ${t.counterparty}` : ""} · {formatDate(t.value_date)}
          </p>
        </div>
        <div className="min-w-0">
          <div className="flex h-2 overflow-hidden rounded-full bg-secondary">
            <div className="bg-[hsl(158_45%_32%)]" style={{ width: pct(t.funded) }} title={`Funded ${money(t.funded, t.asset)}`} />
            <div className="bg-[hsl(205_25%_60%)]" style={{ width: pct(t.closed_out) }} title={`Closed out ${money(t.closed_out, t.asset)}`} />
          </div>
          <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">
            {money(t.funded, t.asset)} of {money(t.amount, t.asset)} funded
            {t.closed_out > 0.005 ? ` · ${money(t.closed_out, t.asset)} closed out` : ""}
            {t.open > 0.005 ? (
              <span className={t.overdue ? "text-destructive" : "text-[hsl(32_60%_30%)]"}>
                {" "}
                · {money(t.open, t.asset)} unfunded{" "}
                {t.due_at
                  ? t.hours_left < 0
                    ? `· due ${formatDate(t.due_at.slice(0, 10))} ${t.due_at.slice(11, 16)} UTC, ${Math.abs(t.hours_left)}h overdue (terms ${t.terms_hours}h)`
                    : `· due ${formatDate(t.due_at.slice(0, 10))} ${t.due_at.slice(11, 16)} UTC, ${t.hours_left}h left`
                  : t.age_days != null
                    ? `for ${t.age_days}d (terms ${t.terms_hours}h)`
                    : ""}
              </span>
            ) : null}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {t.overdue && (
            <span className="tone-bad inline-flex items-center gap-1 border px-2 py-[3px] font-mono text-[10px] uppercase tracking-[0.14em]">
              <AlertTriangle className="h-2.5 w-2.5" /> Overdue
            </span>
          )}
          <StatePill s={st} />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-px border-t border-border bg-border sm:grid-cols-3 xl:grid-cols-6">
        {[
          [t.due_at ? "Owed (credit T1)" : "Credited (T5)", money(t.amount, t.asset)],
          ...(t.reserved_asset ? [[`Reserved ${t.reserved_asset} (no withdrawal)`, money(t.reserved_left, t.reserved_asset)]] : []),
          ["Funded (T6)", money(t.funded, t.asset)],
          ["Closed out (T7)", money(t.closed_out, t.asset)],
          ...(t.reserved_asset
            ? []
            : [
                ["Recovered at market", t.closed_out > 0.005 ? money(t.recovered, t.asset) : "—"],
                ["Written off (60110)", t.closed_out > 0.005 ? money(t.written_off, t.asset) : "—"],
              ]),
          ["Open on 11710", money(t.open, t.asset)],
        ].map(([k, v]) => (
          <div key={k} className="bg-card px-5 py-3">
            <p className="eyebrow">{k}</p>
            <div className="mt-1 font-mono text-[12.5px]">{v}</div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 border-t border-border px-5 py-3">
        <span className="eyebrow mr-2">Steps</span>
        {t.steps.map((s) => (
          <StepChip key={s.id} s={s} />
        ))}
        {t.actions.length > 0 && <span className="mx-2 h-4 w-px bg-border" />}
        {t.actions.map((a) => (
          <StepButton key={a.kind} a={a} primary={a.kind === "next"} title={`${a.label}: enter ${a.code} for ${t.trade_ref || t.client_id}`} />
        ))}
        {t.state === "funded" && <span className="font-mono text-[11.5px] text-[hsl(158_52%_21%)]">Done</span>}
      </div>
      {t.issues.length > 0 && <Issues items={t.issues} />}
    </section>
  );
}

// ── Fees & sweep ──────────────────────────────────────────────────────────────────────────────

function Fees({ rows, days }) {
  return (
    <div className="space-y-5">
      {rows.length ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {rows.map((f) => (
            <FeeCard key={f.asset} f={f} />
          ))}
        </div>
      ) : (
        <Empty>No Pro fees yet.</Empty>
      )}
      <Panel>
        <div className="border-b border-border px-5 py-3">
          <p className="eyebrow">Daily trading fees (T2) and sweeps (T3)</p>
        </div>
        {days.length ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-[12px]">
              <thead className="border-b border-border bg-secondary/30">
                <tr>
                  <th className="th text-left">Date</th>
                  <th className="th text-left">Step</th>
                  <th className="th text-left">Document</th>
                  <th className="th text-left">Asset</th>
                  <th className="th text-right">Trades</th>
                  <th className="th text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                {days.map((d) => (
                  <tr key={d.id} className="border-b border-border/60 last:border-0">
                    <td className="whitespace-nowrap px-3 py-2.5">{formatDate(d.trade_date)}</td>
                    <td className="px-3 py-2.5">
                      <StepChip s={d} /> <span className="text-[11px] text-muted-foreground">{d.kind === "sweep" ? "Swept to own funds" : "Fees charged"}</span>
                    </td>
                    <td className="px-3 py-2.5">
                      <Link to="/transactions/$transactionId" params={{ transactionId: d.id }} className="font-mono text-primary hover:underline">
                        {d.document_no || d.id}
                      </Link>
                    </td>
                    <td className="px-3 py-2.5 font-mono">{d.asset}</td>
                    <td className="px-3 py-2.5 text-right font-mono">{d.trades ?? "—"}</td>
                    <td className="px-3 py-2.5 text-right font-mono">{money(d.amount, d.asset)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="px-5 py-8 text-center text-[12.5px] text-muted-foreground">No trading fees or sweeps in this view.</p>
        )}
      </Panel>
    </div>
  );
}

// One asset: fees earned and swept, and the client-funds control's view of client money vs 21110
function FeeCard({ f }) {
  const tone = f.shortfall ? "tone-bad" : f.to_sweep ? "tone-warn" : "tone-ok";
  const pill = f.shortfall ? "Shortfall" : f.to_sweep ? "To sweep" : "Matched";
  const rows = [
    ["Trading fees (T2)", money(f.trading, f.asset)],
    ["Deposit & withdrawal fees", money(f.other, f.asset)],
    ["Swept (T3)", money(f.swept, f.asset)],
    ["Client money held", f.held != null ? money(f.held, f.asset) : "—"],
    ["Client balances (21110)", f.owed != null ? money(f.owed, f.asset) : "—"],
    ...(f.credit_receivable ? [["Open credit trades (11710)", money(f.credit_receivable, f.asset)]] : []),
  ];
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex items-center justify-between gap-3 px-5 py-4">
        <div>
          <p className="font-mono text-[13px]">{f.asset}</p>
          <p className="mt-0.5 font-mono text-[11.5px] text-muted-foreground">{money(f.earned, f.asset)} earned</p>
        </div>
        <StatePill s={{ tone, label: pill }} />
      </div>
      <table className="w-full border-t border-border text-[12px]">
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k} className="border-b border-border/60">
              <td className="px-5 py-1.5 text-muted-foreground">{k}</td>
              <td className="px-5 py-1.5 text-right font-mono">{v}</td>
            </tr>
          ))}
          <tr className="bg-secondary/30 font-medium">
            <td className="px-5 py-2">{f.shortfall ? "Shortfall in client money" : "Fees left in client money"}</td>
            <td className={cn("px-5 py-2 text-right font-mono", f.shortfall && "text-destructive")}>{money(f.shortfall || f.to_sweep, f.asset)}</td>
          </tr>
        </tbody>
      </table>
      {(f.explain || f.actions.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
          {f.explain && <p className="text-[11.5px] text-muted-foreground">{f.explain}</p>}
          {f.actions.map((a) => (
            <StepButton key={a.kind} a={a} primary title={`Enter ${a.code}: sweep ${money(f.to_sweep, f.asset)} of fees out of client money`} />
          ))}
        </div>
      )}
    </section>
  );
}

// ── Shared ────────────────────────────────────────────────────────────────────────────────────

function Issues({ items }) {
  return (
    <div className="border-t border-border px-5 py-3">
      <p className="eyebrow mb-2">Failed journals</p>
      <ul className="space-y-1 text-[12px]">
        {items.map((j) => (
          <li key={j.id}>
            <Link to="/transactions/$transactionId" params={{ transactionId: j.id }} className="font-mono text-primary hover:underline">
              {j.id}
            </Link>{" "}
            <span className="text-muted-foreground">
              {j.step} · {j.document_no || "no document"} · {j.failure_stage === "validation" ? "validation" : "Business Central"}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// Opens New entry on the step's rule, with what the tracker knows (client, asset, trade ref, amount) filled in
function StepButton({ a, title, primary }) {
  return (
    <Link to="/new" search={{ rule: a.event_type, prefill: a.prefill || {} }} title={title} className={cn("btn !px-2 !py-[3px] !text-[11px]", primary ? "btn-primary" : "btn-ghost")}>
      <Plus className="h-3 w-3" /> {a.label} ({a.code})
    </Link>
  );
}

function StepChip({ s }) {
  const cls = cn("inline-flex items-center border px-1.5 py-[2px] font-mono text-[10.5px] tracking-[0.06em] hover:brightness-95", CHIP[s.status] || CHIP.draft);
  return (
    <Link to="/transactions/$transactionId" params={{ transactionId: s.id }} className={cls} title={`${s.step}: ${CHIP_TITLE[s.status] || s.status}${s.document_no ? ` · ${s.document_no}` : ""}`}>
      {s.step}
    </Link>
  );
}
