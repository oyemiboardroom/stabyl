// Management accounts: income statement, balance sheet and cash flow statement, per company (in
// its LCY) and for the group (USD), built from the console's posted journals plus opening balances
// and laid out on the same statement lines BC reports on (domain.js STATEMENT_LINES), plus the group's irrecoverable VAT on intercompany recharges
// (MANAGEMENT_STATEMENT_LINES).
//
// The group is a management view, as the group trial balance is: every amount is translated at one
// closing rate, intercompany balances (13011–13016) are eliminated, and so are the intercompany
// recharges (40510 / 40520 income in Settyl against 50150 / 50160 cost in Stabyl Payments, in the
// journals that also move the intercompany accounts). Statutory consolidation is BC's.
//
// The cash flow statement is indirect: profit for the period, then the change in each balance sheet
// line over the period by its cashFlow class (operating, financing); equity other than profit is
// financing. "cash" lines are the cash. A check confirms the movements explain the change in cash.
import { accountByNo, COMPANIES, companyById, IC_RECHARGE_VAT, managementAccountByNo, MANAGEMENT_STATEMENT_LINES as STATEMENT_LINES, IC_RECHARGE_ACCOUNTS } from "./domain.js";

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const IC_BALANCE = (no) => !!accountByNo(no)?.intercompany;
const IC_PNL = IC_RECHARGE_ACCOUNTS; // intercompany recharge income and cost (domain.js)
// Where the group's cost of the VAT on a recharge lands (see collect): its own line, not 50150 / 50160
const RECHARGE_VAT = IC_RECHARGE_VAT.no;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const lineOf = new Map(STATEMENT_LINES.flatMap((l) => l.accounts.map((a) => [a, l])));
const SECTION = (line) => line?.parent?.[0]; // Assets, Liabilities, Equity, Income, Cost of Goods Sold, Expense
const isPnl = (line) => ["Income", "Cost of Goods Sold", "Expense"].includes(SECTION(line));

// Net debit (LCY, or USD for the group) per account: before the period, and in it
function collect(state, { companies, from, to, inLedger, group }) {
  const rate = (lcy) => (group ? state.rates?.[lcy] || 1 : 1);
  const before = {}; // account -> net debit up to the day before `from` (openings included)
  const during = {}; // account -> net debit from `from` to `to`
  const add = (map, no, v) => (map[no] = (map[no] || 0) + v);
  let icDiff = 0;
  let unposted = 0;
  for (const c of companies) {
    for (const [no, amt] of Object.entries(state.openings?.[c.id] || {})) {
      if (!amt) continue;
      const v = amt / rate(c.lcy);
      if (group && IC_BALANCE(no)) icDiff += v;
      else add(before, no, v);
    }
  }
  const ids = new Set(companies.map((c) => c.id));
  for (const j of state.journals || []) {
    if (!inLedger(j)) continue;
    if (j.value_date > to) continue;
    if (j.status !== "posted") {
      if (["draft", "queued"].includes(j.status) && j.value_date >= from) unposted++;
      continue;
    }
    const map = j.value_date < from ? before : during;
    // An intercompany recharge: its IC income and cost cancel in the group
    const icJournal = group && j.documents.some((d) => d.lines.some((l) => IC_BALANCE(l.account_no)));
    for (const d of j.documents) {
      if (!ids.has(d.company)) continue;
      const lcy = companyById(d.company).lcy;
      for (const l of d.lines) {
        const v = (l.debit - l.credit) / rate(lcy);
        // An intercompany line held in another currency than its company's LCY (Stabyl Payments'
        // 13013 / 13014 and its recharge cost 50150 / 50160, in NGN at their booking rates; the
        // month-end revaluations of 13013 / 13014) is translated from its currency amount at the
        // same closing rate as the partner's side, so the pair eliminates. The rest is
        // remeasurement: unrealised FX (79020), where a revaluation of it also goes, since this
        // translation supersedes it.
        const reval = j.event_type === "fx.revaluation";
        const icLine = IC_BALANCE(l.account_no) || (icJournal && IC_PNL.includes(l.account_no));
        if (group && icLine && (reval ? IC_BALANCE(l.account_no) : l.currency && l.currency !== lcy && state.rates?.[l.currency])) {
          const atClosing = reval ? 0 : (Math.sign(l.debit - l.credit) * Math.abs(Number(l.amount_fcy) || 0)) / rate(l.currency);
          icDiff += atClosing;
          add(map, "79020", v - atClosing);
          continue;
        }
        if (group && (IC_BALANCE(l.account_no) || (icJournal && IC_PNL.includes(l.account_no)))) {
          icDiff += v;
          // VAT carved out of a recharge (its tax line stays on 20160 / 11960, a real balance): the
          // provider's income is net of it while the payer's cost and both intercompany balances are
          // gross, so it would be left as an intercompany difference. It is the group's cost
          // (irrecoverable VAT) when the provider charges it, and none when the payer recovers it.
          const tax = icJournal && IC_PNL.includes(l.account_no) && l.tax_base ? Number(l.tax_lcy) || 0 : 0;
          if (tax) {
            const t = ((l.credit > 0 ? 1 : -1) * tax) / rate(lcy);
            add(map, RECHARGE_VAT, t);
            icDiff -= t;
          }
        } else add(map, l.account_no, v);
      }
    }
  }
  return { before, during, icDiff: r2(icDiff), unposted };
}

// Statement lines of one section with their accounts, from a net-debit map. sign turns a debit
// balance into the amount shown (assets and costs +1; liabilities, equity and income −1).
function section(map, sectionName, sign) {
  const lines = [];
  for (const sl of STATEMENT_LINES) {
    if (SECTION(sl) !== sectionName) continue;
    const accounts = sl.accounts
      .map((no) => ({ account_no: no, name: managementAccountByNo(no)?.name || no, amount: r2(sign * (map[no] || 0)) }))
      .filter((a) => a.amount);
    if (accounts.length) lines.push({ name: sl.name, amount: r2(accounts.reduce((s, a) => s + a.amount, 0)), accounts });
  }
  return { lines, total: r2(lines.reduce((s, l) => s + l.amount, 0)) };
}

const sumMaps = (...maps) => {
  const out = {};
  for (const m of maps) for (const [k, v] of Object.entries(m)) out[k] = (out[k] || 0) + v;
  return out;
};
const pnlOf = (map) => {
  let p = 0;
  for (const [no, v] of Object.entries(map)) if (isPnl(lineOf.get(no))) p -= v;
  return r2(p);
};

export function managementAccounts(state, { company = "STABYL-PAY", from, to, inLedger = () => true } = {}) {
  const group = company === "GROUP";
  const c = group ? null : companyById(company);
  if (!group && !c) throw Object.assign(new Error(`Unknown company ${company}`), { status: 404 });
  const today = new Date().toISOString().slice(0, 10);
  to = to || today;
  from = from || `${to.slice(0, 4)}-01-01`;
  if (!DATE.test(from) || !DATE.test(to)) throw Object.assign(new Error("from and to are dates (YYYY-MM-DD)"), { status: 400 });
  if (from > to) throw Object.assign(new Error("from is after to"), { status: 400 });

  const companies = group ? COMPANIES : [c];
  const { before, during, icDiff, unposted } = collect(state, { companies, from, to, inLedger, group });
  const closing = sumMaps(before, during);
  const currency = group ? "USD" : c.lcy;

  // Accounts on no statement line (there should be none: the self-test checks every posting account)
  const unmapped = [...new Set(Object.keys(closing).filter((no) => !lineOf.has(no) && r2(closing[no])))];

  // ── Income statement (the period) ──
  const revenue = section(during, "Income", -1);
  const costOfSales = section(during, "Cost of Goods Sold", 1);
  const expenses = section(during, "Expense", 1);
  const grossProfit = r2(revenue.total - costOfSales.total);
  const netProfit = r2(grossProfit - expenses.total);

  // ── Balance sheet (at `to`) ──
  const assets = section(closing, "Assets", 1);
  const liabilities = section(closing, "Liabilities", -1);
  const equity = section(closing, "Equity", -1);
  const broughtForward = pnlOf(before);
  equity.lines.push({ name: "Retained earnings brought forward", amount: broughtForward, accounts: [] }, { name: "Profit for the period", amount: netProfit, accounts: [] });
  equity.total = r2(equity.lines.reduce((s, l) => s + l.amount, 0));
  const left = r2(assets.total - liabilities.total - equity.total);
  if (group && Math.abs(left) >= 0.005) {
    // Each company balances at one rate, so what's left is intercompany that doesn't eliminate, or
    // cents from translating each account: shown as the group trial balance shows IC-DIFF, not hidden
    const rounding = Math.abs(left) <= 0.05;
    equity.lines.push({ name: rounding ? "Translation rounding" : "Unreconciled intercompany difference (investigate)", amount: left, accounts: [], exception: !rounding });
    equity.total = r2(equity.total + left);
  }
  const liabilitiesAndEquity = r2(liabilities.total + equity.total);
  const bsDifference = r2(assets.total - liabilitiesAndEquity);

  // ── Cash flow (the period, indirect) ──
  // A balance sheet line's change in the period: an asset going up uses cash, a liability going up
  // brings it in (−Δ net debit either way)
  const flow = (cls, label) => {
    const lines = [];
    for (const sl of STATEMENT_LINES) {
      if (isPnl(sl)) continue;
      const k = sl.cashFlow || (SECTION(sl) === "Equity" ? "financing" : "operating");
      if (k !== cls) continue;
      const accounts = sl.accounts.map((no) => ({ account_no: no, name: managementAccountByNo(no)?.name || no, amount: r2(-(during[no] || 0)) })).filter((a) => a.amount);
      if (!accounts.length) continue;
      const asset = SECTION(sl) === "Assets";
      const amount = r2(accounts.reduce((s, a) => s + a.amount, 0));
      lines.push({ name: `${amount < 0 ? (asset ? "Increase" : "Decrease") : asset ? "Decrease" : "Increase"} in ${sl.name.toLowerCase()}`, amount, accounts });
    }
    return { label, lines, total: r2(lines.reduce((s, l) => s + l.amount, 0)) };
  };
  const operating = flow("operating", "Operating activities");
  operating.lines.unshift({ name: "Profit for the period", amount: netProfit, accounts: [] });
  operating.total = r2(operating.total + netProfit);
  const investing = flow("investing", "Investing activities");
  const financing = flow("financing", "Financing activities");
  const cashAccounts = STATEMENT_LINES.filter((l) => l.cashFlow === "cash").flatMap((l) => l.accounts);
  const cashAt = (map) => r2(cashAccounts.reduce((s, no) => s + (map[no] || 0), 0));
  const cashStart = cashAt(before);
  const cashEnd = cashAt(closing);
  let netChange = r2(operating.total + investing.total + financing.total);
  const cashLines = STATEMENT_LINES.filter((l) => l.cashFlow === "cash").map((l) => ({
    name: l.name,
    start: cashAt(Object.fromEntries(l.accounts.map((a) => [a, before[a] || 0]))),
    end: cashAt(Object.fromEntries(l.accounts.map((a) => [a, closing[a] || 0]))),
  }));
  // In the group, intercompany that doesn't eliminate is outside every line: it explains the rest
  let cfDifference = r2(cashEnd - cashStart - netChange - (group ? -(icDiff - collectIcBefore(state, { from, inLedger })) : 0));
  // Cents from translating each account at the closing rate (the balance sheet's "Translation
  // rounding"): shown as an operating line, so the check flags only a real gap
  if (group && Math.abs(cfDifference) >= 0.005 && Math.abs(cfDifference) <= 0.05) {
    operating.lines.push({ name: "Translation rounding", amount: cfDifference, accounts: [] });
    operating.total = r2(operating.total + cfDifference);
    netChange = r2(netChange + cfDifference);
    cfDifference = 0;
  }

  return {
    company: group ? "GROUP" : c.id,
    company_name: group ? "Stabyl group · management view" : c.name,
    currency,
    from,
    to,
    view: group ? "management" : "entity",
    income_statement: {
      revenue,
      cost_of_sales: costOfSales,
      gross_profit: grossProfit,
      expenses,
      net_profit: netProfit,
    },
    balance_sheet: {
      assets,
      liabilities,
      equity,
      total_assets: assets.total,
      total_liabilities_and_equity: liabilitiesAndEquity,
      difference: bsDifference,
      balanced: Math.abs(bsDifference) < 0.01,
    },
    cash_flow: {
      operating,
      investing,
      financing,
      net_change: netChange,
      cash_start: cashStart,
      cash_end: cashEnd,
      cash_lines: cashLines,
      difference: cfDifference,
      reconciles: Math.abs(cfDifference) < 0.01,
    },
    unposted_in_period: unposted,
    unmapped_accounts: unmapped,
    ic_difference: group ? icDiff : undefined,
    note: group
      ? "Management view, not the books: every amount is translated at today's closing rate, and intercompany balances (13011–13016) and recharges (40510 / 40520 against 50150 / 50160, 40530 against 61010) are eliminated. Statutory consolidation is done in the BC consolidation company."
      : `Posted journals and opening balances, in ${currency}. Journals staged or approved but not yet posted are left out.`,
  };
}

// The group's intercompany difference before the period, so the cash flow check uses only the
// period's share of it
function collectIcBefore(state, { from, inLedger }) {
  const day = new Date(Date.parse(`${from}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  return collect(state, { companies: COMPANIES, from: "0000-01-01", to: day, inLedger, group: true }).icDiff;
}

/** The group's balances up to `to` in USD, as the management view translates and eliminates them
 *  (the group trial balance): net debit per account, and the intercompany left after elimination. */
export function groupBalances(state, { to = "9999-12-31", inLedger = () => true } = {}) {
  const { before, during, icDiff } = collect(state, { companies: COMPANIES, from: "0000-01-01", to, inLedger, group: true });
  return { net: sumMaps(before, during), icDiff };
}
