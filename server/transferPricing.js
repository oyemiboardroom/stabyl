// Shared costs and transfer pricing (Stabyl Project Report §14): the figures the facility and
// intercompany charges take from the ledger. Pure: each function reads the journals it is given (the
// live ones: staged, queued and posted) and returns what an event's payload or a control needs.
//   P0  facilityShortfall: what 25010 is missing of the facility
//   P6I idleOn / idleSpan: the facility outstanding less what trades use that day (P6)
//   P7  costOfFundsProposal: the month's P6 by route and corridor, and its P6I
//   C5T trueUpProposal: Settyl's cost base, imported group charges and the fees charged in a year
//   icChargesExport: every intercompany charge, by company pair, type and month

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = (v) => Number(v) || 0;
export const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const ST = "SETTYL";

export const EV = {
  P0: "otc.facility_disbursed",
  P1: "otc.facility_drawdown",
  P2: "otc.prefunded_funding",
  P5: "otc.facility_repaid",
  P6: "otc.facility_interest",
  P6I: "otc.facility_idle_interest",
  P7: "otc.cost_of_funds_recharge",
  C4: "otc.margin_remitted",
  C5: "otc.settlement_service_fee",
  C5T: "otc.settlement_fee_true_up",
  ICR: "ic.shared_cost_recharge",
  ICB: "ic.bridge_cost_recharge",
};

const linesOf = (j, company) => (j.documents || []).filter((d) => d.company === company).flatMap((d) => d.lines || []);
// An NGN account's credit balance in Settyl from the journals dated on or before `date` (a liability, positive)
const creditNgn = (journals, account, date) =>
  r2(
    journals
      .filter((j) => !date || String(j.value_date) <= date)
      .flatMap((j) => linesOf(j, ST))
      .filter((l) => l.account_no === account)
      .reduce((s, l) => s + (l.credit > 0 ? 1 : -1) * num(l.amount_fcy), 0),
  );

/** The facility on 25010 on a date: the journals' credit balance plus the opening balance (debit-positive, so negated). */
export function facilityOutstanding(journals, openings, date) {
  return r2(creditNgn(journals, "25010", date) - num(openings?.[ST]?.["25010"]));
}

/** P0's amount: the facility size less what 25010 already holds (0 when it holds it all). */
export function facilityShortfall(journals, openings, size) {
  return Math.max(0, r2(num(size) - facilityOutstanding(journals, openings, null)));
}

// The days a P6 accrual covers: from its value date, `days` of them
const p6Covers = (j, d) => {
  const n = Math.max(1, num(j.payload?.days) || 1);
  return String(j.value_date) <= d && d <= addDays(j.value_date, n - 1);
};

/** What pre-funded trades are accruing under P6 on a day (the sum of the facility those accruals are on). */
export function appliedOn(journals, date) {
  return r2(journals.filter((j) => j.event_type === EV.P6 && p6Covers(j, date)).reduce((s, j) => s + num(j.payload?.principal_ngn), 0));
}

/** P6I on one day: { outstanding, applied, idle }. */
export function idleOn(journals, openings, date) {
  const outstanding = facilityOutstanding(journals, openings, date);
  const applied = appliedOn(journals, date);
  return { outstanding, applied, idle: r2(Math.max(0, outstanding - applied)) };
}

/** A catch-up P6I over `days` days ending `to`: the idle balance summed day by day (its balance-days). */
export function idleSpan(journals, openings, to, days) {
  let idleDays = 0;
  let outstanding = 0;
  let applied = 0;
  const each = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = addDays(to, -i);
    const x = idleOn(journals, openings, d);
    idleDays += x.idle;
    outstanding = x.outstanding;
    applied = x.applied;
    each.push({ date: d, ...x });
  }
  return { idle_ngn_days: r2(idleDays), outstanding, applied, days: each };
}

/** The P6I days already accrued (one journal may cover several: a catch-up's days end on its value date). */
export function idleDaysAccrued(journals) {
  const done = new Set();
  for (const j of journals.filter((x) => x.event_type === EV.P6I)) {
    const n = Math.max(1, num(j.payload?.days) || 1);
    for (let i = 0; i < n; i++) done.add(addDays(j.value_date, -i));
  }
  return done;
}

// The interest a P6 / P6I posted (Settyl 70110)
const interestOf = (j) => r2(linesOf(j, ST).filter((l) => l.account_no === "70110").reduce((s, l) => s + l.debit - l.credit, 0));

/**
 * P7's figures for a month: the P6 interest by the route and corridor of each trade's payout (P2),
 * and the month's P6I. Handling cost is Settyl's own and comes from the user.
 */
export function costOfFundsProposal(journals, period) {
  const inMonth = (j) => String(j.value_date).slice(0, 7) === period;
  const p2Of = new Map(journals.filter((j) => j.event_type === EV.P2 && j.payload?.trade_id).map((j) => [String(j.payload.trade_id), j.payload]));
  const by = new Map();
  for (const j of journals.filter((x) => x.event_type === EV.P6 && inMonth(x))) {
    const p2 = p2Of.get(String(j.payload?.trade_id || "")) || {};
    const route = j.payload?.route || p2.route || null;
    const corridor = j.payload?.corridor || p2.corridor || "NGN-USD";
    const k = `${route}|${corridor}`;
    by.set(k, r2((by.get(k) || 0) + interestOf(j)));
  }
  const allocations = [...by]
    .filter(([, v]) => v > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, interest_ngn]) => ({ route: k.split("|")[0] === "null" ? null : k.split("|")[0], corridor: k.split("|")[1], interest_ngn }));
  const idle = r2(journals.filter((j) => j.event_type === EV.P6I && inMonth(j)).reduce((s, j) => s + interestOf(j), 0));
  return { period, allocations, interest_ngn: r2(allocations.reduce((s, a) => s + a.interest_ngn, 0)), idle_interest_ngn: idle };
}

// Settyl's expense accounts that aren't its own value-adding costs (report §14, Step 4): pass-throughs
// (KongaPay fees, 50110), facility interest (70110, recovered through P7), group charges at cost
// (61010) and FX
export const COST_BASE_EXCLUDED = ["50110", "61010", "70110"];
const isExpense = (no) => Number(String(no)[0]) >= 5;
const isFx = (no) => String(no).startsWith("79");

/** C5T's figures for a year: Settyl's cost base, the group charges it took at cost, and the settlement fees charged (C4, C5, earlier C5T). */
export function trueUpProposal(journals, year) {
  const inYear = journals.filter((j) => String(j.value_date).slice(0, 4) === String(year));
  let cost = 0;
  let imported = 0;
  let charged = 0;
  const byRoute = new Map();
  for (const j of inYear) {
    for (const l of linesOf(j, ST)) {
      const v = l.debit - l.credit;
      if (l.account_no === "61010") imported += v;
      else if (isExpense(l.account_no) && !isFx(l.account_no) && !COST_BASE_EXCLUDED.includes(l.account_no)) cost += v;
      if (l.account_no === "40510" && [EV.C4, EV.C5, EV.C5T].includes(j.event_type)) charged -= v;
    }
    // The split: Stabyl Payments' 50150 by route and corridor (the fees charged at C4 and C5)
    if ([EV.C4, EV.C5].includes(j.event_type))
      for (const l of linesOf(j, "STABYL-PAY").filter((x) => x.account_no === "50150" && x.dims?.ROUTE)) {
        const k = `${l.dims.ROUTE}|${l.dims.CORRIDOR || "NGN-USD"}`;
        byRoute.set(k, r2((byRoute.get(k) || 0) + num(l.amount_fcy)));
      }
  }
  const allocations = [...byRoute].filter(([, v]) => v > 0).map(([k, w]) => ({ route: k.split("|")[0], corridor: k.split("|")[1], principal_ngn: w }));
  return { year: String(year), cost_base_ngn: r2(cost), imported_ngn: r2(imported), fees_charged_ngn: r2(charged), allocations };
}

/** The Settyl expense accounts in the cost base, as the console's C5T form explains it. */
export const costBaseNote = "Every Settyl expense account except KongaPay fees (50110), facility interest (70110), group charges at cost (61010) and FX (79xxx)";

// What each intercompany event charges, and between whom
const IC_TYPES = {
  [EV.C4]: { type: "Settlement fee (C4)", from: ST, to: "STABYL-PAY", income: ["40510"] },
  [EV.C5]: { type: "Settlement service fee (C5)", from: ST, to: "STABYL-PAY", income: ["40510"] },
  [EV.C5T]: { type: "Settlement fee true-up (C5T)", from: ST, to: "STABYL-PAY", income: ["40510"] },
  [EV.P7]: { type: "Cost of funds (P7)", from: ST, to: "STABYL-PAY", income: ["40520"] },
  [EV.ICR]: { type: "Shared services (ICR)", from: "STABYL-INC", to: null, income: ["40530"] },
  [EV.ICB]: { type: "Bridge cost on GBP payouts (D23)", from: "STABYL-PAY", to: "STABYL-INC", income: ["50130"] },
  "otc.agent_commission_paid": { type: "Agent commission paid for Stabyl Payments (AC)", from: ST, to: "STABYL-PAY", recharge: "13011" },
};
// KongaPay and Mercury fee recharges ride on payout journals: they're found by their recharge lines
const PASS_THROUGH = [
  { company: ST, account: "13011", partner: "STABYL-PAY", type: "KongaPay payout fee (pass-through)", match: (l) => /KongaPay/.test(l.description || "") },
  { company: "STABYL-INC", account: "13011", partner: "STABYL-PAY", type: "Mercury payout fee (pass-through)", match: (l) => /Mercury/.test(l.description || "") },
];

/**
 * Every intercompany charge in a year, one row per journal, company pair and type, with the month,
 * the amount in its currency and the charging company's LCY (the base of the transfer-pricing local
 * file). Only posted journals count.
 */
export function icChargesExport(journals, year) {
  const rows = [];
  const posted = journals.filter((j) => j.status === "posted" && String(j.value_date).slice(0, 4) === String(year));
  for (const j of posted) {
    const t = IC_TYPES[j.event_type];
    if (t?.income) {
      const lines = (j.documents || []).filter((d) => d.company === t.from).flatMap((d) => d.lines.filter((l) => t.income.includes(l.account_no)).map((l) => ({ ...l, company: d.company })));
      // ICR: one row per recipient (Stabyl Payments, Settyl), read from the Due From line beside it
      const by = new Map();
      for (const l of lines) {
        const to = t.to || (/Settyl/.test(l.description || "") ? ST : "STABYL-PAY");
        const k = `${to}|${l.currency}`;
        const sign = j.event_type === EV.ICB ? (l.debit > 0 ? -1 : 1) : l.credit > 0 ? 1 : -1;
        const m = by.get(k) || { to, currency: l.currency, amount: 0, lcy: 0 };
        m.amount = r2(m.amount + sign * num(l.amount_fcy));
        m.lcy = r2(m.lcy + sign * (l.credit || l.debit));
        by.set(k, m);
      }
      for (const m of by.values()) if (Math.abs(m.amount) > 0.005) rows.push(row(j, t.type, t.from, m.to, m.currency, m.amount, m.lcy));
    } else if (t?.recharge) {
      const l = linesOf(j, t.from).find((x) => x.account_no === t.recharge);
      if (l) rows.push(row(j, t.type, t.from, t.to, l.currency, num(l.amount_fcy), l.debit || l.credit));
    }
  }
  for (const j of posted.filter((x) => !IC_TYPES[x.event_type]))
    for (const p of PASS_THROUGH) {
      const l = linesOf(j, p.company).find((x) => x.account_no === p.account && x.debit > 0 && p.match(x));
      if (l) rows.push(row(j, p.type, p.company, p.partner, l.currency, num(l.amount_fcy), l.debit));
    }
  return rows.sort((a, b) => a.month.localeCompare(b.month) || a.pair.localeCompare(b.pair) || a.type.localeCompare(b.type) || a.journal_id.localeCompare(b.journal_id));
}
const row = (j, type, from, to, currency, amount, lcy) => ({
  month: String(j.value_date).slice(0, 7),
  pair: `${from} → ${to}`,
  from,
  to,
  type,
  journal_id: j.id,
  document_no: j.document_no || null,
  value_date: j.value_date,
  currency,
  amount: r2(amount),
  lcy: r2(lcy),
});
/** The export as CSV, one line per row. */
export function icChargesCsv(rows) {
  const cols = ["month", "pair", "type", "journal_id", "document_no", "value_date", "currency", "amount", "lcy"];
  const esc = (v) => (v === null || v === undefined ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
}
