// Tax report: per company and period, from the console's posted journals' tax-tagged lines
// (engine.js adds them, domain.js TAX_CODES). By code: taxable and exempt supplies with their output
// tax, purchases with their input tax, and WHT deducted or suffered, all in the company's LCY. It is
// the source for the returns BC doesn't produce (Nigeria; the UK later; Canada if not from BC's
// GST/HST report). Stabyl Payments' figures also come in CAD, at each line's posting-date rate from
// the rate history, because the GST/HST return is filed in CAD while its LCY is USD.
import { ACCOUNTS, COMPANIES, companyById, TAX_CODES, TAX_DEFAULTS, taxCodeOf, taxCodesFor } from "./domain.js";
import { ratesOn } from "./rateHistory.js";

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });

// ── Default tax codes (Tax page → Default tax codes) ──
// The code a line on an account carries when its rule line doesn't set one. Built in: domain.js
// TAX_DEFAULTS (every revenue account on its company's exempt or non-taxable code). A setting in
// state.settings.taxDefaults[company][account] overrides it: a code, or null for no default. Only
// revenue accounts (output tax) and expense accounts (input tax) take one; WHT codes never, since a
// rule posts WHT itself. A change applies to journals built after it, not to ones already staged.
export const TAX_DEFAULT_CATEGORIES = ["revenue", "expense"];
// WHT and self-accounted VAT are posted by rules themselves, so they can't be an account's default
const defaultCodesFor = (company) => taxCodesFor(company).filter((t) => t.kind !== "wht" && !t.selfAccounted);
const taxCompany = (company) => {
  if (!TAX_CODES[company]) throw fail(400, `company must be one of ${Object.keys(TAX_CODES).join(", ")}`);
  return companyById(company);
};
export function taxDefaultsOf(state) {
  const set = state?.settings?.taxDefaults || {};
  return Object.fromEntries(
    COMPANIES.map((c) => {
      const out = { ...(TAX_DEFAULTS[c.id] || {}) };
      for (const [acct, code] of Object.entries(set[c.id] || {})) {
        if (code) out[acct] = code;
        else delete out[acct];
      }
      return [c.id, out];
    }),
  );
}
export function taxDefaultsView(state, company = "STABYL-PAY") {
  const c = taxCompany(company);
  const set = state?.settings?.taxDefaults?.[company] || {};
  const effective = taxDefaultsOf(state)[company] || {};
  const accounts = taxAccountsFor(company).map((a) => ({
      account_no: a.no,
      name: a.name,
      category: a.category,
      built_in: TAX_DEFAULTS[company]?.[a.no] || null,
      tax_code: effective[a.no] || null,
      source: Object.prototype.hasOwnProperty.call(set, a.no) ? "setting" : "built-in",
    }));
  const history = (state?.settings?.taxDefaultsHistory || []).filter((h) => h.company === company).slice().reverse();
  return { company, company_name: c.name, codes: defaultCodesFor(company).map(({ code, name, rate, exempt, zeroRated }) => ({ code, name, rate, exempt, zero_rated: !!zeroRated })), accounts, history };
}
const taxAccountsFor = (company) => ACCOUNTS.filter((a) => a.type === "Posting" && TAX_DEFAULT_CATEGORIES.includes(a.category) && a.companies.includes(company));
// changes: [{ account_no, tax_code }] with tax_code a code, or null for no default; or
// { account_no, reset: true } to go back to the built-in default. Returns the new view.
export function setTaxDefaults(state, { company, changes, note } = {}, actor = null) {
  taxCompany(company);
  if (!Array.isArray(changes) || !changes.length) throw fail(400, "changes must be a list of { account_no, tax_code } (tax_code null for no default, or reset: true for the built-in default)");
  const codes = defaultCodesFor(company);
  const allowed = new Set(taxAccountsFor(company).map((a) => a.no));
  state.settings ||= {};
  const all = (state.settings.taxDefaults ||= {});
  const set = { ...(all[company] || {}) };
  const before = taxDefaultsOf(state)[company] || {};
  const seen = new Set();
  for (const ch of changes) {
    const no = String(ch?.account_no || "").trim();
    if (!allowed.has(no)) throw fail(400, `${no || "account_no"} isn't a revenue or expense posting account of ${companyById(company).name}`);
    if (seen.has(no)) throw fail(400, `${no} is in changes twice`);
    seen.add(no);
    if (ch.reset === true) {
      delete set[no];
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(ch, "tax_code")) throw fail(400, `${no}: send tax_code (a code, or null for no default) or reset: true`);
    const code = ch.tax_code === null || ch.tax_code === "" ? null : String(ch.tax_code).trim();
    if (code && !codes.some((t) => t.code === code)) {
      const wht = taxCodeOf(company, code)?.kind === "wht";
      throw fail(400, wht ? `${code} is a WHT code: a rule posts WHT itself, so it can't be a default` : `${no}: tax code ${code} is not one of ${companyById(company).name}'s (${codes.map((t) => t.code).join(", ")})`);
    }
    if (code === (TAX_DEFAULTS[company]?.[no] || null)) delete set[no]; // same as built in: no setting needed
    else set[no] = code;
  }
  all[company] = set;
  if (!Object.keys(set).length) delete all[company];
  const after = taxDefaultsOf(state)[company] || {};
  const moved = [...seen].filter((no) => (before[no] || null) !== (after[no] || null));
  if (moved.length) {
    const hist = (state.settings.taxDefaultsHistory ||= []);
    const at = new Date().toISOString();
    for (const no of moved) hist.push({ at, by: actor, company, account_no: no, from: before[no] || null, to: after[no] || null, ...(note ? { note: String(note).slice(0, 500) } : {}) });
  }
  return { ...taxDefaultsView(state, company), changed: moved };
}

// The currency a company's return is filed in, where it isn't the LCY
export const RETURN_CURRENCY = { "STABYL-PAY": "CAD" };

/**
 * The tax-tagged lines of one company's posted journals in a period, one row per line.
 * amount: the line's LCY, signed so that a supply, its output tax and WHT deducted are positive
 * (credits), and a purchase, its input tax and WHT suffered are positive (debits).
 */
export function taxLines(state, { company, from, to, inLedger = () => true }) {
  const rows = [];
  for (const j of state.journals || []) {
    if (j.status !== "posted" || !inLedger(j) || j.value_date < from || j.value_date > to) continue;
    for (const d of j.documents || []) {
      if (d.company !== company) continue;
      for (const l of d.lines || []) {
        if (!l.tax_code) continue;
        const credit = (l.credit || 0) - (l.debit || 0);
        const role = l.tax_kind === "wht" ? (l.tax_direction === "suffered" ? "wht_suffered" : "wht_deducted") : l.tax_of || l.tax_self_accounted ? (l.tax_direction === "output" ? "output_tax" : "input_tax") : l.tax_direction === "output" ? "supply" : "purchase";
        const sign = ["supply", "output_tax", "wht_deducted"].includes(role) ? 1 : -1;
        rows.push({
          journal_id: j.id,
          document_no: d.document_no,
          posting_date: j.value_date,
          event_type: j.event_type,
          tax_code: l.tax_code,
          role,
          account_no: l.account_no,
          description: l.description || "",
          amount: r2(sign * credit),
          // WHT: the gross it was deducted from, when the rule named it
          wht_base: l.tax_base_amount ?? null,
        });
      }
    }
  }
  return rows.sort((a, b) => a.posting_date.localeCompare(b.posting_date) || a.document_no.localeCompare(b.document_no));
}

const blank = () => ({ supplies: 0, output_tax: 0, purchases: 0, input_tax: 0, wht_base: 0, wht_deducted: 0, wht_suffered: 0 });
const ROLE_FIELD = { supply: "supplies", output_tax: "output_tax", purchase: "purchases", input_tax: "input_tax", wht_deducted: "wht_deducted", wht_suffered: "wht_suffered" };

/** The tax report for one company and period. */
export function taxReport(state, { company, from, to, inLedger } = {}) {
  const c = companyById(company);
  if (!c) throw fail(400, `company must be one of the Stabyl companies (got ${company || "nothing"})`);
  const today = new Date().toISOString().slice(0, 10);
  to = to || today;
  from = from || `${to.slice(0, 4)}-01-01`;
  if (!DATE.test(from) || !DATE.test(to)) throw fail(400, "from and to are YYYY-MM-DD");
  if (from > to) throw fail(400, "from is after to");

  const lines = taxLines(state, { company, from, to, inLedger });
  const rc = RETURN_CURRENCY[company] || null;
  if (rc)
    for (const l of lines) {
      const { rates, rate_date } = ratesOn(state, l.posting_date);
      const perLcy = rates[rc] && rates[c.lcy] ? rates[rc] / rates[c.lcy] : null;
      l.return_amount = perLcy ? r2(l.amount * perLcy) : null;
      l.return_rate = perLcy ? Number(perLcy.toFixed(6)) : null;
      l.return_rate_date = rate_date;
    }

  const byCode = new Map();
  for (const l of lines) {
    if (!byCode.has(l.tax_code)) {
      const tc = taxCodeOf(company, l.tax_code);
      byCode.set(l.tax_code, { code: l.tax_code, name: tc?.name || l.tax_code, kind: tc?.kind || "tax", rate: tc?.rate ?? null, exempt: !!tc?.exempt, zero_rated: !!tc?.zeroRated, lcy: blank(), ...(rc ? { [rc.toLowerCase()]: blank() } : {}), lines: 0 });
    }
    const row = byCode.get(l.tax_code);
    const f = ROLE_FIELD[l.role];
    row.lcy[f] = r2(row.lcy[f] + l.amount);
    if (l.role === "wht_deducted" || l.role === "wht_suffered") row.lcy.wht_base = r2(row.lcy.wht_base + (Number(l.wht_base) || 0) * Math.sign(l.amount || 1));
    if (rc) row[rc.toLowerCase()][f] = r2(row[rc.toLowerCase()][f] + (l.return_amount || 0));
    row.lines++;
  }
  const codes = [...byCode.values()].sort((a, b) => a.code.localeCompare(b.code));

  const sum = (key, pick = () => true, field = "lcy") => r2(codes.filter(pick).reduce((s, x) => s + (x[field]?.[key] || 0), 0));
  const totalsIn = (field) => ({
    taxable_supplies: sum("supplies", (x) => x.kind === "tax" && !x.exempt, field),
    // of which zero-rated (exported services, NG-EXPORT): taxable at 0%, input VAT still reclaimable
    zero_rated_supplies: sum("supplies", (x) => x.kind === "tax" && x.zero_rated, field),
    exempt_supplies: sum("supplies", (x) => x.kind === "tax" && x.exempt, field),
    output_tax: sum("output_tax", undefined, field),
    purchases: sum("purchases", (x) => x.kind === "tax", field),
    input_tax: sum("input_tax", undefined, field),
    net_tax_payable: r2(sum("output_tax", undefined, field) - sum("input_tax", undefined, field)),
    wht_deducted: sum("wht_deducted", undefined, field),
    wht_suffered: sum("wht_suffered", undefined, field),
  });

  const unposted = (state.journals || []).filter((j) => ["draft", "queued", "failed"].includes(j.status) && (!inLedger || inLedger(j)) && j.value_date >= from && j.value_date <= to && j.documents?.some((d) => d.company === company && d.lines?.some((l) => l.tax_code))).length;

  return {
    company,
    company_name: c.name,
    lcy: c.lcy,
    return_currency: rc,
    from,
    to,
    codes,
    totals: { lcy: totalsIn("lcy"), ...(rc ? { [rc.toLowerCase()]: totalsIn(rc.toLowerCase()) } : {}) },
    lines,
    unposted,
    note: rc
      ? `${c.name}'s return is filed in ${rc}: each line is converted at its posting date's rate from the rate history.`
      : null,
  };
}
