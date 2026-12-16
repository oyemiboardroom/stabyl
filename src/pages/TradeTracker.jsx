import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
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
        title="Trade tracker"
        description="Every OTC trade from rate lock to payout. A trade filled in parts shows each fill with the steps its route still needs. Fill 1 posts as TRD-…-C3, later fills as TRD-…2C3, TRD-…3C3. Unfilled naira is what's still open on 21010: convert it with another C3, or refund it (C2R UNFILLED)."
        actions={
          <button type="button" className="btn btn-ghost" onClick={load}>
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </button>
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
            <TradeCard key={t.trade_id} t={t} expanded={open[t.trade_id] ?? t.state === "partially_filled"} onToggle={() => setOpen((o) => ({ ...o, [t.trade_id]: !(o[t.trade_id] ?? t.state === "partially_filled") }))} />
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

function TradeCard({ t, expanded, onToggle }) {
  const st = STATES[t.state] || STATES.awaiting_deposit;
  const base = t.prefunded ? t.converted : t.deposited;
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-card">
      <button type="button" onClick={onToggle} className="grid w-full grid-cols-[18px_minmax(0,1.3fr)_minmax(0,2fr)_auto] items-center gap-4 px-5 py-4 text-left hover:bg-secondary/40">
        {expanded ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
        <div className="min-w-0">
          <p className="font-mono text-[13px] tracking-tight">{t.trade_id}</p>
          <p className="mt-0.5 truncate text-[12px] text-muted-foreground">
            {t.client_name || t.client_id || "No client"} · {t.route || "no route"}
            {t.prefunded ? " · pre-funded" : ""} · {formatDate(t.value_date)}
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

      {expanded && (
        <div className="border-t border-border">
          <Figures t={t} />
          <TradeSteps steps={t.trade_steps} />
          {t.fills.length > 0 && (
            <table className="w-full text-[12.5px]">
              <thead className="border-y border-border bg-secondary/30">
                <tr>
                  <th className="th text-left">Fill</th>
                  <th className="th text-left">C3 document</th>
                  <th className="th text-left">Route</th>
                  <th className="th text-right">Naira converted</th>
                  <th className="th text-right">USD owed</th>
                  <th className="th text-right">Expected spread</th>
                  <th className="th text-right">Net margin</th>
                  <th className="th text-left">Steps</th>
                  <th className="th text-left">Next</th>
                </tr>
              </thead>
              <tbody>
                {t.fills.map((f) => (
                  <tr key={f.fill} className="border-b border-border/60 last:border-0 align-top">
                    <td className="px-4 py-3 font-mono">{f.fill}</td>
                    <td className="px-4 py-3">
                      <Link to="/transactions/$transactionId" params={{ transactionId: f.c3.id }} className="font-mono text-[12px] text-primary hover:underline">
                        {f.c3.document_no}
                      </Link>
                      <div className="mt-1">
                        <StatusPill status={f.c3.status} />
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      {f.route}
                      {f.rail ? <span className="text-muted-foreground"> · {f.rail}</span> : null}
                    </td>
                    <td className="px-4 py-3 text-right font-mono">{ngn(f.ngn)}</td>
                    <td className="px-4 py-3 text-right font-mono">{formatMoney(f.usd_owed, "USD")}</td>
                    <td className="px-4 py-3 text-right font-mono">{ngn(f.expected_spread)}</td>
                    <td className="px-4 py-3 text-right">
                      <Margin m={f} />
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1">
                        {f.path.map((s) => (
                          <StepChip key={s.code} s={s} />
                        ))}
                        {f.extras.map((s) => (
                          <StepChip key={s.id} s={{ ...s, code: s.code }} extra />
                        ))}
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-[11.5px]">{f.complete ? <span className="text-[hsl(158_52%_21%)]">Done</span> : f.next || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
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
  if (!base) return <p className="text-[12px] text-muted-foreground">{t.due ? `Locked ${ngn(t.due)} · nothing deposited yet` : "Nothing deposited yet"}</p>;
  const pct = (n) => `${Math.max(0, Math.min(100, (n / base) * 100))}%`;
  return (
    <div className="min-w-0">
      <div className="flex h-2 overflow-hidden rounded-full bg-secondary">
        <div className="bg-[hsl(158_45%_32%)]" style={{ width: pct(t.converted) }} title={`Converted ${ngn(t.converted)}`} />
        <div className="bg-[hsl(205_25%_60%)]" style={{ width: pct(t.refunded) }} title={`Refunded ${ngn(t.refunded)}`} />
      </div>
      <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">
        {t.fills.length} fill{t.fills.length === 1 ? "" : "s"} · {ngn(t.converted)} of {ngn(base)} converted
        {t.unfilled > 0.005 ? <span className="text-[hsl(32_60%_30%)]"> · {ngn(t.unfilled)} unfilled</span> : null}
      </p>
    </div>
  );
}

function Figures({ t }) {
  const cells = [
    [t.fee_locked ? "Locked (principal + fee)" : "Locked principal", t.due != null ? ngn(t.due) : "No rate lock"],
    [`Destination (${t.destination?.currency || "USD"})`, <Destination d={t.destination} />],
    [t.prefunded ? "Pre-funded" : "Deposited", t.prefunded ? "Yes (P2)" : ngn(t.deposited)],
    ["Converted", `${ngn(t.converted)}${t.filled_pct != null ? ` · ${t.filled_pct}%` : ""}`],
    ["Refunded", ngn(t.refunded)],
    ["Unfilled (open on 21010)", ngn(t.unfilled)],
    ["Expected spread", t.expected_spread != null ? ngn(t.expected_spread) : "—"],
    ["Net margin", t.net_margin != null ? <Margin m={t} /> : "—"],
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

// Net margin = expected spread − execution variance + FX forward gain (− loss), with the two
// adjustments shown under it when there are any (server: tradeTracker)
function Margin({ m }) {
  const signed = (n) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${ngn(Math.abs(n))}`;
  const parts = [
    Math.abs(m.execution_variance) >= 0.005 ? `variance ${signed(-m.execution_variance)}` : null,
    Math.abs(m.fx_forward_ngn) >= 0.005 ? `FX forward ${signed(m.fx_forward_ngn)}` : null,
  ].filter(Boolean);
  const title = `Expected spread ${ngn(m.expected_spread)} − execution variance ${ngn(m.execution_variance)} + FX forward ${ngn(m.fx_forward_ngn)} = ${ngn(m.net_margin)}`;
  return (
    <span title={title}>
      <span className={cn("font-mono", m.net_margin < 0 && "text-destructive")}>{ngn(m.net_margin)}</span>
      {parts.length > 0 && <span className="block text-[10.5px] text-muted-foreground font-mono">{parts.join(" · ")}</span>}
    </span>
  );
}

// Once-per-trade steps: C1, C2 (and top-ups), P2–P4, C2R
function TradeSteps({ steps }) {
  if (!steps.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-t border-border px-5 py-3">
      <span className="eyebrow mr-2">Trade steps</span>
      {steps.map((s) => (
        <StepChip key={s.id} s={{ ...s, code: s.document_no?.split("-").pop() || s.step }} />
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
