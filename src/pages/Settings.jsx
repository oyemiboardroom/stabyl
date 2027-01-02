import { useEffect, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import AmountInput from "@/components/AmountInput";
import { api } from "@/lib/api";
import { useMeta, invalidateMeta } from "@/lib/meta";
import { notify } from "@/lib/toast";
import { Panel, PageHeader, Tabs, Loading } from "@/components/Panel";

// The console's settings, one tab per area; each tab saves its own fields, so a save on one never
// sends another tab's values. The tab is kept in the URL (?tab=), so a link can open one.
const TABS = [
  { value: "rates", label: "Rates" },
  { value: "bc", label: "Business Central" },
  { value: "otc", label: "OTC charges" },
  { value: "providers", label: "Bridge & Augustus" },
  { value: "transfer", label: "Transfer pricing" },
  { value: "pro", label: "Pro & cNGN" },
];

export default function Settings() {
  const meta = useMeta();
  const search = useSearch({ strict: false });
  const navigate = useNavigate();
  const tab = TABS.some((t) => t.value === search.tab) ? search.tab : "rates";
  const setTab = (t) => navigate({ to: "/settings", search: { tab: t }, replace: true });
  return (
    <div>
      <PageHeader
        eyebrow="Settings"
        title="Rates, Business Central and charges"
        description="The figures the posting engine uses unless an event's payload sends its own: daily exchange rates, Business Central's posting window and maker-checker, the OTC charges, the Bridge order form and Augustus's Schedule A, transfer pricing, and the Pro and cNGN fees. Each journal uses the terms in force on its value date."
        actions={<Tabs value={tab} onChange={setTab} options={TABS} />}
      />
      {!meta ? (
        <Loading />
      ) : tab === "rates" ? (
        <RatesTab meta={meta} />
      ) : tab === "bc" ? (
        <BcSettings meta={meta} />
      ) : tab === "otc" ? (
        <OtcCharges initial={meta.otc_charges} />
      ) : tab === "providers" ? (
        <div className="grid gap-6">
          <BridgeCard initial={meta.otc_charges} />
          <AugustusCard initial={meta.otc_charges} />
        </div>
      ) : tab === "transfer" ? (
        <TransferPricing initial={meta.otc_charges} />
      ) : (
        <ProCharges initial={meta.otc_charges} />
      )}
    </div>
  );
}

// Daily exchange rates (the latest day, editable) and the rate history with what's in BC
function RatesTab({ meta }) {
  const [rates, setRates] = useState(meta.rates);
  const [ratesSource, setRatesSource] = useState(meta.rates_source || { source: "default" });
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);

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
    setSaving(true);
    try {
      const r = await api("/rates", { method: "PUT", body: rates });
      if (r?.rates_source) setRatesSource(r.rates_source);
      invalidateMeta();
      notify("Rates saved. New previews use them.");
    } catch (e) {
      notify(e.message, "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="grid gap-6">
    <Panel
      eyebrow="Units per 1 USD · one agreed source (D2)"
      title="BC daily exchange rates"
    >
      <div className="grid grid-cols-2 gap-3 p-5 sm:grid-cols-3">
        {Object.entries(rates).map(([k, v]) => (
          <label key={k} className="block">
            <span className="mb-1 block text-caption text-fg-secondary">
              {k}
            </span>
            <input
              value={v}
              disabled={k === "USD"}
              onChange={(e) => setRates({ ...rates, [k]: e.target.value })}
              className="field w-full text-right"
            />
          </label>
        ))}
      </div>
      <p className="px-5 pb-3 text-caption text-fg-secondary">
        These are the latest day's rates; edits apply to that day. Journals
        translate at their value date's rates (rate history). CNGN is kept
        equal to NGN while the peg holds (cNGN guide C2); USDT, USDC, OUSD and
        USDB at 1. OTC deal legs ignore these and use the rate in the event.
      </p>
      <div className="flex items-center justify-between gap-3 border-t border-stroke-mild px-5 py-3 text-caption">
        <span
          className={
            ratesSource.error ? "text-negative-text" : "text-fg-secondary"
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
          className="btn btn-tertiary shrink-0 !py-1 !text-caption"
        >
          {refreshing ? "Fetching…" : "Fetch today's rates"}
        </button>
        <button type="button" onClick={save} disabled={saving} className="btn btn-primary shrink-0 !py-1 !text-caption">
          {saving ? "Saving…" : "Save rates"}
        </button>
      </div>
    </Panel>
      <RateHistory reloadKey={ratesSource.fetched_at || ratesSource.edited_at} />
    </div>
  );
}

// Business Central: the posting-date window and maker-checker, and the companies posted to
function BcSettings({ meta }) {
  const [settings, setSettings] = useState(meta.settings);
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    try {
      await api("/settings", { method: "PUT", body: settings });
      invalidateMeta();
      notify("Business Central settings saved.");
    } catch (e) {
      notify(e.message, "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-2">
    <Panel eyebrow="Posting window and approvals" title="Business Central settings">
      <div className="grid gap-3 p-5 sm:grid-cols-2">
        {[
          ["allowPostingFrom", "Allow posting from"],
          ["allowPostingTo", "Allow posting to"],
        ].map(([k, label]) => (
          <label key={k} className="block">
            <span className="mb-1 block text-caption text-fg-secondary">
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
        <label className="flex items-center gap-2 text-body sm:col-span-2">
          <input
            type="checkbox"
            checked={settings.makerChecker}
            onChange={(e) =>
              setSettings({ ...settings, makerChecker: e.target.checked })
            }
            className="accent-brand-blue"
          />
          Maker-checker: submitter cannot approve their own journal
        </label>
        <dl className="space-y-1 text-caption sm:col-span-2">
          {meta.companies.map((c) => (
            <div
              key={c.id}
              className="flex justify-between gap-3 border-b border-stroke-soft py-1.5"
            >
              <dt>
                {c.name}{" "}
                <span className="text-fg-secondary">
                  · {c.country} · LCY {c.lcy}
                </span>
              </dt>
              <dd className="text-caption text-fg-secondary">
                {c.bcCompanyId.slice(0, 8)}…
              </dd>
            </div>
          ))}
        </dl>
      </div>
      <div className="flex justify-end border-t border-stroke-mild px-5 py-3">
        <button type="button" onClick={save} disabled={saving} className="btn btn-primary">
          {saving ? "Saving…" : "Save BC settings"}
        </button>
      </div>
    </Panel>
    </div>
  );
}

// Stabyl Pro and cNGN rates and fees the posting rules use unless an event's payload sends its
// own: Multigate's pay-in and payout fees, the cNGN deposit and withdrawal fees, the Vantage
// incentive rate and the Polytope rebate. Saved with the OTC charges (one settings record).
function ProCharges({ initial, className }) {
  const { c, setC, note, setNote, saving, save: saveCharges } = useChargesSave(initial);
  if (!c) return null;
  const KEYS = ["cngnDepositFeeBps", "cngnWithdrawalFeeBps", "vantageRatePct", "polytopeRebateBps", "onrampDeveloperFeeBps", "creditTermsHours", "creditDefaultFeePct", "proTradingFeeBps"];
  const mg = c.multigate || {};
  const setMg = (asset, k, v) => setC({ ...c, multigate: { ...mg, [asset]: { ...(mg[asset] || {}), [k]: v } } });

  function save() {
    const body = Object.fromEntries(KEYS.map((k) => [k, Number(c[k])]));
    body.multigate = Object.fromEntries(Object.entries(mg).map(([a, f]) => [a, { payinPct: Number(f.payinPct), payoutFee: Number(f.payoutFee) }]));
    return saveCharges(body, "Pro and cNGN charges saved. New journals use them.");
  }

  const num = (value, onChange) => (
    <input type="number" min="0" step="any" value={value ?? ""} onChange={(e) => onChange(e.target.value)} className="field w-full text-right" />
  );
  const field = ({ k, label, suffix, hint }) => (
    <label key={k} className="block">
      <span className="mb-1 block text-caption text-fg-secondary">{label}</span>
      <div className="flex items-center gap-2">
        {num(c[k], (v) => setC({ ...c, [k]: v }))}
        <span className="w-12 text-caption text-fg-secondary">{suffix}</span>
      </div>
      {hint && <span className="mt-1 block text-caption text-fg-secondary">{hint}</span>}
    </label>
  );

  return (
    <Panel eyebrow="Fees, rebates and incentives" title="Pro and cNGN charges" className={className}>
      <div className="grid gap-6 p-5 md:grid-cols-2">
        <div>
          <p className="mb-2 text-caption text-fg-secondary">Multigate fees (Stabyl Pro)</p>
          <div className="overflow-x-auto">
          <table className="w-full text-body">
            <thead>
              <tr className="text-left text-caption text-fg-secondary">
                <th className="pb-1 font-normal">Asset</th>
                <th className="pb-1 text-right font-normal">Pay-in, % of gross</th>
                <th className="pb-1 text-right font-normal">Payout, per payment</th>
              </tr>
            </thead>
            <tbody>
              {Object.keys(mg).map((asset) => (
                <tr key={asset}>
                  <td className="py-1 pr-2">{asset}</td>
                  <td className="py-1 pr-2">{num(mg[asset].payinPct, (v) => setMg(asset, "payinPct", v))}</td>
                  <td className="py-1">{num(mg[asset].payoutFee, (v) => setMg(asset, "payoutFee", v))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          <p className="mt-2 text-caption text-fg-secondary">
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
        <ChangeLog keys={[...KEYS, "multigate"]} reloadKey={c} className="md:col-span-2" />
      </div>
      <SaveBar note={note} setNote={setNote} saving={saving} onSave={save} label="Save Pro and cNGN charges" />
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
      <p className="mb-2 text-caption text-fg-secondary">
        Bridge order form (A4–A5, W2, R1–R2, D2 virtual account, D6)
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-caption">
          <thead>
            <tr className="text-left text-caption text-fg-secondary">
              <th className="pb-1 pr-2 font-normal">From</th>
              {BRIDGE_COLS.map(([k, label, unit]) => (
                <th key={k} className="pb-1 pr-2 text-right font-normal">
                  {label} <span className="text-caption">({unit})</span>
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
                      className="field w-[88px] text-right"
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
                  <button type="button" disabled={rows.length === 1} onClick={() => onChange(rows.filter((_, j) => j !== i))} className="btn btn-tertiary !py-1 !text-caption">
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button type="button" onClick={() => onChange([...rows, { from: "", note: "" }])} className="btn btn-tertiary mt-2 !py-1 !text-caption">
        Add an amendment
      </button>
      <p className="mt-2 text-caption text-fg-secondary">
        Each journal uses the terms in force on its value date; a blank cell keeps the earlier row's value. Volume
        paid from or into OUSD earns the full orchestration credit, so a Route A payout costs only its rail fee.
        Fees accrue to 50130 / 20120 as they happen; Bridge's monthly invoice (BI) trues them up, and the monthly
        minimum's shortfall is accrued at month end (BM). Statements → Bridge invoices checks each invoice against
        these terms.
      </p>
    </div>
  );
}

// Augustus National Bank's Schedule A by amendment date, as Bridge's order form: a row sets only
// the terms its amendment changed and a blank cell carries the earlier row's value forward (the
// first row needs every fee). Rail fees are flat per payment, incoming and outgoing, and a row can
// waive either side while it's in force.
const AUGUSTUS_RAIL_LABELS = { ACH: "ACH", ACH_SAMEDAY: "Same-day ACH", FEDWIRE: "Fedwire", RTP: "RTP", FEDNOW: "FedNow", SWIFT: "SWIFT", ONCHAIN_USDC: "On-chain USDC", BOOK: "Book transfer" };
const AUGUSTUS_RAIL_KEYS = Object.keys(AUGUSTUS_RAIL_LABELS);
// A flag's value in force on row i: its own, else the latest earlier row's, else false
const carried = (rows, i, k) => rows.slice(0, i + 1).reduce((x, r) => r[k] ?? x, false);

function AugustusSchedule({ rows, onChange }) {
  const set = (i, next) => onChange(rows.map((r, j) => (j === i ? next : r)));
  const setRail = (i, side, rail, v) => {
    const r = rows[i];
    const t = { ...(r[side] || {}) };
    if (v === "") delete t[rail];
    else t[rail] = v;
    set(i, { ...r, [side]: t });
  };
  const setVal = (i, k, v) => {
    const next = { ...rows[i], [k]: v };
    if (v === "") delete next[k];
    set(i, next);
  };
  const cell = (v, i, onValue) => (
    <input type="number" min="0" step="any" value={v ?? ""} placeholder={i ? "—" : "0"} onChange={(e) => onValue(e.target.value)} className="field w-[88px] text-right" />
  );
  return (
    <div className="mt-4">
      <p className="mb-2 text-caption text-fg-secondary">Schedule A: payment rail fees (A3d, A4b, R1–R2, D2 and D6 at Augustus)</p>
      <div className="grid gap-4">
        {rows.map((r, i) => (
          <div key={i} className="rounded-lg border border-stroke-mild p-3">
            <div className="mb-3 flex flex-wrap items-end gap-3">
              <label className="block">
                <span className="mb-1 block text-caption text-fg-secondary">From</span>
                <input type="date" value={r.from || ""} onChange={(e) => set(i, { ...r, from: e.target.value })} className="field w-[150px]" />
              </label>
              <label className="block min-w-[220px] flex-1">
                <span className="mb-1 block text-caption text-fg-secondary">Amendment</span>
                <input value={r.note || ""} onChange={(e) => set(i, { ...r, note: e.target.value })} className="field w-full" />
              </label>
              <button type="button" disabled={rows.length === 1} onClick={() => onChange(rows.filter((_, j) => j !== i))} className="btn btn-tertiary !py-1 !text-caption">
                Remove
              </button>
            </div>
            <div className="grid gap-4 md:grid-cols-[auto_1fr]">
              <div className="overflow-x-auto">
                <table className="text-caption">
                  <thead>
                    <tr className="text-left text-fg-secondary">
                      <th className="pb-1 pr-3 font-normal">Rail</th>
                      <th className="pb-1 pr-2 text-right font-normal">Incoming (USD)</th>
                      <th className="pb-1 text-right font-normal">Outgoing (USD)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {AUGUSTUS_RAIL_KEYS.map((rail) => (
                      <tr key={rail}>
                        <td className="py-1 pr-3">{AUGUSTUS_RAIL_LABELS[rail]}</td>
                        <td className="py-1 pr-2">{cell(r.railInUsd?.[rail], i, (v) => setRail(i, "railInUsd", rail, v))}</td>
                        <td className="py-1">{cell(r.railOutUsd?.[rail], i, (v) => setRail(i, "railOutUsd", rail, v))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="grid content-start gap-3">
                <label className="block">
                  <span className="mb-1 block text-caption text-fg-secondary">ACH return (R1), per return</span>
                  <div className="flex items-center gap-2">
                    {cell(r.achReturnUsd, i, (v) => setVal(i, "achReturnUsd", v))}
                    <span className="text-caption text-fg-secondary">USD</span>
                  </div>
                </label>
                {[
                  ["railInWaived", "Waive incoming rail fees", "Payments received (D2, D6) cost nothing while this row is in force."],
                  ["railOutWaived", "Waive outgoing rail fees", "Payouts (A4b, R2) cost nothing while this row is in force."],
                  ["onchainFeeOnOfframp", "Charge the on-chain fee on off-ramped USDC", "Off: A3d charges the off-ramp fee alone. On: the on-chain USDC incoming fee as well."],
                ].map(([k, label, hint]) => (
                  <label key={k} className="flex items-start gap-2">
                    <input type="checkbox" className="mt-1" checked={!!carried(rows, i, k)} onChange={(e) => set(i, { ...r, [k]: e.target.checked })} />
                    <span>
                      <span className="block text-body">{label}</span>
                      <span className="block text-caption text-fg-secondary">{hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          </div>
        ))}
      </div>
      <button type="button" onClick={() => onChange([...rows, { from: "", note: "" }])} className="btn btn-tertiary mt-2 !py-1 !text-caption">
        Add an amendment
      </button>
      <p className="mt-2 text-caption text-fg-secondary">
        Each journal uses the terms in force on its value date; a blank cell keeps the earlier row's value, and a waiver lasts until a later row turns it off.
        Augustus debits its fees from Stabyl Payments' own deposit account (10450), so they post as paid: rail fees to 50110, on- and off-ramp fees to 50130.
        fee_usd in an event's payload overrides Schedule A.
      </p>
    </div>
  );
}

// Augustus National Bank: the day banking starts (its final approval), the month its platform fee
// falls due, and Schedule A's rail fees (AugustusSchedule). The conversion tiers, platform fee and
// deposit tiers are shown for reference.
function AugustusSettings({ c, setC, className }) {
  const live = c.augustusLiveFrom || "";
  const rows = c.augustusFeeSchedule || [];
  const t = rows[0] || {};
  const usd = (v) => "$" + Number(v || 0).toLocaleString("en-US");
  const tiers = (t.conversionTiers || []).map((x) => x.bps + " bps" + (x.upToUsd ? " to " + usd(x.upToUsd) : " above")).join(", ");
  return (
    <div className={className}>
      <p className="mb-2 text-caption text-fg-secondary">Augustus National Bank: route A, variant BANK (A3d off-ramp into the DDA, 10450; A4b payout; R1–R2), D2 into the FBO programme (10451) and D6 on-ramps</p>
      <div className="grid gap-4 md:grid-cols-2">
        <label className="block">
          <span className="mb-1 block text-caption text-fg-secondary">Live from</span>
          <div className="flex items-center gap-2">
            <input type="date" value={live} onChange={(e) => setC({ ...c, augustusLiveFrom: e.target.value || null })} className="field w-full" />
            {live && (
              <button type="button" onClick={() => setC({ ...c, augustusLiveFrom: null })} className="btn btn-tertiary !py-1 !text-caption">
                Clear
              </button>
            )}
          </div>
          <span className="mt-1 block text-caption text-fg-secondary">
            The day Augustus's final approval lets banking start. Before it (or while blank), A3d, A4b, D2 and D6 at Augustus warn, and the Augustus control only informs. From it, the control checks 10450 and 10451 against Augustus's statements and the $2M minimum balance.
          </span>
        </label>
        <label className="block">
          <span className="mb-1 block text-caption text-fg-secondary">Platform fee due from</span>
          <input type="month" value={c.augustusFeesDueFrom || ""} onChange={(e) => setC({ ...c, augustusFeesDueFrom: e.target.value || null })} className="field w-full" />
          <span className="mt-1 block text-caption text-fg-secondary">
            The month after production approval (GBTC 5.4). AU1 posts nothing before it and waives its first three months. Blank: no platform fee is due.
          </span>
        </label>
      </div>
      {rows.length > 0 && <AugustusSchedule rows={rows} onChange={(next) => setC({ ...c, augustusFeeSchedule: next })} />}
      {tiers && (
        <p className="mt-2 text-caption text-fg-secondary">
          Also in Schedule A{t.from ? " (from " + t.from + ")" : ""}: on- and off-ramp {tiers} of the month's volume, at least {usd(t.conversionMinUsd)}; platform fee {usd(t.platformFeeUsd)} a month; minimum balance {usd(t.minimumDepositUsd)}.
        </p>
      )}
    </div>
  );
}

// OTC charges the posting rules use unless an event's payload sends its own value: KongaPay's
// payout fee (by start date), Settyl's recharge markups and its monthly settlement service fee.
const OTC_FIELDS = ["kongapayFeeMarkupPct", "serviceFeeMonthlyNgn", "cancellationFeeNgn", "facilityRatePct", "incRechargeMarkupPct", "mercuryPayoutFeeUsd", "bridgeFloatMinUsd", "agentWhtPct"];

function OtcCharges({ initial, className }) {
  const { c, setC, note, setNote, saving, save } = useChargesSave(initial);
  if (!c) return null;
  const schedule = c.kongapayFeeSchedule || [];
  const setRow = (i, k, v) =>
    setC({ ...c, kongapayFeeSchedule: schedule.map((r, j) => (j === i ? { ...r, [k]: v } : r)) });
  const onSave = () =>
    save(
      {
        ...Object.fromEntries(OTC_FIELDS.map((k) => [k, c[k]])),
        kongapayFeeSchedule: schedule.map((r) => ({ from: r.from, amount_ngn: Number(r.amount_ngn) })),
      },
      "OTC charges saved. New journals use them.",
    );

  const field = ({ k, label, suffix, hint }) => (
    <label key={k} className="block">
      <span className="mb-1 block text-caption text-fg-secondary">
        {label}
      </span>
      <div className="flex items-center gap-2">
        {/Ngn$/.test(k) ? (
          <AmountInput value={c[k]} onChange={(v) => setC({ ...c, [k]: v })} className="field w-full" />
        ) : (
          <input type="number" min="0" step="any" value={c[k]} onChange={(e) => setC({ ...c, [k]: e.target.value })} className="field w-full text-right" />
        )}
        <span className="text-caption text-fg-secondary">{suffix}</span>
      </div>
      {hint && <span className="mt-1 block text-caption text-fg-secondary">{hint}</span>}
    </label>
  );

  return (
    <Panel eyebrow="Fees and transfer pricing (D10)" title="OTC charges" className={className}>
      <div className="grid gap-6 p-5 md:grid-cols-2">
        <div>
          <p className="mb-2 text-caption text-fg-secondary">
            KongaPay NGN payout fee
          </p>
          <div className="overflow-x-auto">
          <table className="w-full text-body">
            <thead>
              <tr className="text-left text-caption text-fg-secondary">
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
                      className="btn btn-tertiary !py-1 !text-caption"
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
            className="btn btn-tertiary mt-2 !py-1 !text-caption"
          >
            Add a fee change
          </button>
          <p className="mt-2 text-caption text-fg-secondary">
            Each journal uses the fee in force on its value date. Settyl pays it on
            A1, B1, P2 and C2R and recharges it to Stabyl Payments; Pro withdrawals
            and cNGN minting use it too.
          </p>
        </div>
        <div className="grid content-start gap-4">
          {field({ k: "kongapayFeeMarkupPct", label: "Markup on the KongaPay fee recharge", suffix: "%", hint: "Settyl's markup when it recharges the fee (to 40510). 0 recharges at cost." })}
          {field({ k: "facilityRatePct", label: "KongaPay facility interest rate (P6, P6I)", suffix: "% p.a.", hint: "Accrued daily, actual/365: on the facility applied to each pre-funded trade (P6), and on the rest of the loan as idle interest (P6I), 70110 / 25020. Each accrual keeps the rate it was posted at." })}
          {field({ k: "cancellationFeeNgn", label: "Cancellation fee (C2R, client cancels)", suffix: "NGN", hint: "Kept (40120) when a client cancels before execution and the C2R leaves cancellation_fee_ngn out; capped at the naira open. The tracker's Cancel button fills it in. Send 0 to waive it on one trade." })}
          {field({ k: "serviceFeeMonthlyNgn", label: "Monthly settlement service fee (C5)", suffix: "NGN", hint: "Used when a C5 is sent without amount_ngn, until the settlement fee at C4 starts (the Transfer pricing tab): a month the fee schedule covers has no C5." })}
          {field({ k: "bridgeFloatMinUsd", label: "Bridge float minimum", suffix: "USD", hint: "A payout or invoice paid from Bridge warns when it leaves Stabyl's own USD there (10330, HOLDER = OWN) below this. Conversion spreads and Bridge fees use it up; top it up from 10220. 0 warns only below zero, when client money would pay." })}
          {field({ k: "agentWhtPct", label: "WHT on agent commission (AC)", suffix: "%", hint: "Settyl pays the agents: withheld from each agent commission payment (AC) and booked to Settyl's 20170 WHT Payable (tax code NG-WHT5 or NG-WHT10) for remittance to FIRS; the agent is paid the rest from 10131, and Stabyl Payments owes Settyl the gross. wht_pct overrides it on one payment." })}
          {field({ k: "incRechargeMarkupPct", label: "Stabyl, Inc. shared-cost markup (ICR)", suffix: "%", hint: "Stabyl, Inc. books its shared costs (61020) and recharges each company its share (the pool's key, on the Transfer pricing tab) at cost plus this markup, unless the pool has its own (40530 in Stabyl, Inc., 61010 in the recipient; eliminated in the group). markup_pct overrides it on one recharge." })}
          {field({ k: "mercuryPayoutFeeUsd", label: "Mercury payout fee (B2-Inc, R2)", suffix: "USD", hint: "Paid by Stabyl, Inc. from Mercury on each payout it makes for Stabyl Payments, and recharged at cost in the same journal (Stabyl Payments 50110, RAIL = MERCURY / 13016). mercury_fee_usd overrides it." })}
        </div>
        <ChangeLog keys={[...OTC_FIELDS, "kongapayFeeSchedule"]} reloadKey={c} className="md:col-span-2" />
      </div>
      <SaveBar note={note} setNote={setNote} saving={saving} onSave={onSave} label="Save OTC charges" />
    </Panel>
  );
}

// The Bridge order form, by amendment date (BridgeSchedule), saved on its own
function BridgeCard({ initial }) {
  const { c, setC, note, setNote, saving, save } = useChargesSave(initial);
  if (!c) return null;
  return (
    <Panel eyebrow="Payment provider · Bridge" title="Bridge order form">
      <div className="grid gap-6 p-5">
        <BridgeSchedule rows={c.bridgeFeeSchedule || []} onChange={(rows) => setC({ ...c, bridgeFeeSchedule: rows })} />
        <ChangeLog keys={["bridgeFeeSchedule"]} reloadKey={c} />
      </div>
      <SaveBar note={note} setNote={setNote} saving={saving} onSave={() => save({ bridgeFeeSchedule: c.bridgeFeeSchedule || [] }, "Bridge order form saved. New journals use it.")} label="Save Bridge order form" />
    </Panel>
  );
}

// Augustus National Bank: go-live, the platform fee's first month and Schedule A, saved on its own
const AUGUSTUS_KEYS = ["augustusLiveFrom", "augustusFeesDueFrom", "augustusFeeSchedule"];
function AugustusCard({ initial }) {
  const { c, setC, note, setNote, saving, save } = useChargesSave(initial);
  if (!c) return null;
  const onSave = () =>
    save(
      { augustusLiveFrom: c.augustusLiveFrom || null, augustusFeesDueFrom: c.augustusFeesDueFrom || null, augustusFeeSchedule: c.augustusFeeSchedule || [] },
      "Augustus Schedule A saved. New journals use it.",
    );
  return (
    <Panel eyebrow="Payment provider · Augustus National Bank" title="Augustus Schedule A">
      <div className="grid gap-6 p-5">
        <AugustusSettings c={c} setC={setC} />
        <ChangeLog keys={AUGUSTUS_KEYS} reloadKey={c} />
      </div>
      <SaveBar note={note} setNote={setNote} saving={saving} onSave={onSave} label="Save Augustus Schedule A" />
    </Panel>
  );
}

// One card's save: only the fields it sends, with the reason kept beside each change in the log
function useChargesSave(initial) {
  const [c, setC] = useState(initial);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  async function save(body, message) {
    setSaving(true);
    try {
      const next = await api("/settings/otc-charges", { method: "PUT", body: { ...body, note: note.trim() || undefined } });
      setC(next);
      setNote("");
      invalidateMeta();
      notify(message);
    } catch (e) {
      notify(e.message, "error");
    } finally {
      setSaving(false);
    }
  }
  return { c, setC, note, setNote, saving, save };
}

function SaveBar({ note, setNote, saving, onSave, label }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-stroke-mild px-5 py-3 text-caption text-fg-secondary">
      <input type="text" placeholder="Why (kept with the change, e.g. the amendment or email)" value={note} onChange={(e) => setNote(e.target.value)} className="field w-full max-w-md" />
      <div className="flex items-center gap-3">
        <span className="hidden lg:inline">A value in an event's payload overrides these for that event.</span>
        <button type="button" onClick={onSave} disabled={saving} className="btn btn-primary">
          {saving ? "Saving…" : label}
        </button>
      </div>
    </div>
  );
}

// What changed in a dated schedule: the rows added, removed and edited, by their start date
function scheduleDiff(before, after) {
  const key = (r) => r?.from || "(no date)";
  const b = new Map((Array.isArray(before) ? before : []).map((r) => [key(r), r]));
  const a = new Map((Array.isArray(after) ? after : []).map((r) => [key(r), r]));
  const out = [];
  for (const [k, r] of a) {
    if (!b.has(k)) out.push(`added ${k}`);
    else if (JSON.stringify(b.get(k)) !== JSON.stringify(r)) {
      const fields = [...new Set([...Object.keys(b.get(k)), ...Object.keys(r)])].filter((f) => JSON.stringify(b.get(k)[f]) !== JSON.stringify(r[f]));
      out.push(`edited ${k} (${fields.join(", ")})`);
    }
  }
  for (const k of b.keys()) if (!a.has(k)) out.push(`removed ${k}`);
  return out.join("; ") || "reordered";
}
const describeChange = (h) => {
  if (Array.isArray(h.to) || Array.isArray(h.from)) return scheduleDiff(h.from, h.to);
  if (h.to && typeof h.to === "object") {
    const ks = [...new Set([...Object.keys(h.from || {}), ...Object.keys(h.to)])].filter((k) => JSON.stringify(h.from?.[k]) !== JSON.stringify(h.to[k]));
    return `changed ${ks.join(", ")}`;
  }
  return `${h.from ?? "—"} → ${h.to ?? "—"}`;
};

// The settings change log (GET /settings/otc-charges/history) for these keys: when, who, what, why
function ChangeLog({ keys, reloadKey, className, limit = 12 }) {
  const [rows, setRows] = useState(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    api("/settings/otc-charges/history")
      .then((r) => setRows(r.data.filter((h) => keys.includes(h.key))))
      .catch(() => setRows([]));
  }, [reloadKey]);
  return (
    <div className={className}>
      <p className="mb-2 text-caption text-fg-secondary">Changes</p>
      {!rows ? (
        <Loading />
      ) : !rows.length ? (
        <p className="text-caption text-fg-secondary">No changes saved yet.</p>
      ) : (
        <>
          <ul className="space-y-1 text-caption">
            {(all ? rows : rows.slice(0, limit)).map((h, i) => (
              <li key={i} className="text-fg-secondary">
                <span className="tabular">{h.at.slice(0, 16).replace("T", " ")}</span> · {h.by || "—"} · <span className="text-fg-primary">{h.key}</span> {describeChange(h)}
                {h.note ? <span className="text-fg-primary"> · {h.note}</span> : ""}
              </li>
            ))}
          </ul>
          {rows.length > limit && (
            <button type="button" onClick={() => setAll(!all)} className="btn btn-tertiary mt-2 !py-1 !text-caption">
              {all ? "Show fewer" : `Show all ${rows.length}`}
            </button>
          )}
        </>
      )}
    </div>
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
      <p className="mb-2 text-caption text-fg-secondary">{title}</p>
      <div className="overflow-x-auto">
        <table className="w-full text-body">
          <thead>
            <tr className="text-left text-caption text-fg-secondary">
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
                      <input type="number" min="0" step="any" value={r.shares?.[c.company] ?? ""} onChange={(e) => set(i, "shares", { ...(r.shares || {}), [c.company]: e.target.value })} className="field w-20 text-right" />
                    ) : (
                      <input type={c.type === "date" ? "date" : c.type === "month" ? "month" : c.type === "number" ? "number" : "text"} min="0" step="any" value={r[c.k] ?? ""} onChange={(e) => set(i, c.k, e.target.value)} className={`field w-full ${c.type === "number" ? "text-right " : ""}`} />
                    )}
                  </td>
                ))}
                <td className="py-1 text-right">
                  <button type="button" onClick={() => onChange(rows.filter((_, j) => j !== i))} className="btn btn-tertiary !py-1 !text-caption">
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button type="button" onClick={() => onChange([...rows, { ...blank }])} className="btn btn-tertiary mt-2 !py-1 !text-caption">
        Add a row
      </button>
      {hint && <p className="mt-2 text-caption text-fg-secondary">{hint}</p>}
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
      <span className="mb-1 block text-caption text-fg-secondary">{label}</span>
      <div className="flex items-center gap-2">
        {/Ngn$/.test(k) ? <AmountInput value={c[k]} onChange={(v) => setC({ ...c, [k]: v })} className="field w-full" /> : <input type="number" min="0" step="any" value={c[k] ?? ""} onChange={(e) => setC({ ...c, [k]: e.target.value })} className="field w-full text-right" />}
        <span className="text-caption text-fg-secondary">{suffix}</span>
      </div>
      {hint && <span className="mt-1 block text-caption text-fg-secondary">{hint}</span>}
    </label>
  );
  return (
    <Panel eyebrow="Shared costs and transfer pricing (report §14, D10, D14, D23)" title="Transfer pricing" className={className}>
      <div className="grid gap-6 p-5 md:grid-cols-2">
        <div className="grid content-start gap-4">
          {num("facilitySizeNgn", "KongaPay facility (P0)", "NGN", "Booked once on 25010 when disbursed (P0: Dr 10131 / Cr 25010). P0's form proposes what 25010 is missing. P1 only earmarks it for a trade; P5 repays 25010 only with repaid_to_kongapay.")}
          <label className="block">
            <span className="mb-1 block text-caption text-fg-secondary">Disbursed on</span>
            <input type="date" value={c.facilityDisbursedOn || ""} onChange={(e) => setC({ ...c, facilityDisbursedOn: e.target.value })} className="field w-full" />
            <span className="mt-1 block text-caption text-fg-secondary">Idle interest (P6I) runs from this day, one a day on the loan outstanding less what trades use, posted by the interest schedule (the first run catches up the days missed).</span>
          </label>
          {num("costOfFundsHandlingMarkupPct", "P7 handling markup", "%", "On Settyl's own cost of arranging and running the funding (handling_cost_ngn). Interest, applied and idle, is recharged at cost.")}
        </div>
        <div className="grid content-start gap-4">
          {num("importWhtPct", "WHT on imported services (ICR to Settyl)", "%", "Settyl deducts it from Stabyl, Inc.'s recharge (20170, NG-WHT10): the parent's final Nigerian tax. Not deducting costs a 40% penalty.")}
          {num("importVatPct", "Self-accounted VAT on imported services", "%", "Settyl accounts for the VAT itself (Dr 11960 / Cr 20165, NG-IMPVAT); without it the cost isn't deductible.")}
          <div>
            <span className="mb-1 block text-caption text-fg-secondary">Agreed markup ranges</span>
            {[["settlement", "Settlement fee"], ["handling", "P7 handling"], ["shared", "Shared services"]].map(([k, label]) => (
              <div key={k} className="mb-1 flex items-center gap-2 text-caption">
                <span className="w-32 text-fg-secondary">{label}</span>
                {[0, 1].map((i) => (
                  <input key={i} type="number" min="0" step="any" value={ranges[k]?.[i] ?? ""} onChange={(e) => setC({ ...c, markupRanges: { ...ranges, [k]: [0, 1].map((x) => (x === i ? e.target.value : ranges[k]?.[x] ?? 0)) } })} className="field w-20 text-right" />
                ))}
                <span className="text-fg-secondary">%</span>
              </div>
            ))}
            <span className="mt-1 block text-caption text-fg-secondary">The fixed-cost control fails a month whose markups fall outside them.</span>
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
        <div className="md:col-span-2 -mt-3 flex flex-wrap items-center gap-2 text-caption">
          <span className="text-fg-secondary">Year</span>
          <input type="number" value={year} onChange={(e) => setYear(e.target.value)} className="field w-24 text-right" />
          <button type="button" onClick={propose} className="btn btn-tertiary !py-1 !text-caption">
            Propose next year's fee from this year
          </button>
          <button type="button" onClick={exportCsv} className="btn btn-tertiary !py-1 !text-caption">
            Export this year's intercompany charges (CSV)
          </button>
          {proposal && (
            <span className="text-fg-secondary">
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
          <p className="mb-2 text-caption text-fg-secondary">Changes</p>
          {!history ? (
            <Loading />
          ) : !history.length ? (
            <p className="text-caption text-fg-secondary">No changes yet.</p>
          ) : (
            <ul className="space-y-1 text-caption">
              {history.map((h, i) => (
                <li key={i} className="text-fg-secondary">
                  <span className="tabular">{h.at.slice(0, 16).replace("T", " ")}</span> · {h.by || "—"} · <span className="text-fg-primary">{h.key}</span>
                  {typeof h.to !== "object" ? ` ${h.from ?? "—"} → ${h.to}` : " changed"}
                  {h.note ? ` · ${h.note}` : ""}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-stroke-mild px-5 py-3 text-caption text-fg-secondary">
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
      {bcError && <p className="border-b border-stroke-mild px-5 py-2 text-caption text-negative-text">Last load into Business Central failed: {bcError}</p>}
      {error ? (
        <p className="p-5 text-caption text-negative-text">{error}</p>
      ) : !rows ? (
        <Loading />
      ) : !rows.length ? (
        <p className="p-5 text-caption text-fg-secondary">
          No rate history yet. Set OXR_APP_ID in .env and restart the API, or use Fetch today's rates.
        </p>
      ) : (
        <div className="max-h-[480px] overflow-auto">
          <table className="w-full min-w-[860px] border-collapse text-body">
            <thead className="sticky top-0 bg-elevated">
              <tr className="border-b border-stroke-mild bg-screen text-left">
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
                  <tr key={r.date} className="border-b border-stroke-soft last:border-0">
                    <td className="px-4 py-2 text-caption">{r.date}</td>
                    <td className="px-4 py-2">
                      <span title={hint} className={`tag ${tone}`}>
                        {label}
                      </span>
                    </td>
                    {HISTORY_CCYS.map((c) => (
                      <td key={c} className="px-4 py-2 text-right text-caption tabular">
                        {fmt(r.rates[c])}
                      </td>
                    ))}
                    <td className="px-4 py-2 text-caption text-fg-secondary">
                      {r.ngn?.source === "cbn"
                        ? `CBN${r.ngn.rate_date && r.ngn.rate_date !== r.date ? ` · ${r.ngn.rate_date.slice(5)}` : ""}`
                        : r.source === "manual"
                          ? "manual"
                          : "OXR"}
                    </td>
                    <td
                      className={`px-4 py-2 text-right  text-caption tabular ${
                        delta == null || Math.abs(delta) < 0.005 ? "text-fg-secondary" : delta > 0 ? "text-negative-text" : "text-positive-text"
                      }`}
                      title="NGN per USD versus the previous day; up means naira weaker"
                    >
                      {delta == null ? "—" : `${delta > 0 ? "+" : ""}${delta.toFixed(2)}%`}
                    </td>
                    <td className="px-4 py-2 text-caption text-fg-secondary">
                      {r.as_of ? new Date(r.as_of).toLocaleString() : r.edited_at ? `edited ${new Date(r.edited_at).toLocaleString()}` : ""}
                    </td>
                    <td className="px-4 py-2 text-caption text-fg-secondary" title={r.bc_loaded_at ? `Loaded ${new Date(r.bc_loaded_at).toLocaleString()}` : "Loaded automatically once the day has closed"}>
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
