// Control registry, keyed-in statements and saved control runs with sign-off.
// Everything here works on a state object passed in, so it can be tested without the store.
import { context, controlSettings, DEFAULT_CONTROL_SETTINGS, isDate, num, r2, today } from "./lib.js";
import * as otc from "./otc.js";
import * as recon from "./recon.js";
import * as matching from "./matching.js";
import * as bridgeInvoice from "./bridgeInvoice.js";
import * as tax from "./tax.js";

export { context, controlSettings, DEFAULT_CONTROL_SETTINGS };

// OTC guide §13, in the guide's order
export const CONTROLS = [
  { id: "otc.client_funds", name: "Client funds", frequency: "daily", run: otc.clientFunds, test: "Settyl client naira (10130 settlement, 10140 Wema, 10141 Providus, 11110 in transit at KongaPay; HOLDER = CLIENT) vs Stabyl Payments 21010 vs platform unconverted deposits; Wema and Providus vs their bank statements; Wema and Providus receipts swept to 10130, and KongaPay-direct receipts credited to it, by the next business day", pass_condition: "All three equal in NGN after C4", statements: ["PLATFORM_UNCONVERTED", "KONGAPAY", "BANK"] },
  { id: "otc.settyl_own_money", name: "Settyl own money", frequency: "daily", run: otc.settylOwnMoney, test: "10131 (OWN) vs facility drawdowns, pre-funded trades and unremitted margin", pass_condition: "Explained in full; no borrowed money in 10130" },
  { id: "otc.intercompany", name: "Intercompany", frequency: "daily", run: otc.intercompany, test: "Settyl's 13011/13012 vs Stabyl Payments' 13013/13014 (MEM IC reconciliation), and any intercompany document posted on one side only", pass_condition: "Equal in NGN" },
  { id: "otc.payout_liability", name: "Payout liability", frequency: "daily", run: otc.payoutLiability, test: "21020 (and 21022 / 21023 for EUR / GBP) vs Bridge, Augustus, IFX, Mercury and LP pending-payout lists", pass_condition: "Equal in USD", statements: ["PENDING_PAYOUTS"] },
  { id: "otc.lp", name: "LP", frequency: "daily", run: otc.lp, test: "11510 (11511 / 11512 for EUR / GBP), 11520 and 21510 vs LP confirmations and statements", pass_condition: "Matched by ticket", statements: ["LP_STATEMENT"] },
  { id: "otc.desk_wallets", name: "Desk and wallets", frequency: "daily", run: otc.deskAndWallets, test: "10310 vs Stabyl Pro desk ledger; 10321–10323 and 10340 vs on-chain balances, by hot and treasury wallet", pass_condition: "Equal by asset", statements: ["DESK_LEDGER", "WALLET"] },
  { id: "otc.bridge", name: "Bridge", frequency: "daily", run: otc.bridge, test: "10330 vs Bridge statement; fees accrued to 50130 / 20120 vs the order form; 20120 open by month", pass_condition: "Equal; fees on the order form; every closed month invoiced", statements: ["BRIDGE_BALANCE"] },
  { id: "otc.augustus", name: "Augustus", frequency: "daily", run: otc.augustus, test: "10450 (Stabyl Payments' deposit account) and 10451 (FBO programme) vs Augustus statements, the FBO statement's virtual accounts adding up to it; the Aggregate Daily Balance vs the USD 2M minimum over the last 31 days; statement differences still open 30 days after the statement", pass_condition: "Equal; never 10 days in a row below the minimum; every difference reported within 30 days", statements: ["AUGUSTUS"] },
  { id: "otc.margin_remittance", name: "Margin remittance", frequency: "daily", run: otc.marginRemittance, test: "C4 amount vs C3 margin for the day", pass_condition: "Equal; none of Stabyl's margin left in Settyl's client funds" },
  { id: "otc.facility", name: "Facility", frequency: "daily", run: otc.facility, test: "25010 and 25020 vs KongaPay facility statement; 25010 holds the facility (P0); the month's P6 + P6I vs KongaPay's interest charge; pre-funded trades vs 11010", pass_condition: "Equal", statements: ["FACILITY"] },
  { id: "otc.execution_variance", name: "Execution variance", frequency: "daily", run: otc.executionVariance, test: "40190 by route, LP/Maker and day, in bps of USD volume", pass_condition: "Alert above the agreed threshold" },
  { id: "otc.route_margin", name: "Route margin", frequency: "daily", run: otc.routeMargin, test: "(40110 + 40120 + 40130 − 40190 − 50110 to 50160 − 50180 agent commission) ÷ USD volume, by ROUTE and RAIL. The Bridge minimum's shortfall (BM, 50130) is a fixed commitment: shown apart with the margin after it, not in the bps", pass_condition: "Tracked against the pricing model" },
  { id: "otc.bridge_invoice", name: "Bridge invoice", frequency: "monthly", run: bridgeInvoice.control, test: "Bridge's invoice vs its transaction history (counts, volumes, OUSD credit) and the order form (rates, minimum); 20120 accrued vs invoiced", pass_condition: "Nothing overbilled; invoice posted (BI); minimum shortfall accrued" },
  { id: "tax.lines", name: "Tax lines", frequency: "monthly", run: tax.taxLinesControl, test: "In the month: every carved-out tax line (GST/HST, VAT) still matches its base at the code's rate, every WHT line matches the gross it names, and no line posts to a tax account (11950–11970, 20150–20170) without a tax code. BC's side: Tax → Reconcile with BC (tax entries and WHT balances)", pass_condition: "No drift; every line on a tax account is on the tax report" },
  { id: "otc.fixed_cost_allocation", name: "Fixed-cost allocation", frequency: "monthly", run: otc.fixedCostAllocation, test: "Settlement fee (C5, or the fee at C4), P7 recharging the month's P6 + P6I, Stabyl, Inc.'s recharge, markups inside their agreed ranges, and the C5T true-up in December", pass_condition: "Posted before month-end close" },
  { id: "otc.fx_sanity", name: "FX sanity", frequency: "daily", run: otc.fxSanity, test: "79010 with PRODUCT = OTC", pass_condition: "Close to zero; investigate any material balance" },
  { id: "otc.payout_ageing", name: "Payout ageing", frequency: "daily", run: otc.payoutAgeing, test: "21020 – 21023 items older than T+2", pass_condition: "Investigate and resolve" },
  { id: "otc.payout_coverage", name: "Payout coverage", frequency: "daily", run: otc.payoutCoverage, test: "Each trade's open 21020 – 21023 vs what backs it: naira its C3 committed and not yet paid out, desk naira (10310), stablecoin, USD at the rails, LP receivables. Shortfalls vs Stabyl's own spare USD (10220, 10330, 10350, 10450). Backing isn't legal safeguarding", pass_condition: "Own spare USD covers every shortfall; alert when a trade is short by more than the limit" },
];

export const GROUPS = {
  "otc-daily": CONTROLS.filter((c) => c.frequency === "daily").map((c) => c.id),
  "otc-monthly": CONTROLS.filter((c) => c.frequency === "monthly").map((c) => c.id),
  otc: CONTROLS.map((c) => c.id),
};

const fail = (status, message) => Object.assign(new Error(message), { status });
const checkDate = (d, name = "as_of") => {
  if (d !== undefined && !isDate(d)) throw fail(400, `${name} must be YYYY-MM-DD`);
  return d || today();
};

export const catalog = () => CONTROLS.map(({ run, ...c }) => ({ ...c, groups: Object.keys(GROUPS).filter((g) => GROUPS[g].includes(c.id)) }));

export function runOne(state, id, { asOf, inLedger, options = {} } = {}) {
  const def = CONTROLS.find((c) => c.id === id);
  if (!def) throw fail(404, `Unknown control ${id}`);
  return def.run(context(state, { asOf: checkDate(asOf), inLedger }), def, options);
}

export function runGroup(state, group, { asOf, inLedger } = {}) {
  const ids = GROUPS[group];
  if (!ids) throw fail(404, `Unknown control group ${group} (${Object.keys(GROUPS).join(", ")})`);
  const date = checkDate(asOf);
  const cx = context(state, { asOf: date, inLedger });
  const results = ids.map((id) => {
    const def = CONTROLS.find((c) => c.id === id);
    try {
      return def.run(cx, def);
    } catch (e) {
      return { id, name: def.name, frequency: def.frequency, as_of: date, status: "error", pass: false, exceptions: 1, rows: [], error: e.message };
    }
  });
  return { group, as_of: date, results, passed: results.filter((r) => r.pass).length, total: results.length };
}

// ── Saved runs and sign-off ──────────────────────────────────────────────────────────────────
// A run is the record of a day's results. Sign-off is by someone other than the person who ran
// it when maker-checker is on. Exceptions need a note.
export function saveRun(state, group, { asOf, inLedger, actor }) {
  const out = runGroup(state, group, { asOf, inLedger });
  state.controlRuns ||= [];
  state.seq.controlRun = (state.seq.controlRun || 0) + 1;
  const run = { id: `CTL-${String(state.seq.controlRun).padStart(5, "0")}`, ...out, run_at: new Date().toISOString(), run_by: actor, signoff: null };
  state.controlRuns.unshift(run);
  return run;
}

export function listRuns(state, { group, asOf } = {}) {
  return (state.controlRuns || []).filter((r) => (!group || r.group === group) && (!asOf || r.as_of === asOf)).map(({ results, ...r }) => ({ ...r, exceptions: results.reduce((s, x) => s + (x.exceptions || 0), 0) }));
}

export function getRun(state, id) {
  const run = (state.controlRuns || []).find((r) => r.id === id);
  if (!run) throw fail(404, `Control run ${id} not found`);
  return run;
}

// The latest saved run for a date, or a fresh one (not saved) when there is none
export function latest(state, group, { asOf, inLedger } = {}) {
  const date = checkDate(asOf);
  const saved = (state.controlRuns || []).find((r) => r.group === group && r.as_of === date);
  return saved ? { ...saved, saved: true } : { ...runGroup(state, group, { asOf: date, inLedger }), saved: false, signoff: null };
}

export function signOff(state, id, { actor, note }) {
  const run = getRun(state, id);
  if (run.signoff) throw fail(409, `${id} was signed off by ${run.signoff.by} at ${run.signoff.at}`);
  if (state.settings?.makerChecker && actor === run.run_by) throw fail(403, `Maker-checker: ${actor} ran these controls, so someone else signs them off`);
  const exceptions = run.results.reduce((s, r) => s + (r.exceptions || 0), 0);
  if (exceptions && !String(note || "").trim()) throw fail(400, `${exceptions} exception(s) in this run: say in the note what was done about them`);
  run.signoff = { by: actor, at: new Date().toISOString(), note: String(note || "").trim() || null, exceptions };
  return run;
}

// ── Statements ───────────────────────────────────────────────────────────────────────────────
// The outside side of each reconciliation, keyed in (or uploaded as CSV items) per source and date.
export const STATEMENT_TYPES = {
  PLATFORM_UNCONVERTED: { label: "Platform unconverted deposits", currency: "NGN", sources: ["PLATFORM"], control: "otc.client_funds" },
  PENDING_PAYOUTS: { label: "Pending payouts", currency: "USD", sources: ["BRIDGE", "AUGUSTUS", "IFX", "MERCURY", "LP01…LP99", "LP01:EUR / LP01:GBP (an LP's EUR / GBP list)", "BRIDGE:GBP (Bridge's GBP list)"], items: true, control: "otc.payout_liability" },
  LP_STATEMENT: { label: "LP confirmation / statement (net owed to Stabyl)", currency: "USD", sources: ["LP01…LP99", "LP01:EUR / LP01:GBP (what it owes in EUR / GBP)"], items: true, control: "otc.lp" },
  DESK_LEDGER: { label: "Stabyl Pro desk ledger (NGN)", currency: "NGN", sources: ["STABYLPRO"], control: "otc.desk_wallets" },
  WALLET: { label: "On-chain wallet balance", currency: null, sources: ["wallet name or address"], account: true, control: "otc.desk_wallets" },
  BRIDGE_BALANCE: { label: "Bridge statement (USD)", currency: "USD", sources: ["BRIDGE"], control: "otc.bridge" },
  AUGUSTUS: { label: "Augustus statement (USD): 10450 deposit account, or 10451 FBO with its virtual accounts as items", currency: "USD", sources: ["AUGUSTUS"], account: true, items: true, control: "otc.augustus" },
  FACILITY: { label: "KongaPay facility statement", currency: "NGN", sources: ["KONGAPAY"], interest: true, control: "otc.facility" },
  KONGAPAY: { label: "KongaPay account statement (Settyl)", currency: "NGN", sources: ["KONGAPAY"], account: true, control: "otc.client_funds" },
  BANK: { label: "Settyl NGN collection bank statement (Wema, Providus)", currency: "NGN", sources: ["WEMA", "PROVIDUS"], account: true, control: "otc.client_funds" },
};
const WALLET_ACCOUNT_ASSET = Object.fromEntries(otc.WALLET_ACCOUNTS.map((w) => [w.account, w.asset]));
const KONGAPAY_ACCOUNTS = ["10130", "10131"];

export function addStatement(state, body, actor) {
  const b = body || {};
  const spec = STATEMENT_TYPES[b.type];
  if (!spec) throw fail(400, `type must be one of ${Object.keys(STATEMENT_TYPES).join(", ")}`);
  if (!isDate(b.as_of)) throw fail(400, "as_of is required (YYYY-MM-DD)");
  if (b.type === "WALLET" && !WALLET_ACCOUNT_ASSET[b.account]) throw fail(400, `account must be one of ${Object.keys(WALLET_ACCOUNT_ASSET).join(", ")}`);
  if (b.type === "KONGAPAY" && !KONGAPAY_ACCOUNTS.includes(String(b.account))) throw fail(400, "account must be 10130 (settlement) or 10131 (manual settlement)");
  if (b.type === "BANK" && !otc.BANK_ACCOUNTS[String(b.account)]) throw fail(400, "account must be 10140 (Wema) or 10141 (Providus)");
  if (b.type === "AUGUSTUS" && !otc.AUGUSTUS_STATEMENT_ACCOUNTS[String(b.account)]) throw fail(400, "account must be 10450 (deposit account) or 10451 (FBO programme)");
  // Default only a single fixed source (a pattern such as "LP01…LP99" must be given); a wallet defaults to its account.
  const fixed = spec.sources.length === 1 && /^[A-Z0-9_-]+$/.test(spec.sources[0]) ? spec.sources[0] : b.type === "WALLET" ? String(b.account) : b.type === "BANK" ? otc.BANK_ACCOUNTS[String(b.account)] : "";
  const source = String(b.source || fixed).trim().toUpperCase();
  if (!source) throw fail(400, `source is required (${spec.sources.join(", ")})`);
  if (b.type === "PENDING_PAYOUTS" && !/^(BRIDGE(:GBP)?|AUGUSTUS|IFX|MERCURY|LP\d{2}(:(EUR|GBP))?)$/.test(source)) throw fail(400, "source must be BRIDGE (BRIDGE:GBP for its GBP list), AUGUSTUS, IFX, MERCURY or an LP code (LP01…LP99, or LP01:EUR / LP01:GBP for an LP's EUR / GBP list)");
  if (b.type === "LP_STATEMENT" && !/^LP\d{2}(:(EUR|GBP))?$/.test(source)) throw fail(400, "source must be an LP code (LP01…LP99, or LP01:EUR / LP01:GBP)");
  const items = Array.isArray(b.items) ? b.items.map((i) => ({ ref: String(i.ref ?? "").trim(), amount: r2(num(i.amount)) })).filter((i) => i.ref) : [];
  if (b.items && !spec.items) throw fail(400, `${b.type} doesn't take items`);
  if (items.some((i) => !Number.isFinite(i.amount))) throw fail(400, "every item needs a numeric amount");
  // With items and no balance, the balance is their total
  const balance = b.balance === undefined || b.balance === null || b.balance === "" ? (items.length ? r2(items.reduce((s, i) => s + i.amount, 0)) : NaN) : r2(num(b.balance));
  if (!Number.isFinite(balance)) throw fail(400, "balance is required (a number)");
  if (items.length && Math.abs(r2(items.reduce((s, i) => s + i.amount, 0)) - balance) > 0.005) throw fail(400, `items total ${r2(items.reduce((s, i) => s + i.amount, 0))}, not the balance ${balance}`);
  state.statements ||= [];
  state.seq.statement = (state.seq.statement || 0) + 1;
  const st = {
    id: `STM-${String(state.seq.statement).padStart(5, "0")}`,
    type: b.type,
    source,
    as_of: b.as_of,
    currency: b.type === "WALLET" ? WALLET_ACCOUNT_ASSET[b.account] : spec.currency,
    balance,
    ...(spec.interest ? { interest: r2(num(b.interest)) } : {}),
    // KongaPay facility: the month's interest charged to date (checked against P6 + P6I)
    ...(spec.interest && b.interest_charged !== undefined && b.interest_charged !== null && b.interest_charged !== "" ? { interest_charged: r2(num(b.interest_charged)) } : {}),
    ...(spec.account ? { account: String(b.account) } : {}),
    ...(items.length ? { items } : {}),
    reference: b.reference ? String(b.reference).slice(0, 120) : null,
    entered_by: actor,
    entered_at: new Date().toISOString(),
  };
  // A second statement for the same source and date replaces the first
  const key = (s) => `${s.type}|${s.source}|${s.account || ""}|${s.as_of}`;
  const replaced = state.statements.filter((s) => key(s) === key(st)).map((s) => s.id);
  state.statements = [st, ...state.statements.filter((s) => key(s) !== key(st))];
  return { ...st, replaced };
}

export function listStatements(state, { asOf, type } = {}) {
  return (state.statements || []).filter((s) => (!asOf || s.as_of === asOf) && (!type || s.type === type));
}

export function deleteStatement(state, id) {
  const before = (state.statements || []).length;
  state.statements = (state.statements || []).filter((s) => s.id !== id);
  if (state.statements.length === before) throw fail(404, `Statement ${id} not found`);
  return { id, deleted: true };
}

// What the reconciliations need keyed for a date, and what is there
export function statementsNeeded(state, { asOf, inLedger } = {}) {
  const date = checkDate(asOf);
  const run = runGroup(state, "otc-daily", { asOf: date, inLedger });
  const need = [];
  const have = (type, source, account) => (state.statements || []).find((s) => s.type === type && s.as_of === date && (!source || s.source === source) && (!account || s.account === account));
  const r = (id) => run.results.find((x) => x.id === id);
  need.push({ type: "PLATFORM_UNCONVERTED", source: "PLATFORM" });
  // The source is the row's rec key after the type: "LP01", or "LP01:EUR" for a EUR list
  const srcOf = (x, type) => String(x.rec || "").slice(type.length + 1);
  for (const x of r("otc.payout_liability")?.rows || []) if (x.rec) need.push({ type: "PENDING_PAYOUTS", source: srcOf(x, "PENDING_PAYOUTS") });
  for (const x of r("otc.lp")?.rows || []) if (x.status !== "info") need.push({ type: "LP_STATEMENT", source: srcOf(x, "LP_STATEMENT") });
  need.push({ type: "DESK_LEDGER", source: "STABYLPRO" });
  for (const w of otc.WALLET_ACCOUNTS) need.push({ type: "WALLET", account: w.account, source: null });
  need.push({ type: "BRIDGE_BALANCE", source: "BRIDGE" }, { type: "FACILITY", source: "KONGAPAY" });
  for (const a of KONGAPAY_ACCOUNTS) need.push({ type: "KONGAPAY", source: "KONGAPAY", account: a });
  // Wema and Providus, once in use: the client-funds control shows a row for each
  for (const x of r("otc.client_funds")?.rows || []) {
    const a = /^BANK:(\d+)$/.exec(x.rec || "")?.[1];
    if (a) need.push({ type: "BANK", source: otc.BANK_ACCOUNTS[a], account: a });
  }
  return { as_of: date, needed: need.map((n) => ({ ...n, label: STATEMENT_TYPES[n.type].label, keyed: have(n.type, n.source, n.account)?.id || null })) };
}

// ── Reconciling items ────────────────────────────────────────────────────────────────────────
export const RECON_CATEGORIES = recon.CATEGORIES;
export const listReconItems = recon.listItems;
export const addReconItem = recon.addItem;
export const clearReconItem = recon.clearItem;
export const deleteReconItem = recon.deleteItem;

// ── Transaction matching ─────────────────────────────────────────────────────────────────────
export const MATCHED_ACCOUNTS = matching.MATCHED_ACCOUNTS;
const matched = (company, account) => matching.matchedAccount(company, account) || (() => { throw fail(404, `${company} ${account} is not reconciled line by line`); })();

// An import with a closing balance also keys that balance as the account's statement for the
// last day of the import, so the reconciliation and the matching use the same figure.
export function importStatementLines(state, body, actor) {
  const { import: imp, matched_account: m } = matching.importLines(state, body, actor);
  let statement = null;
  if (imp.closing != null) {
    const source = m.statement.type === "WALLET" ? imp.source : m.source;
    statement = addStatement(state, { type: m.statement.type, as_of: imp.period_to, source, account: m.statement.account, balance: imp.closing, reference: `Closing balance from ${imp.id}` }, actor);
  }
  return { ...imp, statement };
}
export const matchingView = (state, company, account, { asOf, inLedger } = {}) => matching.view(state, context(state, { asOf: checkDate(asOf), inLedger }), matched(company, account));
export const autoMatch = (state, company, account, { asOf, inLedger, actor } = {}) => matching.autoMatch(state, context(state, { asOf: checkDate(asOf), inLedger }), matched(company, account), actor);
export function manualMatch(state, body, { asOf, inLedger, actor } = {}) {
  const m = matched(body?.company, body?.account);
  return matching.match(state, context(state, { asOf: checkDate(asOf), inLedger }), m, body, actor);
}
export const unmatch = matching.unmatch;
export const deleteStatementImport = matching.deleteImport;

// ── Bridge invoices: transaction history, invoices and their reconciliation ──────────────────
export const importBridgeActivity = bridgeInvoice.importActivity;
export const listBridgeActivity = bridgeInvoice.listActivity;
export const deleteBridgeActivity = bridgeInvoice.deleteActivity;
export const addBridgeInvoice = bridgeInvoice.addInvoice;
export const listBridgeInvoices = bridgeInvoice.listInvoices;
export const bridgeInvoiceFor = bridgeInvoice.invoiceFor;
export const deleteBridgeInvoice = bridgeInvoice.deleteInvoice;
export const bridgeLedger = bridgeInvoice.bridgeLedger;
export const BRIDGE_EVENTS = bridgeInvoice.BRIDGE_EVENTS;
export const bridgeSchedule = bridgeInvoice.scheduleOf;
export const bridgeInvoiceView = (state, period, { asOf, inLedger } = {}) => bridgeInvoice.view(state, context(state, { asOf: checkDate(asOf), inLedger }), period);
