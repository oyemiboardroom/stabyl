import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { CheckCircle2, Circle, Download, RefreshCw, XCircle } from "lucide-react";
import { useAuth } from "@/lib/AuthContext";
import { useApi } from "@/lib/useApi";
import { api } from "@/lib/api";
import { notify } from "@/lib/toast";
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import { Panel, PageHeader, Tabs, Loading, ErrorNote } from "@/components/Panel";
import { cn } from "@/lib/utils";

// Month-end consolidation in the BC consolidation company (Stabyl Group): the revaluation that comes
// first, the business units' translation rates, the Consolidate run (in BC), the eliminations check
// and the group statements from Stabyl Group's posted entries.
const pad = (n) => String(n).padStart(2, "0");
const lastMonth = () => {
  const t = new Date();
  const d = new Date(t.getFullYear(), t.getMonth() - 1, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
};
const monthEnd = (m) => {
  const [y, mo] = m.split("-").map(Number);
  return `${m}-${pad(new Date(y, mo, 0).getDate())}`;
};
const docNo = (m) => `CONS-${m.slice(2, 4)}${m.slice(5, 7)}`;
const money = (v) => (typeof v !== "number" ? v : v < 0 ? `(${formatMoney(-v, "USD")})` : formatMoney(v, "USD"));
const rate = (v) => (v ? formatNumber(v, 4) : "—");
const label = "mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground";

export default function Consolidation() {
  const [month, setMonth] = useState(lastMonth());
  const [provisional, setProvisional] = useState(false);
  const to = monthEnd(month);
  // One fetch each, shared by the panels and the steps (three of them read Business Central)
  const rates = useApi(`/consolidation/rates?month=${month}${provisional ? "&provisional=true" : ""}`);
  const elim = useApi(`/controls/consolidation-eliminations?as_of=${to}`);
  const stmts = useApi(`/consolidation/statements?month=${month}`);
  const revals = useApi(`/journals?event_type=fx.revaluation&limit=200`);
  const reval = revals.data?.data?.find((j) => j.external_id === `FXREVAL-${to}`);
  const reversal = revals.data?.data?.find((j) => j.external_id === `FXREVAL-${to}-REV`);

  return (
    <div>
      <PageHeader
        eyebrow="Month end"
        title="Consolidation"
        description="Statutory consolidation runs in the Business Central company Stabyl Group. For the month: post the revaluation, set the business units' translation rates, run Consolidate in BC, then check that the intercompany balances eliminate and read the group statements from what the run posted."
        actions={
          <label className="block">
            <span className={label}>Month</span>
            <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} className="field" />
          </label>
        }
      />
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_300px]">
        <div className="space-y-6">
          <Revaluation asOf={to} reval={reval} reversal={reversal} onStaged={revals.reload} />
          <Rates month={month} q={rates} provisional={provisional} setProvisional={setProvisional} />
          <Eliminations q={elim} />
          <Statements q={stmts} />
        </div>
        <Steps month={month} to={to} reval={reval} rates={rates.data} elim={elim.data} stmts={stmts.data} />
      </div>
    </div>
  );
}

function Steps({ month, to, reval, rates, elim, stmts }) {
  const translated = rates?.business_units?.filter((u) => u.translated) || [];
  const ratesSet = translated.length > 0 && translated.every((u) => u.bc && u.bc.balance_currency_factor === u.closing_rate && u.bc.income_currency_factor === u.average_rate);
  const ran = !!stmts?.documents?.length;
  const ties = ran && stmts.ties;
  const step = (done, title, body) => (
    <li className="flex gap-2.5">
      {done ? <CheckCircle2 className="mt-[1px] h-4 w-4 shrink-0 text-[hsl(158_52%_28%)]" /> : <Circle className="mt-[1px] h-4 w-4 shrink-0 text-muted-foreground" />}
      <div>
        <p className="text-[12.5px] font-medium">{title}</p>
        <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">{body}</p>
      </div>
    </li>
  );
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-border bg-card p-5">
        <p className="eyebrow">Steps for {month}</p>
        <ol className="mt-4 space-y-4">
          {step(
            reval?.status === "posted",
            "1. Post the revaluation",
            reval ? (
              <>
                {reval.id} ({reval.status}) at {formatDate(to)}, reversed on the 1st. {reval.status !== "posted" && "Approve and post it, and its reversal, in the Staging queue."}
              </>
            ) : (
              <>
                None at {formatDate(to)} yet: stage it below, then approve and post both journals in the Staging queue.
              </>
            ),
          )}
          {step(ratesSet, "2. Set the translation rates", "The month's average and closing rate on each foreign-currency business unit (below).")}
          {step(
            ran,
            "3. Run consolidation in Business Central",
            <>
              Stabyl Group → Business Units → Run Consolidation: {formatDate(`${month}-01`)} to {formatDate(to)}, all business units, document no. {docNo(month)}.
            </>,
          )}
          {step(ran && !elim?.skipped && elim?.pass, "4. Check the eliminations", "13091–13093 must net to zero; 49900 keeps the recharge VAT and translation.")}
          {step(ties, "5. Read the group statements", "From Stabyl Group's posted entries, by business unit, as CSV.")}
        </ol>
      </div>
    </div>
  );
}

// Step 1: the month-end revaluation (79020, LCY only, at that day's closing rates) and its reversal
// on the 1st, staged for a checker; then BC's foreign-currency balances must match this ledger's
function Revaluation({ asOf, reval, reversal, onStaged }) {
  const { can } = useAuth();
  const preview = useApi(reval ? null : `/fx/revaluation?as_of=${asOf}`);
  const [busy, setBusy] = useState(false);
  const [recon, setRecon] = useState(null);
  async function stage() {
    setBusy(true);
    try {
      const r = await api("/fx/revaluation", { method: "POST", body: { as_of: asOf } });
      notify(`${r.revaluation.id} revaluation and ${r.reversal.id} reversal staged: waiting for a checker`);
      onStaged();
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }
  async function reconcile() {
    setBusy(true);
    try {
      const r = await api(`/controls/bc-fx-reconciliation?as_of=${asOf}`);
      setRecon(r);
      if (r.skipped) notify(r.message);
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }
  const lines = preview.data?.lines || [];
  const net = lines.reduce((t, l) => t + l.amount_lcy, 0);
  const journal = (j, what) => (
    <tr key={what} className="border-b border-border/60">
      <td className="px-5 py-2.5">{what}</td>
      <td className="px-3 py-2.5 font-mono">
        <Link to="/transactions/$transactionId" params={{ transactionId: j.id }} className="text-primary underline-offset-2 hover:underline">{j.id}</Link>
      </td>
      <td className="px-3 py-2.5 font-mono tabular">{formatDate(j.value_date)}</td>
      <td className="px-3 py-2.5 text-right font-mono tabular">{j.lines?.length ?? ""}</td>
      <td className={cn("px-5 py-2.5 text-right font-mono text-[11px] uppercase tracking-[0.12em]", j.status === "posted" ? "text-[hsl(158_52%_28%)]" : ["failed", "rejected"].includes(j.status) ? "text-[hsl(2_62%_38%)]" : "text-muted-foreground")}>{j.status}</td>
    </tr>
  );
  return (
    <Panel
      eyebrow="Step 1 · before translating"
      title={`Revaluation at ${formatDate(asOf)}`}
      action={
        <div className="flex flex-wrap items-center gap-2">
          {!reval && can("make") && (
            <button type="button" onClick={stage} disabled={busy || !lines.length || preview.data?.exact === false} className="btn btn-primary" title="Stage the revaluation and its reversal on the next day, for a checker to approve">
              Stage revaluation and reversal
            </button>
          )}
          {reval?.status === "posted" && (
            <button type="button" onClick={reconcile} disabled={busy} className="btn btn-ghost" title="BC's foreign-currency balances must equal this ledger's">
              Reconcile with BC
            </button>
          )}
        </div>
      }
    >
      {reval ? (
        <table className="w-full border-collapse text-[12.5px]">
          <thead>
            <tr className="border-b border-border bg-secondary/40 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
              <th className="px-5 py-2.5 text-left font-normal">Journal</th>
              <th className="px-3 py-2.5 text-left font-normal">ID</th>
              <th className="px-3 py-2.5 text-left font-normal">Value date</th>
              <th className="px-3 py-2.5 text-right font-normal">Lines</th>
              <th className="px-5 py-2.5 text-right font-normal">Status</th>
            </tr>
          </thead>
          <tbody>
            {journal(reval, "Revaluation")}
            {reversal && journal(reversal, "Reversal")}
          </tbody>
        </table>
      ) : (
        <>
          <ErrorNote error={preview.error} />
          {!preview.data ? (
            !preview.error && <Loading />
          ) : preview.data.exact === false ? (
            <p className="px-5 py-5 text-[12.5px] tone-warn border-b">
              {formatDate(asOf)} isn't closed in the rate history yet{preview.data.rate_date ? ` (latest: ${formatDate(preview.data.rate_date)})` : ""}: the revaluation can be staged once that day's closing rates are in.
            </p>
          ) : !lines.length ? (
            <p className="px-5 py-5 text-[12.5px] text-muted-foreground">Nothing to revalue: no open foreign-currency balance differs from the closing rates.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] border-collapse text-[12.5px]">
                <thead>
                  <tr className="border-b border-border bg-secondary/40 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                    <th className="px-5 py-2.5 text-left font-normal">Company · account</th>
                    <th className="px-3 py-2.5 text-right font-normal">Balance</th>
                    <th className="px-3 py-2.5 text-right font-normal">Closing rate</th>
                    <th className="px-5 py-2.5 text-right font-normal">To 79020 (LCY)</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => (
                    <tr key={i} className="border-b border-border/60">
                      <td className="px-5 py-2"><span className="font-mono">{l.company} · {l.account_no}</span>{l.kind === "forward" && <span className="text-muted-foreground"> FX forward {l.trade_id}</span>}</td>
                      <td className="px-3 py-2 text-right font-mono tabular">{formatNumber(l.balance_fcy, 2)} {l.currency}</td>
                      <td className="px-3 py-2 text-right font-mono tabular">{rate(l.closing_rate)}</td>
                      <td className="px-5 py-2 text-right font-mono tabular">{money(l.amount_lcy)}</td>
                    </tr>
                  ))}
                  <tr className="font-medium">
                    <td className="px-5 py-2.5">Net to 79020 (gain if positive)</td>
                    <td colSpan={2} />
                    <td className="px-5 py-2.5 text-right font-mono tabular">{money(Math.round(net * 100) / 100)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      <p className="border-t border-border px-5 py-2.5 text-[11px] text-muted-foreground">
        The difference between each open foreign-currency balance and the month end's closing rate goes to 79020 as LCY-only lines, reversed on the 1st so trades keep their booking rates. Both journals go through maker-checker in the Staging queue. Revalue before setting the translation rates: Stabyl Payments' naira intercompany balance must be at the closing rate for 13091 to eliminate.
      </p>
      {recon && !recon.skipped && (
        <div className={cn("border-t px-5 py-2.5 text-[11.5px]", recon.pass ? "tone-ok" : "tone-warn")}>
          {recon.pass ? (
            `${recon.rows.length} foreign-currency accounts match BC at ${formatDate(recon.as_of)}.`
          ) : (
            <ul className="space-y-1">
              {recon.rows.filter((r) => !r.ok).map((r) => (
                <li key={`${r.company}-${r.account_no}`}>
                  <span className="font-mono">{r.company} · {r.account_no}</span> {r.name}: {r.issues.join("; ")}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Panel>
  );
}

function Rates({ month, q, provisional, setProvisional }) {
  const { can } = useAuth();
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const { data, error, reload } = q;
  async function apply() {
    setBusy(true);
    try {
      const r = await api("/consolidation/rates", { method: "POST", body: { month, provisional, force } });
      notify(r.applied ? `Rates set on the business units in Business Central${r.provisional ? " (provisional)" : ""}` : r.message || "Rates not set");
      reload();
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Panel
      eyebrow="Step 2 · business units"
      title="Translation rates"
      action={
        can("settings") && (
          <div className="flex flex-wrap items-center gap-3 text-[11.5px]">
            <label className="inline-flex items-center gap-1.5" title="A trial before month-end: the closing rate is the last closed day's">
              <input type="checkbox" checked={provisional} onChange={(e) => setProvisional(e.target.checked)} /> Provisional
            </label>
            <label className="inline-flex items-center gap-1.5" title="Average the closed days only, while a day of the month isn't closed in the rate history">
              <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} /> Closed days only
            </label>
            <button type="button" onClick={apply} disabled={busy || !data} className="btn btn-primary">
              Set rates in BC
            </button>
          </div>
        )
      }
    >
      <ErrorNote error={error} />
      {!data ? (
        !error && <Loading />
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] border-collapse text-[12.5px]">
              <thead>
                <tr className="border-b border-border bg-secondary/40 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                  <th className="px-5 py-2.5 text-left font-normal">Business unit</th>
                  <th className="px-3 py-2.5 text-right font-normal">Average</th>
                  <th className="px-3 py-2.5 text-right font-normal">Closing</th>
                  <th className="px-3 py-2.5 text-right font-normal">BC average</th>
                  <th className="px-3 py-2.5 text-right font-normal">BC closing</th>
                  <th className="px-5 py-2.5 text-right font-normal">Last run</th>
                </tr>
              </thead>
              <tbody>
                {data.business_units.map((u) => {
                  const off = u.translated && u.bc && (u.bc.income_currency_factor !== u.average_rate || u.bc.balance_currency_factor !== u.closing_rate);
                  return (
                    <tr key={u.code} className="border-b border-border/60">
                      <td className="px-5 py-2.5">
                        <span className="font-mono">{u.code}</span> <span className="text-muted-foreground">{u.company_name} · {u.currency}</span>
                      </td>
                      {u.translated ? (
                        <>
                          <td className="px-3 py-2.5 text-right font-mono tabular" title={`${u.days_averaged} day(s) averaged`}>{rate(u.average_rate)}</td>
                          <td className="px-3 py-2.5 text-right font-mono tabular" title={u.closing_date ? `Rate of ${u.closing_date}` : ""}>{rate(u.closing_rate)}</td>
                        </>
                      ) : (
                        <td colSpan={2} className="px-3 py-2.5 text-right text-muted-foreground">no translation</td>
                      )}
                      <td className={cn("px-3 py-2.5 text-right font-mono tabular", off && "text-[hsl(2_62%_38%)]")}>{u.translated ? rate(u.bc?.income_currency_factor) : ""}</td>
                      <td className={cn("px-3 py-2.5 text-right font-mono tabular", off && "text-[hsl(2_62%_38%)]")}>{u.translated ? rate(u.bc?.balance_currency_factor) : ""}</td>
                      <td className="px-5 py-2.5 text-right font-mono tabular">{u.bc?.last_run ? formatDate(u.bc.last_run) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="border-t border-border px-5 py-2.5 text-[11px] text-muted-foreground">
            Rates are units of currency per USD from the rate history: the average over the month's calendar days, the closing rate on its last day
            {data.provisional ? " (provisional: the last closed day's)" : ""}.{" "}
            {data.complete ? "Every day of the month is closed." : `${data.missing_days?.length || 0} day(s) not closed yet${data.missing_days?.length ? ` (${data.missing_days.slice(0, 3).join(", ")}${data.missing_days.length > 3 ? "…" : ""})` : ""}.`}{" "}
            {data.bc?.skipped && "Business Central isn't live here, so BC's columns are empty."}
          </p>
        </>
      )}
    </Panel>
  );
}

function Eliminations({ q }) {
  const { data, error, loading, reload } = q;
  return (
    <Panel
      eyebrow="Step 4 · after the Consolidate run"
      title="Intercompany eliminations"
      action={
        <button type="button" onClick={reload} disabled={loading} className="btn btn-ghost">
          <RefreshCw className="h-3.5 w-3.5" /> Check again
        </button>
      }
    >
      <ErrorNote error={error} />
      {!data ? (
        !error && <Loading />
      ) : data.skipped ? (
        <p className="px-5 py-6 text-[12.5px] text-muted-foreground">{data.message}</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] border-collapse text-[12.5px]">
              <thead>
                <tr className="border-b border-border bg-secondary/40 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                  <th className="px-5 py-2.5 text-left font-normal">Account</th>
                  <th className="px-3 py-2.5 text-left font-normal">By business unit</th>
                  <th className="px-3 py-2.5 text-right font-normal">Balance</th>
                  <th className="px-5 py-2.5 text-right font-normal">Check</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.account_no} className="border-b border-border/60 align-top">
                    <td className="px-5 py-2.5">
                      <span className="font-mono">{r.account_no}</span> <span className="text-muted-foreground">{r.pair?.join(" / ")}</span>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">{r.explain}</p>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11.5px] tabular">
                      {Object.entries(r.by_business_unit).map(([bu, v]) => (
                        <div key={bu}>
                          {bu} {money(v)}
                        </div>
                      ))}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular">{money(r.balance)}</td>
                    <td className="px-5 py-2.5 text-right">
                      {r.pass ? <CheckCircle2 className="ml-auto h-4 w-4 text-[hsl(158_52%_28%)]" /> : <XCircle className="ml-auto h-4 w-4 text-[hsl(2_62%_38%)]" />}
                    </td>
                  </tr>
                ))}
                {data.recharges && (
                  <tr className="border-b border-border/60 align-top">
                    <td className="px-5 py-2.5">
                      <span className="font-mono">{data.recharges.account_no}</span> <span className="text-muted-foreground">recharges</span>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">{data.recharges.explain}</p>
                    </td>
                    <td />
                    <td className="px-3 py-2.5 text-right font-mono tabular">{money(data.recharges.balance)}</td>
                    <td className="px-5 py-2.5 text-right text-[11px] text-muted-foreground">reported</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <p className={cn("border-t px-5 py-2.5 text-[11.5px]", data.pass ? "tone-ok" : "tone-bad")}>
            {data.pass ? `Every elimination account nets to zero at ${formatDate(data.as_of)} (within ${data.tolerance} USD).` : `${data.failing} elimination account(s) don't net to zero: reconcile the pair with the Intercompany control, or post the month's revaluation, then run consolidation again.`}
          </p>
        </>
      )}
    </Panel>
  );
}

function Statements({ q }) {
  const { data, error, loading, reload } = q;
  const [key, setKey] = useState("income-statement");
  const st = data?.statements?.find((s) => s.key === key);
  const s = data?.summary;
  return (
    <Panel
      eyebrow="Step 5 · Stabyl Group's posted entries · USD"
      title="Group statements"
      action={
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={reload} disabled={loading} className="btn btn-ghost">
            <RefreshCw className="h-3.5 w-3.5" /> Reload
          </button>
          {st && (
            <button type="button" className="btn btn-ghost" onClick={() => downloadCsv(data, st)} title="This statement as CSV">
              <Download className="h-3.5 w-3.5" /> CSV
            </button>
          )}
          {data?.statements?.length > 0 && (
            <button type="button" className="btn btn-ghost" onClick={() => data.statements.forEach((x, i) => downloadCsv(data, x, i + 1))} title="All five statements, one CSV each">
              <Download className="h-3.5 w-3.5" /> All
            </button>
          )}
        </div>
      }
    >
      <ErrorNote error={error} />
      {!data ? (
        !error && <Loading label="Reading Stabyl Group from Business Central" />
      ) : data.skipped ? (
        <p className="px-5 py-6 text-[12.5px] text-muted-foreground">{data.message}</p>
      ) : !data.entries ? (
        <p className="px-5 py-6 text-[12.5px] text-muted-foreground">Stabyl Group has no entries up to {formatDate(data.to)}: run consolidation first.</p>
      ) : (
        <>
          <div className="grid gap-px border-b border-border bg-border sm:grid-cols-4">
            {[
              ["Net income", s.net_income],
              ["Total assets", s.total_assets],
              ["Total liabilities", s.total_liabilities],
              ["Cash at the end", s.cash_end],
            ].map(([k, v]) => (
              <div key={k} className="bg-card px-5 py-3">
                <p className="font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">{k}</p>
                <p className="mt-1 font-mono text-[15px] tabular">{money(v)}</p>
              </div>
            ))}
          </div>
          <div className={cn("border-b px-5 py-2.5 text-[11.5px]", !data.documents.length ? "tone-warn" : data.ties ? "tone-ok" : "tone-bad")}>
            {!data.documents.length
              ? `No consolidation entries are dated ${formatDate(data.from)} – ${formatDate(data.to)}: run consolidation for the month first.`
              : data.ties
                ? `Documents in the period: ${data.documents.join(", ")}. The trial balance, balance sheet and cash flow tie.`
                : `Doesn't tie: ${data.problems.join("; ")}.`}
            {data.documents.some((d) => /T$/.test(d)) && " A trial run (…T) is in the ledger: check that the final run replaced it."}
          </div>
          <div className="border-b border-border px-5 py-3">
            <Tabs value={key} onChange={setKey} options={data.statements.map((x) => ({ value: x.key, label: x.title.replace(" (indirect)", "") }))} />
          </div>
          {st && <StatementTable st={st} />}
        </>
      )}
    </Panel>
  );
}

function StatementTable({ st }) {
  return (
    <div className="overflow-x-auto">
      <p className="px-5 pt-3 font-mono text-[10.5px] uppercase tracking-[0.14em] text-muted-foreground">{st.period}</p>
      <table className="mt-2 w-full min-w-[720px] border-collapse text-[12.5px]">
        <thead>
          <tr className="border-y border-border bg-secondary/40 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
            {st.columns.map((c, i) => (
              <th key={c} className={cn("px-3 py-2.5 font-normal first:pl-5 last:pr-5", i < textColumns(st) ? "text-left" : "text-right")}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {st.rows.map((r, i) =>
            r.kind === "blank" ? (
              <tr key={i}>
                <td colSpan={st.columns.length} className="h-2" />
              </tr>
            ) : (
              <tr key={i} className={cn("border-b border-border/50", r.kind === "heading" && "bg-secondary/30", r.kind === "total" && "font-medium", r.kind === "account" && "text-muted-foreground")}>
                {r.kind === "heading" ? (
                  <td colSpan={st.columns.length} className="px-5 py-2 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">{r.cells[0]}</td>
                ) : (
                  st.columns.map((_, j) => {
                    const v = r.cells[j];
                    return (
                      <td key={j} className={cn("px-3 py-2 first:pl-5 last:pr-5", typeof v === "number" ? "text-right font-mono tabular" : "", j >= textColumns(st) && "text-right")}>
                        {typeof v === "number" ? money(v) : v}
                      </td>
                    );
                  })
                )}
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}

// Leading columns that hold text (the trial balance has four; the statements two; cash flow one)
const textColumns = (st) => (st.key === "trial-balance" ? 4 : st.columns.length > 2 ? 2 : 1);

function downloadCsv(data, st, n) {
  const fmt = (v) => (typeof v === "number" ? v.toFixed(2) : /[",\r\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : v ?? "");
  const lines = [[`${data.company} – ${st.title}`], [st.period], [`Source: ${data.company} G/L entries in Business Central (consolidation), ${data.currency}`], [], st.columns, ...st.rows.map((r) => r.cells)];
  const csv = lines.map((r) => r.map(fmt).join(",")).join("\r\n") + "\r\n";
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: `stabyl-group-${data.from.slice(0, 7)}-${n ? `${n}-` : ""}${st.key}.csv` });
  link.click();
  URL.revokeObjectURL(url);
}
