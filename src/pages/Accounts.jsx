import { useEffect, useState } from "react";
import AmountInput from "@/components/AmountInput";
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { api } from "@/lib/api";
import { useMeta, invalidateMeta } from "@/lib/meta";
import { notify } from "@/lib/toast";
import { PRODUCTS, COMPANY_SHORT } from "@/lib/products";
import CategoryPill from "@/components/CategoryPill";
import { Panel, PageHeader, Tabs, Loading } from "@/components/Panel";

export default function Accounts() {
  const meta = useMeta();
  const [tab, setTab] = useState("rules");
  const [rules, setRules] = useState(null);

  useEffect(() => {
    api("/rules").then(setRules);
  }, []);

  return (
    <div>
      <PageHeader
        eyebrow="Accounts & rules"
        title="Chart, posting rules and dimensions"
        description="The master data the posting engine validates against: the illustrative chart of accounts from the OTC guide (§3) plus each product tab's additions, one posting rule per guide step, and the shared dimensions with the accounts where each is mandatory."
        actions={
          <Tabs
            value={tab}
            onChange={setTab}
            options={[
              { value: "rules", label: "Posting rules" },
              { value: "coa", label: "Chart of accounts" },
              { value: "dims", label: "Dimensions" },
              { value: "settings", label: "Rates & BC" },
            ]}
          />
        }
      />
      {!meta ? (
        <Loading />
      ) : tab === "rules" ? (
        <Rules rules={rules} />
      ) : tab === "coa" ? (
        <Coa meta={meta} />
      ) : tab === "dims" ? (
        <Dims meta={meta} />
      ) : (
        <Settings meta={meta} />
      )}
    </div>
  );
}

function Rules({ rules }) {
  const [product, setProduct] = useState(PRODUCTS[0].value);
  if (!rules) return <Loading />;
  // One tab per product that has rules; rules with no product go under "Manual"
  const groups = [
    ...PRODUCTS.map((p) => ({ value: p.value, label: p.label })),
    { value: "MANUAL", label: "Manual" },
  ]
    .map((g) => ({
      ...g,
      list: rules.filter((r) => (r.product || "MANUAL") === g.value),
    }))
    .filter((g) => g.list.length);
  const active = groups.find((g) => g.value === product) || groups[0];
  if (!active) return null;
  return (
    <div className="space-y-5">
      <Tabs
        value={active.value}
        onChange={setProduct}
        options={groups.map((g) => ({
          value: g.value,
          label: (
            <>
              {g.label}{" "}
              <span className="ml-1 font-mono text-[10px] opacity-70">
                {g.list.length}
              </span>
            </>
          ),
        }))}
      />
      <div className="grid gap-4 lg:grid-cols-2">
        {active.list.map((r) => (
          <article
            key={r.code}
            className="flex flex-col rounded-lg border border-border bg-card p-5"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="font-mono text-[10.5px] text-primary">
                  {r.step} · {r.code}
                </p>
                <h3 className="mt-1 text-[14px] font-medium tracking-tight">
                  {r.title}
                </h3>
              </div>
              <Link
                to="/new"
                search={{ rule: r.code }}
                className="btn btn-ghost shrink-0 !py-1 !text-[11px]"
              >
                Try <ArrowRight className="h-3 w-3" />
              </Link>
            </div>
            <p className="mt-2 whitespace-pre-line text-[12px] leading-relaxed text-muted-foreground">
              {r.description}
            </p>
            <div className="mt-3 space-y-1.5">
              {r.sample_documents.map((d) => (
                <div
                  key={d.company}
                  className="flex flex-wrap items-center gap-1"
                >
                  <span className="mr-1 font-mono text-[9.5px] uppercase tracking-[0.12em] text-muted-foreground">
                    {COMPANY_SHORT[d.company]}
                  </span>
                  {d.lines.map((l, i) => (
                    <span
                      key={i}
                      title={l.account_name}
                      className={`border px-1.5 py-[1px] font-mono text-[10px] ${l.side === "Dr" ? "tone-info" : "tone-warn"}`}
                    >
                      {l.side} {l.account_no}
                    </span>
                  ))}
                </div>
              ))}
            </div>
            <p className="mt-auto pt-3 font-mono text-[9.5px] uppercase tracking-[0.12em] text-muted-foreground">
              required: {r.required.join(", ")}
            </p>
          </article>
        ))}
      </div>
    </div>
  );
}

function Coa({ meta }) {
  const [company, setCompany] = useState("all");
  const rows = meta.accounts.filter(
    (a) => company === "all" || a.companies.includes(company),
  );
  return (
    <Panel
      eyebrow={`${rows.length} accounts · numbers are illustrative until the Stabyl CoA is signed off`}
      title="Chart of accounts"
      action={
        <Tabs
          value={company}
          onChange={setCompany}
          options={[
            { value: "all", label: "All" },
            ...meta.companies.map((c) => ({
              value: c.id,
              label: COMPANY_SHORT[c.id],
            })),
          ]}
        />
      }
    >
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] border-collapse text-[12.5px]">
          <thead>
            <tr className="border-b border-border bg-secondary/40 text-left">
              <th className="th">No.</th>
              <th className="th">Account</th>
              <th className="th">Category</th>
              <th className="th">Companies</th>
              <th className="th">Source ccy</th>
              <th className="th">Mandatory dimensions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <tr
                key={a.no}
                className="border-b border-border/60 last:border-0"
              >
                <td className="px-4 py-2.5 font-mono text-[11.5px]">{a.no}</td>
                <td className="px-4 py-2.5">
                  {a.name}
                  {a.purpose && (
                    <span className="block text-[11px] text-muted-foreground">
                      {a.purpose}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2.5">
                  <CategoryPill category={a.category} />
                </td>
                <td className="px-4 py-2.5 text-[11.5px] text-muted-foreground">
                  {a.companies.map((c) => COMPANY_SHORT[c]).join(", ")}
                </td>
                <td className="px-4 py-2.5 font-mono text-[11px]">
                  {a.currency || "any"}
                </td>
                <td className="px-4 py-2.5 font-mono text-[10.5px] text-muted-foreground">
                  {a.required_dims.join(", ") || "—"}
                  {a.required_dims_otc.length > a.required_dims.length && (
                    <span className="block text-primary/80">
                      OTC:{" "}
                      {a.required_dims_otc
                        .filter((d) => !a.required_dims.includes(d))
                        .join(", ")}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function Dims({ meta }) {
  return (
    <Panel
      eyebrow="Set as Code Mandatory in BC; beyond the 8 shortcut slots via dimension set entries"
      title="Dimensions"
    >
      <div className="overflow-x-auto">
      <table className="w-full border-collapse text-[12.5px]">
        <thead>
          <tr className="border-b border-border bg-secondary/40 text-left">
            <th className="th">Code</th>
            <th className="th">Values</th>
            <th className="th">Mandatory on</th>
          </tr>
        </thead>
        <tbody>
          {meta.dimensions.map((d) => (
            <tr
              key={d.code}
              className="border-b border-border/60 align-top last:border-0"
            >
              <td className="px-4 py-3 font-mono text-[11.5px]">
                {d.code}
                <span className="block font-body text-[11px] text-muted-foreground">
                  {d.name}
                </span>
              </td>
              <td className="px-4 py-3">
                <span className="flex flex-wrap gap-1">
                  {d.values.map((v) => (
                    <span
                      key={v}
                      className="border border-border bg-secondary/60 px-1.5 py-[1px] font-mono text-[10px]"
                    >
                      {v}
                    </span>
                  ))}
                </span>
              </td>
              <td className="px-4 py-3 text-[12px] text-muted-foreground">
                {d.mandatory}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </Panel>
  );
}

function Settings({ meta }) {
  const [rates, setRates] = useState(meta.rates);
  const [ratesSource, setRatesSource] = useState(
    meta.rates_source || { source: "default" },
  );
  const [refreshing, setRefreshing] = useState(false);
  const [settings, setSettings] = useState(meta.settings);

  async function refreshRates() {
    setRefreshing(true);
    try {
      const r = await api("/rates/refresh", { method: "POST" });
      setRates(r.rates);
      setRatesSource(r.rates_source);
      invalidateMeta();
      notify(
        r.failed.length
          ? `${r.fetched.length} day(s) loaded; ${r.failed.length} failed: ${r.failed[0].error}`
          : `Rates loaded: NGN from the CBN, others from Open Exchange Rates (${r.fetched.length} day(s), latest ${r.rates_source.date}).`,
        r.failed.length ? "error" : "ok",
      );
    } catch (e) {
      notify(e.message, "error");
    } finally {
      setRefreshing(false);
    }
  }

  async function save() {
    await api("/rates", { method: "PUT", body: rates });
    await api("/settings", { method: "PUT", body: settings });
    invalidateMeta();
    notify("Rates and BC settings saved. New previews use them.");
  }

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Panel
        eyebrow="Units per 1 USD · one agreed source (D2)"
        title="BC daily exchange rates"
      >
        <div className="grid grid-cols-2 gap-3 p-5 sm:grid-cols-3">
          {Object.entries(rates).map(([k, v]) => (
            <label key={k} className="block">
              <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">
                {k}
              </span>
              <input
                value={v}
                disabled={k === "USD"}
                onChange={(e) => setRates({ ...rates, [k]: e.target.value })}
                className="field w-full text-right font-mono"
              />
            </label>
          ))}
        </div>
        <p className="px-5 pb-3 text-[11.5px] text-muted-foreground">
          These are the latest day's rates; edits apply to that day. Journals
          translate at their value date's rates (rate history). CNGN is kept
          equal to NGN while the peg holds (cNGN guide C2); USDT, USDC, OUSD and
          USDB at 1. OTC deal legs ignore these and use the rate in the event.
        </p>
        <div className="flex items-center justify-between gap-3 border-t border-border px-5 py-3 text-[11.5px]">
          <span
            className={
              ratesSource.error ? "text-destructive" : "text-muted-foreground"
            }
          >
            {ratesSource.source === "openexchangerates"
              ? `${
                  ratesSource.ngn?.source === "cbn"
                    ? `NGN: CBN official (NFEM), rate of ${ratesSource.ngn.rate_date}; others: `
                    : ""
                }Open Exchange Rates · ${ratesSource.date} · as of ${new Date(ratesSource.as_of).toLocaleString()}`
              : ratesSource.source === "manual"
                ? "Edited by hand"
                : "Default rates (set OXR_APP_ID to source daily rates)"}
            {ratesSource.error && ` · last fetch failed: ${ratesSource.error}`}
          </span>
          <button
            type="button"
            onClick={refreshRates}
            disabled={refreshing}
            className="btn btn-ghost shrink-0 !py-1 !text-[11px]"
          >
            {refreshing ? "Fetching…" : "Fetch today's rates"}
          </button>
        </div>
      </Panel>
      <Panel eyebrow="Simulated environment" title="Business Central settings">
        <div className="grid gap-3 p-5 sm:grid-cols-2">
          {[
            ["allowPostingFrom", "Allow posting from"],
            ["allowPostingTo", "Allow posting to"],
          ].map(([k, label]) => (
            <label key={k} className="block">
              <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">
                {label}
              </span>
              <input
                type="date"
                value={settings[k]}
                onChange={(e) =>
                  setSettings({ ...settings, [k]: e.target.value })
                }
                className="field w-full"
              />
            </label>
          ))}
          <label className="flex items-center gap-2 text-[12.5px] sm:col-span-2">
            <input
              type="checkbox"
              checked={settings.makerChecker}
              onChange={(e) =>
                setSettings({ ...settings, makerChecker: e.target.checked })
              }
              className="accent-[hsl(158_52%_21%)]"
            />
            Maker-checker: submitter cannot approve their own journal
          </label>
          <dl className="space-y-1 text-[12px] sm:col-span-2">
            {meta.companies.map((c) => (
              <div
                key={c.id}
                className="flex justify-between gap-3 border-b border-border/60 py-1.5"
              >
                <dt>
                  {c.name}{" "}
                  <span className="text-muted-foreground">
                    · {c.country} · LCY {c.lcy}
                  </span>
                </dt>
                <dd className="font-mono text-[10px] text-muted-foreground">
                  {c.bcCompanyId.slice(0, 8)}…
                </dd>
              </div>
            ))}
          </dl>
        </div>
        <div className="flex justify-end border-t border-border px-5 py-3">
          <button type="button" onClick={save} className="btn btn-primary">
            Save settings
          </button>
        </div>
      </Panel>
      <OtcCharges initial={meta.otc_charges} className="lg:col-span-2" />
      <TransferPricing initial={meta.otc_charges} className="lg:col-span-2" />
      <ProCharges initial={meta.otc_charges} className="lg:col-span-2" />
      <RateHistory
        reloadKey={ratesSource.fetched_at || ratesSource.edited_at}
        className="lg:col-span-2"
      />
    </div>
  );
}

// Stabyl Pro and cNGN rates and fees the posting rules use unless an event's payload sends its
// own: Multigate's pay-in and payout fees, the cNGN deposit and withdrawal fees, the Vantage
// incentive rate and the Polytope rebate. Saved with the OTC charges (one settings record).
function ProCharges({ initial, className }) {
  const [c, setC] = useState(initial);
  const [saving, setSaving] = useState(false);
  if (!c) return null;
  const KEYS = ["cngnDepositFeeBps", "cngnWithdrawalFeeBps", "vantageRatePct", "polytopeRebateBps", "onrampDeveloperFeeBps", "creditTermsHours", "creditDefaultFeePct", "proTradingFeeBps"];
  const mg = c.multigate || {};
  const setMg = (asset, k, v) => setC({ ...c, multigate: { ...mg, [asset]: { ...(mg[asset] || {}), [k]: v } } });

  async function save() {
    setSaving(true);
    try {
      const body = Object.fromEntries(KEYS.map((k) => [k, Number(c[k])]));
      body.multigate = Object.fromEntries(Object.entries(mg).map(([a, f]) => [a, { payinPct: Number(f.payinPct), payoutFee: Number(f.payoutFee) }]));
      const next = await api("/settings/otc-charges", { method: "PUT", body });
      setC(next);
      invalidateMeta();
      notify("Pro and cNGN charges saved. New journals use them.");
    } catch (e) {
      notify(e.message, "error");
    } finally {
      setSaving(false);
    }
  }

  const num = (value, onChange) => (
    <input type="number" min="0" step="any" value={value ?? ""} onChange={(e) => onChange(e.target.value)} className="field w-full text-right font-mono" />
  );
  const field = ({ k, label, suffix, hint }) => (
    <label key={k} className="block">
      <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">{label}</span>
      <div className="flex items-center gap-2">
        {num(c[k], (v) => setC({ ...c, [k]: v }))}
        <span className="w-12 text-[11.5px] text-muted-foreground">{suffix}</span>
      </div>
      {hint && <span className="mt-1 block text-[11px] text-muted-foreground">{hint}</span>}
    </label>
  );

  return (
    <Panel eyebrow="Fees, rebates and incentives" title="Pro and cNGN charges" className={className}>
      <div className="grid gap-6 p-5 md:grid-cols-2">
        <div>
          <p className="mb-2 font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">Multigate fees (Stabyl Pro)</p>
          <div className="overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <thead>
              <tr className="text-left text-[11px] text-muted-foreground">
                <th className="pb-1 font-normal">Asset</th>
                <th className="pb-1 text-right font-normal">Pay-in, % of gross</th>
                <th className="pb-1 text-right font-normal">Payout, per payment</th>
              </tr>
            </thead>
            <tbody>
              {Object.keys(mg).map((asset) => (
                <tr key={asset}>
                  <td className="py-1 pr-2 font-mono">{asset}</td>
                  <td className="py-1 pr-2">{num(mg[asset].payinPct, (v) => setMg(asset, "payinPct", v))}</td>
                  <td className="py-1">{num(mg[asset].payoutFee, (v) => setMg(asset, "payoutFee", v))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          <p className="mt-2 text-[11.5px] text-muted-foreground">
            Stabyl's cost on Multigate collections (50170) and payouts (50110), paid
            from its own money in the virtual account. The payout fee is in the
            asset's currency.
          </p>
        </div>
        <div className="grid content-start gap-4">
          {field({ k: "cngnDepositFeeBps", label: "cNGN deposit fee (CD1–CD2)", suffix: "bps", hint: "Charged on client cNGN deposits (to 40430); the deposit-fee control checks against it." })}
          {field({ k: "cngnWithdrawalFeeBps", label: "cNGN withdrawal fee (CD3)", suffix: "bps", hint: "Leave at 0 until open decision C4 confirms a withdrawal fee." })}
          {field({ k: "vantageRatePct", label: "Vantage incentive rate (V2)", suffix: "% p.a.", hint: "On the end-of-day cNGN balance, actual/365 (11620 / 40410). Each accrual keeps the rate it was posted at." })}
          {field({ k: "polytopeRebateBps", label: "Polytope rebate (PR1)", suffix: "bps", hint: "On qualifying cNGN deposit and withdrawal volume (11630 / 40420)." })}
          {field({ k: "onrampDeveloperFeeBps", label: "On-ramp developer fee (D6)", suffix: "bps", hint: "Kept from the USD a client pays into its Bridge virtual account (40260). New entry fills developer_fee and amount_credited from it." })}
          {field({ k: "proTradingFeeBps", label: "Trading fee, default (T1)", suffix: "bps", hint: "Charged to an external client on each match, on the asset it receives (40210), unless the client has its own rate (Clients). The OTC desk and Atrium pay none." })}
          {field({ k: "creditTermsHours", label: "Credit-backed order terms (T1)", suffix: "hours", hint: "How long a credit client has to fund a credit-backed order. Past it, the tracker marks it overdue and Stabyl closes it out at spot (T5)." })}
          {field({ k: "creditDefaultFeePct", label: "Default fee (T5 at spot)", suffix: "%", hint: "Of what's unpaid, charged to the defaulting client's balance (40270) when its credit-backed order is closed out." })}
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-border px-5 py-3 text-[11.5px] text-muted-foreground">
        <span>A value sent in an event's payload overrides these for that event.</span>
        <button type="button" onClick={save} disabled={saving} className="btn btn-primary">
          {saving ? "Saving…" : "Save Pro and cNGN charges"}
        </button>
      </div>
    </Panel>
  );
}

// Bridge's order form by amendment date. A row sets only the terms its amendment changed; a blank
// cell carries the earlier row's value forward. The first row needs every term.
const BRIDGE_COLS = [
  ["orchestrationBps", "Orchestration", "bps"],
  ["swiftBps", "SWIFT volume", "bps"],
  ["swiftFlatUsd", "SWIFT", "USD"],
  ["rail.WIRE", "Wire", "USD"],
  ["rail.ACH", "ACH / FedNow / FPS", "USD"],
  ["returnFlatUsd", "Wire return", "USD"],
  ["vaDepositBps", "VA deposit", "bps"],
  ["ousdOnrampBps", "OUSD on-ramp", "bps"],
  ["ousdOnrampCapUsd", "OUSD on-ramp cap", "USD"],
  ["monthlyMinimumUsd", "Monthly minimum", "USD"],
];
const bridgeCell = (r, k) => (k.startsWith("rail.") ? r.railFlatUsd?.[k.slice(5)] : r[k]) ?? "";
function setBridgeCell(r, k, v) {
  if (!k.startsWith("rail.")) {
    const next = { ...r, [k]: v };
    if (v === "") delete next[k];
    return next;
  }
  // ACH, FedNow and Faster Payments are one third-party price on the invoices
  const keys = k === "rail.ACH" ? ["ACH", "FEDNOW", "FPS"] : [k.slice(5)];
  const rail = { ...(r.railFlatUsd || {}) };
  for (const x of keys) if (v === "") delete rail[x]; else rail[x] = v;
  return { ...r, railFlatUsd: rail };
}

function BridgeSchedule({ rows, onChange, className }) {
  const set = (i, next) => onChange(rows.map((r, j) => (j === i ? next : r)));
  return (
    <div className={className}>
      <p className="mb-2 font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">
        Bridge order form (A4–A5, W2, R1–R2, D2 virtual account, D6)
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-[12px]">
          <thead>
            <tr className="text-left text-[11px] text-muted-foreground">
              <th className="pb-1 pr-2 font-normal">From</th>
              {BRIDGE_COLS.map(([k, label, unit]) => (
                <th key={k} className="pb-1 pr-2 text-right font-normal">
                  {label} <span className="text-[10px]">({unit})</span>
                </th>
              ))}
              <th className="pb-1 pr-2 text-center font-normal">OUSD credit</th>
              <th className="pb-1 pr-2 font-normal">Amendment</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="align-top">
                <td className="py-1 pr-2">
                  <input type="date" value={r.from || ""} onChange={(e) => set(i, { ...r, from: e.target.value })} className="field w-[140px]" />
                </td>
                {BRIDGE_COLS.map(([k]) => (
                  <td key={k} className="py-1 pr-2">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={bridgeCell(r, k)}
                      placeholder={i ? "—" : "0"}
                      onChange={(e) => set(i, setBridgeCell(r, k, e.target.value))}
                      className="field w-[88px] text-right font-mono"
                    />
                  </td>
                ))}
                <td className="py-1 pr-2 text-center">
                  <input
                    type="checkbox"
                    checked={r.ousdCredit ?? (i === 0 ? false : rows.slice(0, i).reduce((x, p) => p.ousdCredit ?? x, false))}
                    onChange={(e) => set(i, { ...r, ousdCredit: e.target.checked })}
                  />
                </td>
                <td className="py-1 pr-2">
                  <input value={r.note || ""} onChange={(e) => set(i, { ...r, note: e.target.value })} className="field w-[220px]" />
                </td>
                <td className="py-1 text-right">
                  <button type="button" disabled={rows.length === 1} onClick={() => onChange(rows.filter((_, j) => j !== i))} className="btn btn-ghost !py-1 !text-[11px]">
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button type="button" onClick={() => onChange([...rows, { from: "", note: "" }])} className="btn btn-ghost mt-2 !py-1 !text-[11px]">
        Add an amendment
      </button>
      <p className="mt-2 text-[11.5px] text-muted-foreground">
        Each journal uses the terms in force on its value date; a blank cell keeps the earlier row's value. Volume
        paid from or into OUSD earns the full orchestration credit, so a Route A payout costs only its rail fee.
        Fees accrue to 50130 / 20120 as they happen; Bridge's monthly invoice (BI) trues them up, and the monthly
        minimum's shortfall is accrued at month end (BM). Statements → Bridge invoices checks each invoice against
        these terms.
      </p>
    </div>
  );
}

// OTC charges the posting rules use unless an event's payload sends its own value: KongaPay's
// payout fee (by start date), Settyl's recharge markups and its monthly settlement service fee.
function OtcCharges({ initial, className }) {
  const [c, setC] = useState(initial);
  const [saving, setSaving] = useState(false);
  if (!c) return null;
  const schedule = c.kongapayFeeSchedule || [];
  const setRow = (i, k, v) =>
    setC({ ...c, kongapayFeeSchedule: schedule.map((r, j) => (j === i ? { ...r, [k]: v } : r)) });

  async function save() {
    setSaving(true);
    try {
      const next = await api("/settings/otc-charges", {
        method: "PUT",
        body: {
          // Only this panel's fields: the Pro and cNGN panel saves its own
          ...Object.fromEntries(["kongapayFeeMarkupPct", "serviceFeeMonthlyNgn", "cancellationFeeNgn", "facilityRatePct", "incRechargeMarkupPct", "mercuryPayoutFeeUsd", "bridgeFloatMinUsd", "agentWhtPct"].map((k) => [k, c[k]])),
          bridgeFeeSchedule: c.bridgeFeeSchedule || [],
          kongapayFeeSchedule: schedule.map((r) => ({ from: r.from, amount_ngn: Number(r.amount_ngn) })),
        },
      });
      setC(next);
      invalidateMeta();
      notify("OTC charges saved. New journals use them.");
    } catch (e) {
      notify(e.message, "error");
    } finally {
      setSaving(false);
    }
  }

  const field = ({ k, label, suffix, hint }) => (
    <label key={k} className="block">
      <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">
        {label}
      </span>
      <div className="flex items-center gap-2">
        {/Ngn$/.test(k) ? (
          <AmountInput value={c[k]} onChange={(v) => setC({ ...c, [k]: v })} className="field w-full" />
        ) : (
          <input type="number" min="0" step="any" value={c[k]} onChange={(e) => setC({ ...c, [k]: e.target.value })} className="field w-full text-right font-mono" />
        )}
        <span className="text-[11.5px] text-muted-foreground">{suffix}</span>
      </div>
      {hint && <span className="mt-1 block text-[11px] text-muted-foreground">{hint}</span>}
    </label>
  );

  return (
    <Panel
      eyebrow="Fees and transfer pricing (D10)"
      title="OTC charges"
      className={className}
    >
      <div className="grid gap-6 p-5 md:grid-cols-2">
        <div>
          <p className="mb-2 font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">
            KongaPay NGN payout fee
          </p>
          <div className="overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <thead>
              <tr className="text-left text-[11px] text-muted-foreground">
                <th className="pb-1 font-normal">From</th>
                <th className="pb-1 text-right font-normal">NGN per payout</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {schedule.map((r, i) => (
                <tr key={i}>
                  <td className="py-1 pr-2">
                    <input
                      type="date"
                      value={r.from}
                      onChange={(e) => setRow(i, "from", e.target.value)}
                      className="field w-full"
                    />
                  </td>
                  <td className="py-1 pr-2">
                    <AmountInput
                      value={r.amount_ngn}
                      onChange={(v) => setRow(i, "amount_ngn", v)}
                      className="field w-full"
                    />
                  </td>
                  <td className="py-1 text-right">
                    <button
                      type="button"
                      disabled={schedule.length === 1}
                      onClick={() => setC({ ...c, kongapayFeeSchedule: schedule.filter((_, j) => j !== i) })}
                      className="btn btn-ghost !py-1 !text-[11px]"
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          <button
            type="button"
            onClick={() => setC({ ...c, kongapayFeeSchedule: [...schedule, { from: "", amount_ngn: 0 }] })}
            className="btn btn-ghost mt-2 !py-1 !text-[11px]"
          >
            Add a fee change
          </button>
          <p className="mt-2 text-[11.5px] text-muted-foreground">
            Each journal uses the fee in force on its value date. Settyl pays it on
            A1, B1, P2 and C2R and recharges it to Stabyl Payments; Pro withdrawals
            and cNGN minting use it too.
          </p>
        </div>
        <div className="grid content-start gap-4">
          {field({ k: "kongapayFeeMarkupPct", label: "Markup on the KongaPay fee recharge", suffix: "%", hint: "Settyl's markup when it recharges the fee (to 40510). 0 recharges at cost." })}
          {field({ k: "facilityRatePct", label: "KongaPay facility interest rate (P6, P6I)", suffix: "% p.a.", hint: "Accrued daily, actual/365: on the facility applied to each pre-funded trade (P6), and on the rest of the loan as idle interest (P6I), 70110 / 25020. Each accrual keeps the rate it was posted at." })}
          {field({ k: "cancellationFeeNgn", label: "Cancellation fee (C2R, client cancels)", suffix: "NGN", hint: "Kept (40120) when a client cancels before execution and the C2R leaves cancellation_fee_ngn out; capped at the naira open. The tracker's Cancel button fills it in. Send 0 to waive it on one trade." })}
          {field({ k: "serviceFeeMonthlyNgn", label: "Monthly settlement service fee (C5)", suffix: "NGN", hint: "Used when a C5 is sent without amount_ngn, until the settlement fee at C4 starts (Transfer pricing below): a month the fee schedule covers has no C5." })}
          {field({ k: "bridgeFloatMinUsd", label: "Bridge float minimum", suffix: "USD", hint: "A payout or invoice paid from Bridge warns when it leaves Stabyl's own USD there (10330, HOLDER = OWN) below this. Conversion spreads and Bridge fees use it up; top it up from 10220. 0 warns only below zero, when client money would pay." })}
          {field({ k: "agentWhtPct", label: "WHT on agent commission (AC)", suffix: "%", hint: "Settyl pays the agents: withheld from each agent commission payment (AC) and booked to Settyl's 20170 WHT Payable (tax code NG-WHT5 or NG-WHT10) for remittance to FIRS; the agent is paid the rest from 10131, and Stabyl Payments owes Settyl the gross. wht_pct overrides it on one payment." })}
          {field({ k: "incRechargeMarkupPct", label: "Stabyl, Inc. shared-cost markup (ICR)", suffix: "%", hint: "Stabyl, Inc. books its shared costs (61020) and recharges each company its share (the pool's key, under Transfer pricing) at cost plus this markup, unless the pool has its own (40530 in Stabyl, Inc., 61010 in the recipient; eliminated in the group). markup_pct overrides it on one recharge." })}
          {field({ k: "mercuryPayoutFeeUsd", label: "Mercury payout fee (B2-Inc, R2)", suffix: "USD", hint: "Paid by Stabyl, Inc. from Mercury on each payout it makes for Stabyl Payments, and recharged at cost in the same journal (Stabyl Payments 50110, RAIL = MERCURY / 13016). mercury_fee_usd overrides it." })}
        </div>
        <BridgeSchedule rows={c.bridgeFeeSchedule || []} onChange={(rows) => setC({ ...c, bridgeFeeSchedule: rows })} className="md:col-span-2" />
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-border px-5 py-3 text-[11.5px] text-muted-foreground">
        <span>A value sent in an event's payload overrides these for that event.</span>
        <button type="button" onClick={save} disabled={saving} className="btn btn-primary">
          {saving ? "Saving…" : "Save OTC charges"}
        </button>
      </div>
    </Panel>
  );
}


// Transfer pricing (report §14): the facility booked once (P0) with idle interest (P6I), P7's handling
// markup and Canadian withholding, Settyl's settlement fee at C4 (by start date, with a proposal),
// Stabyl, Inc.'s shared-cost pools and keys, VAT recovered on pass-through costs, the agreed markup
// ranges, the history of changes and the year's intercompany charges export.
const POOLS = ["PEOPLE", "TECH", "PROVIDER", "PROFESSIONAL", "PREMISES", "OWNER"];
const POOL_KEYS = ["time", "users", "transactions", "volume", "headcount", "direct"];
const PASS_COSTS = ["KONGAPAY_FEE", "MERCURY_FEE", "AGENT_COMMISSION", "BRIDGE_GBP"];
const TP_KEYS = ["facilitySizeNgn", "facilityDisbursedOn", "costOfFundsHandlingMarkupPct", "importWhtPct", "importVatPct", "caInterestWhtSchedule", "settlementFeeSchedule", "markupRanges", "sharedCostPools", "passThroughVatRecovery", "incRechargeMarkupPct"];
const blankNum = (v) => (v === "" || v === null || v === undefined ? null : Number(v));

function DatedRows({ title, rows, cols, onChange, blank, hint }) {
  const set = (i, k, v) => onChange(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  return (
    <div className="md:col-span-2">
      <p className="mb-2 font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">{title}</p>
      <div className="overflow-x-auto">
        <table className="w-full text-[12.5px]">
          <thead>
            <tr className="text-left text-[11px] text-muted-foreground">
              {cols.map((c) => (
                <th key={c.k} className={`pb-1 pr-2 font-normal ${c.type === "number" ? "text-right" : ""}`}>
                  {c.label}
                </th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                {cols.map((c) => (
                  <td key={c.k} className="py-1 pr-2">
                    {c.type === "select" ? (
                      <select value={r[c.k] ?? ""} onChange={(e) => set(i, c.k, e.target.value)} className="field w-full">
                        {c.options.map((o) => (
                          <option key={o} value={o}>
                            {o}
                          </option>
                        ))}
                      </select>
                    ) : c.type === "share" ? (
                      <input type="number" min="0" step="any" value={r.shares?.[c.company] ?? ""} onChange={(e) => set(i, "shares", { ...(r.shares || {}), [c.company]: e.target.value })} className="field w-20 text-right font-mono" />
                    ) : (
                      <input type={c.type === "date" ? "date" : c.type === "month" ? "month" : c.type === "number" ? "number" : "text"} min="0" step="any" value={r[c.k] ?? ""} onChange={(e) => set(i, c.k, e.target.value)} className={`field w-full ${c.type === "number" ? "text-right font-mono" : ""}`} />
                    )}
                  </td>
                ))}
                <td className="py-1 text-right">
                  <button type="button" onClick={() => onChange(rows.filter((_, j) => j !== i))} className="btn btn-ghost !py-1 !text-[11px]">
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button type="button" onClick={() => onChange([...rows, { ...blank }])} className="btn btn-ghost mt-2 !py-1 !text-[11px]">
        Add a row
      </button>
      {hint && <p className="mt-2 text-[11.5px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

function TransferPricing({ initial, className }) {
  const [c, setC] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState("");
  const [history, setHistory] = useState(null);
  const [proposal, setProposal] = useState(null);
  const [year, setYear] = useState(String(new Date().getFullYear()));
  useEffect(() => {
    api("/settings/otc-charges/history")
      .then((r) => setHistory(r.data.filter((h) => TP_KEYS.includes(h.key)).slice(0, 12)))
      .catch(() => setHistory([]));
  }, [c]);
  if (!c) return null;
  const ranges = c.markupRanges || {};

  async function save() {
    setSaving(true);
    try {
      const next = await api("/settings/otc-charges", {
        method: "PUT",
        body: {
          note: note || undefined,
          facilitySizeNgn: Number(c.facilitySizeNgn),
          facilityDisbursedOn: c.facilityDisbursedOn,
          costOfFundsHandlingMarkupPct: Number(c.costOfFundsHandlingMarkupPct),
          importWhtPct: Number(c.importWhtPct),
          importVatPct: Number(c.importVatPct),
          caInterestWhtSchedule: (c.caInterestWhtSchedule || []).map((r) => ({ from: r.from, pct: Number(r.pct), note: r.note || "" })),
          settlementFeeSchedule: (c.settlementFeeSchedule || []).map((r) => ({ from: r.from, fee_pct: blankNum(r.fee_pct), markup_pct: Number(r.markup_pct) || 0, budget_cost_ngn: blankNum(r.budget_cost_ngn), expected_margin_ngn: blankNum(r.expected_margin_ngn), note: r.note || "" })),
          markupRanges: Object.fromEntries(Object.entries(ranges).map(([k, v]) => [k, v.map(Number)])),
          sharedCostPools: (c.sharedCostPools || []).map((r) => ({ pool: r.pool, from: r.from, key: r.key, shares: Object.fromEntries(Object.entries(r.shares || {}).filter(([, v]) => v !== "" && v !== null).map(([k, v]) => [k, Number(v)])), markup_pct: blankNum(r.markup_pct), note: r.note || "" })),
          passThroughVatRecovery: (c.passThroughVatRecovery || []).map((r) => ({ from: r.from, company: r.company, cost: r.cost, pct: Number(r.pct) || 0, note: r.note || "" })),
        },
      });
      setC(next);
      setNote("");
      invalidateMeta();
      notify("Transfer-pricing settings saved. New journals use them.");
    } catch (e) {
      notify(e.message, "error");
    } finally {
      setSaving(false);
    }
  }
  async function propose() {
    try {
      const nextYear = String(Number(year) + 1);
      setProposal(await api(`/transfer-pricing/settlement-fee-proposal?year=${nextYear}`));
    } catch (e) {
      notify(e.message, "error");
    }
  }
  async function exportCsv() {
    try {
      const r = await api(`/intercompany/export?year=${year}&format=csv`);
      const url = URL.createObjectURL(new Blob([r.csv], { type: "text/csv" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `intercompany-charges-${r.year}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      notify(`${r.rows.length} intercompany charge(s) in ${r.year}`);
    } catch (e) {
      notify(e.message, "error");
    }
  }
  const num = (k, label, suffix, hint) => (
    <label key={k} className="block">
      <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">{label}</span>
      <div className="flex items-center gap-2">
        {/Ngn$/.test(k) ? <AmountInput value={c[k]} onChange={(v) => setC({ ...c, [k]: v })} className="field w-full" /> : <input type="number" min="0" step="any" value={c[k] ?? ""} onChange={(e) => setC({ ...c, [k]: e.target.value })} className="field w-full text-right font-mono" />}
        <span className="text-[11.5px] text-muted-foreground">{suffix}</span>
      </div>
      {hint && <span className="mt-1 block text-[11px] text-muted-foreground">{hint}</span>}
    </label>
  );
  return (
    <Panel eyebrow="Shared costs and transfer pricing (report §14, D10, D14, D23)" title="Transfer pricing" className={className}>
      <div className="grid gap-6 p-5 md:grid-cols-2">
        <div className="grid content-start gap-4">
          {num("facilitySizeNgn", "KongaPay facility (P0)", "NGN", "Booked once on 25010 when disbursed (P0: Dr 10131 / Cr 25010). P0's form proposes what 25010 is missing. P1 only earmarks it for a trade; P5 repays 25010 only with repaid_to_kongapay.")}
          <label className="block">
            <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">Disbursed on</span>
            <input type="date" value={c.facilityDisbursedOn || ""} onChange={(e) => setC({ ...c, facilityDisbursedOn: e.target.value })} className="field w-full" />
            <span className="mt-1 block text-[11px] text-muted-foreground">Idle interest (P6I) runs from this day, one a day on the loan outstanding less what trades use, posted by the interest schedule (the first run catches up the days missed).</span>
          </label>
          {num("costOfFundsHandlingMarkupPct", "P7 handling markup", "%", "On Settyl's own cost of arranging and running the funding (handling_cost_ngn). Interest, applied and idle, is recharged at cost.")}
        </div>
        <div className="grid content-start gap-4">
          {num("importWhtPct", "WHT on imported services (ICR to Settyl)", "%", "Settyl deducts it from Stabyl, Inc.'s recharge (20170, NG-WHT10): the parent's final Nigerian tax. Not deducting costs a 40% penalty.")}
          {num("importVatPct", "Self-accounted VAT on imported services", "%", "Settyl accounts for the VAT itself (Dr 11960 / Cr 20165, NG-IMPVAT); without it the cost isn't deductible.")}
          <div>
            <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">Agreed markup ranges</span>
            {[["settlement", "Settlement fee"], ["handling", "P7 handling"], ["shared", "Shared services"]].map(([k, label]) => (
              <div key={k} className="mb-1 flex items-center gap-2 text-[12px]">
                <span className="w-32 text-muted-foreground">{label}</span>
                {[0, 1].map((i) => (
                  <input key={i} type="number" min="0" step="any" value={ranges[k]?.[i] ?? ""} onChange={(e) => setC({ ...c, markupRanges: { ...ranges, [k]: [0, 1].map((x) => (x === i ? e.target.value : ranges[k]?.[x] ?? 0)) } })} className="field w-20 text-right font-mono" />
                ))}
                <span className="text-muted-foreground">%</span>
              </div>
            ))}
            <span className="mt-1 block text-[11px] text-muted-foreground">The fixed-cost control fails a month whose markups fall outside them.</span>
          </div>
        </div>
        <DatedRows
          title="Settyl's settlement fee at C4 (replaces the monthly C5)"
          rows={c.settlementFeeSchedule || []}
          onChange={(rows) => setC({ ...c, settlementFeeSchedule: rows })}
          blank={{ from: "", fee_pct: "", markup_pct: 8, budget_cost_ngn: "", expected_margin_ngn: "", note: "" }}
          cols={[
            { k: "from", label: "From", type: "date" },
            { k: "fee_pct", label: "Fee % of margin", type: "number" },
            { k: "markup_pct", label: "Markup %", type: "number" },
            { k: "budget_cost_ngn", label: "Budget cost base NGN", type: "number" },
            { k: "expected_margin_ngn", label: "Expected margin NGN", type: "number" },
            { k: "note", label: "Note" },
          ]}
          hint="Each C4 from the start date keeps the fee % of its margin for Settyl (40510 / 50150); a margin of zero or less earns none. A blank fee % is worked out as budget × (1 + markup) ÷ expected margin. The year-end true-up (C5T) brings the year's fees to Settyl's actual cost base plus the markup."
        />
        <div className="md:col-span-2 -mt-3 flex flex-wrap items-center gap-2 text-[12px]">
          <span className="text-muted-foreground">Year</span>
          <input type="number" value={year} onChange={(e) => setYear(e.target.value)} className="field w-24 text-right font-mono" />
          <button type="button" onClick={propose} className="btn btn-ghost !py-1 !text-[11px]">
            Propose next year's fee from this year
          </button>
          <button type="button" onClick={exportCsv} className="btn btn-ghost !py-1 !text-[11px]">
            Export this year's intercompany charges (CSV)
          </button>
          {proposal && (
            <span className="text-muted-foreground">
              {proposal.year}: cost base NGN {Number(proposal.cost_base_ngn).toLocaleString()} × (1 + {proposal.markup_pct}%) ÷ margins NGN {Number(proposal.expected_margin_ngn).toLocaleString()} = {proposal.fee_pct == null ? "no margins to work from" : `${proposal.fee_pct}%`}
            </span>
          )}
        </div>
        <DatedRows
          title="Canadian withholding on P7 interest (Part XIII)"
          rows={c.caInterestWhtSchedule || []}
          onChange={(rows) => setC({ ...c, caInterestWhtSchedule: rows })}
          blank={{ from: "", pct: 12.5, note: "" }}
          cols={[
            { k: "from", label: "From", type: "date" },
            { k: "pct", label: "Rate %", type: "number" },
            { k: "note", label: "Note" },
          ]}
          hint="Stabyl Payments grosses P7's interest up to interest ÷ (1 − rate), so Settyl receives it in full: the tax goes to 20180 (due to the CRA by the 15th of the next month) and Settyl's 11970."
        />
        <DatedRows
          title="Stabyl, Inc.'s shared-cost pools and keys (D14)"
          rows={c.sharedCostPools || []}
          onChange={(rows) => setC({ ...c, sharedCostPools: rows })}
          blank={{ pool: "PEOPLE", from: "", key: "time", shares: { "STABYL-PAY": 100 }, markup_pct: "", note: "" }}
          cols={[
            { k: "pool", label: "Pool", type: "select", options: POOLS },
            { k: "from", label: "From", type: "month" },
            { k: "key", label: "Key", type: "select", options: POOL_KEYS },
            { k: "sp", label: "Stabyl Payments", type: "share", company: "STABYL-PAY" },
            { k: "st", label: "Settyl", type: "share", company: "SETTYL" },
            { k: "markup_pct", label: "Markup % (blank: the ICR markup)", type: "number" },
            { k: "note", label: "Note" },
          ]}
          hint="An ICR splits its cost by the pool's key for its month (shares are weights). Settyl's share is an imported service: 10% WHT and self-accounted VAT. OWNER costs stay with Stabyl, Inc."
        />
        <DatedRows
          title="Input VAT recovered on pass-through costs"
          rows={c.passThroughVatRecovery || []}
          onChange={(rows) => setC({ ...c, passThroughVatRecovery: rows })}
          blank={{ from: "", company: "SETTYL", cost: "KONGAPAY_FEE", pct: 0, note: "" }}
          cols={[
            { k: "from", label: "From", type: "date" },
            { k: "company", label: "Payer", type: "select", options: ["SETTYL", "STABYL-PAY", "STABYL-INC"] },
            { k: "cost", label: "Cost", type: "select", options: PASS_COSTS },
            { k: "pct", label: "% of the VAT recovered", type: "number" },
            { k: "note", label: "Note" },
          ]}
          hint="With a share recovered, the payer takes it to input VAT (Settyl 11960) and recharges the net cost. None by default: the gross is recharged."
        />
        <div className="md:col-span-2">
          <p className="mb-2 font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">Changes</p>
          {!history ? (
            <Loading />
          ) : !history.length ? (
            <p className="text-[12px] text-muted-foreground">No changes yet.</p>
          ) : (
            <ul className="space-y-1 text-[12px]">
              {history.map((h, i) => (
                <li key={i} className="text-muted-foreground">
                  <span className="font-mono">{h.at.slice(0, 16).replace("T", " ")}</span> · {h.by || "—"} · <span className="text-foreground">{h.key}</span>
                  {typeof h.to !== "object" ? ` ${h.from ?? "—"} → ${h.to}` : " changed"}
                  {h.note ? ` · ${h.note}` : ""}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-border px-5 py-3 text-[11.5px] text-muted-foreground">
        <input type="text" placeholder="Why (kept with the change)" value={note} onChange={(e) => setNote(e.target.value)} className="field w-full max-w-md" />
        <button type="button" onClick={save} disabled={saving} className="btn btn-primary">
          {saving ? "Saving…" : "Save transfer pricing"}
        </button>
      </div>
    </Panel>
  );
}

const HISTORY_CCYS = ["NGN", "CNGN", "GBP", "EUR", "CAD", "GHS", "XOF"];
const SOURCE_TAG = {
  historical: ["Closing", "tone-ok", "End-of-day rates: NGN from the CBN, others from OXR"],
  latest: ["Intraday", "tone-info", "Latest rates; replaced by the closing rates once the day ends and the CBN has published"],
  awaiting: ["Awaiting CBN", "tone-warn", "The day has closed; NGN waits for the CBN's rate (normally out the next morning)"],
  manual: ["Manual", "tone-warn", "Edited by hand; not refetched"],
};
const todayIso = () => new Date().toISOString().slice(0, 10);

function RateHistory({ reloadKey, className }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [bcError, setBcError] = useState(null);

  useEffect(() => {
    api("/rates/history")
      .then((r) => {
        setRows([...r.data].reverse());
        setBcError(r.bc_error);
      })
      .catch((e) => setError(e.message));
  }, [reloadKey]);

  const fmt = (v) =>
    v == null ? "—" : Number(v).toLocaleString(undefined, { maximumFractionDigits: v >= 100 ? 2 : 6 });

  return (
    <Panel
      className={className}
      eyebrow={rows ? `${rows.length} day(s) · units per 1 USD · journals use their value date's row` : "Units per 1 USD"}
      title="Rate history"
    >
      {bcError && <p className="border-b border-border px-5 py-2 text-[11.5px] text-destructive">Last load into Business Central failed: {bcError}</p>}
      {error ? (
        <p className="p-5 text-[12px] text-destructive">{error}</p>
      ) : !rows ? (
        <Loading />
      ) : !rows.length ? (
        <p className="p-5 text-[12px] text-muted-foreground">
          No rate history yet. Set OXR_APP_ID in .env and restart the API, or use Fetch today's rates.
        </p>
      ) : (
        <div className="max-h-[480px] overflow-auto">
          <table className="w-full min-w-[860px] border-collapse text-[12.5px]">
            <thead className="sticky top-0 bg-card">
              <tr className="border-b border-border bg-secondary/40 text-left">
                <th className="th">Date</th>
                <th className="th">Source</th>
                {HISTORY_CCYS.map((c) => (
                  <th key={c} className="th text-right">
                    {c}
                  </th>
                ))}
                <th className="th" title="Where the NGN (and CNGN) rate comes from; a date means the CBN's last business day before this one">NGN source</th>
                <th className="th text-right">NGN Δ</th>
                <th className="th">As of</th>
                <th className="th" title="Loaded into Business Central's Currency Exchange Rates (live mode, once the day has closed)">In BC</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const prev = rows[i + 1]?.rates.NGN;
                const delta = prev ? ((r.rates.NGN - prev) / prev) * 100 : null;
                const status = r.source === "latest" && r.date < todayIso() ? "awaiting" : r.source;
                const [label, tone, hint] = SOURCE_TAG[status] || [r.source || "?", "tone-info", ""];
                return (
                  <tr key={r.date} className="border-b border-border/60 last:border-0">
                    <td className="px-4 py-2 font-mono text-[11.5px]">{r.date}</td>
                    <td className="px-4 py-2">
                      <span title={hint} className={`border px-1.5 py-[1px] font-mono text-[9.5px] uppercase ${tone}`}>
                        {label}
                      </span>
                    </td>
                    {HISTORY_CCYS.map((c) => (
                      <td key={c} className="px-4 py-2 text-right font-mono text-[11.5px] tabular">
                        {fmt(r.rates[c])}
                      </td>
                    ))}
                    <td className="px-4 py-2 font-mono text-[11px] text-muted-foreground">
                      {r.ngn?.source === "cbn"
                        ? `CBN${r.ngn.rate_date && r.ngn.rate_date !== r.date ? ` · ${r.ngn.rate_date.slice(5)}` : ""}`
                        : r.source === "manual"
                          ? "manual"
                          : "OXR"}
                    </td>
                    <td
                      className={`px-4 py-2 text-right font-mono text-[11px] tabular ${
                        delta == null || Math.abs(delta) < 0.005 ? "text-muted-foreground" : delta > 0 ? "text-destructive" : "text-[hsl(158_52%_21%)]"
                      }`}
                      title="NGN per USD versus the previous day; up means naira weaker"
                    >
                      {delta == null ? "—" : `${delta > 0 ? "+" : ""}${delta.toFixed(2)}%`}
                    </td>
                    <td className="px-4 py-2 text-[11px] text-muted-foreground">
                      {r.as_of ? new Date(r.as_of).toLocaleString() : r.edited_at ? `edited ${new Date(r.edited_at).toLocaleString()}` : ""}
                    </td>
                    <td className="px-4 py-2 text-[11px] text-muted-foreground" title={r.bc_loaded_at ? `Loaded ${new Date(r.bc_loaded_at).toLocaleString()}` : "Loaded automatically once the day has closed"}>
                      {r.bc_loaded_at ? "✓" : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
