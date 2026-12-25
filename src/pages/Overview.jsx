import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, CheckCircle2, AlertTriangle, RefreshCw, Trash2 } from "lucide-react";
import { useApi } from "@/lib/useApi";
import { api } from "@/lib/api";
import { notify } from "@/lib/toast";
import { formatDateTime, formatMoney } from "@/lib/format";
import { PRODUCT_LABELS } from "@/lib/products";
import StatTile from "@/components/StatTile";
import ProductMix from "@/components/ProductMix";
import PostingsTable from "@/components/PostingsTable";
import AccountBalances from "@/components/AccountBalances";
import { Panel, PageHeader, Loading } from "@/components/Panel";
import { ControlRow, FundsRow } from "@/components/ControlRow";

const PIPELINE = [
  { key: "received", label: "Platform event", note: "POST /v1/events" },
  { key: "rules", label: "Posting rules", note: "Guide step → lines" },
  { key: "draft", label: "Staged", note: "Balanced + dimensions" },
  { key: "queued", label: "Checker approved", note: "Maker-checker" },
  { key: "posted", label: "Posted in BC", note: "$batch · journal post" },
];

export default function Overview() {
  const stats = useApi("/stats");
  const recent = useApi("/journals?limit=8&view=summary");
  const funds = useApi("/controls/client-funds");
  const ic = useApi("/controls/intercompany");
  const fxr = useApi("/controls/fx-residuals");
  const trs = useApi("/controls/treasury");
  const cn = useApi("/controls/cngn");
  const balances = useApi("/balances?company=STABYL-PAY");
  const otcDaily = useApi("/controls/group/otc-daily");

  const s = stats.data;
  const c = s?.counts || {};

  // Both are admin actions: a refusal (403 for a maker or checker) is shown, not swallowed
  async function adminAction(path, done) {
    try {
      await api(path, { method: "POST" });
      notify(done);
    } catch (e) {
      notify(e.status === 403 ? `${e.message}: sign in as an admin to do this` : e.message, "bad");
      return;
    }
    [stats, recent, funds, ic, fxr, trs, cn, balances, otcDaily].forEach((x) => x.reload());
  }

  const reset = () => adminAction("/admin/reset", "Demo data re-seeded");

  async function clear() {
    if (!window.confirm("Clear all journals, statements, control runs and openings? Clients, rates and settings are kept.")) return;
    await adminAction("/admin/clear", "Console cleared");
  }

  return (
    <div>
      <PageHeader
        eyebrow="Overview · Stabyl → Business Central"
        title="Staging ledger for every Stabyl product"
        description="Platform events from the OTC desk, Stabyl Pro, treasury, cNGN and rebalancing are turned into balanced, dimensioned journals per BC company, approved by a checker, then posted to Dynamics 365 Business Central through one MEM endpoint."
        actions={
          <>
            <button type="button" onClick={reset} className="btn btn-ghost">
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.8} /> Reset demo data
            </button>
            <button type="button" onClick={clear} className="btn btn-ghost">
              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.8} /> Clear data
            </button>
            <Link to="/new" className="btn btn-primary">
              New entry <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </>
        }
      />

      <div className="grid grid-cols-2 divide-x divide-y divide-border overflow-hidden rounded-lg border border-border bg-card lg:grid-cols-4 lg:divide-y-0">
        <StatTile label="Staged" value={c.draft ?? "–"} meta={s ? `≈ ${formatMoney(s.values.draft, "USD")} awaiting a checker` : null} />
        <StatTile label="Approved · queued" value={c.queued ?? "–"} meta={s ? `≈ ${formatMoney(s.values.queued, "USD")} ready for BC` : null} tone="text-[hsl(32_60%_32%)]" />
        <StatTile label="Posted to BC" value={c.posted ?? "–"} meta={s ? `≈ ${formatMoney(s.values.posted, "USD")} headline value` : null} tone="text-primary" />
        <StatTile label="Failed" value={c.failed ?? "–"} meta="Validation or BC rejections to fix" tone={c.failed ? "text-destructive" : ""} />
      </div>

      <div className="mt-6 grid gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-5">
        {PIPELINE.map((p, i) => (
          <div key={p.key} className="bg-card px-4 py-4">
            <p className="font-mono text-[9.5px] uppercase tracking-[0.2em] text-muted-foreground">
              {String(i + 1).padStart(2, "0")} · {p.note}
            </p>
            <p className="mt-1.5 flex items-baseline justify-between text-[13px] tracking-tight">
              {p.label}
              {c[p.key] !== undefined && <span className="font-mono text-[12px] tabular text-primary">{c[p.key]}</span>}
            </p>
          </div>
        ))}
      </div>

      <div className="mt-8 grid gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="space-y-6">
          <Panel eyebrow="Latest" title="Journals in the staging queue" action={<Link to="/transactions" className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground hover:text-foreground">View all →</Link>}>
            {recent.data ? <PostingsTable rows={recent.data.data} /> : <Loading />}
          </Panel>

          <Panel eyebrow="Stabyl Payments Ltd · LCY USD" title="Key balances (posted)" action={<Link to="/ledger" className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground hover:text-foreground">All balances →</Link>}>
            {balances.data ? <AccountBalances company="STABYL-PAY" rows={balances.data.filter((b) => b.net && b.account_no !== "30010").slice(0, 14)} /> : <Loading />}
          </Panel>
        </div>

        <div className="space-y-6">
          <Panel eyebrow="OTC guide §13" title="OTC daily controls" action={<Link to="/controls" className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground hover:text-foreground">Open →</Link>}>
            {otcDaily.data ? (
              <ControlRow
                name={`${otcDaily.data.passed} of ${otcDaily.data.total} pass · ${otcDaily.data.as_of}`}
                sub={otcDaily.data.saved ? (otcDaily.data.signoff ? `${otcDaily.data.id} signed off by ${otcDaily.data.signoff.by}` : `${otcDaily.data.id} saved by ${otcDaily.data.run_by}, awaiting sign-off`) : "Not run and saved for today yet"}
                pass={otcDaily.data.passed === otcDaily.data.total}
                okLabel="All pass"
                badge={`${otcDaily.data.total - otcDaily.data.passed} to review`}
                explain={otcDaily.data.results.filter((r) => !r.pass).map((r) => r.name).join(" · ") || null}
              />
            ) : (
              <Loading />
            )}
          </Panel>
          <Panel eyebrow="Daily control" title="Client funds vs funds held" bodyClassName="divide-y divide-border">
            {funds.data ? (
              <>
                <FundsRow name="OTC naira" sub={funds.data.otc.test} r={funds.data.otc} currency="NGN" />
                {funds.data.pro.map((r) => (
                  <FundsRow key={r.asset} name={`Stabyl Pro · ${r.asset}`} sub="Client-money accounts (HOLDER = CLIENT) vs 21110" r={r} currency={r.asset} />
                ))}
                {(funds.data.credit || []).map((c) => (
                  <ControlRow
                    key={`${c.customer}-${c.asset}`}
                    name={`Credit trade · ${c.customer} · ${c.asset}`}
                    sub={`11710 open since ${c.oldest} · ${c.age_days} day${c.age_days === 1 ? "" : "s"}`}
                    pass={!c.overdue}
                    okLabel={`Within ${c.terms_hours ?? c.terms_days * 24}h`}
                    badge="Overdue"
                    detail={`open ${formatMoney(c.open, c.asset)}`}
                    explain={c.overdue ? `Unfunded past the ${c.terms_hours ?? c.terms_days * 24}-hour credit terms: the client pays (T4), or Stabyl closes it out at spot (T5)` : null}
                  />
                ))}
              </>
            ) : (
              <Loading />
            )}
          </Panel>

          <Panel eyebrow="Daily control" title="Intercompany and FX residuals" bodyClassName="divide-y divide-border">
            {ic.data && fxr.data ? (
              <>
                {ic.data.pairs.map((p) => (
                  <ControlRow
                    key={`${p.companies.join("-")}-${p.currency}`}
                    name={`${p.companies.join(" ↔ ")} · ${p.currency}`}
                    sub={p.accounts.join(" vs ")}
                    pass={p.pass}
                    badge={formatMoney(p.difference, p.currency)}
                    detail={`${p.companies[0]} ${formatMoney(p[p.companies[0]], p.currency)} · ${p.companies[1]} ${formatMoney(p[p.companies[1]], p.currency)}`}
                  />
                ))}
                {ic.data.partial_posts.map((j) => (
                  <ControlRow
                    key={j.id}
                    name={`Posted in one company only · ${j.id}`}
                    sub={`${j.event_type} · in BC: ${j.posted.join(", ") || "—"} · missing: ${j.missing.join(", ")}`}
                    pass={false}
                    badge={`${j.age_minutes} min`}
                    explain={j.overdue ? `Over ${ic.data.alert_after_minutes} minutes. ${j.action}` : j.action}
                  />
                ))}
                {fxr.data.rows.map((r) => (
                  <ControlRow
                    key={`${r.company}-${r.account_no}-${r.currency}`}
                    name={`${r.company} ${r.account_no} · ${r.currency}`}
                    sub={r.name}
                    pass={!r.realised_residual}
                    okLabel="Revalue at month end"
                    badge={formatMoney(r.realised_residual || r.unrealised_revaluation, r.lcy_currency)}
                    detail={`${formatMoney(r.balance_fcy, r.currency)} carried at ${formatMoney(r.balance_lcy, r.lcy_currency)}${r.unrealised_revaluation ? ` · revalue ${formatMoney(r.unrealised_revaluation, r.lcy_currency)}` : ""}`}
                    explain={r.realised_residual ? r.action : null}
                  />
                ))}
                {!ic.data.pairs.length && !ic.data.partial_posts.length && !fxr.data.rows.length && <p className="px-5 py-3.5 text-[11px] text-muted-foreground">No intercompany balances or FX residuals posted.</p>}
                {fxr.data.rows.some((r) => r.unrealised_revaluation) && <Revaluation onDone={() => [recent, stats].forEach((x) => x.reload())} />}
              </>
            ) : (
              <Loading />
            )}
          </Panel>

          <Panel eyebrow="Month-end control" title="Treasury revenue" bodyClassName="divide-y divide-border">
            {trs.data ? (
              <>
                {trs.data.open_standard.map((r) => (
                  <ControlRow
                    key={r.period}
                    name={`Open Standard fee · ${r.period}`}
                    sub={`Accrued (OS2 + OS4) vs settled in 10326 (OS3) · due by ${r.due_by || "—"}`}
                    pass={r.pass}
                    okLabel={r.open > 0.005 ? "Awaiting payment" : "Settled"}
                    badge={formatMoney(r.open, "USD")}
                    detail={`accrued ${formatMoney(r.accrued + r.trued_up, "USD")} · settled ${formatMoney(r.received_usd, "USD")} · open ${formatMoney(r.open, "USD")}`}
                    explain={r.pass ? null : r.explain}
                  />
                ))}
                {trs.data.wallets.filter((w) => w.total || !w.registered).map((w) => (
                  <ControlRow
                    key={w.account}
                    name={`${w.account} ${w.name} · OUSD`}
                    sub="Registered with Open Standard (OS1); confirm against the portal's wallet list"
                    pass={w.pass}
                    okLabel="Registered"
                    badge="Not registered"
                    detail={`client ${formatMoney(w.client, "OUSD")} · own ${formatMoney(w.own, "OUSD")}`}
                    explain={w.pass ? null : w.explain}
                  />
                ))}
                {trs.data.conversions.map((c) => (
                  <ControlRow key={c.rail} name={`Treasury conversions · ${c.rail}`} sub="50135 spread and 50140 gas (PRODUCT = TREASURY): agree to the partner statement and on-chain gas" pass okLabel="Agree to statement" detail={`spread ${formatMoney(c.spread, "USD")} · gas ${formatMoney(c.gas, "USD")}`} />
                ))}
                <ControlRow name={`Bridge USDB rewards cut-off · ${trs.data.bridge.cutoff}`} sub="No 40320 after the cut-off; no USDB left on 10325 (BR2, BR3)" pass={trs.data.bridge.pass} okLabel="Clean" badge="Check" explain={trs.data.bridge.pass ? null : trs.data.bridge.explain} />
              </>
            ) : (
              <Loading />
            )}
          </Panel>

          <Panel eyebrow="Month-end control" title="cNGN" bodyClassName="divide-y divide-border">
            {cn.data ? (
              <>
                <ControlRow
                  name="cNGN position · 10324"
                  sub="Designated wallets by holder: agree the total to the on-chain wallets and Vantage's weekly statement"
                  pass
                  okLabel="Agree to statement"
                  detail={`client ${formatMoney(cn.data.position.client, "CNGN")} · own ${formatMoney(cn.data.position.own, "CNGN")} · total ${formatMoney(cn.data.position.total, "CNGN")}`}
                />
                <ControlRow
                  name="Client cNGN"
                  sub="10324 (CLIENT) vs 21110 vs TigerBeetle client cNGN balances"
                  pass={cn.data.client_cngn.pass}
                  badge={formatMoney(cn.data.client_cngn.difference, "CNGN")}
                  detail={`held ${formatMoney(cn.data.client_cngn.held, "CNGN")} · owed ${formatMoney(cn.data.client_cngn.owed, "CNGN")}`}
                  explain={cn.data.client_cngn.pass ? null : cn.data.client_cngn.explain}
                />
                {cn.data.mint_redemption.map((r) => (
                  <ControlRow
                    key={r.account}
                    name={`${r.account === "11640" ? "Mint" : "Redemption"} receivable · ${r.account}`}
                    sub="vs Wrapped CBDC confirmations: nothing older than one business day without an explanation"
                    pass={r.pass}
                    okLabel={r.open_items.length ? "In flight" : "Cleared"}
                    badge="Overdue"
                    detail={`open ${formatMoney(r.balance, "NGN")}${r.open_items.length ? ` · oldest ${r.open_items[0].value_date}` : ""}`}
                    explain={r.pass ? null : r.explain}
                  />
                ))}
                {cn.data.vantage.map((w) => (
                  <ControlRow
                    key={w.week_ending}
                    name={`Vantage incentive · week to ${w.week_ending}`}
                    sub="40410 vs 9% × end-of-day balance ÷ 365 (V2), paid Friday (V3)"
                    pass={w.pass}
                    okLabel={w.open > 0.005 ? "Awaiting payment" : "Paid"}
                    badge="Check"
                    detail={`accrued ${formatMoney(w.accrued, "CNGN")} · expected ${formatMoney(w.expected, "CNGN")} · paid ${formatMoney(w.paid, "CNGN")}${w.true_up ? ` · true-up ${formatMoney(w.true_up, "CNGN")}` : ""}`}
                    explain={w.pass ? null : w.explain}
                  />
                ))}
                <ControlRow
                  name="Polytope rebate · 11630"
                  sub="11630 and 40420 vs Polytope's daily report; paid T+1 to T+5"
                  pass={cn.data.polytope.pass}
                  okLabel={cn.data.polytope.open_items.length ? "Awaiting payment" : "Settled"}
                  badge="Overdue"
                  detail={`open ${formatMoney(cn.data.polytope.balance, "NGN")} · 40420 ${formatMoney(cn.data.polytope.revenue_40420, "NGN")}`}
                  explain={cn.data.polytope.pass ? null : cn.data.polytope.explain}
                />
                <ControlRow
                  name="Deposit fee · 40430"
                  sub="40430 vs 2 bps × cNGN deposits in TigerBeetle"
                  pass={cn.data.deposit_fee.pass}
                  badge="Check"
                  detail={`${cn.data.deposit_fee.deposits} deposit(s) · ${formatMoney(cn.data.deposit_fee.volume, "CNGN")} · fee ${formatMoney(cn.data.deposit_fee.booked, "CNGN")}`}
                  explain={cn.data.deposit_fee.pass ? null : cn.data.deposit_fee.explain}
                />
                <ControlRow name="Gas · 50140 (CNGN)" sub="Agree to on-chain gas on Base" pass okLabel="Agree to chain" detail={formatMoney(cn.data.gas_usd, "USD")} />
              </>
            ) : (
              <Loading />
            )}
          </Panel>

          <Panel eyebrow="Volume by product" title="Journals received">
            <div className="p-5">{s ? <ProductMix rows={s.products.map((p) => ({ label: PRODUCT_LABELS[p.product], count: p.count, value: p.value, currency: "USD" }))} /> : <Loading />}</div>
          </Panel>

          <Panel eyebrow="Business Central" title="Connection">
            {s ? (
              <dl className="space-y-2 px-5 py-4 text-[12px]">
                <Row k="Environment" v={`${s.bc.environment} (${s.bc.mode === "live" ? "live" : "simulated"})`} />
                <Row k="Tenant" v={s.bc.tenant} />
                <Row k="Endpoint" v="api/stabyl/posting/v1.0" />
                <Row k="Allowed posting dates" v={s.bc.mode === "live" ? "Set in BC General Ledger Setup" : `${s.bc.allow_posting_from} → ${s.bc.allow_posting_to}`} />
                <Row k="Requests sent" v={`${s.bc.requests} (${s.bc.errors} rejected)`} />
                <Row k="Last call" v={s.bc.last ? `${s.bc.last.status} · ${formatDateTime(s.bc.last.at)}` : "—"} />
              </dl>
            ) : (
              <Loading />
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}

function Row({ k, v }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted-foreground">{k}</dt>
      <dd className="text-right font-mono text-[11px]">{v}</dd>
    </div>
  );
}

// Month-end revaluation (IAS 21.23): stages the 79020 adjustment at the as-of date's closing rates
// and its reversal on the next day, both for a checker to approve.
function Revaluation({ onDone }) {
  const d = new Date();
  const monthEnd = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  const [asOf, setAsOf] = useState(`${monthEnd.getFullYear()}-${String(monthEnd.getMonth() + 1).padStart(2, "0")}-${String(monthEnd.getDate()).padStart(2, "0")}`);
  const [busy, setBusy] = useState(false);
  const [recon, setRecon] = useState(null);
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
  async function stage() {
    setBusy(true);
    try {
      const r = await api("/fx/revaluation", { method: "POST", body: { as_of: asOf } });
      notify(`${r.revaluation.id} revaluation and ${r.reversal.id} reversal staged: waiting for a checker`);
      onDone?.();
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-end gap-2 px-5 py-3.5">
      <label className="block">
        <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">Revalue as of</span>
        <input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} className="field" />
      </label>
      <button type="button" onClick={stage} disabled={busy} className="btn btn-ghost">
        Stage month-end revaluation
      </button>
      <button type="button" onClick={reconcile} disabled={busy} className="btn btn-ghost" title="After the revaluation is posted: BC's foreign-currency balances must equal this ledger's">
        Reconcile with BC
      </button>
      <p className="w-full text-[10.5px] text-muted-foreground">
        Posts open balances' difference to 79020 at that day's closing rates and stages a reversal for the next day, so trades keep their booking rates. BC's Exch. Rate Adjustment stays off for Stabyl accounts (bc:check enforces it). Once the revaluation is posted, reconcile with BC.
      </p>
      {recon && !recon.skipped && (
        <div className="w-full border-t border-border/60 pt-2 text-[11px]">
          {recon.pass ? (
            <p className="inline-flex items-center gap-1 border tone-ok px-1.5 py-[2px] font-mono text-[9.5px] uppercase tracking-[0.12em]">
              <CheckCircle2 className="h-2.5 w-2.5" /> {recon.rows.length} foreign-currency accounts match BC at {recon.as_of}
            </p>
          ) : (
            <ul className="space-y-1">
              {recon.rows
                .filter((r) => !r.ok)
                .map((r) => (
                  <li key={`${r.company}-${r.account_no}`} className="text-[hsl(32_60%_30%)]">
                    <span className="font-mono">
                      {r.company} · {r.account_no}
                    </span>{" "}
                    {r.name}: {r.issues.join("; ")}{" "}
                    <span className="font-mono text-muted-foreground">
                      (console {formatMoney(r.console_lcy, r.lcy_currency)}, BC {formatMoney(r.bc_lcy, r.lcy_currency)})
                    </span>
                  </li>
                ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
