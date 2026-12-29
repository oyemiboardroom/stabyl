// Group statements for one month from the BC consolidation company's posted G/L entries (Stabyl
// Group), as CSV files: trial balance, income statement, balance sheet, cash flow (indirect) and
// retained earnings, with a column per business unit and a group total (server/groupStatements.js,
// which the console's Consolidation page uses too).
//
//   npm run bc:group-statements -- 2026-11                 # writes exports/stabyl-group-2026-11/
//   npm run bc:group-statements -- 2026-12 --out <folder>
//   npm run bc:group-statements -- --from 2026-12-01 --to 2026-12-24
//
// The run fails if the trial balance, the balance sheet or the cash flow does not tie.
import fs from "node:fs";
import path from "node:path";
import { groupStatements, statementCsv } from "./groupStatements.js";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const month = args.find((a) => /^\d{4}-\d{2}$/.test(a));
let result;
try {
  result = await groupStatements({ month: opt("--from") || opt("--to") ? undefined : month, from: opt("--from"), to: opt("--to"), anyMode: true });
} catch (e) {
  console.error(e.status === 400 ? `${e.message}\nUsage: npm run bc:group-statements -- <YYYY-MM> [--out <folder>]\n       npm run bc:group-statements -- --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--out <folder>]` : e.message);
  process.exit(e.status === 400 ? 2 : 1);
}
if (result.skipped) {
  console.error(result.message);
  process.exit(1);
}
const { from, to, summary: s } = result;
if (!result.entries) {
  console.error(`${result.company} has no G/L entries up to ${to}: run consolidation first.`);
  process.exit(1);
}
const outDir = path.resolve(opt("--out") || path.join("exports", `stabyl-group-${month && !opt("--from") ? month : `${from}_${to}`}`));
fs.mkdirSync(outDir, { recursive: true });
result.statements.forEach((st, i) => fs.writeFileSync(path.join(outDir, `${i + 1}-${st.key}.csv`), statementCsv(result, st)));

console.log(`Trial balance at ${to}: debit ${s.trial_balance.debit}, credit ${s.trial_balance.credit}`);
console.log(`Income statement ${from}..${to}: income ${s.income}, cost of sales ${s.cost_of_sales}, expenses ${s.expenses}, net income ${s.net_income}`);
console.log(`Balance sheet at ${to}: assets ${s.total_assets}, liabilities ${s.total_liabilities}, equity ${s.total_equity}`);
console.log(`Cash ${s.cash_start} → ${s.cash_end}`);
console.log(`${result.entries} entries up to ${to}; documents in the period: ${result.documents.join(", ") || "none"}; business units: ${result.business_units.join(", ")}`);
console.log(`Written to ${outDir}`);
if (!result.documents.length) console.warn(`No entries are dated ${from}..${to}: has consolidation been run for the period?`);
if (result.problems.length) {
  console.error(`Does not tie: ${result.problems.join("; ")}.`);
  process.exit(1);
}
