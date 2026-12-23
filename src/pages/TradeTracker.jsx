import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, ArrowLeftRight, ChevronDown, ChevronRight, Layers, Plus, RefreshCw, X } from "lucide-react";
import { api, arbitrage } from "@/lib/api";
import { notify } from "@/lib/toast";
import { formatDate, formatMoney } from "@/lib/format";
import { cn } from "@/lib/utils";
import StatusPill from "@/components/StatusPill";
import { Panel, PageHeader, Tabs, Loading, ErrorNote } from "@/components/Panel";

// Trade states (server: tradeTracker)
const STATES = {
  awaiting_deposit: { label: "Awaiting deposit", tone: "border-border bg-secondary/60 text-muted-foreground" },
  awaiting_conversion: { label: "Awaiting conversion", tone: "tone-info" },
  partially_filled: { label: "Partially filled", tone: "tone-warn" },
  in_progress: { label: "Filled · settling", tone: "tone-info" },
  complete: { label: "Complete", tone: "tone-ok" },
  refunded: { label: "Refunded", tone: "border-border bg-secondary/60 text-muted-foreground" },
};
// A step chip's look by its journal's status
const CHIP = {
  posted: "tone-ok",
  queued: "tone-warn",
  draft: "tone-info",
  recorded: "border-border bg-secondary/40 text-muted-foreground",
  failed: "tone-bad",
  missing: "border-dashed border-border bg-transparent text-muted-foreground/70",
};
const CHIP_TITLE = { posted: "Posted to BC", queued: "Approved · queued", draft: "Staged", recorded: "Memo · no entry", failed: "Failed", missing: "Not staged yet" };

const ngn = (n) => formatMoney(n, "NGN");
// A P&L figure in its trade's currency: NGN, or USD on a USDT off-ramp (server: offrampRow)
const pnlMoney = (m, n) => formatMoney(n, m?.pnl_currency || "NGN");
// A trade's deposits: naira, or USD on a reversed corridor (USD-NGN, deposited at Bridge)
const depositMoney = (t, n) => formatMoney(n, t.deposit_currency || "NGN");
// A rate as NGN per unit, to 2 decimals; "—" when the fill has none
const rate = (n) => (n ? Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 }) : "—");

export default function TradeTracker() {
  const [state, setState] = useState("open");
  const [q, setQ] = useState(() => new URLSearchParams(window.location.search).get("q") || "");
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState({});

  const query = useMemo(() => {
    const p = new URLSearchParams({ state });
    if (q.trim()) p.set("q", q.trim());
    return p.toString();
  }, [state, q]);

  async function load() {
    try {
      setData(await api(`/trade-tracker?${query}`));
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
  const openCount = (c.awaiting_deposit || 0) + (c.awaiting_conversion || 0) + (c.partially_filled || 0) + (c.in_progress || 0);
  const label = (text, n) => `${text}${n ? ` · ${n}` : ""}`;

  return (
    <div>
      <PageHeader
        eyebrow="OTC trades"
        title="OTC tracker"
        description="Every OTC trade from rate lock to payout. A trade filled in parts shows each fill with the steps its route still needs. Every step posts under the trade's stamp: fill 1 as STB-<stamp>-1C3, later fills as STB-<stamp>-2C3, -3C3. Unfilled naira is what's still open on 21010: convert it with another C3, or refund it (C2R UNFILLED)."
        actions={
          <div className="flex items-center gap-2">
            <button type="button" className="btn btn-ghost" onClick={load}>
              <RefreshCw className="h-3.5 w-3.5" /> Refresh
            </button>
            {/* A batch C3: tick the deposits of several trades awaiting conversion */}
            <Link to="/new" search={{ rule: "otc.conversion_executed" }} className="btn btn-ghost" title="One C3 over several trades' deposits: it gets its own trade ID and posts by client">
              <Layers className="h-3.5 w-3.5" /> Batch convert
            </Link>
            <Link to="/new" className="btn btn-primary">
              <Plus className="h-3.5 w-3.5" /> New entry
            </Link>
          </div>
        }
      />

      <div className="mb-5 flex flex-wrap items-center gap-3">
        <Tabs
          value={state}
          onChange={setState}
          options={[
            // Open (every unfinished state), then the states in the order a trade passes through them
            { value: "open", label: label("Open", openCount) },
            { value: "awaiting_deposit", label: label("Awaiting deposit", c.awaiting_deposit) },
            { value: "awaiting_conversion", label: label("Awaiting conversion", c.awaiting_conversion) },
            { value: "partially_filled", label: label("Partially filled", c.partially_filled) },
            { value: "in_progress", label: label("Settling", c.in_progress) },
            { value: "complete", label: label("Complete", c.complete) },
            { value: "refunded", label: label("Refunded", c.refunded) },
            { value: "all", label: label("All", data?.total) },
          ]}
        />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Trade ID, client or document no." className="field w-full max-w-[280px]" />
      </div>

      <ErrorNote error={error} />

      {!data ? (
        <Panel>
          <Loading />
        </Panel>
      ) : data.rows.length ? (
        <div className="space-y-3">
          {data.rows.map((t) => (
            <TradeCard key={t.trade_id} t={t} onChanged={load} expanded={open[t.trade_id] ?? t.state === "partially_filled"} onToggle={() => setOpen((o) => ({ ...o, [t.trade_id]: !(o[t.trade_id] ?? t.state === "partially_filled") }))} />
          ))}
        </div>
      ) : (
        <Panel>
          <p className="px-5 py-12 text-center text-[12.5px] text-muted-foreground">No trades in this view.</p>
        </Panel>
      )}
    </div>
  );
}

function TradeCard({ t, expanded, onToggle, onChanged }) {
  const [arbFill, setArbFill] = useState(null);
  const st = STATES[t.state] || STATES.awaiting_deposit;
  const base = t.reverse ? t.reverse.held : t.prefunded || t.batch_of?.length ? t.converted : t.deposited;
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-card">
      <button type="button" onClick={onToggle} className="grid w-full grid-cols-[18px_minmax(0,1.3fr)_minmax(0,2fr)_auto] items-center gap-4 px-5 py-4 text-left hover:bg-secondary/40">
        {expanded ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
        <div className="min-w-0">
          <p className="font-mono text-[13px] tracking-tight">{t.trade_id}</p>
          <p className="mt-0.5 truncate text-[12px] text-muted-foreground">
            {t.batch_of?.length ? `Batch of ${t.batch_of.join(", ")}` : t.client_name || t.client_id || "No client"} · {t.route || (t.batched_into ? "in batch" : "no route")}
            {t.prefunded ? " · pre-funded" : ""}
            {t.offramp ? " · USDT off-ramp" : ""}
            {(t.received_into || []).filter((k) => k !== "KONGAPAY").map((k) => ` · paid to ${k === "KONGAPAY_DIRECT" ? "KongaPay direct" : k === "WEMA" ? "Wema" : "Providus"}`).join("")} · {formatDate(t.value_date)}
          </p>
        </div>
        <FillBar t={t} base={base} />
        <div className="flex items-center gap-2">
          {t.issues.length > 0 && (
            <span className="tone-bad inline-flex items-center gap-1 border px-2 py-[3px] font-mono text-[10px] uppercase tracking-[0.14em]">
              <AlertTriangle className="h-2.5 w-2.5" /> {t.issues.length} failed
            </span>
          )}
          <span className={cn("whitespace-nowrap border px-2 py-[3px] font-mono text-[10px] uppercase tracking-[0.14em]", st.tone)}>{st.label}</span>
        </div>
      </button>

      {arbFill && (
        <ArbitrageModal
          t={t}
          f={arbFill}
          onClose={() => setArbFill(null)}
          onDone={() => {
            setArbFill(null);
            onChanged?.();
          }}
        />
      )}
      {expanded && (
        <div className="border-t border-border">
          <Figures t={t} />
          <TradeSteps t={t} />
          {/* Wider than the card on narrow screens: it scrolls sideways rather than clipping Steps and Next */}
          {t.fills.length > 0 && (
            <div className="overflow-x-auto">
            <table className="w-full min-w-[1180px] text-[12px]">
              <thead className="border-y border-border bg-secondary/30">
                <tr>
                  <th className="th text-left">Fill</th>
                  <th className="th text-left">C3 document</th>
                  <th className="th text-left">Route</th>
                  <th className="th text-right" title="Client rate: what the client buys USD at">Sell rate</th>
                  <th className="th text-right" title="Quoted rate: the desk / LP quote (a later fill keeps fill 1's)">Buy rate</th>
                  <th className="th text-right" title="What the fill executed at">Actual rate</th>
                  <th className="th text-right">Naira converted</th>
                  <th className="th text-right">USD owed</th>
                  <th className="th text-right">Expected spread</th>
                  <th className="th text-right">Gross P&amp;L</th>
                  <th className="th text-left">Steps</th>
                  <th className="th text-left">Next</th>
                </tr>
              </thead>
              <tbody>
                {t.fills.map((f) => (
                  <tr key={f.fill} className="border-b border-border/60 last:border-0 align-top">
                    <td className="px-3 py-3 font-mono">{f.fill}</td>
                    <td className="px-3 py-3">
                      <Link to="/transactions/$transactionId" params={{ transactionId: f.c3.id }} className="font-mono text-[12px] text-primary hover:underline">
                        {f.c3.document_no}
                      </Link>
                      <div className="mt-1">
                        <StatusPill status={f.c3.status} />
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3">
                      {f.rerouted_from ? (
                        <span title={`Re-routed from route ${f.rerouted_from} after an arbitrage sale (A2X → C3R)`}>
                          <span className="text-muted-foreground">{f.rerouted_from} → </span>
                          {f.route}
                        </span>
                      ) : (
                        f.route
                      )}
                      {f.rail ? <span className="text-muted-foreground"> · {f.rail}</span> : null}
                    </td>
                    <td className="px-3 py-3 text-right font-mono">{rate(f.client_sell_rate)}</td>
                    <td className="px-3 py-3 text-right font-mono">{rate(f.quoted_buy_rate)}</td>
                    <td className={cn("px-3 py-3 text-right font-mono", f.actual_buy_rate && f.quoted_buy_rate && f.actual_buy_rate > f.quoted_buy_rate && "text-[hsl(32_60%_30%)]")} title={f.actual_buy_rate && f.quoted_buy_rate ? `${f.actual_buy_rate > f.quoted_buy_rate ? "Worse" : f.actual_buy_rate < f.quoted_buy_rate ? "Better" : "Same"} than the quote by ${Math.abs(f.actual_buy_rate - f.quoted_buy_rate).toFixed(2)}` : undefined}>
                      {rate(f.actual_buy_rate)}
                    </td>
                    <td className="px-3 py-3 text-right font-mono">{f.ngn == null ? "—" : ngn(f.ngn)}</td>
                    <td className="px-3 py-3 text-right font-mono">{formatMoney(f.usd_owed, "USD")}</td>
                    <td className="px-3 py-3 text-right font-mono">{f.expected_spread == null ? "—" : ngn(f.expected_spread)}</td>
                    <td className="px-3 py-3 text-right">
                      <Margin m={f} label={`${t.trade_id} · fill ${f.fill}`} charges={f.charges} income={f.income} />
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex min-w-[150px] flex-wrap gap-1">
                        {f.path.map((s) => (
                          <StepChip key={s.code} s={s} />
                        ))}
                        {f.extras.map((s) => (
                          <StepChip key={s.id} s={{ ...s, code: s.code }} extra />
                        ))}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 font-mono text-[11.5px]">
                      {f.complete ? (
                        <span className="text-[hsl(158_52%_21%)]">Done</span>
                      ) : f.next_event ? (
                        <div className="flex items-center gap-1">
                          <StepButton step={{ event_type: f.next_event, trade: t.trade_id, fill: f.fill, sources: f.next_sources || [f.c3.id] }} title={`Enter ${f.next} for fill ${f.fill}`}>
                            {f.next}
                          </StepButton>
                          {f.arbitrage_available && (
                            <button type="button" className="btn btn-ghost !px-2 !py-[3px] !text-[11px]" onClick={() => setArbFill(f)} title="Sell the A2 coin back for naira on Stabyl Pro and re-route this fill through a Route B LP (A2X + C3R)">
                              <ArrowLeftRight className="h-3 w-3" /> Arbitrage
                            </button>
                          )}
                        </div>
                      ) : (
                        <span title="Every step is entered: waiting for a checker">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
          {t.issues.length > 0 && (
            <div className="border-t border-border px-5 py-3">
              <p className="eyebrow mb-2">Failed journals on this trade</p>
              <ul className="space-y-1 text-[12px]">
                {t.issues.map((j) => (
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
          )}
        </div>
      )}
    </section>
  );
}

// Deposited naira split into converted, refunded and unfilled
function FillBar({ t, base }) {
  if (t.offramp) {
    const o = t.offramp;
    return (
      <p className="font-mono text-[11px] text-muted-foreground">
        {formatMoney(o.destination, "USD")} to {o.beneficiary || "the beneficiary"} · fee {o.pct}% ({formatMoney(o.fee, "USD")})
        <span className="block">
          {t.deposited ? `USDT ${formatMoney(t.deposited, "USD").replace("$", "")} of ${formatMoney(o.due, "USD").replace("$", "")} received` : `USDT ${formatMoney(o.due, "USD").replace("$", "")} due · not received yet`}
          {o.short_open > 0.005 ? <span className="text-[hsl(32_60%_30%)]"> · {formatMoney(o.short_open, "USD")} short (11011): top up</span> : null}
          {o.excess_open > 0.005 ? <span className="text-[hsl(32_60%_30%)]"> · USDT {formatMoney(o.excess_open, "USD").replace("$", "")} over (21011): refund</span> : null}
          {o.refunded > 0.005 ? ` · USDT ${formatMoney(o.refunded, "USD").replace("$", "")} refunded` : null}
        </span>
      </p>
    );
  }
  if (!base) return <p className="text-[12px] text-muted-foreground">{t.due ? `Locked ${depositMoney(t, t.due)} · nothing deposited yet` : "Nothing deposited yet"}</p>;
  const pct = (n) => `${Math.max(0, Math.min(100, (n / base) * 100))}%`;
  return (
    <div className="min-w-0">
      <div className="flex h-2 overflow-hidden rounded-full bg-secondary">
        <div className="bg-[hsl(158_45%_32%)]" style={{ width: pct(t.converted) }} title={`Converted ${depositMoney(t, t.converted)}`} />
        <div className="bg-[hsl(205_25%_60%)]" style={{ width: pct(t.refunded) }} title={`Refunded ${ngn(t.refunded)}`} />
      </div>
      <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">
        {t.reverse ? (
          <>
            {formatMoney(t.reverse.sold, "USD")} of {formatMoney(t.reverse.held, "USD")} {t.reverse.asset} sold on Stabyl Pro
            {t.reverse.payable_ngn > 0 ? ` · ${ngn(t.reverse.paid_ngn)} of ${ngn(t.reverse.payable_ngn)} paid to the client` : ""}
            {t.reverse.margin_ngn > 0 ? ` · margin ${ngn(t.reverse.remitted_ngn)} of ${ngn(t.reverse.margin_ngn)} remitted` : ""}
          </>
        ) : (
          <>
            {t.batched_into ? (
              <>Converted in batch {t.batched_into.trade_id} · {ngn(t.converted)} of {ngn(base)} · payout and C4 are on the batch</>
            ) : (
              <>
                {t.fills.length} fill{t.fills.length === 1 ? "" : "s"} · {ngn(t.converted)} of {ngn(base)} converted
              </>
            )}
            {t.unfilled > 0.005 ? <span className="text-[hsl(32_60%_30%)]"> · {ngn(t.unfilled)} unfilled</span> : null}
          </>
        )}
      </p>
    </div>
  );
}

function Figures({ t }) {
  if (t.offramp) {
    const o = t.offramp;
    const usdt = (n) => `USDT ${formatMoney(n, "USD").replace("$", "")}`;
    const off = [
      ["Beneficiary gets", formatMoney(o.destination, "USD")],
      [`Fee (${o.pct}%)`, formatMoney(o.fee, "USD")],
      ["USDT due", usdt(o.due)],
      ["USDT received", t.deposited ? usdt(t.deposited) : "—"],
      ["Short / over (open)", o.difference == null ? "—" : o.short_open > 0.005 ? `${formatMoney(o.short_open, "USD")} short` : o.excess_open > 0.005 ? `${usdt(o.excess_open)} over` : "None"],
      ["Refunded", o.refunded > 0.005 ? usdt(o.refunded) : "—"],
      ["Beneficiary", o.beneficiary || "—"],
      ["Gross P&L (USD)", t.gross_pnl != null ? <Margin m={t} label={t.trade_id} charges={t.fills.flatMap((f) => f.charges || [])} income={t.fills.flatMap((f) => f.income || [])} /> : "—"],
    ];
    return (
      <div className="grid grid-cols-2 gap-px bg-border sm:grid-cols-4 xl:grid-cols-8">
        {off.map(([k, v]) => (
          <div key={k} className="bg-card px-5 py-3">
            <p className="eyebrow">{k}</p>
            <div className="mt-1 font-mono text-[12.5px]">{v}</div>
          </div>
        ))}
      </div>
    );
  }
  const cells = [
    [t.deposit_currency && t.deposit_currency !== "NGN" ? `Locked (${t.deposit_currency} in)` : t.fee_locked ? "Locked (principal + fee)" : "Locked principal", t.due != null ? depositMoney(t, t.due) : "No rate lock"],
    [`Destination (${t.destination?.currency || "USD"})`, <Destination d={t.destination} />],
    [t.prefunded ? "Pre-funded" : t.deposit_currency && t.deposit_currency !== "NGN" ? "Deposited at Bridge" : "Deposited", t.prefunded ? "Yes (P2)" : depositMoney(t, t.deposited)],
    // Client naira received into Wema, Providus or KongaPay's own account and not yet swept into 10130 (C2S)
    ...(t.unswept?.length
      ? [["Not yet in 10130", <span title="A1 / B1 pay from the KongaPay settlement account (10130): sweep first (C2S)">{t.unswept.map((u) => <span key={u.key} className="block text-[hsl(32_60%_30%)]">{ngn(u.ngn)} · {u.key === "KONGAPAY_DIRECT" ? "at KongaPay" : u.key === "WEMA" ? "Wema" : "Providus"}</span>)}</span>]]
      : []),
    ["Converted", `${ngn(t.converted)}${t.filled_pct != null ? ` · ${t.filled_pct}%` : ""}`],
    ["Refunded", ngn(t.refunded)],
    ["Unfilled (open on 21010)", ngn(t.unfilled)],
    ["Expected spread", t.expected_spread != null ? ngn(t.expected_spread) : "—"],
    ["Gross P&L", t.gross_pnl != null ? <Margin m={t} label={t.trade_id} charges={[...t.fills.flatMap((f) => f.charges || []), ...(t.trade_charges || [])]} income={[...t.fills.flatMap((f) => f.income || []), ...(t.trade_income || [])]} /> : "—"],
  ];
  return (
    <div className="grid grid-cols-2 gap-px bg-border sm:grid-cols-4 xl:grid-cols-8">
      {cells.map(([k, v]) => (
        <div key={k} className="bg-card px-5 py-3">
          <p className="eyebrow">{k}</p>
          <div className="mt-1 font-mono text-[12.5px]">{v}</div>
        </div>
      ))}
    </div>
  );
}

// The beneficiary's amount: locked (C1), with what the fills owe so far when it differs; with no
// rate lock, what the fills owe
function Destination({ d }) {
  if (!d || (d.locked == null && d.converted == null)) return "—";
  const fmt = (n) => formatMoney(n, d.currency);
  if (d.locked == null) return <span title="No rate lock: what the fills owe">{fmt(d.converted)}</span>;
  const gap = d.converted != null && Math.abs(d.converted - d.locked) >= 0.005;
  return (
    <span>
      {fmt(d.locked)}
      {gap && <span className="block text-[10.5px] text-muted-foreground">{fmt(d.converted)} converted</span>}
    </span>
  );
}

const signed = (n, ccy = "NGN") => `${n > 0 ? "+" : n < 0 ? "−" : ""}${formatMoney(Math.abs(n), ccy)}`;

// Gross P&L = expected spread − execution variance + customer fee and other income + FX forward
// gain (− loss) + arbitrage − charges, fees & recharges. "See more" opens the computation (server: tradeTracker)
function Margin({ m, label, charges = [], income = [] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <span className={cn("block font-mono", m.gross_pnl < 0 && "text-destructive")}>{pnlMoney(m, m.gross_pnl)}</span>
      <button type="button" onClick={() => setOpen(true)} className="text-[10.5px] text-primary hover:underline" aria-label="Show the Gross P&L computation">
        See more
      </button>
      {open && <PnlModal m={m} label={label} charges={charges} income={income} onClose={() => setOpen(false)} />}
    </>
  );
}

function PnlModal({ m, label, charges, income = [], onClose }) {
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const ccy = m.pnl_currency || "NGN";
  const rows = m.pnl_currency === "USD" ? [
    ["Off-ramp fee & other income", m.income_ngn || 0, "Stabyl Payments' 4xxxx lines: the fee on top (40120) on O2"],
    ["Charges, fees & recharges", -(m.charges_ngn || 0), "Stabyl Payments' 5xxxx lines: swap spreads (50135), gas (50140), Bridge's fee (50130)"],
  ] : [
    ["Expected spread", m.expected_spread, "40110 at the lock day's market"],
    ["Execution variance", -m.execution_variance, "40190: executed vs quoted rate"],
    ...(m.customer_fee_ngn ? [["Customer fee", m.customer_fee_ngn, "40120 (USD-NGN: taken from the naira paid out)"]] : []),
    ...(m.income_ngn != null ? [["Customer fee & other income", m.income_ngn, "Stabyl Payments' other 4xxxx lines: the customer fee (40120) on the C3 or kept on a refund (C2R), Stabyl Pro's trading fee (40210) on A2b"]] : []),
    ["FX forward gain / (loss)", m.fx_forward_ngn, "79050"],
    ...(m.arbitrage_gain_ngn ? [["Arbitrage gain / (loss)", m.arbitrage_gain_ngn, "40130 on the re-route C3 (C3R): naira left after the desk's coin was sold and the LP paid"]] : []),
    ["Charges, fees & recharges", -(m.charges_ngn || 0), "Stabyl Payments' 5xxxx lines, with the cost of funds P7 recharges (50160)"],
  ];
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 text-left" role="dialog" aria-modal="true" aria-label="Gross P&L computation">
      <div className="absolute inset-0 bg-foreground/20 backdrop-blur-sm" onClick={onClose} />
      <div className="relative max-h-[85vh] w-full max-w-[640px] overflow-y-auto rounded-md border border-border bg-card shadow-lg">
        <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div>
            <p className="eyebrow">Gross P&amp;L computation</p>
            <p className="mt-1 font-mono text-[12.5px]">{label}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-sm p-1 text-muted-foreground hover:text-foreground">
            <X className="h-4 w-4" strokeWidth={1.6} />
          </button>
        </div>
        <table className="w-full text-[12.5px]">
          <tbody>
            {rows.map(([k, v, note]) => (
              <tr key={k} className="border-b border-border/60">
                <td className="px-5 py-2.5">
                  {k}
                  <span className="block text-[11px] text-muted-foreground">{note}</span>
                </td>
                <td className={cn("px-5 py-2.5 text-right font-mono", v < 0 && "text-destructive")}>{signed(v, ccy)}</td>
              </tr>
            ))}
            <tr className="bg-secondary/30 font-medium">
              <td className="px-5 py-3">Gross P&amp;L</td>
              <td className={cn("px-5 py-3 text-right font-mono", m.gross_pnl < 0 && "text-destructive")}>{formatMoney(m.gross_pnl, ccy)}</td>
            </tr>
          </tbody>
        </table>
        {income.length > 0 && (
          <div className="border-b border-border px-5 py-4">
            <p className="eyebrow mb-2">Customer fee &amp; other income</p>
            <LineTable rows={income} ccy={ccy} />
          </div>
        )}
        <div className="px-5 py-4">
          <p className="eyebrow mb-2">Charges, fees &amp; recharges</p>
          {charges.length === 0 ? (
            <p className="text-[12px] text-muted-foreground">None on this {label?.includes("fill") ? "fill" : "trade"}'s journals yet.</p>
          ) : (
            <LineTable rows={charges} ccy={ccy} />
          )}
          <p className="mt-3 text-[11px] text-muted-foreground">{ccy === "USD" ? "Valued in USD, Stabyl Payments' currency. Staged and queued journals count, as they do for the steps." : <>Non-naira charges are valued at the fill's actual rate, as the FX forward is. Staged and queued journals count, as they do for the steps. Cost of funds: each P6 accrual on the trade plus the console's cost-of-funds markup, as the monthly P7 recharges it to Stabyl Payments, shared across fills by the naira each converted.</>}</p>
        </div>
      </div>
    </div>
  );
}

// The journal lines behind a P&L figure: step, account, amount in its currency and in NGN
function LineTable({ rows, ccy = "NGN" }) {
  return (
    <table className="w-full text-[12px]">
      <thead className="border-b border-border text-muted-foreground">
        <tr>
          <th className="py-1.5 pr-2 text-left font-normal">Step</th>
          <th className="py-1.5 pr-2 text-left font-normal">Account</th>
          <th className="py-1.5 pr-2 text-right font-normal">Amount</th>
          <th className="py-1.5 text-right font-normal">{ccy}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((c, i) => (
          <tr key={`${c.journal_id}-${i}`} className="border-b border-border/60 last:border-0 align-top">
            <td className="py-1.5 pr-2">
              <Link to="/transactions/$transactionId" params={{ transactionId: c.journal_id }} className="font-mono text-primary hover:underline">
                {c.step || c.document_no}
              </Link>
              {c.status !== "posted" && <span className="block text-[10.5px] text-muted-foreground">{c.status === "draft" ? "staged" : c.status}</span>}
            </td>
            <td className="py-1.5 pr-2">
              <span className="font-mono">{c.account_no}</span> {c.account_name}
              {c.description && <span className="block text-[11px] text-muted-foreground">{c.description}</span>}
            </td>
            <td className="py-1.5 pr-2 text-right font-mono">{formatMoney(c.amount, c.currency)}</td>
            <td className="py-1.5 text-right font-mono">{formatMoney(c.ngn, ccy)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// Route A arbitrage: sell the coin A2 bought back for naira on Stabyl Pro (A2X), and re-route the fill
// through a Route B LP paid from that naira (C3R) for the same USD owed. Both are staged together
// (server: stageArbitrage); the figures come from a dry run as the form changes.
const REROUTES = ["B-DIRECT", "B-VIA", "B-INC"];
const todayIso = () => new Date().toISOString().slice(0, 10);
function ArbitrageModal({ t, f, onClose, onDone }) {
  const asset = f.holding?.asset || "USDT";
  const [form, setForm] = useState({ amount_sold: f.holding?.amount ?? "", proceeds_ngn: "", sale_rate: "", lpOnly: false, lp_rate: "", route: "B-DIRECT", lp_code: "LP01", value_date: todayIso() });
  const [check, setCheck] = useState(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(null);
  const set = (k) => (e) => setForm((x) => ({ ...x, [k]: e.target.value }));
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // Amounts may be typed with thousands separators (1,440 or 10 068 963)
  const amount = (v) => Number(String(v ?? "").replace(/[,\s]/g, ""));
  // Sell only what the LP needs: the server sizes the sale from the order-book price (sale_rate) and
  // keeps the rest of the coin on the desk, so the gain stays in the coin, not naira
  const common = { fill: f.fill, asset, lp_rate: amount(form.lp_rate), route: form.route, lp_code: form.lp_code.trim().toUpperCase(), value_date: form.value_date };
  const body = form.lpOnly ? { ...common, sale_rate: amount(form.sale_rate) } : { ...common, amount_sold: amount(form.amount_sold), proceeds_ngn: amount(form.proceeds_ngn) };
  const ready = (form.lpOnly ? body.sale_rate > 0 : body.amount_sold > 0 && body.proceeds_ngn > 0) && body.lp_rate > 0 && /^LP\d{2}$/.test(body.lp_code);
  // Dry run as the form changes
  useEffect(() => {
    if (!ready) return setCheck(null);
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const r = await arbitrage(t.trade_id, body, { dryRun: true });
        if (live) setCheck(r);
      } catch (e) {
        if (live) setCheck({ valid: false, errors: [e.data?.errors?.join("; ") || e.message], warnings: [] });
      }
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ready, form.lpOnly, form.sale_rate, form.amount_sold, form.proceeds_ngn, form.lp_rate, form.route, form.lp_code, form.value_date]);
  async function submit() {
    setBusy(true);
    setFailed(null);
    try {
      const r = await arbitrage(t.trade_id, body);
      notify(`Arbitrage staged for ${t.trade_id}: ${r.sale.id} (A2X) and ${r.reroute.id} (C3R), waiting for a checker`);
      onDone();
    } catch (e) {
      setFailed(e.data?.errors?.join("; ") || e.message);
    } finally {
      setBusy(false);
    }
  }
  const rr = check?.reroute;
  const field = (label, k, props = {}) => (
    <label className="block">
      <span className="eyebrow">{label}</span>
      <input value={form[k]} onChange={set(k)} className="field mt-1 w-full font-mono" {...props} />
    </label>
  );
  const figures = rr
    ? [
        ["USD owed to the beneficiary (unchanged)", formatMoney(rr.usd_owed, "USD")],
        ["Sale rate (NGN per USD)", rate(rr.sale_rate)],
        ...(form.lpOnly && check?.sizing ? [[`${asset} to sell`, formatMoney(check.sizing.amount_sold, asset)], [`Naira the sale raises`, ngn(check.sale?.payload?.proceeds_ngn ?? check.sizing.amount_sold * check.sizing.sale_rate)]] : []),
        ...(rr.coin_kept != null ? [[`${asset} kept on the desk (the desk's own)`, formatMoney(rr.coin_kept, asset)]] : []),
        [`Naira paid to ${body.lp_code} @ ${rate(body.lp_rate)}`, ngn(rr.ngn_to_lp)],
        ["Naira left on 10310 (the desk's own)", ngn(rr.ngn_left)],
        ["Arbitrage gain (40130)", `${formatMoney(rr.gain_usd, "USD")} · ${ngn(rr.gain_ngn)}`, rr.gain_usd < 0],
      ]
    : [];
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 text-left" role="dialog" aria-modal="true" aria-label="Route A arbitrage">
      <div className="absolute inset-0 bg-foreground/20 backdrop-blur-sm" onClick={onClose} />
      <div className="relative max-h-[90vh] w-full max-w-[640px] overflow-y-auto rounded-md border border-border bg-card shadow-lg">
        <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div>
            <p className="eyebrow">Arbitrage: re-route to Route B</p>
            <p className="mt-1 font-mono text-[12.5px]">
              {t.trade_id} · fill {f.fill}
            </p>
            <p className="mt-1 text-[11.5px] text-muted-foreground">
              Sells the {asset} A2 bought on Stabyl Pro (A2X), then a re-route C3 (C3R) pays a Route B LP from that naira for the same USD owed. The original C3 and its revenue stay as booked; the naira left is the gain. The fill then pays out on the new route (no B1), then C4.
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-sm p-1 text-muted-foreground hover:text-foreground">
            <X className="h-4 w-4" strokeWidth={1.6} />
          </button>
        </div>
        <div className="grid grid-cols-2 gap-3 px-5 py-4">
          <label className="col-span-2 flex items-start gap-2 text-[12px]">
            <input type="checkbox" checked={form.lpOnly} onChange={(e) => setForm((x) => ({ ...x, lpOnly: e.target.checked }))} className="mt-0.5" />
            <span>
              Sell only what the LP needs, and keep the gain in {asset}. The {asset} to sell is the LP's naira ÷ the order-book price, rounded up. Once the Pro fill is done, untick this and enter the actual {asset} sold and naira received if they differ.
            </span>
          </label>
          {form.lpOnly ? (
            <div className="col-span-2">{field(`Order-book price (NGN per ${asset})`, "sale_rate", { inputMode: "decimal" })}</div>
          ) : (
            <>
              {field(`${asset} sold`, "amount_sold", { inputMode: "decimal" })}
              {field("Naira received (NGN)", "proceeds_ngn", { inputMode: "decimal", placeholder: "from the Pro fill" })}
            </>
          )}
          {field("LP rate (NGN per USD)", "lp_rate", { inputMode: "decimal" })}
          <label className="block">
            <span className="eyebrow">Route</span>
            <select value={form.route} onChange={set("route")} className="field mt-1 w-full">
              {REROUTES.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </label>
          {field("LP code", "lp_code", { placeholder: "LP01" })}
          {field("Value date", "value_date", { type: "date" })}
        </div>
        <div className="border-t border-border px-5 py-4">
          {!ready ? (
            <p className="text-[12px] text-muted-foreground">Enter the naira received (or the order-book price), the LP's rate and its code (LP01…LP99) to see the figures. Amounts must be numbers.</p>
          ) : !check ? (
            <p className="text-[12px] text-muted-foreground">Working out the figures…</p>
          ) : (
            <>
              <table className="w-full text-[12.5px]">
                <tbody>
                  {figures.map(([k, v, bad]) => (
                    <tr key={k} className="border-b border-border/60 last:border-0">
                      <td className="py-1.5 pr-2">{k}</td>
                      <td className={cn("py-1.5 text-right font-mono", bad && "text-destructive")}>{v}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {[...(check.errors || [])].map((e) => (
                <p key={e} className="mt-2 text-[12px] text-destructive">{e}</p>
              ))}
              {[...(check.warnings || [])].map((w) => (
                <p key={w} className="mt-2 text-[12px] text-[hsl(32_60%_30%)]">{w}</p>
              ))}
            </>
          )}
          {failed && <p className="mt-2 text-[12px] text-destructive">{failed}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={!ready || !check?.valid || busy} onClick={submit}>
            {busy ? "Staging…" : "Stage A2X + C3R"}
          </button>
        </div>
      </div>
    </div>
  );
}

// The step code in a Document No.: STB-<stamp>-1C2B → C2B (fill 1 is left out), or the older TRD-…-C2B
const stepCodeOf = (docNo) => String(docNo || "").split("-").pop().replace(/^1(?=[A-Z])/, "");

// Opens New entry on one step only, with the trade (and its fill or funding link) picked
function StepButton({ step, title, children, primary }) {
  const search = { rule: step.event_type, trade: step.trade };
  if (step.fill) search.fill = step.fill;
  if (step.sources?.length) search.sources = step.sources.join(",");
  // A refund (C2R) opens with its reason and amounts filled in
  if (step.prefill) search.prefill = step.prefill;
  return (
    <Link to="/new" search={search} title={title} className={cn("btn !px-2 !py-[3px] !text-[11px]", primary ? "btn-primary" : "btn-ghost")}>
      <Plus className="h-3 w-3" /> {children}
    </Link>
  );
}

// Once-per-trade steps: C1, C2 (and top-ups), P2–P4, C2R; then what the trade needs next (its
// deposit or conversion, a top-up, another fill)
function TradeSteps({ t }) {
  const steps = t.trade_steps;
  const actions = t.actions || [];
  if (!steps.length && !actions.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-t border-border px-5 py-3">
      <span className="eyebrow mr-2">Trade steps</span>
      {steps.map((s) => (
        <StepChip key={s.id} s={{ ...s, code: stepCodeOf(s.document_no) || s.step }} />
      ))}
      {actions.length > 0 && <span className="mx-2 h-4 w-px bg-border" />}
      {actions.map((a) => (
        <StepButton key={a.kind} step={{ ...a, trade: t.trade_id }} primary={a.kind === "next"} title={`${a.label}: enter ${a.code} for ${t.trade_id}`}>
          {a.label} ({a.code})
        </StepButton>
      ))}
    </div>
  );
}

function StepChip({ s, extra }) {
  const cls = cn("inline-flex items-center border px-1.5 py-[2px] font-mono text-[10.5px] tracking-[0.06em]", CHIP[s.status] || CHIP.missing, extra && "opacity-80");
  const title = `${s.code}: ${CHIP_TITLE[s.status] || s.status}${s.document_no ? ` · ${s.document_no}` : ""}`;
  return s.id ? (
    <Link to="/transactions/$transactionId" params={{ transactionId: s.id }} className={cn(cls, "hover:brightness-95")} title={title}>
      {s.code}
    </Link>
  ) : (
    <span className={cls} title={title}>
      {s.code}
    </span>
  );
}
