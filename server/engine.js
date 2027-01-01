// Accounting event engine: event -> rule -> validated, balanced documents per company.
import { accountByNo, companyById, COMPANY_DIM, DFNS_WALLETS, isPostingAccount, isValidDimValue, OTC_CORRIDOR_ACCOUNTS, OTC_ROUTE_ACCOUNTS, TAX_DEFAULTS, taxCodeOf, taxCodesFor, taxDirection } from "./domain.js";
import { ruleByCode } from "./rules.js";

const BC_DOC_NO_MAX = 20; // Gen. Journal Line / G/L Entry "Document No." is Code[20]
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const rate8 = (n) => Number(Number(n).toFixed(8));
const ROUNDING_TOLERANCE = 0.05; // LCY; above this the document is rejected (OTC guide §12.3)

// Document No. = STB-<10-digit Unix timestamp>-<fill><step code> (e.g. STB-1765843200-1C3), at most
// 20 characters (BC's Code[20]). Every step of a trade reuses the stamp its first step (C1, or C2 /
// P2 without a lock) was given, so one filter on STB-1765843200-* shows the trade in BC. A later
// fill puts its number first (2C3, 2B1). See docno.js for how stamps are handed out.
export const stbDocumentNo = (stamp, step, fill = 1) => `STB-${stamp}-${Number(fill) || 1}${step}`;
// The step code a rule's document carries: a trade step's code (C1, C2B, A3A, A4A5…), else the rule's
// docStage, else its step with anything but letters and digits removed (T2, W1, PR1, MJ…)
export const stageCode = (rule, p = {}) =>
  String((typeof rule.tradeStep === "function" ? rule.tradeStep(p) : rule.tradeStep) || rule.docStage || String(rule.step || "").replace(/[^A-Za-z0-9]/g, "")).toUpperCase();

// Before STB- numbers, trade steps posted as trade ID + step code (OTC guide §3). A trade begun under
// that format keeps it until it is done, so its BC filter still works. Trade IDs are TRD-YYMMDD-NNNN;
// an older or platform ID with a 4-digit year is shortened (TRD-20261210-0071 → TRD-261210-0071).
export const compactTradeId = (id) => String(id).trim().replace(/(^|\D)20(\d{6})(?=\D|$)/, "$1$2");
// A later fill replaced the "-" before the step code with its number (TRD-261214-00012C3)
export const tradeDocumentNo = (tradeId, step, fill = 1) => `${compactTradeId(tradeId)}${Number(fill) > 1 ? Number(fill) : "-"}${step}`;

export function requiredDims(acct, product) {
  const req = new Set(acct.dims);
  const pnl = acct.category === "revenue" || acct.category === "expense";
  if (pnl) req.add("PRODUCT");
  if (product === "OTC") {
    if (pnl || OTC_CORRIDOR_ACCOUNTS.includes(acct.no)) req.add("CORRIDOR");
    if (OTC_ROUTE_ACCOUNTS.includes(acct.no)) req.add("ROUTE");
  }
  if (product === "REBALANCING" && (acct.no === "50135" || acct.no === "50140")) req.add("TRIGGER");
  return [...req];
}

/**
 * Carrying balances for book-rate relief. Sums the given journals' lines by company, account and
 * currency: fcy and lcy, signed debit-positive. The ratio lcy / fcy is the average rate at which
 * the open balance was booked (e.g. 21010 at C2's daily rate), which is what a relief must use for
 * the account to clear in LCY when it clears in currency.
 * @returns {(company: string, account: string, currency: string) => { fcy: number, lcy: number } | null}
 */
export function ledgerFrom(journals) {
  const map = new Map();
  for (const j of journals)
    for (const d of j.documents || [])
      for (const l of d.lines || []) {
        const k = `${d.company}|${l.account_no}|${l.currency}`;
        const m = map.get(k) || { fcy: 0, lcy: 0 };
        m.fcy += (l.debit > 0 ? 1 : -1) * l.amount_fcy;
        m.lcy += l.debit - l.credit;
        map.set(k, m);
      }
  return (company, account, currency) => {
    const m = map.get(`${company}|${account}|${currency}`);
    // An LCY-only line on a foreign-currency account (e.g. a manual journal clearing a USD residual
    // on 13013) moves the account's LCY but no FCY: fold it into the carrying balance.
    const lcyCode = companyById(company)?.lcy;
    const adj = lcyCode && lcyCode !== currency ? map.get(`${company}|${account}|${lcyCode}`) : null;
    if (!m && !adj) return null;
    return { fcy: r2(m?.fcy || 0), lcy: r2((m?.lcy || 0) + (adj?.lcy || 0)) };
  };
}

// Carrying balances of one funding lot: the funding journals themselves (C2 / P2) and every journal
// linked to any of them (journal.funding.sources). A linked step relieves at the lot's own rate
// (specific identification, IAS 21.28) rather than the account's pooled average.
export function lotFrom(journals, sources) {
  const ids = new Set(sources);
  return ledgerFrom(journals.filter((j) => ids.has(j.id) || (j.funding?.sources || []).some((s) => ids.has(s))));
}

/**
 * The tax code a rule line carries: its own tax_code (null switches the account's default off),
 * else the company's default for the account: defaults, the console's (tax.js taxDefaultsOf: the
 * Tax page's settings over domain.js TAX_DEFAULTS), or the built-in ones when none are passed. An
 * LCY-only adjustment (revaluation) carries none.
 */
export function taxCodeFor(raw, companyId, accountNo, defaults = TAX_DEFAULTS) {
  if (raw.lcy_adjustment) return null;
  if (Object.prototype.hasOwnProperty.call(raw, "tax_code")) return raw.tax_code || null;
  return defaults?.[companyId]?.[accountNo] || null;
}

// Tax carved out of a tax-inclusive amount: amount × rate / (1 + rate), to the cent
export const carveTax = (amount, rate) => r2((amount * rate) / (1 + rate));

function cleanDims(dims) {
  const out = {};
  for (const [k, v] of Object.entries(dims || {})) if (v !== undefined && v !== null && v !== "") out[k] = String(v);
  return out;
}

/**
 * Build and validate the journal for an event. Pure: does not touch state.
 * @returns {{ rule, product, documents, errors, warnings, memo, headline, route, corridor, documentNo }}
 */
export function buildJournal(event, { rates, docNoFactory, book = () => null, lotBooks = {}, charges = null, taxDefaults = TAX_DEFAULTS, augustusMtdUsd = 0 }) {
  const errors = [];
  const warnings = [];
  const rule = ruleByCode(event.event_type);
  if (!rule) return { errors: [`Unknown event_type "${event.event_type}"`], warnings, documents: [] };

  if (!event.value_date || !/^\d{4}-\d{2}-\d{2}$/.test(event.value_date)) errors.push("value_date is required (YYYY-MM-DD)");
  const p = event.payload || {};
  const missing = rule.required.filter((f) => p[f] === undefined || p[f] === null || p[f] === "");
  if (missing.length) errors.push(`Payload is missing required field(s): ${missing.join(", ")}`);
  // A field with a list of options for this rule (rules.js RULE_OPTIONS) takes one of them. Checked
  // once the rule has built, so a rule's own, more specific refusal is the one reported.
  const optionErrors = [];
  for (const [field, allowed] of Object.entries(rule.options || {})) {
    const v = p[field];
    if (!allowed || v === undefined || v === null || v === "") continue;
    if (!allowed.includes(String(v).toUpperCase())) optionErrors.push(`${field} must be ${allowed.join(", ")} for ${rule.step} (${rule.code}), not ${v}`);
  }
  if (errors.length) return { rule, product: rule.product, errors, warnings, documents: [] };

  const ctx = {
    valueDate: event.value_date,
    rate: (ccy) => {
      const r = rates[ccy];
      if (!r) throw new Error(`No exchange rate loaded for ${ccy}`);
      return r;
    },
    book, // carrying balance of an account before this event (see ledgerFrom)
    // A batch C3's per-client legs: each leg's own funding lot (key → book), so each client's
    // naira is relieved at its own deposit's rate
    lotBook: (key) => lotBooks[key] || book,
    charges, // OTC charges set on the console (fees, markups); rules fall back to OTC_CHARGE_DEFAULTS
    augustusMtdUsd, // Augustus: the month's conversion volume before this event (A3d's tier)
  };

  let out;
  try {
    out = rule.build(p, ctx);
  } catch (e) {
    return { rule, product: rule.product, errors: [`Rule ${rule.code} failed: ${e.message}`], warnings, documents: [] };
  }
  if (optionErrors.length) return { rule, product: rule.product, errors: optionErrors, warnings, documents: [] };

  if (Array.isArray(out.warnings)) warnings.push(...out.warnings); // rule-level warnings (e.g. a policy still open)
  const product = out.product || rule.product;
  const common = cleanDims(out.common);
  const route = common.ROUTE;
  const corridor = common.CORRIDOR;
  const trade = out.trade?.id ? out.trade : null; // { id: trade_id, step: code } from per-transaction OTC rules
  const stage = trade ? trade.step : stageCode(rule, p);
  const fill = trade ? trade.fill : 1;
  // A number the rule chose (a manual journal's document_no, a withdrawal reference) is kept
  const documentNo = !trade && out.documentNo ? out.documentNo : docNoFactory({ product, corridor, route, valueDate: event.value_date, eventType: event.event_type, tradeId: trade?.id || null, stage, fill });
  if (String(documentNo).length > BC_DOC_NO_MAX)
    errors.push(`Document No. "${documentNo}" is ${String(documentNo).length} characters; Business Central allows ${BC_DOC_NO_MAX}${trade ? ` (step code ${trade.step}, fill ${fill})` : ""}`);

  const documents = out.documents.map((doc) => {
    const company = companyById(doc.company);
    const docErrors = [];
    if (!company) {
      errors.push(`Unknown company "${doc.company}"`);
      return { company: doc.company, company_name: doc.company, lcy: "?", document_no: documentNo, lines: [], totals: { debit: 0, credit: 0 } };
    }
    const label = company.name;
    const lines = [];
    let lineNo = 10000;

    for (const raw of doc.lines) {
      if (!Number.isFinite(raw.amount)) {
        docErrors.push(`${label} · ${raw.account}: amount is not a number`);
        continue;
      }
      if (raw.amount === 0) continue; // zero lines are dropped (e.g. no fee)
      if (raw.amount < 0) {
        docErrors.push(`${label} · ${raw.account}: negative amount; use the opposite side`);
        continue;
      }
      const acct = accountByNo(raw.account);
      if (!acct) {
        docErrors.push(`${label}: account ${raw.account} is not on the chart of accounts`);
        continue;
      }
      if (!isPostingAccount(acct)) {
        docErrors.push(`${label}: ${acct.no} ${acct.name} is a ${acct.type} account; post to one of ${acct.totaling} instead`);
        continue;
      }
      if (!acct.companies.includes(company.id)) docErrors.push(`${label}: account ${acct.no} ${acct.name} is not set up in this company`);
      const currency = raw.currency || acct.currency || company.lcy;
      // An LCY-only adjustment (month-end revaluation) moves only the account's LCY, as BC's own
      // Exch. Rate Adjustment does; any other line must be in the account's source currency.
      const lcyAdjustment = raw.lcy_adjustment && currency === company.lcy;
      if (acct.currency && acct.currency !== currency && !lcyAdjustment) docErrors.push(`${label} · ${acct.no}: source-currency account is ${acct.currency}, line is ${currency}`);

      const R = { ...rates, ...(raw.fx || {}) };
      if (raw.fx?.NGN && !raw.fx?.CNGN) R.CNGN = raw.fx.NGN; // CNGN pegged to NGN (cNGN guide C2)
      let lcy;
      let appliedRate = null; // FCY per 1 LCY, as used for the translation
      if (raw.lcy != null) lcy = r2(raw.lcy);
      else if (!R[currency]) {
        docErrors.push(`${label} · ${acct.no}: no exchange rate for ${currency}`);
        continue;
      } else {
        appliedRate = R[currency] / R[company.lcy];
        lcy = r2((raw.amount / R[currency]) * R[company.lcy]);
      }
      // effective_rate is back-derived from the cent-rounded LCY: what BC will show as the currency factor
      const effectiveRate = currency === company.lcy || !lcy ? 1 : rate8(raw.amount / lcy);

      // COMPANY (Global Dimension 1) always comes from the posting company; a rule cannot override it
      const dims = cleanDims({ [COMPANY_DIM]: company.dimCode, ...common, ...raw.dims, [COMPANY_DIM]: company.dimCode });
      // A DFNS wallet line is in the hot wallet unless the rule puts it in the treasury wallet
      if (DFNS_WALLETS.includes(acct.no) && !dims.WALLET) dims.WALLET = "HOT";
      const lineProduct = dims.PRODUCT || product;
      // A line no trade or route caused (P7's idle interest: raw.unattributed) carries no ROUTE or
      // CORRIDOR; the management view shows it on the "not attributed" line
      for (const code of requiredDims(acct, lineProduct).filter((c) => !(raw.unattributed && (c === "ROUTE" || c === "CORRIDOR")))) {
        if (!dims[code]) docErrors.push(`${label} · ${acct.no} ${acct.name}: ${code} is mandatory`);
        else if (!isValidDimValue(code, dims[code])) docErrors.push(`${label} · ${acct.no}: "${dims[code]}" is not a valid ${code} value`);
      }
      for (const [code, value] of Object.entries(dims)) {
        if (!isValidDimValue(code, value)) docErrors.push(`${label} · ${acct.no}: "${value}" is not a valid ${code} value`);
      }

      const line = {
        line_no: lineNo,
        account_no: acct.no,
        account_name: acct.name,
        description: raw.description || "",
        currency,
        amount_fcy: raw.amount,
        exchange_rate: currency === company.lcy ? 1 : appliedRate != null ? rate8(appliedRate) : effectiveRate, // rate applied: FCY per 1 LCY
        effective_rate: effectiveRate,
        rate_source: raw.rate_source || (raw.lcy != null ? "fair value" : raw.fx ? "deal rate" : "BC daily rate"),
        debit: raw.side === "D" ? lcy : 0,
        credit: raw.side === "C" ? lcy : 0,
        dims,
        ic_partner: raw.ic_partner || null,
        ...(raw.unattributed ? { unattributed: true } : {}),
        // A fixed commitment's part of a cost line (the Bridge minimum's shortfall), debit positive, in LCY
        ...(raw.commitment_usd != null && company.lcy === "USD" ? { commitment_usd: r2(raw.commitment_usd) } : {}),
      };

      // Tax (domain.js TAX_CODES). A GST/HST or VAT code carves the tax out of the line's
      // tax-inclusive amount: the line keeps the base and a tax line follows on the same side, so
      // the document's totals don't change. A zero rate (exempt, non-taxable) only tags the line.
      // A WHT line is posted by the rule itself; the engine checks it against the gross it names.
      const code = taxCodeFor(raw, company.id, acct.no, taxDefaults);
      let taxLine = null;
      // A self-accounted VAT line (VAT on an imported service: raw.self_accounted "input" or "output")
      // is posted by the rule itself, at its amount; the engine only tags it, and BC gets no tax fields
      if (code && raw.self_accounted) {
        const tc = taxCodeOf(company.id, code);
        if (!tc || tc.kind !== "tax") docErrors.push(`${label} · ${acct.no}: self-accounted tax needs a VAT code of ${company.name}'s, not ${code}`);
        else if (acct.no !== (raw.self_accounted === "output" ? tc.payable : tc.receivable)) docErrors.push(`${label} · ${acct.no}: ${tc.code} ${raw.self_accounted} tax posts to ${raw.self_accounted === "output" ? tc.payable : tc.receivable}`);
        else Object.assign(line, { tax_code: tc.code, tax_kind: "tax", tax_direction: raw.self_accounted, tax_self_accounted: true, tax_base_amount: raw.tax_base != null ? r2(raw.tax_base) : null });
      } else if (code) {
        const tc = taxCodeOf(company.id, code);
        if (!tc) {
          docErrors.push(`${label} · ${acct.no}: tax code ${code} is not one of ${company.name}'s (${taxCodesFor(company.id).map((t) => t.code).join(", ") || "none"})`);
        } else if (tc.kind === "wht") {
          if (acct.no !== tc.payable && acct.no !== tc.receivable) docErrors.push(`${label} · ${acct.no}: ${tc.code} lines post to ${tc.payable} or ${tc.receivable}`);
          if (raw.wht_base != null && Math.abs(r2(raw.wht_base * tc.rate) - raw.amount) > 0.01)
            docErrors.push(`${label} · ${acct.no}: ${tc.code} on ${raw.wht_base} is ${r2(raw.wht_base * tc.rate)}, not ${raw.amount}`);
          Object.assign(line, { tax_code: tc.code, tax_kind: "wht", tax_direction: acct.no === tc.payable ? "deducted" : "suffered", tax_base_amount: raw.wht_base != null ? r2(raw.wht_base) : null });
        } else {
          const direction = taxDirection(acct);
          Object.assign(line, { tax_code: tc.code, tax_kind: "tax", tax_direction: direction, tax_base: true, tax_fcy: 0, tax_lcy: 0 });
          if (tc.rate > 0) {
            const taxFcy = carveTax(raw.amount, tc.rate);
            const taxLcy = carveTax(lcy, tc.rate);
            line.amount_fcy = r2(raw.amount - taxFcy);
            if (raw.side === "D") line.debit = r2(lcy - taxLcy);
            else line.credit = r2(lcy - taxLcy);
            line.tax_fcy = taxFcy;
            line.tax_lcy = taxLcy;
            const tAcct = accountByNo(direction === "output" ? tc.payable : tc.receivable);
            if (!tAcct.companies.includes(company.id)) docErrors.push(`${label}: tax account ${tAcct.no} ${tAcct.name} is not set up in this company`);
            // The tax line is in the line's currency, unless the tax account is fixed to another one
            // (20160 VAT Output is NGN): then it is in LCY. BC posts tax in LCY either way.
            const inLcy = tAcct.currency && tAcct.currency !== currency;
            taxLine = {
              line_no: 0,
              account_no: tAcct.no,
              account_name: tAcct.name,
              description: `${tc.code} ${direction === "output" ? "output" : "input"} tax${line.description ? ` – ${line.description}` : ""}`.slice(0, 100),
              currency: inLcy ? company.lcy : currency,
              amount_fcy: inLcy ? taxLcy : taxFcy,
              exchange_rate: inLcy ? 1 : line.exchange_rate,
              effective_rate: inLcy || !taxLcy ? 1 : currency === company.lcy ? 1 : rate8(taxFcy / taxLcy),
              rate_source: inLcy ? "tax (LCY)" : line.rate_source,
              debit: raw.side === "D" ? taxLcy : 0,
              credit: raw.side === "C" ? taxLcy : 0,
              dims: { ...dims },
              ic_partner: null,
              tax_code: tc.code,
              tax_kind: "tax",
              tax_direction: direction,
              tax_of: lineNo,
            };
          }
        }
      }
      lines.push(line);
      lineNo += 10000;
      if (taxLine) {
        taxLine.line_no = lineNo;
        lines.push(taxLine);
        lineNo += 10000;
      }
    }

    let debit = r2(lines.reduce((s, l) => s + l.debit, 0));
    let credit = r2(lines.reduce((s, l) => s + l.credit, 0));
    const diff = r2(debit - credit);
    if (diff !== 0 && Math.abs(diff) <= ROUNDING_TOLERANCE) {
      const dims = cleanDims({ [COMPANY_DIM]: company.dimCode, ...common, [COMPANY_DIM]: company.dimCode });
      lines.push({
        line_no: lineNo,
        account_no: "79030",
        account_name: "FX Rounding",
        description: "LCY rounding",
        currency: company.lcy,
        amount_fcy: Math.abs(diff),
        exchange_rate: 1,
        effective_rate: 1,
        rate_source: "rounding",
        debit: diff < 0 ? Math.abs(diff) : 0,
        credit: diff > 0 ? diff : 0,
        dims,
        ic_partner: null,
        auto: true,
      });
      warnings.push(`${label}: ${company.lcy} ${Math.abs(diff).toFixed(2)} rounding posted to 79030`);
      debit = credit = Math.max(debit, credit);
    } else if (Math.abs(diff) > ROUNDING_TOLERANCE) {
      docErrors.push(`${label}: document is out of balance by ${company.lcy} ${diff.toFixed(2)}`);
    }

    if (lines.length < 2) docErrors.push(`${label}: a document needs at least two lines`);
    errors.push(...docErrors);
    return { company: company.id, company_name: company.name, lcy: company.lcy, document_no: documentNo, lines, totals: { debit, credit } };
  });

  if (documents.length > 1) {
    const icLines = documents.flatMap((d) => d.lines.filter((l) => accountByNo(l.account_no)?.intercompany));
    if (icLines.length && icLines.some((l) => !l.ic_partner)) warnings.push("Intercompany line without an IC partner");
    for (const l of icLines) {
      const cp = accountByNo(l.account_no).counterparty;
      if (cp && l.ic_partner && cp !== l.ic_partner) warnings.push(`${l.account_no} is for ${cp} but the line's IC partner is ${l.ic_partner}`);
    }
  }

  // A rule may record an event without posting (memoOnly), always or for one event (P5 that only
  // releases a trade's earmark: out.memoOnly)
  const memoOnly = !!(rule.memoOnly || (out.memoOnly && !documents.length));
  if (!documents.length && !memoOnly) errors.push(`Rule ${rule.code} produced no documents`);

  return { rule, product, documents, errors, warnings, memo: out.memo || null, headline: out.headline || null, route, corridor, documentNo, memoOnly, tradeDocument: !!trade, chosenDocumentNo: !trade && !!out.documentNo, stage, fill };
}
