// Group statements from the BC consolidation company's posted G/L entries (Stabyl Group): trial
// balance, income statement, balance sheet, cash flow (indirect) and retained earnings, with a
// column per business unit and a group total. The Consolidation page (GET /api/v1/consolidation/
// statements) and npm run bc:group-statements both use it.
//
// It reads BC's entries through the Stabyl extension's API, so it shows what the consolidation run
// posted (CONS-YYMM, or a trial CONS-YYMMT still in the ledger), whatever MEM's pages display.
// Retained earnings are the income statement accounts' cumulative balance: the chart holds no
// retained-earnings account, and Stabyl Group's year is not closed in BC. `problems` lists a trial
// balance, balance sheet or cash flow that doesn't tie.
import { bcCall, resolveGroupCompany } from "./bcClient.js";
import { consolidationOn, customApiPath, isLive } from "./bcConfig.js";
import { CONSOLIDATION_RESIDUAL, CTA_ACCOUNT, GROUP_COMPANY, GROUP_STATEMENT_LINES } from "./domain.js";

const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
const PNL = ["Income", "Cost of Goods Sold", "Expense"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const lineOf = new Map(GROUP_STATEMENT_LINES.flatMap((l) => l.accounts.map((a) => [a, l])));

export class GroupStatementsError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The period of a month (YYYY-MM), or the from / to given. */
export function periodOf({ month, from, to } = {}) {
  if (month) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new GroupStatementsError(400, "month is YYYY-MM");
    const [y, m] = month.split("-").map(Number);
    return { from: `${month}-01`, to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) };
  }
  if (!DATE.test(from || "") || !DATE.test(to || "")) throw new GroupStatementsError(400, "month (YYYY-MM), or from and to (YYYY-MM-DD), is required");
  if (from > to) throw new GroupStatementsError(400, "from is after to");
  return { from, to };
}

/**
 * The statements from Stabyl Group's entries (pure; selftest covers it). Each statement is
 * { key, title, period, columns, rows: [{ kind, cells }] }: kind is heading, line (a statement
 * line's subtotal), account, total or blank; cells line up with columns, amounts as numbers.
 */
export function buildGroupStatements({ entries, accounts, units, from, to, groupName = GROUP_COMPANY.name }) {
  const acc = new Map(accounts.map((a) => [a.number, a]));
  const category = (no) => String(acc.get(no)?.accountCategory || "").replace(/_x0020_/g, " ");
  const subOf = (no) => acc.get(no)?.accountSubcategory || lineOf.get(no)?.name || "(no subcategory)";
  const nameOf = (no) => acc.get(no)?.name || "";
  const upTo = entries.filter((e) => e.postingDate <= to);

  // Net debit per account per business unit: before `from` (opening), from..to (change), up to `to` (closing)
  const open = {}, chg = {}, bal = {};
  const add = (m, no, bu, v) => {
    const a = (m[no] ||= {});
    a[bu] = (a[bu] || 0) + v;
  };
  for (const e of upTo) {
    const v = (Number(e.debitAmount) || 0) - (Number(e.creditAmount) || 0);
    const bu = e.businessUnitCode || "(group)";
    add(bal, e.accountNumber, bu, v);
    add(e.postingDate < from ? open : chg, e.accountNumber, bu, v);
  }
  const cols = [...[...units].sort(), ...(upTo.some((e) => !e.businessUnitCode) ? ["(group)"] : [])];
  const sum = (m) => Object.values(m || {}).reduce((s, v) => s + v, 0);
  const cells = (m, sign = 1) => cols.map((c) => r2(sign * ((m || {})[c] || 0)));
  const nonZero = (m) => Object.values(m || {}).some((v) => r2(v));
  const posted = Object.keys(bal).sort();
  const sumOver = (map, nos) => Object.fromEntries(cols.map((c) => [c, nos.reduce((s, no) => s + ((map[no] || {})[c] || 0), 0)]));
  const row = (kind, ...c) => ({ kind, cells: c.flat() });
  const blank = { kind: "blank", cells: [] };
  const problems = [];

  // Accounts of the given categories by subcategory: a line row with its subtotal, then its accounts
  const blocks = (map, cats, sign) => {
    const subs = new Map();
    for (const no of Object.keys(map).sort())
      if (cats.includes(category(no)) && nonZero(map[no])) {
        if (!subs.has(subOf(no))) subs.set(subOf(no), []);
        subs.get(subOf(no)).push(no);
      }
    const out = [];
    for (const [sub, nos] of subs) {
      const t = sumOver(map, nos);
      out.push(row("line", sub, "", cells(t, sign), r2(sign * sum(t))));
      for (const no of nos) out.push(row("account", "", `${no} ${nameOf(no)}`, cells(map[no], sign), r2(sign * sum(map[no]))));
    }
    return { out, total: sumOver(map, [...subs.values()].flat()) };
  };
  const statementCols = ["Line", "Account", ...cols, "Group"];

  // ── Trial balance at `to` ──
  let dr = 0, cr = 0;
  const tbRows = [];
  for (const no of posted) {
    if (!nonZero(bal[no])) continue;
    const t = r2(sum(bal[no]));
    if (t > 0) dr += t;
    else cr -= t;
    tbRows.push(row("account", no, nameOf(no), category(no), subOf(no), cells(bal[no]), t > 0 ? t : 0, t < 0 ? -t : 0));
  }
  tbRows.push(blank, row("total", "", "Total", "", "", cols.map(() => ""), r2(dr), r2(cr)));
  if (r2(dr - cr)) problems.push(`the trial balance is out by ${r2(dr - cr)}`);
  const trial = { key: "trial-balance", title: "Trial balance", period: `As at ${to}`, columns: ["No.", "Name", "Category", "Subcategory", ...cols.map((c) => `${c} (Dr+ / Cr-)`), "Debit", "Credit"], rows: tbRows };

  // ── Income statement from..to ──
  const inc = blocks(chg, ["Income"], -1), cogs = blocks(chg, ["Cost of Goods Sold"], 1), exp = blocks(chg, ["Expense"], 1);
  const gp = Object.fromEntries(cols.map((c) => [c, -inc.total[c] - cogs.total[c]]));
  const ni = Object.fromEntries(cols.map((c) => [c, gp[c] - exp.total[c]]));
  const netIncome = r2(sum(ni));
  const income = r2(-sum(inc.total)), costOfSales = r2(sum(cogs.total)), expenses = r2(sum(exp.total));
  const isRows = [
    row("heading", "INCOME"), ...inc.out, row("total", "Total income", "", cells(inc.total, -1), income), blank,
    row("heading", "COST OF SALES"), ...cogs.out, row("total", "Total cost of sales", "", cells(cogs.total), costOfSales), blank,
    row("total", "Gross profit", "", cells(gp), r2(sum(gp))), blank,
    row("heading", "EXPENSES (negative = gain)"), ...exp.out, row("total", "Total expenses", "", cells(exp.total), expenses), blank,
    row("total", "NET INCOME", "", cells(ni), netIncome),
  ];
  const incomeStatement = { key: "income-statement", title: "Income statement", period: `${from} to ${to}`, columns: statementCols, rows: isRows };

  // ── Balance sheet at `to` ──
  const pnlNos = posted.filter((no) => PNL.includes(category(no)));
  const retained = (map) => Object.fromEntries(cols.map((c) => [c, -pnlNos.reduce((s, no) => s + ((map[no] || {})[c] || 0), 0)]));
  const a = blocks(bal, ["Assets"], 1), l = blocks(bal, ["Liabilities"], -1), eq = blocks(bal, ["Equity"], -1);
  const re = retained(bal);
  const ta = r2(sum(a.total)), tl = r2(-sum(l.total)), te = r2(-sum(eq.total) + sum(re));
  const bsDiff = r2(ta - tl - te);
  if (bsDiff) problems.push(`the balance sheet is out by ${bsDiff}`);
  const balanceSheet = {
    key: "balance-sheet",
    title: "Balance sheet",
    period: `As at ${to}`,
    columns: statementCols,
    rows: [
      row("heading", "ASSETS"), ...a.out, row("total", "Total assets", "", cells(a.total), ta), blank,
      row("heading", "LIABILITIES"), ...l.out, row("total", "Total liabilities", "", cells(l.total, -1), tl), blank,
      row("heading", "EQUITY"), ...eq.out, row("line", "Retained earnings (cumulative income statement)", "", cells(re), r2(sum(re))),
      row("total", "Total equity", "", cols.map((c) => r2(-(eq.total[c] || 0) + re[c])), te), blank,
      row("total", "Total liabilities and equity", "", cols.map(() => ""), r2(tl + te)),
      row("total", "Difference (assets − liabilities − equity)", "", cols.map(() => ""), bsDiff),
    ],
  };

  // ── Cash flow (indirect) from..to: cash is the statement lines tagged cashFlow "cash" ──
  const isCash = (no) => lineOf.get(no)?.cashFlow === "cash";
  const cashAt = (map) => r2(posted.filter(isCash).reduce((s, no) => s + sum(map[no]), 0));
  const cashOpen = cashAt(open), cashClose = cashAt(bal);
  const by = { operating: 0, investing: 0, financing: 0, translation: 0 };
  const detail = { operating: [], investing: [], financing: [], translation: [] };
  for (const no of posted) {
    if (PNL.includes(category(no)) || isCash(no)) continue;
    const v = -sum(chg[no]); // a rise in an asset uses cash, a rise in a liability or equity provides it
    if (!r2(v)) continue;
    const k = no === CTA_ACCOUNT || no === CONSOLIDATION_RESIDUAL ? "translation" : category(no) === "Equity" ? "financing" : lineOf.get(no)?.cashFlow || "operating";
    by[k] += v;
    detail[k].push(row("account", `  ${no} ${nameOf(no)}`, r2(v)));
  }
  const change = r2(netIncome + by.operating + by.investing + by.financing + by.translation);
  const cfDiff = r2(cashClose - cashOpen - change);
  if (cfDiff) problems.push(`the cash flow is out by ${cfDiff}`);
  const cashFlow = {
    key: "cash-flow",
    title: "Cash flow statement (indirect)",
    period: `${from} to ${to}`,
    columns: ["Line", "Group"],
    rows: [
      row("line", "Net income", netIncome),
      row("heading", "Changes in operating assets and liabilities"), ...detail.operating, row("total", "Net cash from operating activities", r2(netIncome + by.operating)), blank,
      row("heading", "Investing activities"), ...detail.investing, row("total", "Net cash from investing activities", r2(by.investing)), blank,
      row("heading", "Financing activities"), ...detail.financing, row("total", "Net cash from financing activities", r2(by.financing)), blank,
      row("heading", "Effect of exchange rates (translation adjustment)"), ...detail.translation, row("total", "Total effect of exchange rates", r2(by.translation)), blank,
      row("total", "Net change in cash", change),
      row("line", "Cash at the start (Cash and Exchange and Partner Balances)", cashOpen),
      row("line", "Cash at the end", cashClose),
      row("total", "Difference", cfDiff),
    ],
  };

  // ── Retained earnings from..to ──
  const opening = r2(sum(retained(open)));
  const retainedEarnings = {
    key: "retained-earnings",
    title: "Retained earnings",
    period: `${from} to ${to}`,
    columns: ["Line", "Group"],
    rows: [row("line", "Retained earnings at the start", opening), row("line", "Net income for the period", netIncome), row("line", "Dividends", 0), row("total", "Retained earnings at the end", r2(opening + netIncome))],
  };

  return {
    company: groupName,
    currency: GROUP_COMPANY.lcy,
    from,
    to,
    business_units: cols,
    entries: upTo.length,
    documents: [...new Set(upTo.filter((e) => e.postingDate >= from).map((e) => e.documentNumber).filter(Boolean))].sort(),
    summary: {
      income,
      cost_of_sales: costOfSales,
      expenses,
      net_income: netIncome,
      total_assets: ta,
      total_liabilities: tl,
      total_equity: te,
      cash_start: cashOpen,
      cash_end: cashClose,
      trial_balance: { debit: r2(dr), credit: r2(cr) },
    },
    problems,
    ties: !problems.length,
    statements: [trial, incomeStatement, balanceSheet, cashFlow, retainedEarnings],
  };
}

/** One statement as CSV, with a title block (the export files and the page's downloads). */
export function statementCsv(result, statement) {
  const fmt = (v) => (typeof v === "number" ? v.toFixed(2) : /[",\r\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : v ?? "");
  const lines = [[`${result.company} – ${statement.title}`], [statement.period], [`Source: ${result.company} G/L entries in Business Central (consolidation), ${result.currency}`], [], statement.columns, ...statement.rows.map((r) => r.cells)];
  return lines.map((r) => r.map(fmt).join(",")).join("\r\n") + "\r\n";
}

const all = async (path) => {
  const out = [];
  for (let n = path; n; ) {
    const d = await bcCall(n);
    out.push(...(d.value || []));
    n = d["@odata.nextLink"];
  }
  return out;
};

/**
 * Read Stabyl Group's entries, accounts and business units from BC and build the statements. The
 * API server reads BC only in live mode; the CLI reads it whatever BC_MODE is (anyMode).
 */
export async function groupStatements({ month, from, to, anyMode = false } = {}) {
  const period = periodOf({ month, from, to });
  if (!consolidationOn()) throw new GroupStatementsError(409, "Consolidation is off: set BC_COMPANY_STABYL_GROUP");
  if (!isLive() && !anyMode) return { ...period, skipped: "simulated", message: "Set BC_MODE=live to read the group statements from Business Central", statements: [], problems: [], ties: true };
  const group = await resolveGroupCompany();
  if (!group) throw new GroupStatementsError(409, `The consolidation company ${GROUP_COMPANY.name} isn't in this BC environment: create it, then run npm run bc:setup`);
  const base = `${customApiPath()}/companies(${group.id})`;
  try {
    const sel = "$select=postingDate,documentNumber,accountNumber,debitAmount,creditAmount,businessUnitCode";
    const [entries, accounts, units] = await Promise.all([
      all(`${base}/generalLedgerEntries?$filter=postingDate le ${period.to}&${sel}`),
      all(`${base}/glAccounts`),
      all(`${base}/businessUnits`),
    ]);
    return buildGroupStatements({ entries, accounts, units: units.map((u) => u.code), ...period, groupName: group.name });
  } catch (e) {
    if (e instanceof GroupStatementsError) throw e;
    throw new GroupStatementsError(502, `Business Central: ${e.message}`);
  }
}
