// Business Central connection check and company set-up for the Stabyl posting integration.
//
//   npm run bc:check                       token, companies, extension, master data gaps (read-only)
//   npm run bc:setup                       create what's missing in every mapped company
//   npm run bc:setup -- --company SETTYL   one company only
//   npm run bc:setup -- --set-lcy          also set the LCY code where it differs (empty companies only)
//   npm run bc:setup -- --posting-window 2026-10-01..2026-12-31
//   npm run bc:setup -- --rates rates.csv  load daily exchange rates (date,currency,units_per_usd)
//   npm run bc:setup -- --rates oxr:2026-12-01..2026-12-10   ...or fetch them from Open Exchange Rates
//   npm run bc:setup -- --rates oxr        today's rates from Open Exchange Rates
//   npm run bc:setup -- --fix-reval        turn off Source Currency Revaluation on Stabyl accounts
//
// Financial statements: assigns every Stabyl posting account to its statement line (a G/L Account
// Category, STATEMENT_LINES in domain.js), adds the Stabyl lines that BC's standard category tree
// lacks, then regenerates BC's Balance Sheet, Income Statement, Cash Flow and Retained Earnings
// reports from them and sets those reports to ACTIVE (BC creates them as DRAFT, a blocked status).
// Needs extension 1.0.0.13, which also creates the accounting periods the reports need.
//
// Fails when BC would revalue a Stabyl account itself (Source Currency Revaluation on, or
// Exch. Rate Adjustment entries already posted): the console's fx.revaluation does that, and
// BC's adjustment doesn't reverse, so the two would double-count (docs/BC-SETUP.md).
//
// Also reports whether Binary Stream MEM is installed and whether COMPANY is Global
// Dimension 1 (a hard failure when BC_REQUIRE_MEM=true).
//
// Consolidation (docs/BC-SETUP.md step 2c, needs extension 1.0.0.14): in each Stabyl company every
// posting account gets its consolidation account (the same number, or for 13011–13016 the
// elimination account of the pair) and translation method (income statement at the average rate,
// balance sheet at the closing rate, equity at historical rates). The consolidation company
// (Stabyl Group, BC_COMPANY_STABYL_GROUP) gets the group chart, statement lines, currencies and
// rates, and one business unit per Stabyl company pointing to it. --company STABYL-GROUP sets up
// that company alone.
//
// Tax (docs/BC-SETUP.md step 2d, needs extension 1.0.0.15): each company's GST/HST, VAT and sales
// tax codes (domain.js TAX_CODES) become a tax jurisdiction, tax area, tax group and tax detail,
// plus the Sales Tax VAT Posting Setup row the taxed journal lines use.
//
// Never deletes records. It adds missing ones, sets the statement line of Stabyl's own accounts
// and the status of the four standard financial reports (and, when asked, the LCY code and the
// allowed posting dates in General Ledger Setup).
import fs from "node:fs";
import {
  ACCOUNTS,
  BUSINESS_UNITS,
  COMPANIES,
  companyById,
  consolidationAccountOf,
  CONSOLIDATION_RESIDUAL,
  CTA_ACCOUNT,
  DEFAULT_RATES,
  DIMENSIONS,
  GROUP_COMPANY,
  GROUP_STATEMENT_LINES,
  groupChart,
  STATEMENT_LINES,
  taxCodesFor,
  translationMethodOf,
} from "./domain.js";
import { ALL_BATCHES } from "./bc.js";
import { bcConfig, consolidationOn, customApiPath, missingLiveSettings } from "./bcConfig.js";
import { dateRange, fetchOxrRates, NGN_PEGGED } from "./oxr.js";
import { cbnEnabled, cbnNgnOn, fetchCbnUsdNgn } from "./cbn.js";
import { ratesToAdd } from "./bcRates.js";
import { ratesMonthOf } from "./consolidation.js";
import { bcCall, bcFetch, BcError, eq, filter, getToken, listCompanies, resolveCompanies, resolveGroupCompany } from "./bcClient.js";

const args = process.argv.slice(2);
const cmd = args[0] || "check";
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? undefined : args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : true;
};
const write = cmd === "setup";

const ok = (m) => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const warn = (m) => console.log(`  \x1b[33m!\x1b[0m ${m}`);
const bad = (m) => console.log(`  \x1b[31m✗\x1b[0m ${m}`);
const add = (m) => console.log(`  \x1b[36m+\x1b[0m ${m}`);

const RATE_DATE = "2026-01-01";

// Daily rates from one agreed source (D2): Open Exchange Rates (--rates oxr[:FROM..TO], needs
// OXR_APP_ID) or a CSV of date,currency,units_per_usd, e.g. 2026-12-09,NGN,1448.5. Without
// --rates only a starting rate per currency is created at RATE_DATE, and every posting date
// uses it: fine for a demo, wrong for month-end translation.
async function readDailyRates(file) {
  if (!file || file === true) return [];
  if (/^oxr(:|$)/i.test(file)) return fetchDailyRates(file.slice(4));
  const rows = fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^date\b/i.test(l))
    .map((l) => {
      const [date, currency, perUsd] = l.split(",").map((x) => x.trim());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !currency || !(Number(perUsd) > 0)) throw new Error(`Bad rate line in ${file}: "${l}"`);
      return { date, currency: currency.toUpperCase(), perUsd: Number(perUsd) };
    });
  return rows;
}
async function fetchDailyRates(range) {
  const today = new Date().toISOString().slice(0, 10);
  const [from, to = from] = (range || today).split("..");
  if (![from, to].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)) || from > to) throw new Error(`Bad --rates range "oxr:${range}" (oxr:YYYY-MM-DD..YYYY-MM-DD)`);
  const dates = dateRange(from, to > today ? today : to);
  if (dates.length > 400) throw new Error(`--rates range is ${dates.length} days; fetch at most 400 at a time`);
  console.log(`Fetching ${dates.length} day(s) of rates: NGN from the CBN${cbnEnabled() ? "" : " (off: CBN_RATES_URL=off)"}, others from Open Exchange Rates`);
  // NGN (and CNGN) at the CBN official rate, as in the server's rate history (rateHistory.js)
  const cbn = cbnEnabled() ? await fetchCbnUsdNgn() : null;
  const rows = [];
  for (const date of dates) {
    // today: latest rates (the day is not closed yet); past days: end-of-day historical rates
    const { rates } = await fetchOxrRates(date === today ? undefined : date);
    const ngn = cbn && cbnNgnOn(cbn, date);
    if (ngn) for (const c of ["NGN", ...NGN_PEGGED]) rates[c] = ngn.rate;
    for (const [currency, perUsd] of Object.entries(rates)) if (currency !== "USD") rows.push({ date, currency, perUsd });
  }
  return rows;
}
const DAILY_RATES = await readDailyRates(opt("rates"));
// Units of `code` per 1 USD on a date: that day's loaded rate, else the default
// { date: { currency: units per USD } }
const DAILY_DAYS = {};
for (const r of DAILY_RATES) (DAILY_DAYS[r.date] ||= {})[r.currency] = r.perUsd;
const DIM_VALUE_NAMES = { HOLDER: { CLIENT: "Client money", OWN: "Own funds" } };

function dimensionValues(dim) {
  if (dim.code === "CUSTOMER" || dim.code === "AGENT") return []; // created on first use by the extension
  if (dim.code === "RAIL") return [...dim.values.filter((v) => !v.includes("…")), ...Array.from({ length: 99 }, (_, i) => `LP${String(i + 1).padStart(2, "0")}`)];
  return dim.values;
}

async function pool(items, n, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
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

// BC's Exch. Rate Adjustment posts with this Source Code (Source Code Setup → Exch. Rate Adjmt.)
const EXCH_ADJ_SOURCE_CODE = (process.env.BC_EXCH_ADJ_SOURCE_CODE || "EXCHRATADJ").trim();

async function checkBcRevaluation(base, accounts, existingAccounts, revalFields, summary) {
  if (!revalFields) {
    return warn("can't check BC's source-currency revaluation: publish Stabyl Posting API 1.0.0.6 or later (npm run bc:publish)");
  }
  const revaluing = accounts.map((a) => existingAccounts.get(a.no)).filter((hit) => hit?.sourceCurrencyRevaluation);
  for (const hit of revaluing) {
    if (write && opt("fix-reval")) {
      await bcCall(`${base}/glAccounts(${hit.id})`, { method: "PATCH", body: { sourceCurrencyRevaluation: false }, headers: { "If-Match": "*" } });
      summary.added++;
      add(`G/L account ${hit.number}: Source Currency Revaluation turned off`);
    } else {
      summary.problems++;
      bad(`G/L account ${hit.number} has Source Currency Revaluation on: BC's Exch. Rate Adjustment would revalue it as well as the console's fx.revaluation. Run bc:setup with --fix-reval.`);
    }
  }
  if (!revaluing.length) ok("no Stabyl account is revalued by BC (Source Currency Revaluation off)");

  const nos = new Set(accounts.map((a) => a.no));
  const adj = await bcCall(`${base}/generalLedgerEntries?${filter(eq("sourceCode", EXCH_ADJ_SOURCE_CODE))}&$select=accountNumber,postingDate,documentNumber&$orderby=postingDate desc&$top=500`);
  const onStabyl = (adj.value || []).filter((e) => nos.has(e.accountNumber));
  if (onStabyl.length) {
    summary.problems++;
    const accts = [...new Set(onStabyl.map((e) => e.accountNumber))].join(", ");
    bad(`BC's Exch. Rate Adjustment has posted to ${accts} (latest ${onStabyl[0].postingDate}, document ${onStabyl[0].documentNumber}): reverse that register; Stabyl revalues these accounts with fx.revaluation`);
  } else ok(`no Exch. Rate Adjustment entries (${EXCH_ADJ_SOURCE_CODE}) on Stabyl accounts`);
}

// company.group: the consolidation company (its own chart and statement lines, business units, no
// MEM check, no journal batches, no consolidation accounts of its own)
async function setUpCompany(company, guid, ctx = {}) {
  const base = `${customApiPath()}/companies(${guid})`;
  const group = !!company.group;
  const summary = { added: 0, missing: 0, problems: 0 };
  const create = async (entity, body, label) => {
    if (!write) {
      summary.missing++;
      return warn(`missing ${label}`);
    }
    await bcCall(`${base}/${entity}`, { method: "POST", body });
    summary.added++;
    add(label);
  };

  // General Ledger Setup: LCY and posting window
  const [gls] = await all(`${base}/generalLedgerSetups`);
  const lcy = gls.lcyCode || "(blank)";
  if (gls.lcyCode === company.lcy) ok(`LCY ${lcy}`);
  else if (write && opt("set-lcy")) {
    await bcCall(`${base}/generalLedgerSetups(${gls.id})`, { method: "PATCH", body: { lcyCode: company.lcy }, headers: { "If-Match": "*" } });
    add(`LCY set to ${company.lcy} (was ${lcy})`);
  } else {
    summary.problems++;
    bad(`LCY is ${lcy}, Stabyl expects ${company.lcy}. Use an empty company and run setup with --set-lcy, or change it in General Ledger Setup.`);
  }
  const window = opt("posting-window");
  if (write && typeof window === "string") {
    const [from, to] = window.split("..");
    await bcCall(`${base}/generalLedgerSetups(${gls.id})`, { method: "PATCH", body: { allowPostingFrom: from, allowPostingTo: to }, headers: { "If-Match": "*" } });
    add(`allowed posting dates ${from} → ${to}`);
  } else {
    ok(`allowed posting dates ${gls.allowPostingFrom === "0001-01-01" ? "any" : gls.allowPostingFrom} → ${gls.allowPostingTo === "0001-01-01" ? "any" : gls.allowPostingTo}`);
  }
  if (group) {
    // The Consolidate run carries the companies' global dimensions (COMPANY, PRODUCT) and looks
    // them up in the group: blank ones fail it with "The Dimension does not exist. Code=''"
    if (gls.globalDimension1Code === "COMPANY" && gls.globalDimension2Code === "PRODUCT") ok("Global Dimensions 1 and 2 are COMPANY and PRODUCT, as in the companies");
    else {
      summary.problems++;
      bad(`Global Dimensions are "${gls.globalDimension1Code || "blank"}" / "${gls.globalDimension2Code || "blank"}"; the Consolidate run needs COMPANY / PRODUCT, as in the companies. Run Change Global Dimensions in Stabyl Group (docs/BC-SETUP.md step 2c).`);
    }
  } else if (gls.globalDimension1Code === "COMPANY") ok("Global Dimension 1 is COMPANY (MEM entity dimension)");
  else if (bcConfig.requireMem) {
    summary.problems++;
    bad(`Global Dimension 1 is "${gls.globalDimension1Code || "blank"}"; MEM needs COMPANY. Run Change Global Dimensions in this company (docs/BC-SETUP.md step 2b).`);
  } else warn(`Global Dimension 1 is "${gls.globalDimension1Code || "blank"}" (set it to COMPANY with Change Global Dimensions before using MEM)`);

  // G/L accounts. The source-currency fields need extension 1.0.0.6; with an older one the
  // revaluation guard is skipped with a warning.
  const baseSelect = "id,number,name,accountType,totaling,blocked";
  let revalFields = true;
  let accountRows;
  try {
    accountRows = await all(`${base}/glAccounts?$select=${baseSelect},sourceCurrencyRevaluation`);
  } catch (e) {
    if (e.status !== 400 || !/sourceCurrencyRevaluation/i.test(e.message)) throw e; // only "no such field" means an old extension
    revalFields = false;
    accountRows = await all(`${base}/glAccounts?$select=${baseSelect}`);
  }
  const existingAccounts = new Map(accountRows.map((a) => [a.number, a]));
  const accounts = group ? groupChart() : ACCOUNTS.filter((a) => a.companies.includes(company.id));
  for (const a of accounts) {
    const hit = existingAccounts.get(a.no);
    const posting = a.type === "Posting";
    if (!hit) {
      const body = { number: a.no, name: a.name.slice(0, 100), incomeBalance: Number(a.no[0]) >= 4 ? "incomeStatement" : "balanceSheet", directPosting: posting };
      if (!posting) Object.assign(body, { accountType: a.type, totaling: a.totaling });
      if (a.indentation) body.indentation = a.indentation;
      await create("glAccounts", body, `G/L account ${a.no} ${a.name}${posting ? "" : ` (${a.type} ${a.totaling})`}`);
    } else if (!posting && (hit.accountType !== a.type || hit.totaling !== a.totaling)) {
      // e.g. 13010 created as a posting account before it became the intercompany total
      const hasEntries = hit.accountType === "Posting" && (await bcCall(`${base}/generalLedgerEntries?${filter(eq("accountNumber", a.no))}&$top=1&$select=entryNumber`)).value?.length;
      if (hasEntries) {
        summary.problems++;
        bad(`G/L account ${a.no} has entries, so it can't become a ${a.type} account; move its balance to ${a.totaling} first`);
      } else if (!write) {
        summary.missing++;
        warn(`G/L account ${a.no} should be ${a.type} ${a.totaling} (is ${hit.accountType}${hit.totaling ? ` ${hit.totaling}` : ""})`);
      } else {
        await bcCall(`${base}/glAccounts(${hit.id})`, { method: "PATCH", body: { name: a.name.slice(0, 100), accountType: a.type, totaling: a.totaling, directPosting: false }, headers: { "If-Match": "*" } });
        summary.added++;
        add(`G/L account ${a.no} changed to ${a.type} ${a.totaling} ("${a.name}")`);
      }
    } else if ((posting && hit.accountType !== "Posting") || hit.blocked) {
      summary.problems++;
      bad(`G/L account ${a.no} exists as "${hit.name}" (${hit.accountType}${hit.blocked ? ", blocked" : ""}); Stabyl needs an unblocked posting account. Use an empty company or renumber.`);
    }
  }
  ok(`${accounts.length} G/L accounts checked`);

  await checkBcRevaluation(base, accounts, existingAccounts, revalFields, summary);

  if (consolidationOn() && !group) await setUpConsolidationAccounts(base, company, accounts, summary);
  if (group) await setUpGroupTranslationMethods(base, accounts, summary);

  await setUpStatements(base, gls.id, accounts, summary, group ? GROUP_STATEMENT_LINES : STATEMENT_LINES);
  await setUpFiscalYears(base, gls.id, guid, summary);

  // Dimensions and values
  const existingDims = new Set((await all(`${base}/dimensions?$select=code`)).map((d) => d.code));
  for (const d of DIMENSIONS) {
    if (!existingDims.has(d.code)) await create("dimensions", { code: d.code, name: d.name }, `dimension ${d.code}`);
    const values = dimensionValues(d);
    if (!values.length) continue;
    const have = existingDims.has(d.code) ? new Set((await all(`${base}/dimensionValues?${filter(eq("dimensionCode", d.code))}&$select=code`)).map((v) => v.code)) : new Set();
    const todo = values.filter((v) => !have.has(v));
    if (!write) {
      if (todo.length) {
        summary.missing += todo.length;
        warn(`missing ${todo.length} ${d.code} value(s): ${todo.slice(0, 6).join(", ")}${todo.length > 6 ? "…" : ""}`);
      }
      continue;
    }
    await pool(todo, 5, (v) => bcCall(`${base}/dimensionValues`, { method: "POST", body: { dimensionCode: d.code, code: v, name: DIM_VALUE_NAMES[d.code]?.[v] || v } }));
    if (todo.length) {
      summary.added += todo.length;
      add(`${todo.length} ${d.code} value(s)`);
    }
  }
  ok(`${DIMENSIONS.length} dimensions checked${group ? " (for copying dimensions in the Consolidate run)" : ` (MEM entity value: COMPANY = ${company.dimCode})`}`);

  // Currencies and exchange rates (every Stabyl currency except this company's LCY)
  const currencies = await all(`${base}/currencies?$select=code`);
  const haveCur = new Set(currencies.map((c) => c.code));
  const rates = await all(`${base}/exchangeRates?$select=currencyCode,startingDate`);
  const haveRate = new Set(rates.map((r) => r.currencyCode));
  const haveRateOn = new Set(rates.map((r) => `${r.currencyCode}|${r.startingDate}`));
  for (const [code, perUsd] of Object.entries(DEFAULT_RATES)) {
    if (code === company.lcy) continue;
    if (!haveCur.has(code)) {
      await create("currencies", { code, description: code, realizedGainsAccount: "79010", realizedLossesAccount: "79010", unrealizedGainsAccount: "79020", unrealizedLossesAccount: "79020" }, `currency ${code}`);
    }
    if (!haveRate.has(code)) {
      // BC: exchangeRateAmount units of currency = relationalExchangeRateAmount units of LCY
      await create("exchangeRates", { currencyCode: code, startingDate: RATE_DATE, exchangeRateAmount: perUsd, relationalExchangeRateAmount: DEFAULT_RATES[company.lcy] }, `exchange rate ${code} from ${RATE_DATE}`);
    }
  }
  // Daily rates (--rates): one Currency Exchange Rate per currency and date (shared with the
  // API server's automatic load, server/bcRates.js)
  let dailyAdded = 0;
  for (const body of ratesToAdd(company.lcy, haveRateOn, DAILY_DAYS)) {
    await create("exchangeRates", body, `exchange rate ${body.currencyCode} on ${body.startingDate}`);
    dailyAdded++;
  }
  if (DAILY_RATES.length) ok(`daily rates checked (${dailyAdded} ${write ? "added" : "missing"} from --rates)`);
  else warn(`only the ${RATE_DATE} starting rates are loaded: pass --rates with daily rates before month-end translation`);
  ok(`currencies checked (deal rates override these on every OTC line)`);

  if (group) {
    await setUpBusinessUnits(base, ctx, summary);
    return summary;
  }

  // Journal batches
  const batches = await all(`${base}/journalBatches?${filter(eq("templateName", bcConfig.journalTemplate))}`);
  for (const name of ALL_BATCHES) {
    const hit = batches.find((b) => b.name === name);
    if (!hit) await create("journalBatches", { templateName: bcConfig.journalTemplate, name, description: `Stabyl ${name} (API only)` }, `journal batch ${bcConfig.journalTemplate}/${name}`);
    else if (hit.noSeries) {
      summary.problems++;
      bad(`journal batch ${name} has number series ${hit.noSeries}; clear it so Stabyl document numbers are kept`);
    }
  }
  ok(`${ALL_BATCHES.length} journal batches checked`);

  await setUpTax(base, company, summary);
  return summary;
}

// Tax set-up (docs/BC-SETUP.md step 2d, needs extension 1.0.0.15): each of the company's GST/HST,
// VAT and sales tax codes (domain.js TAX_CODES; WHT has no BC objects) becomes a tax jurisdiction
// (Tax Account (Sales) = the code's payable account, (Purchases) = its receivable account), a tax
// area with one line, a tax group and a tax detail at the code's rate. Creates what's missing and
// repairs a jurisdiction's accounts; never changes a rate: a new rate is a new tax detail with a
// later effective date, made in BC.
const optionText = (v) => String(v ?? "").replace(/_x0020_/g, " ");
async function setUpTax(base, company, summary) {
  const codes = taxCodesFor(company.id).filter((t) => t.kind !== "wht");
  if (!codes.length) return ok("no tax codes for this company");
  let jur;
  try {
    jur = await all(`${base}/taxJurisdictions`);
  } catch (e) {
    if (e.status !== 404) throw e;
    summary.problems++;
    return bad("tax set-up needs extension 1.0.0.15: npm run bc:publish (docs/BC-SETUP.md step 4)");
  }
  const [areas, areaLines, groups, details] = await Promise.all(["taxAreas", "taxAreaLines", "taxGroups", "taxDetails"].map((e) => all(`${base}/${e}`)));
  const post = async (entity, body, label) => {
    if (!write) {
      summary.missing++;
      return warn(`missing ${label}`);
    }
    await bcCall(`${base}/${entity}`, { method: "POST", body });
    summary.added++;
    add(label);
  };
  for (const tc of codes) {
    const name = tc.name.slice(0, 100);
    const j = jur.find((x) => x.code === tc.jurisdiction);
    // Report-to Jurisdiction is the jurisdiction itself; BC checks it exists, so it is set after the
    // insert. The tax accounts go last: set in the insert, BC left them blank.
    const want = { taxAccountSales: tc.payable, taxAccountPurchases: tc.receivable, reportToJurisdiction: tc.jurisdiction };
    if (!j && !write) {
      summary.missing++;
      warn(`missing tax jurisdiction ${tc.jurisdiction} (${tc.payable} / ${tc.receivable})`);
    } else if (!j) {
      const { reportToJurisdiction, ...accounts } = want;
      const created = await bcCall(`${base}/taxJurisdictions`, { method: "POST", body: { code: tc.jurisdiction, description: name } });
      const patch = (body) => bcCall(`${base}/taxJurisdictions(${created.id})`, { method: "PATCH", body, headers: { "If-Match": "*" } });
      await patch({ reportToJurisdiction });
      await patch(accounts);
      summary.added++;
      add(`tax jurisdiction ${tc.jurisdiction} (${tc.payable} / ${tc.receivable})`);
    } else {
      const diff = Object.fromEntries(Object.entries(want).filter(([k, v]) => j[k] !== v));
      if (Object.keys(diff).length && write) {
        await bcCall(`${base}/taxJurisdictions(${j.id})`, { method: "PATCH", body: diff, headers: { "If-Match": "*" } });
        summary.added++;
        add(`tax jurisdiction ${tc.jurisdiction}: ${Object.keys(diff).join(", ")} set (${tc.payable} / ${tc.receivable}, reports to itself)`);
      } else if (Object.keys(diff).length) {
        summary.problems++;
        bad(`tax jurisdiction ${tc.jurisdiction} posts to ${j.taxAccountSales || "blank"} / ${j.taxAccountPurchases || "blank"} and reports to ${j.reportToJurisdiction || "blank"}, Stabyl expects ${tc.payable} / ${tc.receivable}, reporting to itself: run bc:setup`);
      }
    }
    if (!areas.some((x) => x.code === tc.taxArea)) await post("taxAreas", { code: tc.taxArea, description: name }, `tax area ${tc.taxArea}`);
    if (!areaLines.some((x) => x.taxArea === tc.taxArea && x.taxJurisdictionCode === tc.jurisdiction))
      await post("taxAreaLines", { taxArea: tc.taxArea, taxJurisdictionCode: tc.jurisdiction, calculationOrder: 1 }, `tax area ${tc.taxArea} → jurisdiction ${tc.jurisdiction}`);
    if (!groups.some((x) => x.code === tc.taxGroup)) await post("taxGroups", { code: tc.taxGroup, description: name }, `tax group ${tc.taxGroup}`);
    const pct = Math.round(tc.rate * 100 * 1e6) / 1e6;
    const mine = details.filter((x) => x.taxJurisdictionCode === tc.jurisdiction && x.taxGroupCode === tc.taxGroup).sort((a, b) => String(b.effectiveDate).localeCompare(String(a.effectiveDate)));
    if (!mine.length) await post("taxDetails", { taxJurisdictionCode: tc.jurisdiction, taxGroupCode: tc.taxGroup, effectiveDate: RATE_DATE, maximumAmountQty: 0, taxBelowMaximum: pct, taxAboveMaximum: pct }, `tax detail ${tc.code} ${pct}% from ${RATE_DATE}`);
    else if (Math.abs(Number(mine[0].taxBelowMaximum) - pct) > 1e-6) {
      summary.problems++;
      bad(`tax detail ${tc.code} is ${mine[0].taxBelowMaximum}% (from ${mine[0].effectiveDate}), Stabyl's tax code says ${pct}%: add a tax detail with the new rate and a later effective date in BC, or correct TAX_CODES in server/domain.js`);
    }
  }
  ok(`${codes.length} tax code(s) checked: ${codes.map((t) => `${t.code} ${Math.round(t.rate * 1000) / 10}%`).join(", ")}`);

  // The VAT Posting Setup row a taxed journal line uses: the configured posting groups (blank by
  // default) with VAT Calculation Type = Sales Tax
  const vb = bcConfig.taxPostingGroups.vatBusPostingGroup;
  const vp = bcConfig.taxPostingGroups.vatProdPostingGroup;
  const setups = await all(`${base}/vatPostingSetups`);
  const row = setups.find((s) => (s.vatBusPostingGroup || "") === vb && (s.vatProdPostingGroup || "") === vp);
  const label = `VAT posting setup "${vb || "blank"}" / "${vp || "blank"}"`;
  if (!row) await post("vatPostingSetups", { vatBusPostingGroup: vb, vatProdPostingGroup: vp, vatCalculationType: "Sales_x0020_Tax" }, `${label} (Sales Tax)`);
  else if (optionText(row.vatCalculationType) !== "Sales Tax") {
    summary.problems++;
    bad(`${label} has VAT Calculation Type ${optionText(row.vatCalculationType)}; taxed Stabyl lines need Sales Tax`);
  } else ok(`${label} is Sales Tax`);
  if (!bcConfig.sendTax) warn("BC_SEND_TAX is off: the engine's tax lines post as plain G/L lines and BC writes no tax entries (docs/BC-SETUP.md step 2d)");
  else ok(`BC_SEND_TAX on: taxed lines carry tax area and group, amounts ${bcConfig.taxAmountBasis} of tax`);
}

// Consolidation accounts: what each posting account consolidates into in Stabyl Group, and how
// the Consolidate run translates it (domain.js consolidationAccountOf, translationMethodOf)
async function setUpConsolidationAccounts(base, company, accounts, summary) {
  let rows;
  try {
    rows = await all(`${base}/glAccounts?$select=id,number,consolDebitAccount,consolCreditAccount,consolTranslationMethod`);
  } catch (e) {
    if (e.status !== 400 || !/consol/i.test(e.message)) throw e;
    summary.problems++;
    return bad("consolidation accounts need extension 1.0.0.14: npm run bc:publish (docs/BC-SETUP.md step 4)");
  }
  const have = new Map(rows.map((r) => [r.number, r]));
  const unmapped = [];
  let todo = 0;
  let set = 0;
  const posting = accounts.filter((a) => a.type === "Posting");
  for (const a of posting) {
    const to = consolidationAccountOf(company.id, a.no);
    if (!to) {
      unmapped.push(a.no);
      continue;
    }
    const hit = have.get(a.no);
    if (!hit) continue; // a missing account is already reported
    const want = { consolDebitAccount: to, consolCreditAccount: to, consolTranslationMethod: translationMethodOf(a.no) };
    const diff = Object.fromEntries(Object.entries(want).filter(([k, v]) => hit[k] !== v));
    if (!Object.keys(diff).length) continue;
    if (!write) {
      todo++;
      continue;
    }
    await bcCall(`${base}/glAccounts(${hit.id})`, { method: "PATCH", body: diff, headers: { "If-Match": "*" } });
    set++;
  }
  if (unmapped.length) {
    summary.problems++;
    bad(`no consolidation account for ${unmapped.join(", ")}: add the company pair to IC_ELIMINATIONS in server/domain.js`);
  }
  if (todo) {
    summary.missing += todo;
    warn(`${todo} G/L account(s) without their consolidation account or translation method`);
  }
  if (set) {
    summary.added += set;
    add(`${set} G/L account(s) given their consolidation account and translation method`);
  }
  if (!unmapped.length && !todo) ok(`${posting.length} G/L accounts have a consolidation account in ${GROUP_COMPANY.name} (13011–13016 into the pair's elimination account)`);
}

// The consolidation company's accounts translate as the accounts that consolidate into them do:
// BC's Consolidate run refuses a pair with different methods ("Business Unit G/L Account ... must
// have the same Consol. Translation Method as consolidated G/L Account ..."). An account nothing
// consolidates into (30050, 30090) takes its own category's method.
export function groupTranslationMethods() {
  const want = new Map();
  for (const c of COMPANIES)
    for (const a of ACCOUNTS.filter((x) => x.type === "Posting" && x.companies.includes(c.id))) {
      const to = consolidationAccountOf(c.id, a.no);
      if (!to) continue;
      const m = translationMethodOf(a.no);
      const have = want.get(to);
      if (have && have !== m) throw new Error(`${to} receives accounts translated at ${have} and ${m}`);
      want.set(to, m);
    }
  return want;
}
async function setUpGroupTranslationMethods(base, accounts, summary) {
  const rows = await all(`${base}/glAccounts?$select=id,number,consolTranslationMethod`);
  const have = new Map(rows.map((r) => [r.number, r]));
  const want = groupTranslationMethods();
  let todo = 0;
  let set = 0;
  for (const a of accounts.filter((x) => x.type === "Posting")) {
    const hit = have.get(a.no);
    if (!hit) continue; // a missing account is already reported
    const method = want.get(a.no) || translationMethodOf(a.no);
    if (hit.consolTranslationMethod === method) continue;
    if (!write) {
      todo++;
      continue;
    }
    await bcCall(`${base}/glAccounts(${hit.id})`, { method: "PATCH", body: { consolTranslationMethod: method }, headers: { "If-Match": "*" } });
    set++;
  }
  if (todo) {
    summary.missing += todo;
    warn(`${todo} G/L account(s) translated differently from the accounts that consolidate into them (the Consolidate run refuses it): run npm run bc:setup`);
  }
  if (set) {
    summary.added += set;
    add(`${set} G/L account(s) given the translation method of the accounts that consolidate into them`);
  }
  if (!todo && !set) ok("G/L accounts translate as the accounts that consolidate into them");
}

// One business unit per Stabyl company in the consolidation company, pointing to that company.
// Translation differences go to the CTA account, consolidation rounding to the residual account.
async function setUpBusinessUnits(base, ctx, summary) {
  let units;
  try {
    units = await all(`${base}/businessUnits`);
  } catch (e) {
    if (e.status !== 404) throw e;
    summary.problems++;
    return bad("business units need extension 1.0.0.14: npm run bc:publish (docs/BC-SETUP.md step 4)");
  }
  for (const bu of BUSINESS_UNITS) {
    const c = companyById(bu.company);
    const bcName = ctx.bcCompanies.find((x) => x.id === ctx.ids[c.id])?.name;
    const want = {
      name: c.name,
      companyName: bcName,
      currencyCode: bu.currency,
      consolidate: true,
      consolidationPct: 100,
      residualAccount: CONSOLIDATION_RESIDUAL,
      exchRateGainsAccount: CTA_ACCOUNT,
      exchRateLossesAccount: CTA_ACCOUNT,
      compExchRateGainsAccount: CTA_ACCOUNT,
      compExchRateLossesAccount: CTA_ACCOUNT,
      equityExchRateGainsAccount: CTA_ACCOUNT,
      equityExchRateLossesAccount: CTA_ACCOUNT,
    };
    const label = `business unit ${bu.code} → "${bcName}" (${bu.currency || `${GROUP_COMPANY.lcy}, no translation`})`;
    let hit = units.find((u) => u.code === bu.code);
    if (!hit) {
      if (!write) {
        summary.missing++;
        warn(`missing ${label}`);
        continue;
      }
      hit = await bcCall(`${base}/businessUnits`, { method: "POST", body: { code: bu.code, ...want } });
      summary.added++;
      add(label);
    } else {
      const diff = Object.fromEntries(Object.entries(want).filter(([k, v]) => hit[k] !== v));
      if (Object.keys(diff).length) {
        const what = Object.keys(diff).map((k) => `${k} ${JSON.stringify(hit[k])} → ${JSON.stringify(diff[k])}`).join(", ");
        if (!write) {
          summary.missing++;
          warn(`${label}: ${what}`);
          continue;
        }
        hit = await bcCall(`${base}/businessUnits(${hit.id})`, { method: "PATCH", body: diff, headers: { "If-Match": "*" } });
        summary.added++;
        add(`${label}: ${what}`);
      } else ok(label);
    }
    if (bu.currency) await checkUnitRates(base, bu, hit);
  }
  const extra = units.filter((u) => !BUSINESS_UNITS.some((b) => b.code === u.code));
  for (const u of extra) warn(`business unit ${u.code} ("${u.companyName}") isn't a Stabyl company: set Consolidate off unless it belongs in the group`);
}

// A foreign-currency business unit's average and closing rate must be one month's, worked out from
// the consolidation company's daily rates (the console's rate history), and that month no older
// than last month. BC fills in the rate in force when a business unit is created: that placeholder
// matches no month. Only warnings: a person sets the rates (POST /api/v1/consolidation/rates).
async function checkUnitRates(base, bu, hit) {
  const fix = `POST /api/v1/consolidation/rates { "month": "YYYY-MM" } before consolidating`;
  const inc = Number(hit.incomeCurrencyFactor);
  const bal = Number(hit.balanceCurrencyFactor);
  const ran = hit.lastRun && hit.lastRun !== "0001-01-01" ? `; last consolidated ${hit.lastRun}` : "";
  if (!(inc > 0) || !(bal > 0)) return warn(`${bu.code} has no average / closing rate yet: ${fix}`);
  const rates = await all(`${base}/exchangeRates?${filter(eq("currencyCode", bu.currency))}&$select=startingDate,exchangeRateAmount,relationalExchangeRateAmount`);
  const hitMonth = ratesMonthOf(rates, inc, bal);
  const shown = `average ${inc}, closing ${bal} ${bu.currency} per ${GROUP_COMPANY.lcy}`;
  if (!hitMonth) return warn(`${bu.code} rates (${shown}) are no month's average and closing rate in ${GROUP_COMPANY.name}'s daily rates, e.g. the rate BC filled in when the unit was created: ${fix}`);
  const now = new Date();
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  if (hitMonth.month < lastMonth) return warn(`${bu.code} rates are ${hitMonth.month}'s (${shown}): set the month you consolidate next with ${fix}${ran}`);
  ok(`${bu.code} rates are ${hitMonth.month}'s: ${shown}${ran}`);
}

// Financial statements (G/L Account Categories → BC's standard financial reports)
const STATEMENT_REPORTS = [
  ["balanceSheetReport", "Balance Sheet"],
  ["incomeStatementReport", "Income Statement"],
  ["cashFlowReport", "Cash Flow"],
  ["retainedEarningsReport", "Retained Earnings"],
];

async function setUpStatements(base, glsId, accounts, summary, lines = STATEMENT_LINES) {
  const missing = (m) => {
    summary.missing++;
    warn(m);
  };
  let cats;
  try {
    cats = await all(`${base}/accountCategories`);
  } catch (e) {
    if (e.status !== 404) throw e;
    summary.problems++;
    return bad("financial statement lines need extension 1.0.0.13: npm run bc:publish (docs/BC-SETUP.md step 4)");
  }
  const action = (name) => bcCall(`${base}/generalLedgerSetups(${glsId})/Microsoft.NAV.${name}`, { method: "POST" });
  if (!cats.length) {
    if (!write) return missing("no G/L account categories: run setup to create BC's standard tree and the Stabyl lines");
    await action("initializeAccountCategories");
    cats = await all(`${base}/accountCategories`);
    add(`BC's standard G/L account categories (${cats.length})`);
  }

  // Index categories by their path of descriptions from the top level ("Assets / Current Assets / Cash")
  const byEntry = new Map(cats.map((c) => [c.entryNo, c]));
  const pathOf = (c) => (c.parentEntryNo && byEntry.has(c.parentEntryNo) ? [...pathOf(byEntry.get(c.parentEntryNo)), c.description] : [c.description]);
  const byPath = new Map(cats.map((c) => [pathOf(c).join(" / "), c]));
  let changed = 0;

  const lineEntry = new Map(); // line name → entryNo
  const placed = new Map(); // parent entryNo → Stabyl lines under it, in declared order
  const held = new Set(accounts.map((a) => a.no));
  for (const line of lines) {
    if (!line.accounts.some((no) => held.has(no))) continue; // no account of this company is on the line
    const parentKey = line.parent.join(" / ");
    const parent = byPath.get(parentKey);
    if (!parent) {
      summary.problems++;
      bad(`G/L account category "${parentKey}" is missing: restore it on the G/L Account Categories page (BC's standard tree)`);
      continue;
    }
    const key = `${parentKey} / ${line.name}`;
    let cat = byPath.get(key);
    if (!cat) {
      if (!write) {
        missing(`statement line ${key}`);
        continue;
      }
      const after = line.after ? byPath.get(`${parentKey} / ${line.after}`) : null;
      cat = await bcCall(`${base}/accountCategories`, { method: "POST", body: { parentEntryNo: parent.entryNo, description: line.name, cashFlow: line.cashFlow || "none", insertAfterEntryNo: after?.entryNo || 0 } });
      byPath.set(key, cat);
      byEntry.set(cat.entryNo, cat);
      changed++;
      summary.added++;
      add(`statement line ${key}${line.cashFlow ? ` (cash flow: ${line.cashFlow})` : ""}`);
    } else if (line.cashFlow && cat.cashFlow !== line.cashFlow) {
      if (!write) missing(`statement line ${key} has cash flow ${cat.cashFlow}, Stabyl expects ${line.cashFlow}`);
      else {
        await bcCall(`${base}/accountCategories(${cat.id})`, { method: "PATCH", body: { cashFlow: line.cashFlow }, headers: { "If-Match": "*" } });
        changed++;
        summary.added++;
        add(`statement line ${key}: cash flow ${cat.cashFlow} → ${line.cashFlow}`);
      }
    }
    lineEntry.set(line.name, cat.entryNo);
    if (!line.standard) {
      if (!placed.has(parent.entryNo)) placed.set(parent.entryNo, []);
      placed.get(parent.entryNo).push({ line, entryNo: cat.entryNo });
    }
  }

  // Order the lines under each parent: the report prints them in this order. Stabyl lines go
  // first (or right after `after`), BC's standard ones keep their relative order after them.
  if (placed.size) {
    const fresh = await all(`${base}/accountCategories?$select=id,entryNo,parentEntryNo,description,sequenceNo`);
    let moved = 0;
    for (const [parentNo, ours] of placed) {
      const kids = fresh.filter((c) => c.parentEntryNo === parentNo).sort((a, b) => a.sequenceNo - b.sequenceNo);
      const mine = new Set(ours.map((o) => o.entryNo));
      const order = kids.filter((c) => !mine.has(c.entryNo));
      let front = 0;
      for (const { line, entryNo } of ours) {
        const cat = kids.find((c) => c.entryNo === entryNo);
        // `after` may be a line this company doesn't have: fall back along its own `after`
        let after = line.after;
        let at = -1;
        while (after && (at = order.findIndex((c) => c.description === after)) < 0) after = lines.find((l) => l.name === after)?.after;
        if (at >= 0) order.splice(at + 1, 0, cat);
        else order.splice(front++, 0, cat);
      }
      for (const [i, c] of order.entries()) {
        const seq = (i + 1) * 10000;
        if (c.sequenceNo === seq) continue;
        moved++;
        if (write) await bcCall(`${base}/accountCategories(${c.id})`, { method: "PATCH", body: { sequenceNo: seq }, headers: { "If-Match": "*" } });
      }
    }
    if (moved && write) {
      changed++;
      summary.added++;
      add(`${moved} statement line(s) put in report order`);
    } else if (moved) missing(`${moved} statement line(s) out of report order`);
  }

  // Assign each Stabyl posting account to its line (re-read: setup may just have created accounts)
  const glRows = new Map((await all(`${base}/glAccounts?$select=id,number,accountType,accountSubcategoryEntryNo,accountSubcategory`)).map((a) => [a.number, a]));
  let assigned = 0;
  let unassigned = 0;
  for (const a of accounts) {
    if (a.type !== "Posting") continue;
    const line = lines.find((l) => l.accounts.includes(a.no));
    if (!line) {
      summary.problems++;
      bad(`G/L account ${a.no} ${a.name} is on no statement line: add it to STATEMENT_LINES in server/domain.js`);
      continue;
    }
    const want = lineEntry.get(line.name);
    const hit = glRows.get(a.no);
    if (!hit || !want) continue; // missing account or line: already reported
    if (hit.accountSubcategoryEntryNo === want) continue;
    if (!write) {
      unassigned++;
      continue;
    }
    await bcCall(`${base}/glAccounts(${hit.id})`, { method: "PATCH", body: { accountSubcategoryEntryNo: want }, headers: { "If-Match": "*" } });
    assigned++;
    changed++;
  }
  if (unassigned) missing(`${unassigned} G/L account(s) not on their statement line`);
  if (assigned) {
    summary.added += assigned;
    add(`${assigned} G/L account(s) assigned to their statement line`);
  }
  ok(`${accounts.filter((a) => a.type === "Posting").length} G/L accounts checked against ${lines.length} statement lines`);

  // The four standard reports: regenerate their rows from the categories and set them ACTIVE
  const reportState = async () => {
    const [setup] = await all(`${base}/generalLedgerSetups`);
    const reports = new Map((await all(`${base}/financialReports`)).map((r) => [r.name, r]));
    return STATEMENT_REPORTS.map(([field, label]) => ({ label, name: setup[field], report: reports.get(setup[field]) }));
  };
  const notActive = (s) => !s.report || s.report.status !== "ACTIVE" || s.report.rowDefinitionStatus !== "ACTIVE" || s.report.columnDefinitionStatus !== "ACTIVE";
  // With View by = Default, a report shows the period type in General Ledger Setup. BC's initial
  // value is Day, so Net Change covers only the work date and the Income Statement looks empty.
  const [glsNow] = await all(`${base}/generalLedgerSetups`);
  if (glsNow.financialReportPeriodType === "Month") ok("financial reports show a month by default");
  else if (!write) missing(`financial reports show a ${glsNow.financialReportPeriodType} by default (Net Change covers only that): run setup to make it Month`);
  else {
    await bcCall(`${base}/generalLedgerSetups(${glsId})`, { method: "PATCH", body: { financialReportPeriodType: "Month" }, headers: { "If-Match": "*" } });
    summary.added++;
    add(`financial reports show a month by default (was ${glsNow.financialReportPeriodType})`);
  }

  let state = await reportState();
  if (write && (changed || state.some(notActive))) {
    await action("generateFinancialReports");
    add("financial reports regenerated from the statement lines");
    state = await reportState();
  }
  for (const s of state) {
    if (!s.report) missing(`${s.label} financial report not created yet`);
    else if (notActive(s)) {
      const st = `${s.report.status || "no status"}; rows ${s.report.rowDefinitionStatus || "none"}, columns ${s.report.columnDefinitionStatus || "none"}`;
      if (write) {
        summary.problems++;
        bad(`${s.label} report ${s.name} is not ACTIVE (${st})`);
      } else missing(`${s.label} report ${s.name} is not ACTIVE (${st}): run setup`);
    } else ok(`${s.label} report ${s.name} is ACTIVE (rows ${s.report.rowDefinition}, columns ${s.report.columnDefinition})`);
  }
}

// Accounting periods: the financial reports' Net Change columns take their period from them, so
// with none every Income Statement line shows nothing. Calendar years of 12 monthly periods,
// through the end of next year (as BC's Create Fiscal Year).
async function setUpFiscalYears(base, glsId, guid, summary) {
  const periods = await all(`api/v2.0/companies(${guid})/accountingPeriods?$select=startingDate,newFiscalYear,closed`);
  const target = `${new Date().getUTCFullYear() + 1}-12-31`;
  const last = periods.map((p) => p.startingDate).sort().at(-1);
  const years = () => periods.filter((p) => p.newFiscalYear).map((p) => p.startingDate.slice(0, 4));
  if (last && last > target) return ok(`accounting periods: fiscal years ${years().join(", ")}`);
  const what = periods.length ? `accounting periods end ${last}` : "no accounting periods: financial reports show no net change";
  if (!write) {
    summary.missing++;
    return warn(`${what}; run setup to create calendar fiscal years through ${target}`);
  }
  // A failure here is reported and the set-up goes on: dimensions, currencies and batches don't need periods
  try {
    await bcCall(`${base}/generalLedgerSetups(${glsId})/Microsoft.NAV.createFiscalYears`, { method: "POST" });
  } catch (e) {
    summary.problems++;
    return bad(`${what}, and creating them failed: ${e.message}. Create them in BC (Accounting Periods → Create Year: 12 periods of 1M from ${target.slice(0, 4) - 1}-01-01, then again for ${target.slice(0, 4)}), then run setup again.`);
  }
  periods.splice(0, periods.length, ...(await all(`api/v2.0/companies(${guid})/accountingPeriods?$select=startingDate,newFiscalYear,closed`)));
  summary.added++;
  add(`calendar fiscal years with monthly periods: ${years().join(", ")}`);
}

// Binary Stream MEM is an environment-level extension; read it through the automation API.
async function checkMem(companyGuid) {
  const res = await bcFetch(`api/microsoft/automation/v2.0/companies(${companyGuid})/extensions`);
  if (res.status === 401 || res.status === 403) return warn("can't read installed extensions to check for MEM (give the app D365 AUTOMATION)");
  if (!res.ok) return warn(`can't check for MEM: extensions lookup returned ${res.status}`);
  const mem = (res.data?.value || []).filter((e) => e.isInstalled !== false && /binary\s*stream/i.test(e.publisher || ""));
  if (mem.length) for (const e of mem) ok(`Binary Stream: ${e.displayName}${e.versionMajor != null ? ` v${e.versionMajor}.${e.versionMinor}` : ""} installed`);
  else if (bcConfig.requireMem) warn("BC_REQUIRE_MEM is set but no Binary Stream extension is installed (docs/BC-SETUP.md step 2b)");
  else warn("Binary Stream MEM not installed in this environment (docs/BC-SETUP.md step 2b)");
}

async function main() {
  console.log(`\nStabyl → Business Central ${cmd} (${bcConfig.environment})\n`);
  const missing = missingLiveSettings();
  if (missing.length) {
    bad(`Set ${missing.join(", ")} in .env (copy .env.example). See docs/BC-SETUP.md.`);
    process.exit(1);
  }

  await getToken();
  ok(`Entra ID token for app ${bcConfig.clientId}`);

  const bc = await listCompanies();
  ok(`environment reachable: ${bc.length} compan${bc.length === 1 ? "y" : "ies"} (${bc.map((c) => c.name).join(", ")})`);
  const ids = await resolveCompanies();
  for (const c of COMPANIES) ok(`${c.id} → "${bcConfig.companies[c.id]}" (${ids[c.id]})`);
  const groupCo = await resolveGroupCompany();
  if (!consolidationOn()) warn("consolidation off (BC_COMPANY_STABYL_GROUP=off)");
  else if (groupCo) ok(`${GROUP_COMPANY.id} → "${groupCo.name}" (${groupCo.id}), the consolidation company`);

  const probe = await bcFetch(`${customApiPath()}/companies(${ids[COMPANIES[0].id]})/journalBatches?$top=1`);
  if (probe.status === 404) {
    bad(`custom API ${customApiPath()} not found: publish the extension in bc-extension/ (docs/BC-SETUP.md step 4)`);
    process.exit(1);
  }
  if (!probe.ok) throw new BcError(`custom API probe failed (${probe.status}): ${JSON.stringify(probe.data).slice(0, 300)}`, probe.status);
  ok(`custom API ${customApiPath()} is published`);

  await checkMem(ids[COMPANIES[0].id]);

  const only = opt("company");
  let problems = 0;
  let missingCount = 0;
  for (const c of COMPANIES) {
    if (typeof only === "string" && only !== c.id) continue;
    console.log(`\n${c.id} – ${c.name}`);
    const s = await setUpCompany(c, ids[c.id]);
    problems += s.problems;
    missingCount += s.missing;
  }

  if (consolidationOn() && (typeof only !== "string" || only === GROUP_COMPANY.id)) {
    console.log(`\n${GROUP_COMPANY.id} – ${GROUP_COMPANY.name} (consolidation)`);
    if (!groupCo) {
      problems++;
      bad(`no company "${bcConfig.groupCompany}" in ${bcConfig.environment}: create ${GROUP_COMPANY.name} with no sample data (docs/BC-SETUP.md step 2c), or set BC_COMPANY_STABYL_GROUP to its name, or to off`);
    } else {
      const s = await setUpCompany({ ...GROUP_COMPANY, group: true }, groupCo.id, { bcCompanies: bc, ids });
      problems += s.problems;
      missingCount += s.missing;
    }
  }

  console.log("");
  if (problems) bad(`${problems} problem(s) need fixing in Business Central before posting`);
  if (!write && missingCount) warn(`${missingCount} item(s) missing: run npm run bc:setup`);
  if (!problems && (write || !missingCount)) ok("ready: set BC_MODE=live and start the server");
  process.exit(problems ? 1 : 0);
}

main().catch((e) => {
  bad(e.message);
  if (e.entra) {
    console.log("    Check BC_TENANT_ID, BC_CLIENT_ID and BC_CLIENT_SECRET (the secret value, not its id; secrets expire).");
  } else if (e.status === 401 || e.status === 403) {
    console.log("    The app has a token but Business Central refused it: add the app on the Microsoft Entra Applications page in BC,");
    console.log("    set State = Enabled, assign D365 AUTOMATION + STABYL POSTING, and grant admin consent (docs/BC-SETUP.md step 3).");
  }
  process.exit(1);
});
