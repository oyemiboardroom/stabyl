// Tax controls (month-end, alongside the Bridge invoice, fixed-cost allocation and consolidation
// checks).
//
// tax.lines (registry, no BC call): in the month of as_of, every tax line the engine carved out still
// matches its base at the code's rate, every WHT line matches the gross it names, and nothing posts
// to a tax account (domain.js TAX_ACCOUNTS) without a tax code, since such a line would be missing
// from the tax report and the return.
//
// taxReconciliation (async, GET /api/v1/controls/tax-reconciliation?month=YYYY-MM, live only): the
// engine's tax lines against Business Central for the month, per company and tax code. GST/HST, VAT
// and sales tax against BC's tax entries (VAT Entry: Sale entries against supplies and output tax,
// Purchase entries against purchases and input tax), each mapped to its code by tax area and tax
// group. WHT, which BC has no tax entries for, against BC's net change on the WHT accounts.
import { accountByNo, COMPANIES, TAX_ACCOUNTS, taxCodeOf, taxCodesFor } from "../domain.js";
import { taxDrift } from "../bc.js";
import { bcConfig, customApiPath, isLive } from "../bcConfig.js";
import { bcCall, filter, resolveCompanies } from "../bcClient.js";
import { taxLines } from "../tax.js";
import { linesOf, r2 } from "./lib.js";

const monthOf = (d) => String(d).slice(0, 7);
const monthBounds = (month) => {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, "0")}` };
};
const fail = (status, message) => Object.assign(new Error(message), { status });

/** Registry control tax.lines: the engine's own tax lines for the month of as_of. */
export function taxLinesControl(cx, def) {
  const month = monthOf(cx.asOf);
  const rows = [];
  for (const c of COMPANIES) {
    const lines = linesOf(cx, c.id, (l) => monthOf(l.value_date) === month);
    // Drift: a carved-out tax line that no longer matches its base (taxDrift works per document;
    // a journal has one document per company)
    const docs = new Map();
    for (const l of lines) {
      if (!docs.has(l.journal_id)) docs.set(l.journal_id, { company: c.id, document_no: l.journal_id, lines: [] });
      docs.get(l.journal_id).lines.push(l);
    }
    for (const d of docs.values()) for (const issue of taxDrift(d)) rows.push({ company: c.id, kind: "rate", issue, journal_id: d.lines[0].journal_id });
    for (const l of lines) {
      if (l.tax_kind === "wht" && l.tax_base_amount != null) {
        const tc = taxCodeOf(c.id, l.tax_code);
        const want = tc ? r2(l.tax_base_amount * tc.rate) : null;
        if (want != null && Math.abs(want - l.amount_fcy) > 0.01)
          rows.push({ company: c.id, kind: "wht", issue: `${l.tax_code} on ${l.tax_base_amount} is ${want}, line is ${l.amount_fcy}`, journal_id: l.journal_id, account_no: l.account_no });
      }
      if (TAX_ACCOUNTS.includes(l.account_no) && !l.tax_code)
        rows.push({
          company: c.id,
          kind: "untagged",
          issue: `${l.account_no} ${accountByNo(l.account_no)?.name || ""} line without a tax code (${l.event_type}): it is missing from the tax report`,
          journal_id: l.journal_id,
          account_no: l.account_no,
        });
    }
  }
  return { id: def.id, name: def.name, frequency: def.frequency, as_of: cx.asOf, month, status: rows.length ? "exception" : "ok", pass: !rows.length, exceptions: rows.length, rows };
}

async function all(path) {
  const rows = [];
  let next = path;
  while (next) {
    const data = await bcCall(next);
    rows.push(...(data.value || []));
    next = data["@odata.nextLink"];
  }
  return rows;
}

// The engine's figures for a company and month: per code, base and tax by direction, and WHT per account
function engineSide(state, company, { from, to, inLedger }) {
  const out = {};
  const wht = {};
  for (const l of taxLines(state, { company, from, to, inLedger })) {
    const k = l.tax_code;
    out[k] ||= { supplies: 0, output_tax: 0, purchases: 0, input_tax: 0, documents: {} };
    if (l.role === "wht_deducted" || l.role === "wht_suffered") {
      wht[l.account_no] = r2((wht[l.account_no] || 0) + (l.role === "wht_deducted" ? l.amount : -l.amount));
      continue;
    }
    const f = { supply: "supplies", output_tax: "output_tax", purchase: "purchases", input_tax: "input_tax" }[l.role];
    out[k][f] = r2(out[k][f] + l.amount);
    const dk = `${l.document_no}|${l.role === "supply" || l.role === "output_tax" ? "Sale" : "Purchase"}`;
    out[k].documents[dk] ||= { base: 0, tax: 0 };
    out[k].documents[dk][l.role.endsWith("_tax") ? "tax" : "base"] = r2(out[k].documents[dk][l.role.endsWith("_tax") ? "tax" : "base"] + l.amount);
  }
  return { codes: out, wht };
}

/**
 * The engine's tax lines against BC's tax entries and WHT balances for one month.
 * @param month YYYY-MM
 */
export async function taxReconciliation(state, month, { inLedger = () => true } = {}) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || "")) throw fail(400, "month is required (YYYY-MM)");
  const { from, to } = monthBounds(month);
  if (!isLive()) return { month, skipped: "simulated", message: "Set BC_MODE=live to reconcile tax with Business Central", rows: [], pass: true };
  const guids = await resolveCompanies();
  const rows = [];
  const notes = [];
  if (!bcConfig.sendTax) notes.push("BC_SEND_TAX is off: BC writes no tax entries, so only WHT is reconciled. Turn it on once the tax set-up is in BC (docs/BC-SETUP.md step 2d).");
  for (const c of COMPANIES) {
    const base = `${customApiPath()}/companies(${guids[c.id]})`;
    const eng = engineSide(state, c.id, { from, to, inLedger });
    const codes = taxCodesFor(c.id);

    if (bcConfig.sendTax && codes.some((t) => t.kind !== "wht")) {
      let entries;
      try {
        entries = await all(`${base}/taxEntries?${filter(`postingDate ge ${from} and postingDate le ${to}`)}&$select=documentNumber,postingDate,type,base,amount,taxAreaCode,taxGroupCode,taxJurisdictionCode`);
      } catch (e) {
        if (e.status === 404) throw fail(409, "The tax entries API needs extension 1.0.0.15: npm run bc:publish (docs/BC-SETUP.md step 4)");
        throw fail(502, `Business Central: ${e.message}`);
      }
      const bc = {};
      const unmapped = [];
      for (const e of entries) {
        const tc = codes.find((t) => t.kind !== "wht" && t.taxArea === e.taxAreaCode && t.taxGroup === e.taxGroupCode);
        const type = String(e.type || "").replace(/_x0020_/g, " ");
        if (type !== "Sale" && type !== "Purchase") continue; // settlements
        if (!tc) {
          unmapped.push(`${e.documentNumber} (${e.taxAreaCode || "no area"} / ${e.taxGroupCode || "no group"})`);
          continue;
        }
        // BC: sales entries are credits (negative), purchases debits
        const s = type === "Sale" ? -1 : 1;
        bc[tc.code] ||= { supplies: 0, output_tax: 0, purchases: 0, input_tax: 0, documents: {} };
        const b = bc[tc.code];
        if (type === "Sale") {
          b.supplies = r2(b.supplies + s * Number(e.base || 0));
          b.output_tax = r2(b.output_tax + s * Number(e.amount || 0));
        } else {
          b.purchases = r2(b.purchases + s * Number(e.base || 0));
          b.input_tax = r2(b.input_tax + s * Number(e.amount || 0));
        }
        const dk = `${e.documentNumber}|${type}`;
        b.documents[dk] ||= { base: 0, tax: 0 };
        b.documents[dk].base = r2(b.documents[dk].base + s * Number(e.base || 0));
        b.documents[dk].tax = r2(b.documents[dk].tax + s * Number(e.amount || 0));
      }
      if (unmapped.length) rows.push({ company: c.id, code: null, pass: false, issues: [`${unmapped.length} BC tax entr${unmapped.length === 1 ? "y" : "ies"} with no Stabyl tax code: ${unmapped.slice(0, 5).join(", ")}${unmapped.length > 5 ? "…" : ""}`] });
      for (const code of new Set([...Object.keys(eng.codes), ...Object.keys(bc)])) {
        const tc = taxCodeOf(c.id, code);
        if (tc?.kind === "wht") continue;
        const e = eng.codes[code] || { supplies: 0, output_tax: 0, purchases: 0, input_tax: 0, documents: {} };
        const b = bc[code] || { supplies: 0, output_tax: 0, purchases: 0, input_tax: 0, documents: {} };
        const issues = [];
        for (const f of ["supplies", "output_tax", "purchases", "input_tax"]) if (Math.abs(e[f] - b[f]) >= 0.015) issues.push(`${f.replace("_", " ")}: console ${e[f]}, BC ${b[f]}`);
        const docs = [];
        for (const dk of new Set([...Object.keys(e.documents), ...Object.keys(b.documents)])) {
          const x = e.documents[dk] || { base: 0, tax: 0 };
          const y = b.documents[dk] || { base: 0, tax: 0 };
          if (Math.abs(x.base - y.base) >= 0.015 || Math.abs(x.tax - y.tax) >= 0.015) {
            const [doc, type] = dk.split("|");
            docs.push({ document_no: doc, type, console: x, bc: y, issue: !e.documents[dk] ? "only in BC" : !b.documents[dk] ? "not in BC's tax entries" : "amounts differ" });
          }
        }
        rows.push({ company: c.id, code, lcy: c.lcy, console: { supplies: e.supplies, output_tax: e.output_tax, purchases: e.purchases, input_tax: e.input_tax }, bc: { supplies: b.supplies, output_tax: b.output_tax, purchases: b.purchases, input_tax: b.input_tax }, documents: docs, issues, pass: !issues.length && !docs.length });
      }
    }

    // WHT: BC's net change on each WHT account in the month (credit positive on payable, debit on receivable)
    const whtAccounts = [...new Set(codes.filter((t) => t.kind === "wht").flatMap((t) => [t.payable, t.receivable]))];
    for (const acct of whtAccounts) {
      let entries;
      try {
        entries = await all(`${base}/generalLedgerEntries?${filter(`accountNumber eq '${acct}' and postingDate ge ${from} and postingDate le ${to}`)}&$select=debitAmount,creditAmount`);
      } catch (e) {
        throw fail(502, `Business Central: ${e.message}`);
      }
      const payable = codes.some((t) => t.kind === "wht" && t.payable === acct);
      const bcNet = r2(entries.reduce((s, x) => s + (payable ? 1 : -1) * ((Number(x.creditAmount) || 0) - (Number(x.debitAmount) || 0)), 0));
      const engNet = r2(payable ? eng.wht[acct] || 0 : -(eng.wht[acct] || 0));
      const issues = Math.abs(bcNet - engNet) >= 0.015 ? [`console ${engNet}, BC ${bcNet} (${payable ? "credits" : "debits"} net, ${c.lcy})`] : [];
      if (engNet || bcNet || issues.length) rows.push({ company: c.id, code: "WHT", account_no: acct, lcy: c.lcy, console: { net: engNet }, bc: { net: bcNet }, documents: [], issues, pass: !issues.length });
    }
  }
  const failing = rows.filter((r) => !r.pass).length;
  return { month, from, to, tax_amount_basis: bcConfig.taxAmountBasis, send_tax: bcConfig.sendTax, notes, rows, failing, pass: !failing };
}

