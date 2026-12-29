// Group statements for one month from the BC consolidation company's posted G/L entries (Stabyl
// Group, BC_GROUP_COMPANY), as CSV files: trial balance, income statement, balance sheet, cash flow
// (indirect) and retained earnings, with a column per business unit and a group total.
//
//   npm run bc:group-statements -- 2026-11                 # writes exports/stabyl-group-2026-11/
//   npm run bc:group-statements -- 2026-12 --out <folder>
//   npm run bc:group-statements -- --from 2026-12-01 --to 2026-12-24
//
// It reads BC's entries through the Stabyl extension's API, so it shows what the consolidation run
// posted (CONS-YYMM, or a trial CONS-YYMMT still in the ledger), whatever MEM's pages display.
// Retained earnings are the income statement accounts' cumulative balance: the chart holds no
// retained-earnings account, and Stabyl Group's year is not closed in BC. The run fails if the
// trial balance, the balance sheet or the cash flow does not tie.
import fs from "node:fs";
import path from "node:path";
import { bcCall, resolveGroupCompany } from "./bcClient.js";
import { consolidationOn, customApiPath } from "./bcConfig.js";
import { GROUP_STATEMENT_LINES, CTA_ACCOUNT, CONSOLIDATION_RESIDUAL } from "./domain.js";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const month = args.find((a) => /^\d{4}-\d{2}$/.test(a));
const lastDay = (ym) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const from = opt("--from") || (month && `${month}-01`);
const to = opt("--to") || (month && lastDay(month));
if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
  console.error("Usage: npm run bc:group-statements -- <YYYY-MM> [--out <folder>]\n       npm run bc:group-statements -- --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--out <folder>]");
  process.exit(2);
}
if (!consolidationOn()) { console.error("Consolidation is off: set BC_GROUP_COMPANY in .env."); process.exit(1); }
const group = await resolveGroupCompany();
if (!group) { console.error("The consolidation company named in BC_GROUP_COMPANY is not in BC."); process.exit(1); }
const outDir = path.resolve(opt("--out") || path.join("exports", `stabyl-group-${month || `${from}_${to}`}`));

const base = `${customApiPath()}/companies(${group.id})`;
const all = async (p) => { const out = []; for (let n = p; n; ) { const d = await bcCall(n); out.push(...d.value); n = d["@odata.nextLink"]; } return out; };
const entries = (await all(`${base}/generalLedgerEntries`)).filter((e) => e.postingDate <= to);
const accounts = new Map((await all(`${base}/glAccounts`)).map((a) => [a.number, a]));
const units = (await all(`${base}/businessUnits`)).map((u) => u.code).sort();
if (!entries.length) { console.error(`${group.name} has no G/L entries up to ${to}: run consolidation first.`); process.exit(1); }

const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
const PNL = ["Income", "Cost of Goods Sold", "Expense"];
const category = (no) => String(accounts.get(no)?.accountCategory || "").replace(/_x0020_/g, " ");
const lineOf = new Map(GROUP_STATEMENT_LINES.flatMap((l) => l.accounts.map((a) => [a, l])));
const subOf = (no) => accounts.get(no)?.accountSubcategory || lineOf.get(no)?.name || "(no subcategory)";
const nameOf = (no) => accounts.get(no)?.name || "";

// Net debit per account per business unit: before `from` (opening), from..to (change), up to `to` (closing).
const open = {}, chg = {}, bal = {};
const add = (m, no, bu, v) => { const a = (m[no] ||= {}); a[bu] = (a[bu] || 0) + v; };
for (const e of entries) {
  const v = (Number(e.debitAmount) || 0) - (Number(e.creditAmount) || 0);
  const bu = e.businessUnitCode || "(group)";
  add(bal, e.accountNumber, bu, v);
  add(e.postingDate < from ? open : chg, e.accountNumber, bu, v);
}
const cols = [...units, ...(entries.some((e) => !e.businessUnitCode) ? ["(group)"] : [])];
const sum = (m) => Object.values(m || {}).reduce((s, v) => s + v, 0);
const cells = (m, sign = 1) => cols.map((c) => r2(sign * ((m || {})[c] || 0)));
const nonZero = (m) => Object.values(m || {}).some((v) => r2(v));
const posted = Object.keys(bal).sort();
const sumOver = (map, nos) => Object.fromEntries(cols.map((c) => [c, nos.reduce((s, no) => s + ((map[no] || {})[c] || 0), 0)]));

const csv = (rows) => rows.map((r) => r.map((v) => (typeof v === "number" ? v.toFixed(2) : /[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v ?? "")).join(",")).join("\r\n") + "\r\n";
const header = (title, period) => [[`${group.name} – ${title}`], [period], [`Source: ${group.name} G/L entries in Business Central (consolidation), USD`], []];
fs.mkdirSync(outDir, { recursive: true });
const write = (file, rows) => fs.writeFileSync(path.join(outDir, file), csv(rows));
const problems = [];

// Accounts of the given categories, grouped by subcategory, with a subtotal row then one row per account.
const blocks = (map, cats, sign) => {
  const subs = new Map();
  for (const no of Object.keys(map).sort()) if (cats.includes(category(no)) && nonZero(map[no])) {
    if (!subs.has(subOf(no))) subs.set(subOf(no), []);
    subs.get(subOf(no)).push(no);
  }
  const out = [];
  for (const [sub, nos] of subs) {
    const t = sumOver(map, nos);
    out.push([sub, "", ...cells(t, sign), r2(sign * sum(t))]);
    for (const no of nos) out.push(["", `${no} ${nameOf(no)}`, ...cells(map[no], sign), r2(sign * sum(map[no]))]);
  }
  return { out, total: sumOver(map, [...subs.values()].flat()) };
};

// ── 1. Trial balance at `to` ──
{
  const rows = [...header("Trial balance", `As at ${to}`), ["No.", "Name", "Category", "Subcategory", ...cols.map((c) => `${c} (Dr+ / Cr-)`), "Debit", "Credit"]];
  let dr = 0, cr = 0;
  for (const no of posted) {
    if (!nonZero(bal[no])) continue;
    const t = r2(sum(bal[no]));
    if (t > 0) dr += t; else cr -= t;
    rows.push([no, nameOf(no), category(no), subOf(no), ...cells(bal[no]), t > 0 ? t : 0, t < 0 ? -t : 0]);
  }
  rows.push([], ["", "Total", "", "", ...cols.map(() => ""), r2(dr), r2(cr)]);
  write("1-trial-balance.csv", rows);
  console.log(`Trial balance at ${to}: debit ${r2(dr)}, credit ${r2(cr)}`);
  if (r2(dr - cr)) problems.push(`the trial balance is out by ${r2(dr - cr)}`);
}

// ── 2. Income statement from..to ──
let netIncome;
{
  const rows = [...header("Income statement", `${from} to ${to}`), ["Line", "Account", ...cols, "Group"]];
  const inc = blocks(chg, ["Income"], -1), cogs = blocks(chg, ["Cost of Goods Sold"], 1), exp = blocks(chg, ["Expense"], 1);
  const gp = Object.fromEntries(cols.map((c) => [c, -inc.total[c] - cogs.total[c]]));
  const ni = Object.fromEntries(cols.map((c) => [c, gp[c] - exp.total[c]]));
  netIncome = r2(sum(ni));
  rows.push(["INCOME"], ...inc.out, ["Total income", "", ...cells(inc.total, -1), r2(-sum(inc.total))], []);
  rows.push(["COST OF SALES"], ...cogs.out, ["Total cost of sales", "", ...cells(cogs.total), r2(sum(cogs.total))], []);
  rows.push(["Gross profit", "", ...cells(gp), r2(sum(gp))], []);
  rows.push(["EXPENSES (negative = gain)"], ...exp.out, ["Total expenses", "", ...cells(exp.total), r2(sum(exp.total))], []);
  rows.push(["NET INCOME", "", ...cells(ni), netIncome]);
  write("2-income-statement.csv", rows);
  console.log(`Income statement ${from}..${to}: income ${r2(-sum(inc.total))}, cost of sales ${r2(sum(cogs.total))}, expenses ${r2(sum(exp.total))}, net income ${netIncome}`);
}

// ── 3. Balance sheet at `to` ──
const pnlNos = posted.filter((no) => PNL.includes(category(no)));
const retained = (map) => Object.fromEntries(cols.map((c) => [c, -pnlNos.reduce((s, no) => s + ((map[no] || {})[c] || 0), 0)]));
{
  const rows = [...header("Balance sheet", `As at ${to}`), ["Line", "Account", ...cols, "Group"]];
  const a = blocks(bal, ["Assets"], 1), l = blocks(bal, ["Liabilities"], -1), e = blocks(bal, ["Equity"], -1);
  const re = retained(bal);
  const ta = r2(sum(a.total)), tl = r2(-sum(l.total)), te = r2(-sum(e.total) + sum(re));
  rows.push(["ASSETS"], ...a.out, ["Total assets", "", ...cells(a.total), ta], []);
  rows.push(["LIABILITIES"], ...l.out, ["Total liabilities", "", ...cells(l.total, -1), tl], []);
  rows.push(["EQUITY"], ...e.out, ["Retained earnings (cumulative income statement)", "", ...cells(re), r2(sum(re))], ["Total equity", "", ...cols.map((c) => r2(-(e.total[c] || 0) + re[c])), te], []);
  rows.push(["Total liabilities and equity", "", ...cols.map(() => ""), r2(tl + te)], ["Difference (assets − liabilities − equity)", "", ...cols.map(() => ""), r2(ta - tl - te)]);
  write("3-balance-sheet.csv", rows);
  console.log(`Balance sheet at ${to}: assets ${ta}, liabilities ${tl}, equity ${te}, difference ${r2(ta - tl - te)}`);
  if (r2(ta - tl - te)) problems.push(`the balance sheet is out by ${r2(ta - tl - te)}`);
}

// ── 4. Cash flow (indirect) from..to: cash is the statement lines tagged cashFlow "cash" ──
{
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
    detail[k].push([`  ${no} ${nameOf(no)}`, r2(v)]);
  }
  const change = r2(netIncome + by.operating + by.investing + by.financing + by.translation);
  const rows = [...header("Cash flow statement (indirect)", `${from} to ${to}`), ["Line", "Group"], ["Net income", netIncome]];
  rows.push(["Changes in operating assets and liabilities"], ...detail.operating, ["Net cash from operating activities", r2(netIncome + by.operating)], []);
  rows.push(["Investing activities"], ...detail.investing, ["Net cash from investing activities", r2(by.investing)], []);
  rows.push(["Financing activities"], ...detail.financing, ["Net cash from financing activities", r2(by.financing)], []);
  rows.push(["Effect of exchange rates (translation adjustment)"], ...detail.translation, ["Total effect of exchange rates", r2(by.translation)], []);
  rows.push(["Net change in cash", change], ["Cash at the start (Cash and Exchange and Partner Balances)", cashOpen], ["Cash at the end", cashClose], ["Difference", r2(cashClose - cashOpen - change)]);
  write("4-cash-flow.csv", rows);
  console.log(`Cash flow: change ${change}, cash ${cashOpen} → ${cashClose}, difference ${r2(cashClose - cashOpen - change)}`);
  if (r2(cashClose - cashOpen - change)) problems.push(`the cash flow is out by ${r2(cashClose - cashOpen - change)}`);
}

// ── 5. Retained earnings from..to ──
{
  const opening = r2(sum(retained(open)));
  write("5-retained-earnings.csv", [...header("Retained earnings", `${from} to ${to}`), ["Line", "Group"],
    ["Retained earnings at the start", opening], ["Net income for the period", netIncome], ["Dividends", 0], ["Retained earnings at the end", r2(opening + netIncome)]]);
}

const docs = [...new Set(entries.filter((e) => e.postingDate >= from).map((e) => e.documentNumber).filter(Boolean))].sort();
console.log(`${entries.length} entries up to ${to}; documents in the period: ${docs.join(", ") || "none"}; business units: ${cols.join(", ")}`);
console.log(`Written to ${outDir}`);
if (!docs.length) console.warn(`No entries are dated ${from}..${to}: has consolidation been run for the period?`);
if (problems.length) { console.error(`Does not tie: ${problems.join("; ")}.`); process.exit(1); }
