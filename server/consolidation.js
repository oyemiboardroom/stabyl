// Statutory consolidation in the BC consolidation company (Stabyl Group, domain.js GROUP_COMPANY).
//
// The console supplies two things BC's Consolidate run needs and checks one thing it produces:
//   - each business unit's translation rates for a month, from the console's rate history (the
//     same CBN / Open Exchange Rates source as the daily rates): the average over the month's days
//     (Income Currency Factor, for the income statement) and the month-end rate (Balance Currency
//     Factor, for the balance sheet). Equity uses BC's daily rates in Stabyl Group (historical).
//   - after the run, the intercompany elimination accounts (13091–13093) must net to zero. A
//     balance left on one is an intercompany mismatch between that pair of companies.
//
// GET  /api/v1/consolidation/rates?month=YYYY-MM         the rates (and, live, what BC holds)
// POST /api/v1/consolidation/rates { month, force, provisional }   set them on the business units in BC
// GET  /api/v1/controls/consolidation-eliminations?as_of=YYYY-MM-DD
import { BUSINESS_UNITS, companyById, GROUP_COMPANY, IC_ELIMINATIONS, IC_RECHARGE_ELIMINATION, accountByNo } from "./domain.js";
import { customApiPath, isLive } from "./bcConfig.js";
import { bcCall, eq, filter, resolveGroupCompany } from "./bcClient.js";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// A day's rates are final once the day has closed (end-of-day or set by hand), as for BC's daily rates
const CLOSED = ["historical", "manual"];
// USD: the elimination accounts net to zero within this (translation rounding)
export const ELIMINATION_TOLERANCE = 1;

const r6 = (n) => Math.round(n * 1e6) / 1e6;
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100 + 0;

export class ConsolidationError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/** Every date of a month (YYYY-MM). */
export function monthDays(month) {
  const [y, m] = month.split("-").map(Number);
  const n = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: n }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`);
}

/**
 * Translation rates per business unit for a month, from the rate history (units per 1 USD).
 * A business unit's factor is units of its currency per 1 unit of the group's LCY, which is how
 * BC's Income / Balance Currency Factor read (amount in the group = amount ÷ factor).
 * Average: the mean over the month's closed days (calendar days: a weekend carries the last
 * business day's rate). Closing: the last day of the month. provisional: while that day isn't
 * closed, the last closed day's rate stands in (closing_date says which), for a trial consolidation
 * before month-end; the month's rates are set again once it closes. Pure.
 */
export function consolidationRates(state, month, { provisional = false } = {}) {
  if (!MONTH.test(month || "")) throw new ConsolidationError(400, "month is required (YYYY-MM)");
  const history = state.rateHistory || {};
  const meta = state.rateHistoryMeta || {};
  const days = monthDays(month);
  const closed = days.filter((d) => history[d] && CLOSED.includes(meta[d]?.source));
  const missing = days.filter((d) => !closed.includes(d));
  const last = days.at(-1);
  const lastClosed = closed.at(-1) || null;
  const closingDay = closed.includes(last) ? last : provisional ? lastClosed : null;
  const perGroup = (day, ccy) => {
    const r = history[day] || {};
    const unit = (c) => (c === "USD" ? 1 : Number(r[c]));
    const v = unit(ccy) / unit(GROUP_COMPANY.lcy);
    return v > 0 && Number.isFinite(v) ? v : null;
  };
  const units = BUSINESS_UNITS.map((bu) => {
    const c = companyById(bu.company);
    const row = { code: bu.code, company: c.id, company_name: c.name, currency: bu.currency || GROUP_COMPANY.lcy, translated: !!bu.currency };
    if (!bu.currency) return { ...row, average_rate: 1, closing_rate: 1, days_averaged: 0 };
    const vals = closed.map((d) => perGroup(d, bu.currency)).filter((v) => v != null);
    return {
      ...row,
      average_rate: vals.length ? r6(vals.reduce((s, v) => s + v, 0) / vals.length) : null,
      closing_rate: closingDay ? perGroup(closingDay, bu.currency) : null,
      closing_date: closingDay || last,
      days_averaged: vals.length,
    };
  });
  return {
    month,
    from: days[0],
    to: last,
    group: { name: GROUP_COMPANY.name, lcy: GROUP_COMPANY.lcy },
    complete: !missing.length,
    missing_days: missing,
    provisional: !!closingDay && closingDay !== last,
    business_units: units,
  };
}

/**
 * Which month a business unit's rates belong to, from the consolidation company's daily rates in
 * BC (loaded from the same rate history). `rates` are BC exchangeRates rows of the unit's currency
 * in a company whose LCY is the group's; a month's average is the mean of the rates dated in it,
 * its closing rate the one dated on its last day, as consolidationRates works them out. Returns
 * { month, average, closing } for the latest month both factors match, else null. Pure.
 */
export function ratesMonthOf(rates, income, balance) {
  const byMonth = {};
  for (const r of rates) {
    const v = Number(r.exchangeRateAmount) / Number(r.relationalExchangeRateAmount);
    if (v > 0 && Number.isFinite(v)) (byMonth[r.startingDate.slice(0, 7)] ||= {})[r.startingDate] = v;
  }
  const near = (a, b) => b != null && Math.abs(a - b) <= Math.abs(b) * 1e-6;
  for (const month of Object.keys(byMonth).sort().reverse()) {
    const days = byMonth[month];
    const vals = Object.values(days);
    const average = r6(vals.reduce((s, v) => s + v, 0) / vals.length);
    const closing = days[monthDays(month).at(-1)];
    if (near(income, average) && near(balance, closing)) return { month, average, closing };
  }
  return null;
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

const OLD_EXTENSION = "Business Central has no business unit API: publish Stabyl Posting API 1.0.0.14 or later (npm run bc:publish)";

async function groupBase() {
  const g = await resolveGroupCompany();
  if (!g) throw new ConsolidationError(409, `The consolidation company ${GROUP_COMPANY.name} isn't in this BC environment (or BC_COMPANY_STABYL_GROUP=off). Create it, then run npm run bc:setup (docs/BC-SETUP.md step 2c).`);
  return `${customApiPath()}/companies(${g.id})`;
}

async function businessUnits(base) {
  try {
    return await all(`${base}/businessUnits`);
  } catch (e) {
    if (e.status === 404) throw new ConsolidationError(409, OLD_EXTENSION);
    throw new ConsolidationError(502, `Business Central: ${e.message}`);
  }
}

const bcView = (bu) => (bu ? { income_currency_factor: bu.incomeCurrencyFactor, balance_currency_factor: bu.balanceCurrencyFactor, last_balance_currency_factor: bu.lastBalanceCurrencyFactor, last_run: bu.lastRun === "0001-01-01" ? null : bu.lastRun } : null);

/** GET /api/v1/consolidation/rates: the month's rates, and in live mode what BC's business units hold. */
export async function getConsolidationRates(state, month, { provisional = false } = {}) {
  const out = consolidationRates(state, month, { provisional });
  if (!isLive()) return { ...out, bc: { skipped: "simulated" } };
  const units = new Map((await businessUnits(await groupBase())).map((b) => [b.code, b]));
  for (const u of out.business_units) u.bc = bcView(units.get(u.code));
  return out;
}

/**
 * POST /api/v1/consolidation/rates: set each foreign-currency business unit's Income and Balance
 * Currency Factor in BC to the month's average and closing rate. Refused while a day of the month
 * isn't closed in the rate history, unless force (the rates would change once it closes). The
 * month's last day must be closed for the closing rate, unless provisional (a trial consolidation:
 * the last closed day's rate stands in, and the days there are are averaged).
 */
export async function setConsolidationRates(state, month, { force = false, provisional = false } = {}) {
  const out = consolidationRates(state, month, { provisional });
  if (provisional) force = true;
  const todo = out.business_units.filter((u) => u.translated);
  const unusable = todo.filter((u) => u.average_rate == null || u.closing_rate == null);
  if (unusable.length) throw new ConsolidationError(409, `No closing rate for ${month} (${unusable.map((u) => u.currency).join(", ")}): the month's last day isn't closed in the rate history yet. Send provisional: true for a trial consolidation at the last closed day's rate`, { missing_days: out.missing_days });
  if (!out.complete && !force) throw new ConsolidationError(409, `${out.missing_days.length} day(s) of ${month} aren't closed in the rate history (${out.missing_days.slice(0, 5).join(", ")}${out.missing_days.length > 5 ? "…" : ""}). Refresh the rates, or send force: true to average the days there are.`, { missing_days: out.missing_days });
  if (!isLive()) return { ...out, applied: false, bc: { skipped: "simulated" }, message: "Set BC_MODE=live to set the rates on the business units in Business Central" };
  const base = await groupBase();
  const units = new Map((await businessUnits(base)).map((b) => [b.code, b]));
  const absent = todo.filter((u) => !units.has(u.code));
  if (absent.length) throw new ConsolidationError(409, `Business unit(s) ${absent.map((u) => u.code).join(", ")} missing in ${GROUP_COMPANY.name}: run npm run bc:setup`);
  for (const u of todo) {
    const bu = units.get(u.code);
    const body = { incomeCurrencyFactor: u.average_rate, balanceCurrencyFactor: u.closing_rate };
    try {
      units.set(u.code, await bcCall(`${base}/businessUnits(${bu.id})`, { method: "PATCH", body, headers: { "If-Match": "*" } }));
    } catch (e) {
      throw new ConsolidationError(502, `Setting ${u.code}'s rates in Business Central failed: ${e.message}`);
    }
  }
  for (const u of out.business_units) u.bc = bcView(units.get(u.code));
  const trial = out.provisional
    ? ` This is a TRIAL: the closing rate is ${out.business_units.find((u) => u.translated)?.closing_date}'s and the average covers ${out.business_units.find((u) => u.translated)?.days_averaged} day(s). Once ${out.to} closes, set the rates again without provisional, run consolidation again for the same period, and check that the trial's entries in ${GROUP_COMPANY.name} were replaced, not added to.`
    : "";
  return { ...out, applied: true, next: `Run consolidation in ${GROUP_COMPANY.name} for ${out.from}..${out.to} (docs/BC-SETUP.md step 2c), then GET /api/v1/controls/consolidation-eliminations?as_of=${out.to}.${trial}` };
}

/**
 * Balances of the elimination accounts in the consolidation company, per business unit, from its
 * G/L entries up to as_of. Pure: `entries` is { account: [{ debitAmount, creditAmount, businessUnitCode }] }.
 * 13091–13093 must be zero; 49900 (recharges) keeps the translation difference and is reported only.
 */
export function eliminationRows(entries, tolerance = ELIMINATION_TOLERANCE) {
  const rows = [];
  for (const e of IC_ELIMINATIONS) {
    const list = entries[e.account] || [];
    const by = {};
    for (const x of list) by[x.businessUnitCode || "(none)"] = (by[x.businessUnitCode || "(none)"] || 0) + (x.debitAmount || 0) - (x.creditAmount || 0);
    const balance = r2(Object.values(by).reduce((s, v) => s + v, 0));
    const pass = Math.abs(balance) <= tolerance;
    rows.push({
      account_no: e.account,
      name: accountByNo(e.account)?.name || e.account,
      pair: e.pair,
      entries: list.length,
      by_business_unit: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, r2(v)])),
      balance,
      pass,
      explain: pass
        ? list.length
          ? "Eliminates: the two companies' intercompany balances agree"
          : "No consolidated entries yet"
        : `${e.pair.join(" and ")} disagree by ${balance.toFixed(2)} ${GROUP_COMPANY.lcy}: reconcile them with the Intercompany control (otc.intercompany), find the journal posted on one side or at another amount, or a revaluation missing on one side`,
    });
  }
  const rech = entries[IC_RECHARGE_ELIMINATION] || [];
  const rechBal = r2(rech.reduce((s, x) => s + (x.debitAmount || 0) - (x.creditAmount || 0), 0));
  return {
    rows,
    recharges: { account_no: IC_RECHARGE_ELIMINATION, entries: rech.length, balance: rechBal, explain: "Settyl's recharge income at the average rate against Stabyl Payments' cost at its daily rates: the difference is translation, not a mismatch" },
  };
}

/** GET /api/v1/controls/consolidation-eliminations?as_of=YYYY-MM-DD */
export async function consolidationEliminations(asOf) {
  if (!DATE.test(asOf || "")) throw new ConsolidationError(400, "as_of is required (YYYY-MM-DD)");
  if (!isLive()) return { as_of: asOf, skipped: "simulated", message: "Set BC_MODE=live to check the eliminations in Business Central", rows: [], pass: true };
  const base = await groupBase();
  const units = await businessUnits(base);
  const accounts = [...IC_ELIMINATIONS.map((e) => e.account), IC_RECHARGE_ELIMINATION];
  const entries = {};
  try {
    await Promise.all(
      accounts.map(async (no) => {
        const q = `${filter(`${eq("accountNumber", no)} and postingDate le ${asOf}`)}&$select=entryNumber,postingDate,accountNumber,debitAmount,creditAmount,businessUnitCode`;
        entries[no] = await all(`${base}/generalLedgerEntries?${q}`);
      }),
    );
  } catch (e) {
    if (e.status === 400 && /businessUnitCode/i.test(e.message)) throw new ConsolidationError(409, OLD_EXTENSION);
    throw new ConsolidationError(502, `Business Central: ${e.message}`);
  }
  const { rows, recharges } = eliminationRows(entries);
  const failing = rows.filter((r) => !r.pass).length;
  return {
    as_of: asOf,
    company: GROUP_COMPANY.name,
    currency: GROUP_COMPANY.lcy,
    tolerance: ELIMINATION_TOLERANCE,
    business_units: units.map((b) => ({ code: b.code, company_name: b.companyName, currency: b.currencyCode || GROUP_COMPANY.lcy, consolidate: b.consolidate, last_run: b.lastRun === "0001-01-01" ? null : b.lastRun })),
    rows,
    recharges,
    failing,
    pass: !failing,
  };
}
