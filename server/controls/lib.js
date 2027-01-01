// Shared helpers for the daily and monthly controls (OTC guide §13).
// Every control reads a context built from the store: posted journals in this ledger up to as_of,
// the keyed-in statements, rates on as_of and the control settings. Controls never write.
import { accountByNo, companyById } from "../domain.js";
import { ratesOn } from "../rateHistory.js";
import { BRIDGE_FEE_SCHEDULE } from "../bridgeFees.js";

export const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100 + 0; // + 0: no -0
export const num = (v, d = 0) => (v === undefined || v === null || v === "" ? d : Number(v));
export const today = () => new Date().toISOString().slice(0, 10);
// A real calendar date as YYYY-MM-DD (2026-13-12 or 2026-02-30 are refused)
export const isDate = (d) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d || "")) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
};
export const signed = (l) => (l.debit > 0 ? 1 : -1) * l.amount_fcy;
export const near = (a, b, tol = 0.01) => Math.abs(r2(a) - r2(b)) < tol;

// Thresholds the guide leaves to be agreed. Stored in settings.controls, so they can be changed
// without a release (PUT /api/v1/controls/settings).
export const DEFAULT_CONTROL_SETTINGS = {
  ngn_tolerance: 1, // NGN: client funds, own money, intercompany, facility, desk
  usd_tolerance: 0.01, // USD: payouts, LPs, Bridge
  asset_tolerance: 0.01, // stablecoin units: wallets
  execution_variance_alert_bps: 25, // 40190 ÷ USD volume, by route, rail and day
  route_margin_target_bps: { A: 60, "B-DIRECT": 45 }, // the pricing model, per route (B-VIA, B-INC: none yet); null drops a route's target
  fx_sanity_tolerance_usd: 100, // |79010| with PRODUCT = OTC, per company in USD
  payout_coverage_alert_bps: 25, // a trade's backing short of its open payout by more than this, even when own money covers it
  payout_ageing_business_days: 2, // 21020 items older than T+2
  recon_item_alert_days: 5, // an unmatched line, or an item under investigation, older than this alerts
  match_date_window_days: 2, // auto-match by amount: statement and ledger dates this close
};

export function controlSettings(state) {
  const { bridge_fee, ...s } = state.settings?.controls || {}; // bridge_fee: the flat schedule before the dated order form
  // The Bridge order form is set with the OTC charges (Accounts → Rates & BC), which the postings use too
  const sched = state.settings?.otcCharges?.bridgeFeeSchedule;
  // Route targets merge by route over the defaults, so a saved {} doesn't hide them
  const targets = Object.fromEntries(Object.entries({ ...DEFAULT_CONTROL_SETTINGS.route_margin_target_bps, ...(s.route_margin_target_bps || {}) }).filter(([, v]) => v !== null && v !== ""));
  return { ...DEFAULT_CONTROL_SETTINGS, ...s, route_margin_target_bps: targets, bridge_fee_schedule: Array.isArray(sched) && sched.length ? sched : BRIDGE_FEE_SCHEDULE };
}

/**
 * @param state the store
 * @param opts.asOf YYYY-MM-DD: journals with a later value date are left out
 * @param opts.inLedger (journal) => boolean: simulated and live postings of one event must not add up
 */
export function context(state, { asOf = today(), inLedger = () => true } = {}) {
  const posted = state.journals.filter((j) => j.status === "posted" && inLedger(j) && (!j.value_date || j.value_date <= asOf));
  // Oldest first, so open items clear first-in, first-out
  posted.sort((a, b) => String(a.value_date).localeCompare(String(b.value_date)) || String(a.id).localeCompare(String(b.id)));
  return { state, asOf, posted, settings: controlSettings(state), statements: state.statements || [], rates: ratesOn(state, asOf).rates };
}

// Posted lines of one company, each with its journal's date, id, event type and payload
export function linesOf(cx, company, pred = () => true) {
  const out = [];
  for (const j of cx.posted)
    for (const d of j.documents)
      if (!company || d.company === company)
        for (const l of d.lines) {
          const x = { ...l, company: d.company, value_date: j.value_date, journal_id: j.id, event_type: j.event_type, payload: j.payload || {} };
          if (pred(x)) out.push(x);
        }
  return out;
}

// An account's balance in its own currency (debit positive). With opening, the opening balance
// (kept in the company's LCY) is translated at as_of rates and added.
export function balance(cx, company, account, pred = () => true, { opening = false } = {}) {
  let s = linesOf(cx, company, (l) => l.account_no === account && pred(l)).reduce((t, l) => t + signed(l), 0);
  if (opening) {
    const o = cx.state.openings?.[company]?.[account] || 0;
    const ccy = accountByNo(account)?.currency;
    const lcy = companyById(company)?.lcy;
    s += !ccy || ccy === lcy ? o : (o / (cx.rates[lcy] || 1)) * (cx.rates[ccy] || 1);
  }
  return r2(s);
}

/**
 * First-in, first-out open items. Lines on the `opens` side add an item under keyOf(line);
 * lines on the other side clear the oldest items with the same key.
 * @returns [{ key, value_date, journal_id, open, ...extra(line) }]
 */
export function openItems(lines, { opens = "credit", keyOf = (l) => l.payload?.trade_id || l.journal_id, extra = () => ({}) } = {}) {
  const queues = new Map();
  const sorted = [...lines].sort((a, b) => String(a.value_date).localeCompare(String(b.value_date)));
  for (const l of sorted) {
    const key = keyOf(l) || "—";
    if (!queues.has(key)) queues.set(key, []);
    const q = queues.get(key);
    // + opens an item, − clears one. Each line first clears items of the other sign, oldest
    // first; what is left becomes an item of its own. A negative item is a clearing with nothing
    // open (a payout posted before its C3, or above it), and a later opening line nets against it.
    let left = (opens === "credit" ? -1 : 1) * Math.sign(signed(l)) * r2(l.amount_fcy);
    while (Math.abs(left) > 0.005 && q.length && Math.sign(q[0].open) !== Math.sign(left)) {
      const take = Math.min(Math.abs(left), Math.abs(q[0].open)) * Math.sign(left);
      q[0].open = r2(q[0].open + take);
      left = r2(left - take);
      if (Math.abs(q[0].open) < 0.005) q.shift();
    }
    if (Math.abs(left) > 0.005) q.push({ key, value_date: l.value_date, journal_id: l.journal_id, open: left, ...extra(l) });
  }
  return [...queues.values()].flat().filter((i) => Math.abs(i.open) >= 0.005);
}

/** Match ledger items to statement items by reference. */
export function matchItems(ledgerItems, statementItems, tol = 0.01) {
  const byRef = (items, ref, amt) => {
    const m = new Map();
    for (const i of items) m.set(String(i[ref]), r2((m.get(String(i[ref])) || 0) + num(i[amt])));
    return m;
  };
  const ledger = byRef(ledgerItems, "ref", "amount");
  const stmt = byRef(statementItems, "ref", "amount");
  const matched = [], different = [], ledgerOnly = [], statementOnly = [];
  for (const [ref, amount] of ledger) {
    if (!stmt.has(ref)) ledgerOnly.push({ ref, amount });
    else if (near(amount, stmt.get(ref), tol)) matched.push({ ref, amount });
    else different.push({ ref, ledger: amount, statement: stmt.get(ref), difference: r2(amount - stmt.get(ref)) });
  }
  for (const [ref, amount] of stmt) if (!ledger.has(ref)) statementOnly.push({ ref, amount });
  return { matched, different, ledger_only: ledgerOnly, statement_only: statementOnly, clean: !different.length && !ledgerOnly.length && !statementOnly.length };
}

export const addBusinessDays = (d, n) => {
  let t = Date.parse(`${d}T00:00:00Z`);
  for (let left = n; left > 0; ) {
    t += 86400000;
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return new Date(t).toISOString().slice(0, 10);
};
export const monthOf = (d) => String(d).slice(0, 7);
export const monthEnd = (period) => {
  const [y, m] = String(period).split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
export const previousMonth = (period) => {
  const [y, m] = String(period).split("-").map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
};

// ── Statements: the outside side, keyed in by ops ────────────────────────────────────────────
// A reconciliation passes only against a statement dated as_of: an older one is reported, not used.
export function statementFor(cx, type, source, account) {
  const all = cx.statements.filter((s) => s.type === type && (source === undefined || s.source === source) && (account === undefined || s.account === account) && s.as_of <= cx.asOf);
  all.sort((a, b) => b.as_of.localeCompare(a.as_of) || String(b.entered_at).localeCompare(String(a.entered_at)));
  const exact = all.find((s) => s.as_of === cx.asOf) || null;
  return { statement: exact, latest: all[0] || null };
}
export const missing = (label, found) => `No ${label} statement keyed for this date${found.latest ? ` (latest is ${found.latest.as_of})` : ""}: key it on the Statements page`;

/**
 * One reconciliation row: ledger vs external, or a check with no external side.
 * pass: true / false; status "info" for rows that inform without passing or failing.
 */
export const row = (r) => ({ difference: r.external != null && r.ledger != null ? r2(r.ledger - r.external) : null, ...r });

export function result(def, cx, rows, extra = {}) {
  const failing = rows.filter((r) => r.pass === false);
  const alerting = rows.filter((r) => r.status === "alert");
  const status = failing.length ? "fail" : alerting.length ? "alert" : "pass";
  return {
    id: def.id,
    name: def.name,
    frequency: def.frequency,
    test: def.test,
    pass_condition: def.pass_condition,
    as_of: cx.asOf,
    status,
    pass: status === "pass",
    exceptions: failing.length + alerting.length,
    rows,
    ...extra,
  };
}
