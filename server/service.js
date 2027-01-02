// Staging workflow: submit -> staged (draft) -> approved (queued) -> posted | failed | rejected
import { ACCOUNTS, OPERATING_ACCOUNTS, OPENING_EQUITY_ACCOUNT, accountByNo, managementAccountByNo, BRIDGE_REWARDS_END, CLIENT_MONEY_ACCOUNTS, COMPANIES, companyById, IC, OS_PAYMENT_DAYS, OTC_CLIENT_NAIRA_ACCOUNTS, OTC_RECEIVING, OUSD_WALLETS, TAX_ACCOUNTS } from "./domain.js";
import { buildJournal, ledgerFrom, lotFrom, requiredDims, stageCode } from "./engine.js";
import { BRIDGE_FLOAT_ACCOUNT, PORTAL_BALANCE, WITHDRAWALS, bridgeFloatCheck, withdrawalChecks } from "./balanceChecks.js";
import { makeDocNoFactory, nextStamp, tradeDocNo, tradeStampOf } from "./docno.js";
import { buildBcRequest, livePost, renameCustomer, simulatePost } from "./bc.js";
import { BcError, glEntriesUpTo, resolveCompanies } from "./bcClient.js";
import { bcConfig, isLive } from "./bcConfig.js";
import { RULES, ruleByCode, caInterestWhtPct, settlementFeeOn, actualBuy, c3Economics, clientSell, destCurrency, lockUsdOwed, OTC_CHARGE_DEFAULTS, principalFor, quotedBuy, variantOf, checkVariant, isOfframp, offrampTerms, OFFRAMP_CORRIDOR, orderMatchTerms, PRO_DESK, PAYOUT_PAYABLE } from "./rules.js";
import * as store from "./store.js";
import { ratesOn } from "./rateHistory.js";
import * as ctl from "./controls/index.js";
import { groupBalances, managementAccounts as buildManagementAccounts } from "./managementAccounts.js";
import { setTaxDefaults, taxDefaultsOf, taxDefaultsView, taxReport as buildTaxReport } from "./tax.js";
import { taxReconciliation as buildTaxReconciliation } from "./controls/tax.js";
import { clientProfitability as buildClientProfitability } from "./clientProfitability.js";
import * as tp from "./transferPricing.js";
import { AUGUSTUS_RAILS } from "./augustusFees.js";

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const now = () => new Date().toISOString();

export class ApiError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const S = () => store.get();

// Document No. = STB-<Unix timestamp>-<fill><step> (docno.js). The journals that hold a number:
// any not rejected or refused at validation, a memo-only C1 included (it stamps its trade).
const numberedJournals = (excludeId) =>
  S().journals.filter((j) => j.id !== excludeId && j.status !== "rejected" && !(j.status === "failed" && j.failure_stage === "validation") && inThisLedger(j));
// keep: the Document No. of a journal being corrected, whose stamp it keeps
function docNoFactory(state, dryRun, excludeId, keep) {
  return (args) => makeDocNoFactory({ journals: numberedJournals(excludeId), seq: state.seq, dryRun, keep })(args);
}

function normaliseEvent(body) {
  if (!body || typeof body !== "object") throw new ApiError(400, "Request body must be a JSON object");
  const { event_type, external_id, value_date, payload } = body;
  if (!event_type) throw new ApiError(400, "event_type is required");
  return { event_type, external_id: external_id ? String(external_id) : null, value_date, payload: renameRates(payload || {}) };
}
// quoted_rate / actual_rate / client_rate were renamed quoted_buy_rate / actual_buy_rate /
// client_sell_rate: an event (or a correction of an older journal) sent with the old names is
// stored with the new ones. Batch legs carry a client rate too.
const RENAMED = { quoted_rate: "quoted_buy_rate", actual_rate: "actual_buy_rate", client_rate: "client_sell_rate" };
function renameRates(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const p = { ...payload };
  for (const [old, now] of Object.entries(RENAMED)) {
    if (!(old in p)) continue;
    if (p[now] === undefined || p[now] === null || p[now] === "") p[now] = p[old];
    delete p[old];
  }
  if (Array.isArray(p.legs)) p.legs = p.legs.map(renameRates);
  return p;
}

// Statuses whose lines are (or will be) in the ledger. Their balances give the carrying rate at
// which a later event relieves an NGN account (engine ledgerFrom; rules.js relieve).
const LEDGER_STATUSES = ["draft", "queued", "posted"];
// A journal posted in the other BC mode (simulated demo postings once live, say) is not in the
// ledger these journals post to, so it does not count toward carrying balances.
const inThisLedger = (j) => !j.bc?.mode || j.bc.mode === (isLive() ? "live" : "simulated");
const bookFor = (excludeId) =>
  ledgerFrom(S().journals.filter((j) => j.id !== excludeId && LEDGER_STATUSES.includes(j.status) && inThisLedger(j)));

// ── Funding links ────────────────────────────────────────────────────────────────────────────
// A step that relieves a trade's naira links to the step that funded it, and relieves at that
// funding lot's own carrying rate instead of the account's pooled average:
//   C3 → one or more C2 (client deposits; several for a batch) or P2 (pre-funding), never mixed
//   A1 / B1 / C4 → the trade's C3 (they inherit its C2 / P2 sources)
//   P3 → the trade's P2
// The API may leave the link out: it is matched by trade_id. Unmatched, the journal fails validation.
const EV = { C2: "otc.client_deposit", P2: "otc.prefunded_funding", C3: "otc.conversion_executed" };
const SWEEP = "otc.client_funds_swept";
const STEP_OF = { [EV.C2]: "C2", [EV.P2]: "P2", [EV.C3]: "C3", "otc.prefunded_client_paid": "P3", "otc.desk_arbitrage_sale": "A2X" };
// Route A arbitrage: the desk sells the A2 coin back for naira (A2X), and a re-route C3 (C3R) pays a
// Route B LP from that naira for the same USD owed; the naira left over is the gain (40130)
const ARB = "otc.desk_arbitrage_sale";
// USDT off-ramp: O1 agrees the terms (memo), O2 takes the client's USDT in and is the trade's fill
const OFF = { O1: "otc.offramp_agreed", O2: "otc.offramp_received" };
// A fill's anchor: its conversion (C3), or an off-ramp's first USDT receipt (O2; its top-ups O2B… aren't fills)
const isTopup = (j) => j.event_type === OFF.O2 && Number(j.payload?.deposit_seq) > 1;
const isFillAnchor = (j) => j.event_type === EV.C3 || (j.event_type === OFF.O2 && !isTopup(j));
// An off-ramp trade's USDT so far (its live journals): received (O2 + top-ups), what's still short
// (receivable from the client, 11011) and the excess credited to its Stabyl Pro balance (21110)
function offrampState(js) {
  const of = (t) => js.filter((j) => j.event_type === t);
  const net = (acct, sign) => r2(js.flatMap((j) => (j.documents || []).filter((d) => d.company === "STABYL-PAY").flatMap((d) => d.lines || [])).filter((l) => l.account_no === acct).reduce((t, l) => t + sign * (l.debit > 0 ? 1 : -1) * (Number(l.amount_fcy) || 0), 0));
  const receipts = of(OFF.O2);
  return {
    o1: of(OFF.O1)[0] || null,
    anchor: receipts.find((j) => !isTopup(j)) || null,
    receipts,
    topups: receipts.filter(isTopup),
    received: r2(receipts.reduce((t, j) => t + ngn(j.payload?.amount_received), 0)),
    short_open: Math.max(0, net("11011", 1)),
    to_pro: Math.max(0, net("21110", -1)),
  };
}
// What an off-ramp fill goes through after O2, by the route A variant O2 chose (no desk buy, no
// naira margin): Bridge (swaps, A3c, A4–A5), Augustus (USDT → USDC, A3d, A4b) or an external LP
// (A3l, B2-direct). A failed payout (R1) and its re-send (R2) follow any of them.
const OFFRAMP_RETURNS = ["otc.payout_returned", "otc.payout_resent"];
const OFFRAMP_FILL_STEPS = {
  BRIDGE: new Set(["otc.stablecoin_conversion", "otc.bridge_offramp", "otc.bridge_payout", ...OFFRAMP_RETURNS]),
  BANK: new Set(["otc.stablecoin_conversion", "otc.bank_offramp", "otc.bank_payout", ...OFFRAMP_RETURNS]),
  LP: new Set(["otc.lp_stablecoin_sent", "otc.lp_confirmed", ...OFFRAMP_RETURNS]),
};
// The tracker's path for each (A3A: USDT → USDC; Bridge then A3B: USDC → OUSD)
const OFFRAMP_PATH = { BRIDGE: ["A3A", "A3B", "A3C", "A4A5"], BANK: ["A3A", "A3D", "A4B"], LP: ["A3L", "B2D"] };
const C3R = "otc.conversion_rerouted";
const ngn = (v) => Number(v) || 0;
export const LINKS = {
  [EV.C3]: { targets: [EV.C2, EV.P2], multi: true, relieves: (p) => (p.prefunded ? null : { account: "21010", credit: true, amount: ngn(p.principal_ngn) + ngn(p.fee_ngn) }) },
  "otc.desk_funded": { targets: [EV.C3], relieves: (p) => ({ account: IC.DUE_FROM.SETTYL, amount: ngn(p.amount_ngn) }) },
  "otc.lp_funded": { targets: [EV.C3], relieves: (p) => ({ account: IC.DUE_FROM.SETTYL, amount: ngn(p.amount_ngn) }) },
  "otc.margin_remitted": { targets: [EV.C3], relieves: (p) => ({ account: IC.DUE_FROM.SETTYL, amount: ngn(p.amount_ngn) }) },
  // A2X sells the fill's coin (links to its C3, as A1 does); C3R pays the LP from the sale's naira
  [ARB]: { targets: [EV.C3], relieves: () => null },
  [C3R]: { targets: [ARB], relieves: (p) => ({ account: "10310", amount: r2(ngn(p.usd_owed) * ngn(p.lp_rate)) }) },
  "otc.prefunded_client_paid": { targets: [EV.P2], relieves: (p) => ({ account: "11010", amount: ngn(p.amount_ngn) }) },
  // C2R: a cancelled trade, or the unfilled / excess rest of a deposit, refunded from its C2 lot
  "otc.client_refund": { targets: [EV.C2], multi: true, relieves: (p) => ({ account: "21010", credit: true, amount: ngn(p.amount_ngn) + ngn(p.cancellation_fee_ngn) }) },
  // C2S: client naira received outside 10130 (C2 / P3 received_into) swept into it, from the lot
  // of the deposits it sweeps: Settyl's 10140 / 10141 / 11110
  [SWEEP]: { targets: [EV.C2, "otc.prefunded_client_paid"], multi: true, relieves: (p) => (OTC_RECEIVING[p.from] ? { company: "SETTYL", account: OTC_RECEIVING[p.from].account, amount: ngn(p.amount_ngn) } : null) },
};
const isTrue = (v) => v === true || v === "true";
// What A1 / B1 / C4 take from the C3 they settle (rules.js c3Economics)
const FROM_C3 = {
  "otc.desk_funded": (c, e) => ({ amount_ngn: e.ngnPaid, rate: Number(actualBuy(c)), route: c.route, corridor: c.corridor }),
  "otc.lp_funded": (c, e) => ({ amount_ngn: e.ngnPaid, rate: Number(actualBuy(c)), route: c.route, corridor: c.corridor, ...(/^LP\d+$/.test(c.rail || "") ? { lp_code: c.rail } : {}) }),
  // route: Settyl's settlement fee at C4 (50150) carries the fill's route
  "otc.margin_remitted": (c, e) => ({ amount_ngn: e.margin, corridor: c.corridor, route: c.route }),
};
const fmtNum = (n) => Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// An opening-balance journal (OB) counts only once posted: until then the console's own openings
// carry those amounts, and counting both would double them
const liveJournals = (excludeId) => S().journals.filter((j) => j.id !== excludeId && LEDGER_STATUSES.includes(j.status) && inThisLedger(j) && !(j.event_type === OPENING_EVENT && j.status !== "posted"));
const lotBookFor = (sources, excludeId) => lotFrom(liveJournals(excludeId), sources);
// A trade's deposits are one pot: a deposit and its top-ups are drawn on together by each fill, so
// what's open on 21010 is the trade's, not each deposit's. Returns the ids given plus their trades'
// other deposits (anything else unchanged). A batch C3's trades stay separate pots.
function depositPot(ids, excludeId) {
  const deps = liveJournals(excludeId).filter((j) => j.event_type === EV.C2);
  const set = new Set(ids);
  for (const id of ids) {
    const d = deps.find((j) => j.id === id);
    if (d?.payload?.trade_id) for (const j of deps) if (j.payload?.trade_id === d.payload.trade_id) set.add(j.id);
  }
  return [...set];
}
// Open NGN on an account in a lot: debit balance for 13013 / 11010, credit balance for 21010
// (Stabyl Payments); a Settyl account (C2S: 10140 / 10141 / 11110) with company SETTYL
const openIn = (book, account, credit = false, company = "STABYL-PAY") => r2((credit ? -1 : 1) * (book(company, account, "NGN")?.fcy || 0));
// Where a C2 / P3 put the client's naira (rules.js receivedInto; KONGAPAY when left out or unknown)
const receivedKey = (j) => {
  const k = String(j?.payload?.received_into || "KONGAPAY").trim().toUpperCase();
  return OTC_RECEIVING[k] ? k : "KONGAPAY";
};

function linkIdsOf(p) {
  const many = Array.isArray(p.funding_journal_ids) ? p.funding_journal_ids : p.funding_journal_ids ? String(p.funding_journal_ids).split(",") : [];
  return [...new Set([...many, ...(p.funding_journal_id ? [p.funding_journal_id] : [])].map((s) => String(s).trim()).filter(Boolean))];
}

// ── Clients ──────────────────────────────────────────────────────────────────────────────────
// The client list. Console C1 / C2 pick from it; platform (API) events add an unknown client_id
// when staged. A C2 on a rate-locked trade must be for the lock's client.
const ROUTES = ["A", "B-DIRECT", "B-VIA", "B-INC"];
// A client's role on Stabyl Pro: EXTERNAL and LP pay trading fees; ATRIUM (Stabyl's market maker) doesn't
const PRO_ROLES = ["EXTERNAL", "LP", "ATRIUM"];
const CLIENT_ID = /^CL-(\d+)$/;
function ensureClients() {
  const s = S();
  if (Array.isArray(s.clients)) return s.clients;
  const seen = new Map();
  for (const j of s.journals.slice().reverse()) {
    const p = j.payload || {};
    if (!p.client_id) continue;
    const id = String(p.client_id).trim();
    const c = seen.get(id) || { id, name: null, status: "active", default_route: null, default_corridor: null, email: null, phone: null, created_at: j.submitted_at || now(), created_by: "engine", history: [] };
    if (p.client_name) c.name = String(p.client_name).trim();
    seen.set(id, c);
  }
  s.clients = [...seen.values()].map((c) => ({ ...c, name: c.name || c.id, history: [{ at: now(), action: "seeded", by: "engine", note: "From existing journals" }] }));
  s.seq.client = Math.max(0, ...s.clients.map((c) => Number(CLIENT_ID.exec(c.id)?.[1] || 0)));
  store.save();
  return s.clients;
}
const clientById = (id) => ensureClients().find((c) => c.id === String(id || "").trim());
const isConsole = (source) => source === "console";

export function listClients({ status } = {}) {
  const usage = new Map();
  for (const j of S().journals) {
    const id = j.payload?.client_id;
    if (!id || j.status === "rejected") continue;
    const u = usage.get(id) || { trades: new Set(), last: null };
    if (j.payload.trade_id) u.trades.add(j.payload.trade_id);
    if (!u.last || j.value_date > u.last) u.last = j.value_date;
    usage.set(id, u);
  }
  return ensureClients()
    .filter((c) => !status || status === "all" || c.status === status)
    .map((c) => ({ ...c, trades: usage.get(c.id)?.trades.size || 0, last_activity: usage.get(c.id)?.last || null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
export function getClient(id) {
  const c = clientById(id);
  if (!c) throw new ApiError(404, `Client ${id} not found`);
  return c;
}
function cleanClient(body, current) {
  const out = {};
  if (body.name !== undefined) {
    const name = String(body.name || "").trim();
    if (!name) throw new ApiError(400, "name is required");
    const dup = ensureClients().find((c) => c.id !== current?.id && c.name.toLowerCase() === name.toLowerCase());
    if (dup) throw new ApiError(409, `${dup.id} is already called ${dup.name}`);
    out.name = name;
  }
  if (body.status !== undefined) {
    if (!["active", "inactive"].includes(body.status)) throw new ApiError(400, "status is active or inactive");
    out.status = body.status;
  }
  if (body.default_route !== undefined) {
    if (body.default_route && !ROUTES.includes(body.default_route)) throw new ApiError(400, `default_route is one of ${ROUTES.join(", ")}`);
    out.default_route = body.default_route || null;
  }
  if (body.default_corridor !== undefined) out.default_corridor = String(body.default_corridor || "").trim().toUpperCase() || null;
  if (body.email !== undefined) {
    const e = String(body.email || "").trim();
    if (e && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new ApiError(400, "email doesn't look like an email address");
    out.email = e || null;
  }
  if (body.phone !== undefined) out.phone = String(body.phone || "").trim() || null;
  // Stabyl Pro: its trading fee (bps; empty = the console's default) and its role on the exchange
  if (body.trading_fee_bps !== undefined) {
    if (body.trading_fee_bps === null || body.trading_fee_bps === "") out.trading_fee_bps = null;
    else {
      const v = Number(body.trading_fee_bps);
      if (!Number.isFinite(v) || v < 0 || v > 1000) throw new ApiError(400, "trading_fee_bps must be basis points from 0 to 1,000 (empty for the default)");
      out.trading_fee_bps = v;
    }
  }
  // OTC: the agent the client was introduced by, paid commission on its conversions (C3)
  if (body.agent_id !== undefined) {
    const a = String(body.agent_id || "").trim();
    if (a && !agentById(a)) throw new ApiError(400, `agent_id ${a} isn't on the agent list`);
    out.agent_id = a || null;
  }
  if (body.pro_role !== undefined) {
    const r = String(body.pro_role || "EXTERNAL").toUpperCase();
    if (!PRO_ROLES.includes(r)) throw new ApiError(400, `pro_role is one of ${PRO_ROLES.join(", ")}`);
    out.pro_role = r;
  }
  // Stabyl Pro: may it place credit-backed orders, and up to what (USD, all its open credit)
  if (body.credit_enabled !== undefined) out.credit_enabled = body.credit_enabled === true || String(body.credit_enabled).toLowerCase() === "true";
  if (body.credit_limit_usd !== undefined) {
    const v = body.credit_limit_usd === null || body.credit_limit_usd === "" ? 0 : Number(body.credit_limit_usd);
    if (!Number.isFinite(v) || v < 0) throw new ApiError(400, "credit_limit_usd must be a USD amount of zero or more");
    out.credit_limit_usd = Math.round(v * 100) / 100;
  }
  return out;
}
function addClient(fields, actor, note, id) {
  const s = S();
  const list = ensureClients();
  const c = {
    id: id || `CL-${String(++s.seq.client).padStart(4, "0")}`,
    name: fields.name,
    status: "active",
    default_route: null,
    default_corridor: null,
    email: null,
    phone: null,
    credit_enabled: false,
    credit_limit_usd: 0,
    trading_fee_bps: null,
    pro_role: "EXTERNAL",
    ...fields,
    created_at: now(),
    created_by: actor,
    history: [{ at: now(), action: "created", by: actor, note }],
  };
  list.push(c);
  store.save();
  return c;
}
export function createClient(body, actor) {
  if (body?.name === undefined) throw new ApiError(400, "name is required");
  return addClient(cleanClient(body || {}), actor, "Added in the console");
}
export function updateClient(id, body, actor) {
  const c = getClient(id);
  const fields = cleanClient(body || {}, c);
  const changed = Object.keys(fields).filter((k) => fields[k] !== c[k]);
  if (!changed.length) return c;
  c.history.push({ at: now(), action: "updated", by: actor, note: changed.map((k) => `${k}: ${c[k] ?? "—"} → ${fields[k] ?? "—"}`).join("; ") });
  Object.assign(c, fields);
  store.save();
  if (fields.name && changed.includes("name") && isLive())
    renameCustomer(c.id, c.name).catch((e) => console.warn(`BC: couldn't rename CUSTOMER ${c.id}: ${e.message}`));
  return c;
}

// ── Agents ───────────────────────────────────────────────────────────────────────────────────
// OTC introducers. A client attached to an agent (client.agent_id) earns it commission on each
// conversion (C3): PERCENT of the C3's spread + fee (40110 + 40120), or PER_USD, NGN per USD of the
// payout (e.g. 0.5 = 50 kobo). Accrued Dr 50180 / Cr 20130 (AGENT) at the C3, paid per trade (AC)
// by Settyl net of withholding tax (20170), recharged to Stabyl Payments through 13011 / 13014.
export const AGENT_BASES = ["PERCENT", "PER_USD"];
const AGENT_ID = /^AG-(\d+)$/;
const ensureAgents = () => (Array.isArray(S().agents) ? S().agents : (S().agents = []));
const agentById = (id) => ensureAgents().find((a) => a.id === String(id || "").trim());
function cleanAgent(body, current) {
  const out = {};
  if (body.name !== undefined) {
    const name = String(body.name || "").trim();
    if (!name) throw new ApiError(400, "name is required");
    const dup = ensureAgents().find((a) => a.id !== current?.id && a.name.toLowerCase() === name.toLowerCase());
    if (dup) throw new ApiError(409, `${dup.id} is already called ${dup.name}`);
    out.name = name;
  }
  if (body.status !== undefined) {
    if (!["active", "inactive"].includes(body.status)) throw new ApiError(400, "status is active or inactive");
    out.status = body.status;
  }
  if (body.basis !== undefined) {
    const b = String(body.basis || "").toUpperCase();
    if (!AGENT_BASES.includes(b)) throw new ApiError(400, `basis is ${AGENT_BASES.join(" or ")}`);
    out.basis = b;
  }
  if (body.rate !== undefined) {
    const v = Number(body.rate);
    if (!Number.isFinite(v) || v < 0) throw new ApiError(400, "rate must be zero or more: a percentage of spread + fee (PERCENT), or NGN per USD (PER_USD)");
    out.rate = v;
  }
  const basis = out.basis || current?.basis;
  if ((out.rate ?? current?.rate) > 100 && basis === "PERCENT") throw new ApiError(400, "a PERCENT agent's rate is a percentage from 0 to 100");
  for (const k of ["email", "phone", "bank_details"]) if (body[k] !== undefined) out[k] = String(body[k] || "").trim() || null;
  return out;
}
export function listAgents({ status } = {}) {
  const clients = ensureClients();
  return ensureAgents()
    .filter((a) => !status || status === "all" || a.status === status)
    .map((a) => ({ ...a, clients: clients.filter((c) => c.agent_id === a.id).map((c) => ({ id: c.id, name: c.name })) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
export function getAgent(id) {
  const a = agentById(id);
  if (!a) throw new ApiError(404, `Agent ${id} not found`);
  return a;
}
export function createAgent(body, actor) {
  if (body?.name === undefined) throw new ApiError(400, "name is required");
  if (body?.basis === undefined || body?.rate === undefined) throw new ApiError(400, "basis (PERCENT or PER_USD) and rate are required");
  const s = S();
  const list = ensureAgents();
  s.seq.agent = Math.max(Number(s.seq.agent || 0), ...list.map((a) => Number(AGENT_ID.exec(a.id)?.[1] || 0)));
  const a = { id: `AG-${String(++s.seq.agent).padStart(3, "0")}`, status: "active", email: null, phone: null, bank_details: null, ...cleanAgent(body), created_at: now(), created_by: actor, history: [{ at: now(), action: "created", by: actor }] };
  list.push(a);
  store.save();
  return a;
}
export function updateAgent(id, body, actor) {
  const a = getAgent(id);
  const fields = cleanAgent(body || {}, a);
  const changed = Object.keys(fields).filter((k) => fields[k] !== a[k]);
  if (!changed.length) return a;
  a.history.push({ at: now(), action: "updated", by: actor, note: changed.map((k) => `${k}: ${a[k] ?? "—"} → ${fields[k] ?? "—"}`).join("; ") });
  Object.assign(a, fields);
  store.save();
  return a;
}
// The commission terms a client's conversion carries (saved on the C3, so a later rate change
// doesn't move booked commission): null when the client has no active agent
export function agentTermsFor(clientId) {
  const c = clientById(clientId);
  const a = c?.agent_id ? agentById(c.agent_id) : null;
  if (!a || a.status !== "active") return null;
  return { agent_id: a.id, agent_name: a.name, basis: a.basis, rate: a.rate };
}

// Check an event's client. Returns { payload, errors, warnings, add } (add: a client to create when staged)
const CLIENT_STEPS = new Set(["otc.rate_agreed", "otc.client_deposit"]);
function resolveClient(event, source) {
  const p = { ...event.payload };
  const errors = [], warnings = [];
  let add = null;
  const id = String(p.client_id || "").trim();
  if (isConsole(source) && CLIENT_STEPS.has(event.event_type) && !id) errors.push("Pick the client");
  if (id) {
    const c = clientById(id);
    if (!c) {
      if (isConsole(source) && CLIENT_STEPS.has(event.event_type)) errors.push(`${id} isn't on the client list: add it under Clients first`);
      else {
        add = { id, name: String(p.client_name || "").trim() || id };
        warnings.push(`Client ${id} is new: it will be added to the client list when staged`);
      }
    } else if (isConsole(source)) {
      if (CLIENT_STEPS.has(event.event_type) && c.status !== "active") errors.push(`${c.id} (${c.name}) is inactive: reactivate it under Clients, or pick another client`);
      if ("client_name" in p || CLIENT_STEPS.has(event.event_type)) p.client_name = c.name; // the list's name, so it can't drift from the ID
    }
  }
  // A deposit on a rate-locked trade is for the lock's client
  if (event.event_type === EV.C2 && p.trade_id) {
    const lock = S().journals.find((j) => j.event_type === "otc.rate_agreed" && j.status === "recorded" && j.payload?.trade_id === p.trade_id);
    const lockClient = lock?.payload?.client_id;
    if (lockClient && id && lockClient !== id) errors.push(`Trade ${p.trade_id} was locked for ${lockClient}${lock.payload.client_name ? ` (${lock.payload.client_name})` : ""}, not ${id}`);
  }
  return { payload: p, errors, warnings, add };
}
// C1 entered as on the Blotter: the amount in the corridor's destination currency. The principal
// is derived from it (destination × client rate, rounded up to the kobo) and stored, so the lock,
// C2's amount due and C3's fill read principal_ngn as before.
function resolveLock(event) {
  const warnings = [];
  if (event.event_type !== "otc.rate_agreed") return warnings;
  const p = { ...event.payload };
  delete p.source_amount; // C1 is entered by its destination amount (or principal_ngn)
  event.payload = p;
  if (!hasValue(p.destination_amount)) return warnings;
  const dest = destCurrency(p.corridor);
  if (!dest) {
    warnings.push(`destination_amount is ignored on a ${p.corridor} lock (it pays out naira): principal_ngn is the amount`);
    delete p.destination_amount;
  } else if (hasValue(p.client_sell_rate) && Number(p.client_sell_rate) > 0) {
    const principal = principalFor(p.destination_amount, p.client_sell_rate);
    if (hasValue(p.principal_ngn) && Math.abs(ngn(p.principal_ngn) - principal) > 0.005)
      warnings.push(`principal_ngn ${fmtNum(ngn(p.principal_ngn))} replaced by ${fmtNum(principal)}: ${dest} ${fmtNum(Number(p.destination_amount))} × ${p.client_sell_rate}, rounded up to the kobo`);
    p.principal_ngn = principal;
  }
  event.payload = p;
  return warnings;
}
// A rate-locked trade's deposits: the lock fixes what's due (principal + fee). A short deposit can
// be topped up on the same trade (C2B, C2C…) until it's paid; a C3 or a full payment closes it.
const jrnNo = (id) => Number(String(id || "").replace(/\D/g, "")) || 0;
function tradeDeposits(tradeId, excludeId) {
  if (!tradeId) return null;
  const lock = S().journals.find((j) => j.event_type === "otc.rate_agreed" && j.status === "recorded" && j.payload?.trade_id === tradeId);
  if (!lock) return null;
  const live = liveJournals(excludeId).filter((j) => j.payload?.trade_id === tradeId);
  const deposits = live.filter((j) => j.event_type === EV.C2);
  // The console's C1 no longer takes a fee (it is charged per fill, at C3); an older or API lock may carry one
  const feeLocked = hasValue(lock.payload.fee_ngn);
  const currency = "NGN";
  const due = lockDue(lock.payload);
  const paid = r2(deposits.reduce((t, j) => t + depositOf(j), 0));
  return { lock, deposits, due, paid, remaining: r2(due - paid), currency, feeLocked: feeLocked && currency === "NGN", converted: live.some((j) => j.event_type === EV.C3) };
}
const hasValue = (v) => v !== undefined && v !== null && v !== "";
// Days from the lock (C1) to its expected settlement; more than 2 is not regular-way (an FX forward)
const lockDays = (lock) => Math.round((Date.parse(lock.payload?.expected_settlement_date || lock.value_date) - Date.parse(lock.value_date)) / 86400000);
// Mark-to-market of a not-regular-way lock's naira since the lock day's closing rate, in USD
// (Stabyl Payments' LCY): principal / rate today − principal / rate on the lock day.
function forwardValue(lock, principal, onDate, warnings = []) {
  if (!lock || lockDays(lock) <= 2 || !(principal > 0)) return null;
  const at = ratesOn(S(), lock.value_date), on = ratesOn(S(), onDate);
  const m0 = Number(at.rates.NGN), m1 = Number(on.rates.NGN);
  if (!m0 || !m1) {
    warnings.push(`No NGN closing rate for ${!m0 ? lock.value_date : onDate}: the FX forward move of ${lock.payload.trade_id} isn't measured`);
    return null;
  }
  if (!at.exact) warnings.push(`No closing rates for the lock day ${lock.value_date}: the FX forward move of ${lock.payload.trade_id} uses ${at.rate_date || "the current rates"}`);
  return {
    trade_id: lock.payload.trade_id,
    locked_on: lock.value_date,
    expected_settlement_date: lock.payload.expected_settlement_date || lock.value_date,
    days: lockDays(lock),
    principal_ngn: r2(principal),
    lock_rate: m0,
    rate: m1,
    usd: r2(principal / m1 - principal / m0),
  };
}
function forwardMove(tradeId, principal, onDate, warnings, clientId) {
  const f = forwardValue(tradeDeposits(tradeId)?.lock, principal, onDate, warnings);
  return f && { ...f, ...(clientId ? { client_id: clientId } : {}) };
}
const fmtNgn = (n) => `NGN ${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// A C2 deposits naira (amount_ngn) against the lock's principal + fee
const depositOf = (j) => ngn(j?.payload?.amount_ngn);
const lockDue = (lp) => r2(ngn(lp?.principal_ngn) + ngn(lp?.fee_ngn));
const fmtIn = (cur) => (n) => `${cur} ${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// A trade's corridor is fixed by its first step: a C2 / P2 on a trade takes the rate lock's
// corridor (or, without a lock, its first deposit's). Left out, it is taken; a different one is refused.
function tradeCorridor(p, errors, excludeId) {
  if (!p.trade_id) return;
  const lock = S().journals.find((j) => j.event_type === "otc.rate_agreed" && j.status === "recorded" && j.payload?.trade_id === p.trade_id);
  const first = lock || liveJournals(excludeId).filter((j) => [EV.C2, EV.P2].includes(j.event_type) && j.payload?.trade_id === p.trade_id).sort((a, b) => jrnNo(a.id) - jrnNo(b.id))[0];
  const fixed = first?.payload?.corridor;
  if (!fixed) return;
  if (!hasValue(p.corridor)) p.corridor = fixed;
  else if (p.corridor !== fixed) errors.push(`corridor ${p.corridor} doesn't match ${lock ? "the rate lock (C1)" : `the trade's first deposit (${first.id})`} for ${p.trade_id}: ${fixed}. Leave it out to take it`);
}

function resolveDeposit(event, excludeId) {
  const p = { ...event.payload };
  const errors = [], warnings = [];
  delete p.deposit_seq;
  tradeCorridor(p, errors, excludeId);
  const t = tradeDeposits(p.trade_id, excludeId);
  if (t) {
    const fmt = fmtIn(t.currency);
    const before = excludeId ? t.deposits.filter((j) => jrnNo(j.id) < jrnNo(excludeId)) : t.deposits;
    if (t.deposits.length) p.deposit_seq = before.length + 1;
    if (p.deposit_seq > 26) errors.push(`Trade ${p.trade_id} has 26 deposits already: start a new trade`);
    if (t.converted) errors.push(`Trade ${p.trade_id} is already converted (C3): start a new trade for a further deposit`);
    else if (t.feeLocked && t.deposits.length && t.paid >= t.due - 0.005)
      errors.push(`Trade ${p.trade_id} is already funded (${fmt(t.paid)} paid of ${fmt(t.due)}): start a new trade for a further deposit`);
    else {
      const usdIn = t.currency !== "NGN";
      const total = r2(t.paid + ngn(usdIn ? p.amount_usd : p.amount_ngn));
      const prior = t.deposits.length ? ` (with ${fmt(t.paid)} already deposited)` : "";
      const what = usdIn ? "the lock's source amount" : t.feeLocked ? "the lock's principal + fee" : "the locked principal";
      const excess = usdIn
        ? "the excess stays open on 21011 as the client's money"
        : t.feeLocked
          ? "the excess stays open on 21010 as the client's money"
          : "the customer fee (charged at C3) and any excess stay open on 21010 until converted or refunded";
      if (total - t.due > 0.005) warnings.push(`${fmt(total - t.due)} ${t.feeLocked ? "more than" : "above"} ${what} (${fmt(t.due)})${prior}: ${excess}`);
      else if (t.due - total > 0.005) warnings.push(`${fmt(t.due - total)} short of ${what} (${fmt(t.due)})${prior}: stage a top-up deposit (C2) on this trade before the C3`);
    }
  } else if (p.trade_id) {
    // A trade begun by a deposit, without a rate lock: nothing is due, so any further C2 before
    // the conversion is a top-up (C2B, C2C…)
    const live = liveJournals(excludeId).filter((j) => j.payload?.trade_id === p.trade_id);
    const deposits = live.filter((j) => j.event_type === EV.C2);
    const before = excludeId ? deposits.filter((j) => jrnNo(j.id) < jrnNo(excludeId)) : deposits;
    if (deposits.length) p.deposit_seq = before.length + 1;
    if (p.deposit_seq > 26) errors.push(`Trade ${p.trade_id} has 26 deposits already: start a new trade`);
    if (live.some((j) => j.event_type === EV.C3)) errors.push(`Trade ${p.trade_id} is already converted (C3): start a new trade for a further deposit`);
  }
  return { payload: p, errors, warnings };
}

// ── Partial fills ──
// A trade filled in parts has a C3 per fill (fill_seq 2…9 on the later ones). The steps after a
// C3 repeat per fill, and the fill number replaces the hyphen in their Document No.
const FILL_STEPS = new Set([
  "otc.margin_remitted", "otc.desk_funded", "otc.desk_purchase", "otc.desk_maker_fee", "otc.stablecoin_conversion", "otc.bridge_offramp", "otc.bridge_payout",
  "otc.bank_offramp", "otc.bank_payout", "otc.lp_stablecoin_sent",
  "otc.lp_funded", "otc.lp_confirmed", "otc.ifx_received", "otc.ifx_payout", "otc.mercury_received", "otc.mercury_payout", "otc.payout_returned", "otc.payout_resent",
  ARB, C3R,
]);
const fillOf = (j) => Number(j.payload?.fill_seq) || 1;
const ROUTE_A_STEPS = new Set(["otc.desk_funded", "otc.desk_purchase", "otc.desk_maker_fee", ARB, "otc.stablecoin_conversion", "otc.bridge_offramp", "otc.bridge_payout", "otc.bank_offramp", "otc.bank_payout", "otc.lp_stablecoin_sent"]);
const ROUTE_B_STEPS = new Set(["otc.lp_funded", "otc.lp_confirmed", "otc.ifx_received", "otc.ifx_payout", "otc.mercury_received", "otc.mercury_payout"]);
// Route A steps that belong to one variant only (rules.js ROUTE_A_VARIANTS)
const VARIANT_STEP = { "otc.bridge_offramp": "BRIDGE", "otc.bridge_payout": "BRIDGE", "otc.bank_offramp": "BANK", "otc.bank_payout": "BANK", "otc.lp_stablecoin_sent": "LP" };
// Whether a step can belong to a fill (its C3's payload): route A steps to route A fills of their
// variant, route B steps to route B fills; the LP's confirmation (B2-direct) also ends a route A LP fill
export const fitsFill = (type, cp) => {
  if (isOfframp(cp?.corridor)) return !!OFFRAMP_FILL_STEPS[variantOf(cp) || "BRIDGE"]?.has(type);
  const r = String(cp?.route || "");
  if (type === "otc.lp_confirmed") return r.startsWith("B") || variantOf(cp) === "LP";
  if (type === C3R) return r === "A"; // a route A fill is re-routed once; after it, the fill is route B
  if (ROUTE_A_STEPS.has(type)) return r === "A" && (!VARIANT_STEP[type] || VARIANT_STEP[type] === variantOf(cp));
  if (ROUTE_B_STEPS.has(type)) return r.startsWith("B");
  return true;
};
// A route A fill re-routed through Route B after an arbitrage sale: its live re-route C3 (C3R)
const rerouteOf = (live, tradeId, fill) => (tradeId ? live.find((j) => j.event_type === C3R && j.payload?.trade_id === tradeId && fillOf(j) === fill) || null : null);
// The fill's C3 payload as its later steps see it: a re-routed fill takes the C3R's route and LP
// (rail), with no route A variant. Everything else (USD owed, client, corridor) stays the C3's.
function fillPayload(c3, live) {
  const cp = c3?.payload || {};
  const rr = rerouteOf(live || liveJournals(), cp.trade_id, fillOf(c3));
  if (!rr) return cp;
  const { variant, ...rest } = cp;
  return { ...rest, route: rr.payload.route, rail: rr.payload.lp_code, rerouted_from: "A", reroute_id: rr.id };
}
// Pick the fill a step belongs to: the one sent (fill_seq), else the earliest fill that doesn't
// have this step yet. A trade with one fill is unchanged.
function resolveFill(event, excludeId) {
  if (!FILL_STEPS.has(event.event_type)) return;
  const p = { ...event.payload };
  const live = liveJournals(excludeId);
  const c3s = p.trade_id ? live.filter((j) => isFillAnchor(j) && j.payload?.trade_id === p.trade_id) : [];
  // Fills can take different routes: a route A step belongs to a route A fill, a route B step to a
  // route B one (a re-routed fill counts as route B from its C3R on)
  const fits = c3s.filter((j) => fitsFill(event.event_type, fillPayload(j, live)));
  const fills = [...new Set((fits.length ? fits : c3s).map(fillOf))].sort((a, b) => a - b);
  const sent = Number(p.fill_seq) || 0;
  if (new Set(c3s.map(fillOf)).size < 2) delete p.fill_seq;
  else if (!sent || !fills.includes(sent)) {
    const step = stageCode(ruleByCode(event.event_type), p);
    const numbered = numberedJournals(excludeId);
    const used = new Set(liveJournals(excludeId).map((j) => j.document_no));
    const free = fills.find((f) => !used.has(tradeDocNo(numbered, p.trade_id, step, f)));
    const fill = free ?? fills[fills.length - 1];
    if (fill > 1) p.fill_seq = fill;
    else delete p.fill_seq;
  }
  event.payload = p;
}

// Payouts clear 21020 by client, as the trade's C3 credited it: one client, or a batch's legs
const PAYOUTS = new Set(["otc.bridge_payout", "otc.bank_payout", "otc.lp_confirmed", "otc.ifx_payout", "otc.mercury_payout", "otc.payout_returned", "otc.payout_resent"]);
// A per-fill step's ROUTE and CORRIDOR are its fill's (the C3 it settles), so its lines land on the
// same route and corridor as the rest of the fill: left out, they are taken from the C3; a
// different value is refused. A1 / B1 / C4 take theirs from the funding link (FROM_C3) instead.
function resolveFillDims(event, excludeId) {
  const errors = [];
  if (!FILL_STEPS.has(event.event_type) || LINKS[event.event_type] || !event.payload?.trade_id) return errors;
  const p = { ...event.payload };
  const live = liveJournals(excludeId);
  const c3 = live.find((j) => isFillAnchor(j) && j.payload?.trade_id === p.trade_id && fillOf(j) === (Number(p.fill_seq) || 1));
  if (!c3) return errors;
  const cp = fillPayload(c3, live); // a re-routed fill's steps take the C3R's route
  const sample = ruleByCode(event.event_type)?.sample || {};
  const fill = `${fillOf(c3) > 1 ? `fill ${fillOf(c3)} (${c3.id})` : c3.id}${cp.reroute_id ? `, re-routed by ${cp.reroute_id}` : ""}`;
  for (const k of ["route", "corridor"]) {
    const want = cp[k];
    if (!want || !(k in sample || k in p)) continue;
    if (!hasValue(p[k])) p[k] = want;
    else if (String(p[k]) !== String(want)) errors.push(`${k} ${p[k]} doesn't match the conversion it settles, ${fill}: ${want}. Leave it out to take it from the fill`);
  }
  event.payload = p;
  return errors;
}

// A failed payout (R1) and its re-send or refund (R2) follow the trade's route; B-direct's LP is the C3's rail
const RETURNS = new Set(["otc.payout_returned", "otc.payout_resent"]);
function resolvePayout(event, excludeId) {
  const p = { ...event.payload };
  delete p.payout_split; // built here, never taken from the payload
  const live = liveJournals(excludeId);
  const c3 = p.trade_id && live.find((j) => isFillAnchor(j) && j.payload?.trade_id === p.trade_id && fillOf(j) === (Number(p.fill_seq) || 1));
  // A route A GBP payout clears 21023 by its GBP (gbp_amount); usd_amount is the USD Bridge spent
  const usd = ngn(p.gbp_amount !== undefined && p.gbp_amount !== null && p.gbp_amount !== "" ? p.gbp_amount : p.usd_amount);
  if (c3 && RETURNS.has(event.event_type)) {
    const cp = fillPayload(c3, live); // a re-routed fill returns to, and pays from, its Route B leg
    for (const k of ["route", "variant", "corridor", "client_id", "client_name"]) if ((p[k] === undefined || p[k] === null || p[k] === "") && cp[k]) p[k] = cp[k];
    if (!p.lp_code && p.route === "B-DIRECT" && /^LP\d+$/.test(cp.rail || "")) p.lp_code = cp.rail;
    // Route A, variant BANK: a return (R1) comes back on the rail the payout went out on (an ACH
    // return costs USD 30 at Augustus; other rails' returns are free), and a re-send (R2) goes out
    // on it again. Left out, payment_rail is the fill's latest Augustus payout's (A4b, or an
    // earlier R2), FEDWIRE when that one named none.
    if (!hasValue(p.payment_rail) && String(p.route || "") === "A" && variantOf(cp) === "BANK") {
      const fill = Number(p.fill_seq) || 1;
      const out = live
        .filter((j) => ["otc.bank_payout", "otc.payout_resent"].includes(j.event_type) && j.payload?.trade_id === p.trade_id && (Number(j.payload?.fill_seq) || 1) === fill)
        .sort((a, b) => jrnNo(a.id) - jrnNo(b.id))
        .at(-1);
      if (out) p.payment_rail = out.payload?.payment_rail || "FEDWIRE";
    }
  }
  if (c3 && usd) {
    const cp = c3.payload;
    const legs = Array.isArray(cp.legs) && cp.legs.every((l) => l.usd_owed != null) ? cp.legs : null;
    if (legs) {
      const owed = r2(legs.reduce((t, l) => t + ngn(l.usd_owed), 0));
      let left = usd;
      p.payout_split = legs.map((l, i) => {
        const share = i === legs.length - 1 ? r2(left) : Math.abs(usd - owed) < 0.005 ? ngn(l.usd_owed) : r2((usd * ngn(l.usd_owed)) / owed);
        left = r2(left - share);
        return { client_id: l.client_id, trade_id: l.trade_id, usd: share };
      });
    } else if (cp.client_id) p.payout_split = [{ client_id: cp.client_id, trade_id: cp.trade_id, usd }];
  }
  event.payload = p;
}

// Route A variant (BRIDGE, BANK, LP) comes from the fill's C3 onto its later steps; a step that
// doesn't belong to that variant is refused. An LP fill's lp_code is the C3's rail.
const VARIANT_CARRY = new Set([...ROUTE_A_STEPS, "otc.lp_confirmed", "otc.payout_returned", "otc.payout_resent"]);
function resolveVariant(event, excludeId) {
  const errors = [];
  if (!VARIANT_CARRY.has(event.event_type) || !event.payload?.trade_id) return errors;
  const p = { ...event.payload };
  const live = liveJournals(excludeId);
  const c3 = live.find((j) => isFillAnchor(j) && j.payload?.trade_id === p.trade_id && fillOf(j) === (Number(p.fill_seq) || 1));
  const cp = c3 ? fillPayload(c3, live) : null;
  // A fill re-routed after an arbitrage sale has no Route A coin left to send on
  if (cp?.reroute_id && ROUTE_A_STEPS.has(event.event_type) && !["otc.desk_maker_fee", ARB].includes(event.event_type))
    errors.push(`${c3.id} was re-routed to ${cp.route} by ${cp.reroute_id} (arbitrage): ${ruleByCode(event.event_type)?.step || event.event_type} doesn't belong to it any more`);
  if (!cp || String(cp.route || "") !== "A") return errors;
  const v = variantOf(cp);
  const sent = p.variant === undefined || p.variant === null || p.variant === "" ? null : String(p.variant).toUpperCase();
  if (sent && sent !== v) errors.push(`variant ${sent} doesn't match the C3 ${c3.id} (${v}): leave it out to take it from the C3`);
  p.variant = v;
  if (!p.route) p.route = "A";
  if (!p.corridor && cp.corridor) p.corridor = cp.corridor;
  if (v === "LP" && !p.lp_code && /^LP\d+$/.test(cp.rail || "")) p.lp_code = cp.rail;
  if (!fitsFill(event.event_type, cp)) errors.push(`${c3.id} is a route A ${v} trade: ${ruleByCode(event.event_type)?.step || event.event_type} doesn't belong to it`);
  event.payload = p;
  return errors;
}

// Route A arbitrage (A2X, C3R). A2X sells the coin a route A fill bought at A2, before it moves on
// (no swap, off-ramp or LP leg yet). C3R re-routes that fill through a Route B LP: the server sets
// its USD owed (the fill's C3), the sale rate and proceeds (the A2X's) and its trade, fill and client.
// After it, the fill's Route B steps take the C3R's LP as lp_code.
const PAST_A2 = new Set(["otc.stablecoin_conversion", "otc.bridge_offramp", "otc.bridge_payout", "otc.bank_offramp", "otc.bank_payout", "otc.lp_stablecoin_sent", "otc.lp_confirmed"]);
const fillC3 = (live, tradeId, fill) => live.find((j) => isFillAnchor(j) && j.payload?.trade_id === tradeId && fillOf(j) === fill) || null;
// The USD value (LCY) of an A2X's naira and its sale rate (NGN per USD), from its 10310 line
export function saleOf(a2x) {
  const l = (a2x?.documents || []).flatMap((d) => (d.company === "STABYL-PAY" ? d.lines || [] : [])).find((x) => x.account_no === "10310" && x.debit > 0);
  const proceeds = ngn(a2x?.payload?.proceeds_ngn);
  const usd = l ? r2(l.debit) : null;
  return { proceeds, usd, rate: usd ? proceeds / usd : null };
}
function resolveArbitrage(event, excludeId) {
  const type = event.event_type;
  const errors = [];
  if (![ARB, C3R, ...ROUTE_B_STEPS].includes(type)) return errors;
  const live = liveJournals(excludeId);
  const p = { ...event.payload };
  const byId = (id) => (hasValue(id) ? S().journals.find((j) => j.id === id) : null);
  if (ROUTE_B_STEPS.has(type)) {
    // A re-routed fill's LP is the C3R's
    const c3 = p.trade_id ? fillC3(live, p.trade_id, Number(p.fill_seq) || 1) : null;
    const cp = c3 ? fillPayload(c3, live) : null;
    if (cp?.reroute_id && !hasValue(p.lp_code) && type !== "otc.lp_funded") p.lp_code = cp.rail;
    if (cp?.reroute_id && type === "otc.lp_funded") errors.push(`${c3.id} was re-routed by ${cp.reroute_id}: the desk's naira already paid ${cp.rail} there, so there is no B1`);
    event.payload = p;
    return errors;
  }
  if (type === ARB) {
    const link = byId(p.funding_journal_id);
    const c3 = link?.event_type === EV.C3 ? link : p.trade_id ? fillC3(live, p.trade_id, Number(p.fill_seq) || 1) : null;
    if (!c3) return errors; // the funding link reports it
    const cp = c3.payload || {};
    const fill = fillOf(c3);
    const label = `${c3.id}${fill > 1 ? ` (fill ${fill})` : ""}`;
    if (String(cp.route || "") !== "A") errors.push(`${label} is a route ${cp.route || "?"} trade: arbitrage (A2X) sells the coin a route A fill bought at A2`);
    const mine = live.filter((j) => j.payload?.trade_id === cp.trade_id && fillOf(j) === fill);
    const buy = mine.filter((j) => j.event_type === "otc.desk_purchase").at(-1);
    if (!buy) errors.push(`${label} has no A2 yet: the desk sells the coin it bought at A2`);
    const past = mine.filter((j) => PAST_A2.has(j.event_type));
    if (past.length) errors.push(`${label} has moved on from A2 (${[...new Set(past.map((j) => j.step))].join(", ")}): the coin is no longer on the desk to sell`);
    const again = mine.find((j) => j.event_type === ARB);
    if (again) errors.push(`${label} already has an arbitrage sale: ${again.id}`);
    if (buy) {
      const asset = String(buy.payload.asset || "USDT").toUpperCase();
      if (!hasValue(p.asset)) p.asset = asset;
      else if (String(p.asset).toUpperCase() !== asset) errors.push(`asset ${p.asset} isn't what A2 bought (${asset})`);
      const held = r2(ngn(buy.payload.amount_received));
      if (!hasValue(p.amount_sold)) p.amount_sold = held;
      else if (ngn(p.amount_sold) - held > 0.005) errors.push(`amount_sold ${fmtNum(ngn(p.amount_sold))} is more than the ${fmtNum(held)} ${asset} A2 bought`);
    }
    if (!hasValue(p.corridor) && cp.corridor) p.corridor = cp.corridor;
    if (!hasValue(p.client_id) && cp.client_id) p.client_id = cp.client_id;
    if (!hasValue(p.client_name) && cp.client_name) p.client_name = cp.client_name;
    p.route = "A";
    event.payload = p;
    return errors;
  }
  // C3R
  const link = byId(p.funding_journal_id);
  const sale = link?.event_type === ARB ? link : p.trade_id ? live.find((j) => j.event_type === ARB && j.payload?.trade_id === p.trade_id && fillOf(j) === (Number(p.fill_seq) || 1)) : null;
  if (!sale) return errors; // the funding link reports it
  if (!hasValue(p.funding_journal_id)) p.funding_journal_id = sale.id;
  const fill = fillOf(sale);
  const c3 = fillC3(live, sale.payload?.trade_id, fill);
  if (!c3) {
    errors.push(`${sale.id} (A2X) has no live C3 on its fill: the re-route needs the conversion it settles`);
    return errors;
  }
  const cp = c3.payload || {};
  p.trade_id = cp.trade_id;
  if (fill > 1) p.fill_seq = fill;
  else delete p.fill_seq;
  for (const k of ["corridor", "client_id", "client_name"]) if (cp[k]) p[k] = cp[k];
  const usd = c3Economics(cp).usdOwed;
  if (hasValue(p.usd_owed) && Math.abs(ngn(p.usd_owed) - usd) > 0.005) errors.push(`usd_owed ${fmtNum(ngn(p.usd_owed))} isn't the fill's USD owed (${c3.id}: ${fmtNum(usd)}): the beneficiary is owed the same; leave it out`);
  p.usd_owed = usd;
  const s = saleOf(sale);
  if (!s.rate) errors.push(`${sale.id} (A2X) has no desk naira line to take the sale rate from`);
  else Object.assign(p, { sale_rate: Math.round(s.rate * 1e8) / 1e8, proceeds_ngn: s.proceeds });
  if (hasValue(p.route)) p.route = String(p.route).toUpperCase();
  const again = live.find((j) => j.event_type === C3R && j.payload?.trade_id === cp.trade_id && fillOf(j) === fill);
  if (again) errors.push(`${c3.id}${fill > 1 ? ` (fill ${fill})` : ""} is already re-routed by ${again.id}`);
  event.payload = p;
  return errors;
}

// P1 applies part of the KongaPay facility to a trade; P2 pays it out to the desk or LP
const P1 = "otc.facility_drawdown";
const facilityApplied = (tradeId, excludeId) => {
  const p1s = liveJournals(excludeId).filter((j) => j.event_type === P1 && j.payload?.trade_id === tradeId);
  return p1s.length ? r2(p1s.reduce((t, j) => t + ngn(j.payload?.amount_ngn), 0)) : null;
};
const P3 = "otc.prefunded_client_paid", P4 = "otc.prefunded_released", P5 = "otc.facility_repaid", P6 = "otc.facility_interest";
// The facility rate (a fraction a year): the accrual's own rate_pa, else the console's (OTC charges)
const facilityRate = (p) => (p?.rate_pa != null && p.rate_pa !== "" && Number.isFinite(Number(p.rate_pa)) ? Number(p.rate_pa) : Number(otcCharges().facilityRatePct) / 100);
const facilityInterest = (p) => r2((ngn(p?.principal_ngn) * facilityRate(p) * (Number(p?.days) || 1)) / 365);
// Where a pre-funded trade stands after its payout (order: P1, P2, C3, payout, P6, P3, P4, C4, P5):
// the facility applied (P1), interest accrued (P6) and from when the next accrual runs, what the
// client paid (P3) and what of it moved to own funds (P4), and whether the facility is repaid (P5)
function prefundState(js, valueDate) {
  const of = (type) => js.filter((j) => j.event_type === type);
  const sum = (list, k) => r2(list.reduce((t, j) => t + ngn(j.payload?.[k]), 0));
  const p2 = of(EV.P2)[0] || null;
  const p6s = of(P6);
  const lastAccrual = p6s.reduce((d, j) => (addDays(j.value_date, (Number(j.payload?.days) || 1) - 1) > d ? addDays(j.value_date, (Number(j.payload?.days) || 1) - 1) : d), "");
  const from = lastAccrual ? addDays(lastAccrual, 1) : p2?.value_date || null;
  const to = valueDate || now().slice(0, 10);
  const applied = of(P1).length ? sum(of(P1), "amount_ngn") : p2 ? ngn(p2.payload?.amount_ngn) : 0;
  const paid = sum(of(P3), "amount_ngn");
  const released = sum(of(P4), "amount_ngn");
  // Owed if repaid on `to`: the accruals so far, then a day each from the next one to the day
  // before `to` (the payout's own day always accrues), at the console's rate, rounded as P6 does
  const interest = r2(p6s.reduce((t, j) => t + facilityInterest(j.payload), 0));
  const until = p2 ? (addDays(to, -1) > p2.value_date ? addDays(to, -1) : p2.value_date) : null;
  const pendingDays = from && until && from <= until ? Math.round((Date.parse(until) - Date.parse(from)) / 86400000) + 1 : 0;
  const pending = r2(facilityInterest({ principal_ngn: applied, days: 1 }) * pendingDays);
  return {
    p2,
    applied,
    interest,
    accruals: p6s.length,
    pending_days: pendingDays,
    interest_pending: pending,
    interest_due: r2(interest + pending),
    accrue_from: from,
    accrue_days: from ? Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1) : 1,
    paid,
    released,
    to_release: r2(paid - released),
    repaid: of(P5).length > 0,
    repaid_posted: of(P5).some((j) => j.status === "posted"),
  };
}
// ── Scheduled facility interest (P6) ──
// A pre-funded trade accrues the facility applied to it (P1, or the P2's amount) one day at a time,
// from the day its payout (P2) is posted until the facility is repaid (P5, whose day isn't
// accrued). Posting a P2 enrols its trade (state.interestSchedule) and posts the first accrual at
// once; the daily run then posts each new day for the trades enrolled. Each accrual is staged,
// approved by the schedule (a formula on a posted P2, so no checker) and posted. A trade whose P2
// was posted before the schedule existed is only accrued when it is started explicitly (tradeId).
const INTEREST_ACTOR = "system:interest-schedule";
const ACCRUAL_LIMIT = 1295; // P6 … P6ZZ
const usable = (j) => j.status !== "rejected" && !(j.status === "failed" && j.failure_stage === "validation");
export async function accrueFacilityInterest({ tradeId = null, asOf = now().slice(0, 10) } = {}) {
  const posted = [];
  const problems = [];
  const state = S();
  const enrolled = (state.interestSchedule ||= {});
  const js = state.journals.filter((j) => j.payload?.trade_id && inThisLedger(j) && usable(j));
  const withP2 = new Set(js.filter((j) => j.event_type === EV.P2 && j.status === "posted").map((j) => String(j.payload.trade_id)));
  if (tradeId && withP2.has(String(tradeId)) && !enrolled[tradeId]) {
    enrolled[tradeId] = { since: now() };
    store.save();
  }
  const ids = [...withP2].filter((t) => enrolled[t] && (!tradeId || t === String(tradeId)));
  for (const t of ids) {
    const tj = js.filter((j) => String(j.payload.trade_id) === t);
    const p2 = tj.find((j) => j.event_type === EV.P2 && j.status === "posted");
    const p5 = tj.filter((j) => j.event_type === P5).sort((a, b) => a.value_date.localeCompare(b.value_date))[0];
    const last = p5 ? (addDays(p5.value_date, -1) > p2.value_date ? addDays(p5.value_date, -1) : p2.value_date) : asOf;
    const done = new Set(tj.filter((j) => j.event_type === P6).map((j) => j.value_date));
    const principal = facilityApplied(t) ?? ngn(p2.payload?.amount_ngn);
    for (let d = p2.value_date, n = 0; d <= last && n < 400; d = addDays(d, 1), n++) {
      if (done.has(d)) continue;
      let j;
      try {
        j = submit({ event_type: P6, external_id: `P6-${t}-${d}`, value_date: d, payload: { trade_id: t, principal_ngn: principal, rate_pa: facilityRate({}), days: 1 } }, INTEREST_ACTOR);
      } catch (e) {
        if (e.status === 409) continue; // already received (another instance staged it)
        throw e;
      }
      if (j.status !== "draft") {
        problems.push(`${t} ${d}: ${j.id} ${j.status} (${(j.errors || []).join("; ")})`);
        break;
      }
      j.status = "queued";
      j.approved_by = INTEREST_ACTOR;
      j.approved_at = now();
      j.history.push({ at: j.approved_at, action: "approved", by: INTEREST_ACTOR, note: "Scheduled daily interest accrual on a posted pre-funding (P2): approved by the schedule" });
      store.save();
      const out = await post(j.id, INTEREST_ACTOR);
      if (out.status !== "posted") {
        problems.push(`${t} ${d}: ${out.id} ${out.status}`);
        break; // try again on the next run (post it again from the journal)
      }
      posted.push({ trade_id: t, date: d, id: out.id, document_no: out.document_no });
    }
  }
  // Idle interest (P6I): one a day on the facility outstanding less what trades use that day, from the
  // facility's disbursement date (OTC charges). Skipped when a trade is asked for (tradeId). Worked
  // out from posted journals only: nothing accrues until the loan is in Business Central on 25010
  // (P0 or the opening balance posted). A P0 still in draft, approved or posting isn't the loan yet:
  // accruing on it posted interest ahead of the loan and raced the P0's own post.
  if (!tradeId) {
    const from = otcCharges().facilityDisbursedOn;
    if (/^\d{4}-\d{2}-\d{2}$/.test(from || "")) {
      const live = () => S().journals.filter((j) => inThisLedger(j) && j.status === "posted");
      const done = tp.idleDaysAccrued(S().journals.filter((j) => inThisLedger(j) && usable(j)));
      const { allowPostingFrom } = S().settings;
      for (let d = from > (allowPostingFrom || "") ? from : allowPostingFrom, n = 0; d <= asOf && n < 400; d = addDays(d, 1), n++) {
        if (done.has(d)) continue;
        const x = tp.idleOn(live(), {}, d); // openings not yet posted aren't in BC
        if (!(x.idle > 0)) continue;
        let j;
        try {
          j = submit({ event_type: tp.EV.P6I, external_id: `P6I-${d}`, value_date: d, payload: { rate_pa: facilityRate({}), days: 1 } }, INTEREST_ACTOR);
        } catch (e) {
          if (e.status === 409) continue;
          throw e;
        }
        if (j.status !== "draft") {
          problems.push(`idle ${d}: ${j.id} ${j.status} (${(j.errors || []).join("; ")})`);
          break;
        }
        j.status = "queued";
        j.approved_by = INTEREST_ACTOR;
        j.approved_at = now();
        j.history.push({ at: j.approved_at, action: "approved", by: INTEREST_ACTOR, note: "Scheduled daily idle interest on the facility (P6I): approved by the schedule" });
        store.save();
        const out = await post(j.id, INTEREST_ACTOR);
        if (out.status !== "posted") {
          problems.push(`idle ${d}: ${out.id} ${out.status}`);
          break;
        }
        posted.push({ idle: true, date: d, id: out.id, document_no: out.document_no });
      }
    }
  }
  return { as_of: asOf, posted, problems };
}

// P6 on a trade: one accrual per day, numbered P6, P602, P603… (accrual_seq)
function resolveAccrual(event, excludeId) {
  if (event.event_type !== P6 || !event.payload?.trade_id) return [];
  const p = { ...event.payload };
  delete p.accrual_seq;
  const errors = [];
  tradeCorridor(p, errors, excludeId); // the interest lands on the trade's corridor
  // Save the rate used on the accrual, so a later change of the console's rate doesn't restate it
  p.rate_pa = facilityRate(p);
  if (!(p.rate_pa >= 0 && p.rate_pa <= 1)) errors.push(`rate_pa must be a fraction a year from 0 to 1 (0.27 is 27%), not ${p.rate_pa}`);
  const others = liveJournals(excludeId).filter((j) => j.event_type === P6 && j.payload?.trade_id === p.trade_id);
  const before = excludeId ? others.filter((j) => jrnNo(j.id) < jrnNo(excludeId)) : others;
  if (before.length) p.accrual_seq = before.length + 1;
  event.payload = p;
  const sameDay = others.find((j) => j.value_date === event.value_date);
  if (sameDay) errors.push(`Interest on ${p.trade_id} for ${event.value_date} is already accrued (${sameDay.id}): P6 posts once a day, automatically`);
  if (p.accrual_seq > ACCRUAL_LIMIT) errors.push(`Trade ${p.trade_id} has ${ACCRUAL_LIMIT} interest accruals already`);
  return errors;
}

// P2 pre-funds the beneficiary's USD before the client pays: it should be what the lock owes
// What a C3 takes from the P2(s) it converts: route, rail (route B: P2's lp_code) and the rate P2
// paid at. Several P2s must agree.
export function p2Terms(p2s) {
  const one = (k) => [...new Set(p2s.map((j) => String(j.payload?.[k] ?? "")))];
  const ids = p2s.map((j) => j.id).join(", ");
  const routes = one("route"), lps = one("lp_code"), rates = one("rate").map(Number);
  if (routes.length > 1 || rates.length > 1 || (routes[0] !== "A" && lps.length > 1))
    return { error: `The pre-funding (P2 ${ids}) differs in route, LP or rate: a C3 converts one route, LP and rate` };
  const terms = { route: routes[0] };
  if (routes[0] && routes[0] !== "A" && lps[0]) terms.rail = lps[0];
  if (rates[0]) terms.actual_buy_rate = rates[0];
  return { ids, terms };
}

function resolvePrefunding(event) {
  const p = { ...event.payload };
  const errors = [], warnings = [];
  // It pays out a rate-locked trade: the lock fixes the corridor, P1 the facility naira
  if (!hasValue(p.trade_id)) errors.push("trade_id is required: P2 pays out a rate-locked trade (C1). Stage the lock, then P1, first");
  else if (!tradeDeposits(p.trade_id)) errors.push(`${p.trade_id} has no rate lock (C1): P2 pre-funds a locked trade only`);
  tradeCorridor(p, errors);
  if (p.trade_id) {
    const applied = facilityApplied(p.trade_id);
    if (applied == null) warnings.push(`No facility applied to ${p.trade_id} yet: stage P1 (the KongaPay facility applied to this trade) first`);
    else if (Math.abs(ngn(p.amount_ngn) - applied) > 0.005) warnings.push(`Pays out ${fmtNgn(ngn(p.amount_ngn))}; P1 applied ${fmtNgn(applied)} of the facility to ${p.trade_id}`);
  }
  const t = tradeDeposits(p.trade_id);
  if (t && Number(p.rate)) {
    const lock = t.lock.payload;
    const owed = lockUsdOwed(lock);
    const usd = r2(ngn(p.amount_ngn) / Number(p.rate));
    const diff = r2(usd - owed);
    if (Math.abs(diff) > 0.01)
      warnings.push(`Pre-funds USD ${fmtNum(usd)}; the lock owes the beneficiary USD ${fmtNum(owed)} (NGN ${fmtNum(ngn(lock.principal_ngn))} ÷ ${clientSell(lock)}): USD ${fmtNum(Math.abs(diff))} ${diff < 0 ? "short" : "over"}`);
    if (lock.route && p.route && lock.route !== p.route) warnings.push(`Route ${p.route} differs from the lock's (${lock.route})`);
  }
  return { payload: p, errors, warnings };
}

function syncClient(built, event, actor, source) {
  if (!built.clientToAdd || clientById(built.clientToAdd.id)) return;
  addClient({ name: built.clientToAdd.name }, actor, `Added from ${event.event_type} via ${source}`, built.clientToAdd.id);
  const n = Number(CLIENT_ID.exec(built.clientToAdd.id)?.[1] || 0);
  if (n > S().seq.client) S().seq.client = n;
}

// ── Trade IDs ────────────────────────────────────────────────────────────────────────────────
// STB-<10-digit Unix timestamp>, e.g. STB-1797462229: the trade's stamp, so its steps post as
// STB-1797462229-1C1, -1C2, -1C3… (docno.js) and one BC filter shows the trade. A step that starts a
// trade (C1 rate lock, C2 deposit, O1 off-ramp) sent with no trade_id, or "new", gets the next
// free stamp; the platform's own IDs are kept as sent. Linked steps inherit theirs from the link.
// Trades begun before keep their TRD-YYMMDD-NNNN IDs (and, unless their first step has an STB-
// number, their TRD- document numbers).
const TRADE_ID = /^TRD-(?:20)?(\d{6})-(\d{4,})$/; // the older TRD-YYMMDD-NNNN / TRD-YYYYMMDD-NNNN
export const STARTS_TRADE = new Set(["otc.rate_agreed", EV.C2, OFF.O1]); // P2 pays out a rate lock, so it never starts one
const isNewTradeId = (v) => v === undefined || v === null || ["", "new"].includes(String(v).trim().toLowerCase());
// The ID the next new trade gets. It doesn't take the stamp: staging does (noteTradeId), and a
// preview or a journal refused at validation leaves it free.
export function nextTradeId() {
  return `STB-${nextStamp({ journals: numberedJournals(), seq: S().seq })}`;
}
// Remember the highest stamp / TRD- serial handed out (kept through a clear)
function noteTradeId(id) {
  const s = S();
  const stamp = Number(tradeStampOf(id));
  if (stamp) s.seq.stamp = Math.max(Number(s.seq.stamp || 0), stamp);
  const m = TRADE_ID.exec(String(id || ""));
  if (!m) return;
  s.seq.trade = s.seq.trade || {};
  s.seq.trade[m[1]] = Math.max(Number(s.seq.trade[m[1]] || 0), Number(m[2]));
}
// Fill in a starting step's trade_id. Returns the ID assigned, or null when one was sent.
function assignTradeId(event) {
  if (!STARTS_TRADE.has(event.event_type) || !isNewTradeId(event.payload.trade_id)) return null;
  event.payload = { ...event.payload, trade_id: nextTradeId() };
  return event.payload.trade_id;
}

// Client naira still open on 21010 in a trade's deposits: what a later fill (C3) can convert
function unfilledNgn(t) {
  const ids = liveJournals().filter((j) => j.event_type === EV.C2 && j.payload?.trade_id === t.trade_id).map((j) => j.id);
  return ids.length ? openIn(lotBookFor(ids), "21010", true) : 0;
}

// What a route A fill holds now: the coin A2 bought, then each swap's output (A3a, A3b). Null
// before A2. The off-ramp or LP step sends it on.
function fillHolding(js, fill) {
  const of = (type) => (js || []).filter((j) => j.event_type === type && fillOf(j) === fill);
  const buy = of("otc.desk_purchase").at(-1);
  // An off-ramp's coin is the client's USDT (O2): what goes on is what the beneficiary is owed
  const o2 = buy ? null : of(OFF.O2).find((j) => !isTopup(j));
  if (!buy && !o2) return null;
  let h = buy ? { asset: String(buy.payload.asset || "USDT"), amount: r2(ngn(buy.payload.amount_received)) } : { asset: "USDT", amount: r2(ngn(o2.payload.destination_amount)) };
  for (const sw of of("otc.stablecoin_conversion")) if (sw.payload.from_asset === h.asset) h = { asset: String(sw.payload.to_asset), amount: r2(ngn(sw.payload.amount_received)) };
  return h;
}
// The swap leg a fill still needs: USDT → USDC (A3a), then USDC → OUSD (A3b) on Bridge. BANK
// off-ramps USDC and LP takes USDT, so they stop earlier. Before A2 (nothing held yet): USDT → USDC.
function nextSwap(holding, variant) {
  const asset = holding?.asset || "USDT";
  if (asset === "USDT" && variant !== "LP") return { from: "USDT", to: "USDC" };
  if (asset === "USDC" && (variant || "BRIDGE") === "BRIDGE") return { from: "USDC", to: "OUSD" };
  return null;
}

// Trades a step can carry on, for the console's trade picker: GET /api/v1/trades?event_type=…
//   C2 / P2: open rate locks (a C1 with no C2 or P2 yet); other per-trade steps: every live trade
//   without that step yet. Linked steps (C3, A1, B1, C4, P3) take theirs from the funding link.
export function trades(eventType, valueDate) {
  const js = S().journals.filter((j) => (LEDGER_STATUSES.includes(j.status) || j.status === "recorded") && inThisLedger(j) && j.payload?.trade_id);
  const byTrade = new Map();
  for (const j of js.slice().reverse()) {
    const id = String(j.payload.trade_id);
    const t = byTrade.get(id) || { trade_id: id, steps: [], value_date: j.value_date, client_id: null, client_name: null, route: null, corridor: null, lock: null };
    t.steps.push({ id: j.id, step: j.step, event_type: j.event_type, status: j.status, fill: fillOf(j) });
    if (isFillAnchor(j)) (t.c3s ||= []).push(j);
    (t.js ||= []).push(j);
    const p = j.payload;
    t.client_id ||= p.client_id || null;
    t.client_name ||= p.client_name || null;
    t.route ||= p.route || null;
    t.corridor ||= p.corridor || null;
    if (j.event_type === "otc.rate_agreed") t.lock = { id: j.id, principal_ngn: p.principal_ngn, fee_ngn: p.fee_ngn, client_sell_rate: Number(clientSell(p)) || null, quoted_buy_rate: Number(quotedBuy(p)) || null };
    byTrade.set(id, t);
  }
  const has = (t, ...types) => t.steps.some((s) => types.includes(s.event_type));
  // A step that repeats per fill: one row per fill that still needs it and whose route it fits
  // (a B2-direct only on a route B fill), labelled with that fill, so the pick names the fill
  const perFill = (t) => {
    if (!t.c3s?.length) return []; // no conversion yet: nothing for a fill step to settle
    const live = liveJournals();
    return t.c3s
      .filter((c3) => fitsFill(eventType, fillPayload(c3, live)))
      // A2X: only a fill whose A2 is in and whose coin hasn't moved on; no route A step after a re-route
      .filter((c3) => (eventType === ARB ? t.js.some((j) => j.event_type === "otc.desk_purchase" && fillOf(j) === fillOf(c3)) && !t.js.some((j) => PAST_A2.has(j.event_type) && fillOf(j) === fillOf(c3)) : true))
      .filter((c3) => !(ROUTE_A_STEPS.has(eventType) && ![ARB, "otc.desk_maker_fee"].includes(eventType) && fillPayload(c3, live).reroute_id))
      .sort((a, b) => fillOf(a) - fillOf(b))
      .map((c3) => ({ c3, holding: fillHolding(t.js, fillOf(c3)) }))
      // One per fill, except the swap: its legs (A3a USDT→USDC, A3b USDC→OUSD) each post once
      .filter(({ c3, holding }) =>
        eventType === "otc.stablecoin_conversion" ? !!nextSwap(holding, variantOf(c3.payload)) : !t.steps.some((s) => s.event_type === eventType && s.fill === fillOf(c3)),
      )
      .map(({ c3, holding }) => {
        const cp = fillPayload(c3, live);
        const off = c3.event_type === OFF.O2;
        const e = off ? { usdOwed: r2(ngn(cp.destination_amount)), ngnPaid: null } : c3Economics(cp);
        return {
          holding, // the coin the fill holds now (after A2 and any swaps): what its next step sends
          rerouted_from: cp.rerouted_from || null,
          next_swap: nextSwap(holding, variantOf(cp)),
          ...t,
          route: cp.route || t.route,
          corridor: cp.corridor || t.corridor,
          fill: fillOf(c3),
          fills: t.c3s.length,
          c3_id: c3.id,
          rail: cp.rail || null,
          variant: variantOf(cp),
          fill_ngn: off ? null : r2(ngn(cp.principal_ngn) + ngn(cp.fee_ngn)),
          usd_owed: e.usdOwed,
          ngn_paid: e.ngnPaid,
          actual_buy_rate: Number(actualBuy(cp)) || null,
        };
      });
  };
  const rows = [...byTrade.values()].flatMap((t) =>
    FILL_STEPS.has(eventType)
      ? perFill(t)
      : (eventType === EV.C2
            ? !has(t, EV.P2, EV.C3) && (t.lock ? (tradeDeposits(t.trade_id)?.remaining ?? 0) > 0.005 : has(t, EV.C2)) // a lock still due, or a top-up of a lock-less deposit
            : eventType === EV.P2
              ? t.lock && !has(t, EV.C2, EV.P2, EV.C3)
              : eventType === P1 // the facility applied to a rate lock not yet paid for
              ? t.lock && !has(t, EV.C2, EV.P2, EV.C3, P1)
              : eventType === P6 // interest runs from the payout (P2) until the facility is repaid
              ? has(t, EV.P2) && !has(t, P5)
              : eventType === P4 // what the client paid (P3) and isn't in own funds yet
              ? prefundState(t.js, valueDate).to_release > 0.005
              : eventType === P5 // the facility is repaid from own funds once the client's naira is in them
              ? has(t, P4) && !has(t, P5)
              : eventType === AC // commission still owed to an agent on the trade
                ? Object.values(agentAccrual(t.trade_id)).some((o) => o.ngn > 0.005)
              : eventType === OFF.O2 // the first receipt, or a top-up while USDT is short
                ? has(t, OFF.O1) && (!has(t, OFF.O2) || offrampState(t.js.filter((j) => LEDGER_STATUSES.includes(j.status))).short_open > 0.005)
              : eventType === EV.C3
                ? !has(t, EV.C3) || unfilledNgn(t) > 0.005 // a partial fill can be completed later
                : eventType
                  ? !has(t, eventType)
                  : true)
        ? [t]
        : [],
  );
  if (eventType === EV.C2)
    for (const t of rows) {
      const d = tradeDeposits(t.trade_id);
      if (d) Object.assign(t, { due: d.due, paid: d.paid, remaining: d.remaining, deposits: d.deposits.length, deposit_currency: d.currency });
      else {
        // No rate lock: what's been deposited so far (nothing is due)
        const deps = liveJournals().filter((j) => j.event_type === EV.C2 && j.payload?.trade_id === t.trade_id);
        Object.assign(t, { due: null, paid: r2(deps.reduce((a, j) => a + depositOf(j), 0)), remaining: null, deposits: deps.length, deposit_currency: "NGN" });
      }
    }
  if (eventType === EV.C3) for (const t of rows) if (has(t, EV.C3)) t.unfilled_ngn = unfilledNgn(t);
  // O2: the off-ramp's terms, for the form to show what's due
  if (eventType === OFF.O2)
    for (const t of rows) {
      const o1 = t.js.find((j) => j.event_type === OFF.O1);
      const st = offrampState(t.js.filter((j) => LEDGER_STATUSES.includes(j.status)));
      try {
        t.offramp = { ...offrampTerms(o1?.payload || {}), beneficiary: o1?.payload?.beneficiary || null, received: st.received, topup: !!st.anchor, short_open: st.short_open, to_pro: st.to_pro, ...(st.anchor ? { variant: variantOf({ route: "A", ...st.anchor.payload }) || "BRIDGE", rail: st.anchor.payload?.rail || null } : {}) };
      } catch {
        t.offramp = null;
      }
    }
  // AC: what each agent has open on the trade
  if (eventType === AC)
    for (const t of rows) t.agent_open = Object.entries(agentAccrual(t.trade_id)).filter(([, o]) => o.ngn > 0.005).map(([id, o]) => ({ agent_id: id, agent_name: agentById(id)?.name || id, ngn: o.ngn }));
  // P2 pays out what P1 applied to the trade
  if (eventType === EV.P2) for (const t of rows) t.facility_ngn = facilityApplied(t.trade_id);
  // P4 / P5 / P6: the pre-funded trade's figures, for the form to start from
  if ([P4, P5, P6].includes(eventType))
    for (const t of rows) {
      const f = prefundState(t.js, valueDate);
      Object.assign(t, { facility_ngn: f.applied, interest_ngn: f.interest, interest_due_ngn: f.interest_due, interest_pending_days: f.pending_days, release_ngn: f.to_release, accrue_from: f.accrue_from, accrue_days: f.accrue_days });
    }
  for (const t of rows) delete t.c3s, delete t.js; // journals stay server-side
  return { next_trade_id: nextTradeId(), rows: rows.reverse() };
}

// ── OTC tracker ────────────────────────────────────────────────────────────────────────────
// One row per trade: naira due, deposited, converted (by fill), refunded and still unfilled, and
// each fill's steps against what its route needs. GET /api/v1/trade-tracker?state=…&q=…
const STEP_EVENT = {
  "otc.desk_funded": "A1", "otc.desk_purchase": "A2", "otc.desk_maker_fee": "A2B", "otc.stablecoin_conversion": "A3", "otc.bridge_offramp": "A3C", "otc.bridge_payout": "A4A5",
  "otc.bank_offramp": "A3D", "otc.bank_payout": "A4B", "otc.lp_stablecoin_sent": "A3L",
  "otc.lp_funded": "B1", "otc.lp_confirmed": "B2D", "otc.ifx_received": "B2VR", "otc.ifx_payout": "B2VP", "otc.mercury_received": "B2IR", "otc.mercury_payout": "B2IP",
  "otc.margin_remitted": "C4", "otc.payout_returned": "R1", "otc.payout_resent": "R2",
  [ARB]: "A2X", [C3R]: "C3R",
};
// A swap's code by its leg, as its Document No. has it: into OUSD is A3B, any other A3A
const stepCode = (j) => (j.event_type === "otc.stablecoin_conversion" ? (j.payload?.to_asset === "OUSD" ? "A3B" : "A3A") : STEP_EVENT[j.event_type]);
// What a fill needs after its C3, by route and route A variant (optional steps: A2B maker fee, a
// swap on BANK / LP, R1 / R2). Route A via Bridge pays from USD at Bridge (10330), so the coin goes
// all the way: USDT → USDC (A3A, only when A2 bought USDT), USDC → OUSD (A3B), OUSD off-ramped to
// Bridge (A3C), then the payout (A4A5): see bridgePath.
const FILL_PATH = { A: ["A1", "A2", "A3B", "A3C", "A4A5", "C4"], "A/BANK": ["A1", "A2", "A3D", "A4B", "C4"], "A/LP": ["A1", "A2", "A3L", "B2D", "C4"], "B-DIRECT": ["B1", "B2D", "C4"], "B-VIA": ["B1", "B2VR", "B2VP", "C4"], "B-INC": ["B1", "B2IR", "B2IP", "C4"] };
// The event a tracker step code is entered as (A3: the next swap leg, A3a or A3b)
const CODE_EVENT = { ...Object.fromEntries(Object.entries(STEP_EVENT).map(([ev, code]) => [code, ev])), A3A: "otc.stablecoin_conversion", A3B: "otc.stablecoin_conversion", C2: EV.C2, C3: EV.C3 };
// Route A via Bridge: A3A only when the coin A2 bought is USDT and no swap took it straight to OUSD
function bridgePath(js, fill) {
  const mine = (type) => js.filter((j) => j.event_type === type && fillOf(j) === fill);
  const bought = String(mine("otc.desk_purchase").at(-1)?.payload?.asset || "USDT").toUpperCase();
  const direct = mine("otc.stablecoin_conversion").some((j) => j.payload?.from_asset === "USDT" && j.payload?.to_asset === "OUSD");
  return ["A1", "A2", ...(bought === "USDT" && !direct ? ["A3A"] : []), "A3B", "A3C", "A4A5", "C4"];
}
// A step counts as entered once it is staged, queued or posted: the next one can be entered while
// it waits for a checker (a linked step links to a staged journal)
const ENTERED = new Set(["draft", "queued", "posted", "recorded"]);
// Charges, fees and recharges a trade's journals put on Stabyl Payments: its 5xxxx cost lines
// (payout / rail, LP, exchange, off-ramp, conversion spread, gas, IC service, cost of funds,
// collection fees), Settyl's KongaPay fee included through its recharge. Settyl's own copy of a
// recharged fee isn't counted again. In NGN: an NGN line at its amount, any other at its USD (LCY)
// times `rate` (the fill's actual rate, as the FX forward is valued). Positive = a cost.
const isChargeAccount = (no) => /^5\d{4}$/.test(String(no));
function chargeLines(journals, rate) {
  const items = [];
  for (const j of journals)
    for (const d of j.documents || [])
      if (d.company === "STABYL-PAY")
        for (const l of d.lines || []) {
          if (!isChargeAccount(l.account_no)) continue;
          const sign = l.debit > 0 ? 1 : -1;
          const ngnValue = l.currency === "NGN" ? sign * (Number(l.amount_fcy) || 0) : (l.debit - l.credit) * (rate || 0);
          items.push({
            journal_id: j.id,
            document_no: j.document_no,
            step: stepCode(j) || j.step || null,
            status: j.status,
            account_no: l.account_no,
            account_name: accountByNo(l.account_no)?.name || null,
            description: l.description || null,
            currency: l.currency,
            amount: r2(sign * (Number(l.amount_fcy) || 0)),
            ngn: r2(ngnValue),
          });
        }
  return { items, total: r2(items.reduce((t, i) => t + i.ngn, 0)) };
}
// Income a trade's journals put on Stabyl Payments beyond what the Gross P&L shows on its own lines
// (spread 40110, execution variance 40190, arbitrage 40130): its 4xxxx lines, such as the customer
// fee (40120) on a C3 or kept on a C2R, and Stabyl Pro's trading fee (40210) on A2b. Positive = income;
// valued in NGN as chargeLines values a charge.
const SHOWN_INCOME = new Set(["40110", "40190", "40130"]);
function incomeLines(journals, rate) {
  const items = [];
  for (const j of journals)
    for (const d of j.documents || [])
      if (d.company === "STABYL-PAY")
        for (const l of d.lines || []) {
          if (!/^4\d{4}$/.test(String(l.account_no)) || SHOWN_INCOME.has(String(l.account_no))) continue;
          const sign = l.credit > 0 ? 1 : -1;
          const ngnValue = l.currency === "NGN" ? sign * (Number(l.amount_fcy) || 0) : (l.credit - l.debit) * (rate || 0);
          items.push({
            journal_id: j.id,
            document_no: j.document_no,
            step: stepCode(j) || j.step || null,
            status: j.status,
            account_no: l.account_no,
            account_name: accountByNo(l.account_no)?.name || null,
            description: l.description || null,
            currency: l.currency,
            amount: r2(sign * (Number(l.amount_fcy) || 0)),
            ngn: r2(ngnValue),
          });
        }
  return { items, total: r2(items.reduce((t, i) => t + i.ngn, 0)) };
}
// GST/HST carved out of one account's Stabyl Payments lines on a journal, in NGN, signed as income
// (positive on a credit): an NGN line's own tax, any other's LCY tax times `rate`, as chargeLines
// values a charge. Zero while the account's tax code is exempt.
function carvedTax(documents, accountNo, rate) {
  return r2(
    (documents || [])
      .filter((d) => d.company === "STABYL-PAY")
      .flatMap((d) => d.lines || [])
      .filter((l) => String(l.account_no) === accountNo && l.tax_base)
      .reduce((t, l) => t + (l.credit > 0 ? 1 : -1) * (l.currency === "NGN" ? Number(l.tax_fcy) || 0 : (Number(l.tax_lcy) || 0) * (rate || 0)), 0),
  );
}
/**
 * A C3's margin in NGN, each part net of the GST/HST carved out of it (owed to the CRA on 20150, not
 * income): the expected spread at the lock day's market (40110 as posted: a forward's market move
 * since the lock is restated out of it into 79050), the execution variance (40190, positive = a
 * cost) and the FX forward gain or loss (79050). The forward is in USD, valued in NGN at the fill's
 * actual rate, as the C3 posts it.
 */
export function c3Margin(payload, documents) {
  const e = c3Economics(payload);
  const rate = Number(actualBuy(payload)) || 0;
  const forwardUsd = r2((Array.isArray(payload.forward) ? payload.forward : []).reduce((t, f) => t + (Number(f.usd) || 0), 0));
  const forwardNgn = r2(forwardUsd * rate);
  const spreadTax = carvedTax(documents, "40110", rate);
  const varianceTax = r2(-carvedTax(documents, "40190", rate));
  return { usdOwed: e.usdOwed, rate, forwardUsd, forwardNgn, spreadTax, varianceTax, spread: r2(e.spread - forwardNgn - spreadTax), variance: r2(e.variance - varianceTax) };
}
// The cost-of-funds recharge a pre-funded trade carries: P7 recharges the month's facility interest
// to Stabyl Payments (50160) with the console's markup, split by route and corridor rather than by
// trade, so the trade's share is its own P6 accruals (Settyl 70110) plus that markup. One line per
// accrual, in NGN.
function costOfFundsLines(journals) {
  // P7 recharges the interest at cost, grossed up for the Canadian withholding Stabyl Payments bears
  const whtOn = (d) => caInterestWhtPct(d, otcCharges());
  const items = [];
  for (const j of journals) {
    if (j.event_type !== "otc.facility_interest") continue;
    const interest = r2((j.documents || []).filter((d) => d.company === "SETTYL").flatMap((d) => d.lines || []).filter((l) => l.account_no === "70110").reduce((t, l) => t + l.debit - l.credit, 0));
    if (Math.abs(interest) < 0.005) continue;
    const pct = whtOn(j.value_date);
    const ngnValue = pct > 0 ? r2(interest / (1 - pct / 100)) : interest;
    items.push({
      journal_id: j.id,
      document_no: j.document_no,
      step: "P6",
      status: j.status,
      account_no: "50160",
      account_name: accountByNo("50160")?.name || null,
      description: `Recharged at P7: interest ${fmtNgn(interest)} (${j.value_date}) at cost${pct > 0 ? `, grossed up for ${pct}% Canadian withholding` : ""}`,
      currency: "NGN",
      amount: ngnValue,
      ngn: ngnValue,
    });
  }
  return items;
}
// A USDT off-ramp on the tracker: O1 → O2 (its one fill) → A3A → A3B → A3C → A4A5, in USD (Stabyl
// Payments' LCY): Gross P&L = the fee (40120) and other income less the charges on its journals
// (swap spreads 50135, gas 50140, Bridge's fee 50130).
function offrampRow(tradeId, all, ok, brief) {
  const of = (type) => ok.filter((j) => j.event_type === type);
  const st = offrampState(ok.filter((j) => LEDGER_STATUSES.includes(j.status)));
  const o1 = of(OFF.O1)[0] || null, o2 = st.anchor;
  const p = { ...(o1?.payload || {}), ...(o2?.payload || {}) };
  let terms = null;
  try {
    terms = offrampTerms(p);
  } catch {}
  const received = st.received;
  const steps = all.filter((j) => STEP_EVENT[j.event_type] && fillOf(j) === 1).map((j) => ({ ...brief(j), code: stepCode(j) }));
  // O2's variant sets the path (an O2 from before variants is Bridge)
  const variant = variantOf({ route: "A", ...(o2?.payload || {}) }) || "BRIDGE";
  const need = OFFRAMP_PATH[variant] || OFFRAMP_PATH.BRIDGE;
  const path = need.map((code) => {
    const s = steps.filter((x) => x.code === code);
    const best = s.find((x) => x.status === "posted") || s.find((x) => ENTERED.has(x.status)) || s[0] || null;
    return { code, status: best?.status || "missing", id: best?.id || null, document_no: best?.document_no || null, failure_stage: best?.failure_stage || null };
  });
  // The fill's P&L counts the top-ups' and refunds' gas too
  const fillJournals = o2 ? ok.filter((j) => j.id === o2.id || isTopup(j) || (STEP_EVENT[j.event_type] && fillOf(j) === 1)) : [];
  // Values in USD: Stabyl Payments' LCY (rate 1 turns chargeLines' LCY into the P&L currency)
  const charges = chargeLines(fillJournals, 1);
  const income = incomeLines(fillJournals, 1);
  const gross = r2(income.total - charges.total);
  const code = path.find((x) => !ENTERED.has(x.status) && x.status !== "failed")?.code || null;
  const fill = o2
    ? {
        fill: 1,
        c3: brief(o2),
        route: "A",
        rerouted_from: null,
        reroute: null,
        variant,
        rail: variant === "LP" ? o2.payload.rail || null : variant === "BANK" ? "AUGUSTUS" : "DFNS",
        ngn: null,
        usd_owed: terms?.destination ?? null,
        client_sell_rate: null,
        quoted_buy_rate: null,
        actual_buy_rate: null,
        expected_spread: null,
        execution_variance: 0,
        fx_forward_ngn: 0,
        fx_forward_usd: 0,
        charges_ngn: charges.total,
        charges: charges.items,
        arbitrage_gain_usd: 0,
        arbitrage_gain_ngn: 0,
        income_ngn: income.total,
        income: income.items,
        gross_pnl: gross,
        pnl_currency: "USD",
        path,
        extras: steps.filter((x) => !need.includes(x.code)),
        next: code,
        next_event: code ? CODE_EVENT[code] : null,
        arbitrage_available: false,
        holding: fillHolding(ok, 1),
        complete: o2.status === "posted" && path.every((x) => x.status === "posted"),
      }
    : null;
  // Complete once the payout is posted and nothing is left short or owed back
  const state = !o2 ? "awaiting_deposit" : fill.complete && st.short_open <= 0.005 ? "complete" : "in_progress";
  const first = o1 || o2 || all[0];
  return {
    trade_id: tradeId,
    client_id: p.client_id || null,
    client_name: p.client_name || null,
    route: "A",
    corridor: OFFRAMP_CORRIDOR,
    value_date: first.value_date,
    last_activity: all[all.length - 1].value_date,
    prefunded: false,
    state,
    due: terms?.due ?? null,
    fee_locked: false,
    deposited: received,
    deposit_currency: "USDT",
    received_into: [],
    unswept: [],
    converted: received,
    batched_into: null,
    batch_of: [],
    refunded: 0,
    unfilled: 0,
    filled_pct: terms?.due ? Math.min(100, r2((received / terms.due) * 100)) : null,
    reverse: null,
    offramp: terms ? { ...terms, received, short_open: st.short_open, to_pro: st.to_pro, difference: o2 ? r2(received - terms.due) : null, beneficiary: p.beneficiary || null } : null,
    destination: { currency: "USD", locked: terms?.destination ?? null, converted: o2 ? (terms?.destination ?? null) : null },
    expected_spread: null,
    execution_variance: 0,
    customer_fee_ngn: null,
    fx_forward_ngn: 0,
    arbitrage_gain_ngn: 0,
    charges_ngn: fill ? charges.total : null,
    trade_charges: [],
    income_ngn: fill ? income.total : null,
    trade_income: [],
    gross_pnl: fill ? gross : null,
    pnl_currency: "USD",
    fills: fill ? [fill] : [],
    trade_steps: all.filter((j) => !STEP_EVENT[j.event_type] && j.id !== o2?.id).map(brief),
    actions: !o2
      ? [{ kind: "next", code: "O2", event_type: OFF.O2, label: "USDT received" }]
      : [
          ...(st.short_open > 0.005 ? [{ kind: "topup", code: "O2", event_type: OFF.O2, label: "Top-up", prefill: { trade_id: tradeId, amount_received: st.short_open } }] : []),
        ],
    issues: all.filter((j) => j.status === "failed").map(brief),
  };
}
const TRACKER_STATES = ["awaiting_deposit", "awaiting_conversion", "partially_filled", "in_progress", "complete", "refunded"];
export function tradeTracker(query = {}) {
  const js = S().journals.filter((j) => j.payload?.trade_id && inThisLedger(j) && j.status !== "rejected" && j.product !== "PRO");
  const byTrade = new Map();
  for (const j of js.slice().reverse()) {
    const id = String(j.payload.trade_id);
    byTrade.set(id, [...(byTrade.get(id) || []), j]);
  }
  const live = (j) => LEDGER_STATUSES.includes(j.status) || j.status === "recorded";
  const brief = (j) => ({ id: j.id, step: j.step, event_type: j.event_type, status: j.status, failure_stage: j.failure_stage || null, document_no: j.document_no, value_date: j.value_date, amount_ngn: ngn(j.payload?.amount_ngn) || null });
  // A batch C3 converts several trades' deposits under a trade ID of its own: each deposit → the
  // batch C3 that took it, so the client trades show as converted there, not awaiting conversion
  const batchOf = new Map();
  for (const j of js) if (j.event_type === EV.C3 && live(j)) for (const src of j.funding?.sources || []) batchOf.set(src, j);
  const rows = [];
  for (const [tradeId, all] of byTrade) {
    const ok = all.filter(live);
    if (all.some((j) => j.event_type === OFF.O1 || j.event_type === OFF.O2)) {
      rows.push(offrampRow(tradeId, all, ok, brief));
      continue;
    }
    const of = (type) => ok.filter((j) => j.event_type === type);
    const lock = of("otc.rate_agreed")[0] || null;
    const deposits = of(EV.C2), prefunding = of(EV.P2), c3s = of(EV.C3), refunds = of("otc.client_refund");
    const first = lock || deposits[0] || prefunding[0] || c3s[0] || all[0];
    const p = { ...(first.payload || {}), ...(lock?.payload || {}) };
    const due = lock ? lockDue(lock.payload) : null;
    const deposited = r2(deposits.reduce((t, j) => t + depositOf(j), 0));
    // Converted in another trade's batch C3: this trade's leg of it
    const batch = !of(EV.C3).length ? deposits.concat(prefunding).map((d) => batchOf.get(d.id)).find((b) => b && String(b.payload?.trade_id) !== tradeId) || null : null;
    const batchLeg = batch ? (batch.payload?.legs || []).find((l) => String(l.trade_id) === tradeId) || null : null;
    const batchedNgn = batch ? r2(batchLeg ? (batchLeg.principal_ngn != null ? ngn(batchLeg.principal_ngn) + ngn(batchLeg.fee_ngn) : ngn(batchLeg.amount_ngn)) : deposited) : 0;
    const refunded = r2(refunds.reduce((t, j) => t + ngn(j.payload?.amount_ngn) + ngn(j.payload?.cancellation_fee_ngn), 0));
    const unfilled = batch ? 0 : deposits.length ? openIn(lotBookFor(deposits.map((j) => j.id)), "21010", true) : 0;
    const prefunded = prefunding.length > 0 || c3s.some((j) => isTrue(j.payload?.prefunded));
    const pf = prefunding.length ? prefundState(ok, now().slice(0, 10)) : null;
    // Cost of funds (P6 interest + P7 markup), shared across the fills by the naira each converted
    const cof = costOfFundsLines(ok);
    const c3Total = c3s.reduce((t, j) => t + ngn(j.payload?.principal_ngn) + ngn(j.payload?.fee_ngn), 0);
    const fills = c3s
      .map((c3) => {
        const fill = fillOf(c3);
        const cp = c3.payload || {};
        const route = String(cp.route || "");
        const steps = all.filter((j) => STEP_EVENT[j.event_type] && fillOf(j) === fill).map((j) => ({ ...brief(j), code: stepCode(j) }));
        const variant = variantOf(cp);
        // Arbitrage: an A2X sale, and the re-route C3 (C3R) that moves the fill to a Route B LP. The
        // fill then needs the new route's payout steps without B1 (C3R paid the LP), then C4.
        const sale = ok.find((j) => j.event_type === ARB && fillOf(j) === fill) || null;
        const reroute = ok.find((j) => j.event_type === C3R && fillOf(j) === fill) || null;
        const newRoute = reroute ? String(reroute.payload?.route || "") : null;
        const basePath = route === "A" && (!variant || variant === "BRIDGE") ? bridgePath(ok, fill) : FILL_PATH[variant && variant !== "BRIDGE" ? `A/${variant}` : route] || ["C4"];
        const need = (sale || reroute
          ? ["A1", "A2", "A2X", "C3R", ...(FILL_PATH[newRoute] || []).filter((c) => c !== "B1" && c !== "C4"), "C4"]
          : basePath
        ).filter((c) => !(prefunded && (c === "A1" || c === "B1")));
        const done = (c) => steps.some((x) => x.code === c && x.status === "posted");
        const path = need.map((code) => {
          const s = steps.filter((x) => x.code === code);
          const best = s.find((x) => x.status === "posted") || s.find((x) => live(x)) || s[0] || null;
          return { code, status: best?.status || "missing", id: best?.id || null, document_no: best?.document_no || null, failure_stage: best?.failure_stage || null };
        });
        const extras = steps.filter((x) => !need.includes(x.code));
        const m = c3Margin(cp, c3.documents);
        const ar = m.rate;
        // Charges on this fill: its C3 and the steps entered for it (staged, queued or posted), and
        // its share of the trade's cost of funds (by the naira it converted)
        const fillJournals = ok.filter((j) => j.id === c3.id || (STEP_EVENT[j.event_type] && fillOf(j) === fill));
        const charges = chargeLines(fillJournals, ar);
        // Its customer fee (40120) and other income (A2b's Pro trading fee, 40210)
        const income = incomeLines(fillJournals, ar);
        // Arbitrage gain: 40130 on the fill's re-route C3 (USD), valued in NGN at the fill's actual rate
        const arbUsd = r2((reroute?.documents || []).flatMap((d) => (d.company === "STABYL-PAY" ? d.lines || [] : [])).filter((l) => l.account_no === "40130").reduce((t, l) => t + l.credit - l.debit, 0));
        const arbNgn = r2(arbUsd * ar);
        const share = c3Total > 0 ? (ngn(cp.principal_ngn) + ngn(cp.fee_ngn)) / c3Total : 0;
        for (const i of cof) {
          const v = r2(i.ngn * share);
          charges.items.push({ ...i, amount: v, ngn: v, ...(share < 1 ? { description: `${i.description} · ${r2(share * 100)}% to this fill` } : {}) });
          charges.total = r2(charges.total + v);
        }
        return {
          fill,
          c3: brief(c3),
          route: newRoute || route,
          rerouted_from: reroute ? route : null,
          reroute: reroute ? brief(reroute) : null,
          variant: reroute ? null : variant,
          rail: reroute ? reroute.payload?.lp_code || null : cp.rail || null,
          ngn: r2(ngn(cp.principal_ngn) + ngn(cp.fee_ngn)),
          usd_owed: m.usdOwed,
          client_sell_rate: Number(clientSell(cp)) || null, // the client's rate (the lock's)
          quoted_buy_rate: Number(quotedBuy(cp)) || null, // the desk / LP quote (fill 1's on every fill)
          actual_buy_rate: Number(actualBuy(cp)) || null, // what the fill executed at
          expected_spread: m.spread, // net of spread_tax_ngn
          spread_tax_ngn: m.spreadTax, // GST/HST carved out of 40110
          execution_variance: m.variance, // positive = executed worse than quoted (a cost); net of variance_tax_ngn
          variance_tax_ngn: m.varianceTax, // GST/HST carved out of 40190
          fx_forward_ngn: m.forwardNgn, // positive = gain
          fx_forward_usd: m.forwardUsd,
          charges_ngn: charges.total, // charges, fees & recharges (positive = a cost)
          charges: charges.items,
          arbitrage_gain_usd: arbUsd, // 40130 on the re-route C3 (positive = a gain)
          arbitrage_gain_ngn: arbNgn,
          income_ngn: income.total, // customer fee and other income (positive = income)
          income: income.items,
          gross_pnl: r2(m.spread - m.variance + m.forwardNgn + arbNgn + income.total - charges.total),
          path,
          extras,
          // The next step to enter: the first on the path not yet staged or posted (a staged C3
          // waits for its checker, but its A1 / B1 can already be entered)
          ...(() => {
            const code = path.find((x) => !ENTERED.has(x.status) && x.status !== "failed")?.code || null;
            // The re-route C3 links to the arbitrage sale, not the C3
            return { next: code, next_event: code ? CODE_EVENT[code] : null, ...(code === "C3R" && sale ? { next_sources: [sale.id] } : {}) };
          })(),
          // Arbitrage can replace the route A steps after A2: the coin is bought and still on the desk
          arbitrage_available:
            route === "A" && !sale && !reroute && steps.some((x) => x.code === "A2" && ENTERED.has(x.status)) && !steps.some((x) => PAST_A2.has(x.event_type)),
          // The coin the fill holds after A2 (and any swaps): what an arbitrage sale sells
          holding: route === "A" ? fillHolding(ok, fill) : null,
          complete: c3.status === "posted" && need.every(done),
        };
      })
      .sort((a, b) => a.fill - b.fill);
    const converted = r2(fills.reduce((t, f) => t + f.ngn, 0));
    const total = (k) => (fills.length ? r2(fills.reduce((t, f) => t + f[k], 0)) : null);
    // Charges on the trade outside its fills (P2's KongaPay fee, a C2R refund's, …), in NGN at
    // fill 1's actual rate where a line isn't in naira
    const tradeJournals = ok.filter((j) => !STEP_EVENT[j.event_type] && j.event_type !== EV.C3);
    const tradeCharges = chargeLines(tradeJournals, fills[0]?.actual_buy_rate || 0);
    // Income outside the fills: a fee kept on a refund (C2R: cancellation, or the lock's fee no fill took)
    const tradeIncome = incomeLines(tradeJournals, fills[0]?.actual_buy_rate || 0);
    // A trade with no fill (cancelled) still has a P&L when its own journals carry income or charges
    const hasPnl = fills.length > 0 || tradeIncome.items.length > 0 || tradeCharges.items.length > 0;
    // What the beneficiary gets, in the corridor's destination currency: the lock's destination
    // amount (an older lock: its principal ÷ client rate, rounded down), and what the fills owe so far
    const destination = {
      currency: destCurrency(p.corridor) || "USD",
      locked: lock ? (hasValue(lock.payload.destination_amount) ? r2(Number(lock.payload.destination_amount)) : lockUsdOwed(lock.payload)) : null,
      converted: total("usd_owed"),
    };
    const issues = all.filter((j) => j.status === "failed").map(brief);
    const state = !deposits.length && !prefunding.length && !c3s.length
      ? "awaiting_deposit"
      : batch
        ? "in_progress" // set from the batch trade's state below
      : !c3s.length
        ? refunded > 0.005 && unfilled <= 0.005 ? "refunded" : "awaiting_conversion"
        : unfilled > 0.005
          ? "partially_filled"
          : fills.every((f) => f.complete) && (!prefunding.length || pf?.repaid_posted) // a pre-funded trade ends when the facility is repaid (P5)
            ? "complete"
            : "in_progress";
    // What the trade itself needs next (each fill's next step is on the fill): its deposit (C2), a
    // top-up while the deposit is short of the lock, and a conversion (C3) of the naira still open
    // on 21010: the first fill, or the next one after a partial fill
    const actions = [];
    const short = due != null && deposited < due - 0.005;
    // A rate lock with nothing paid yet: the client deposits (C2), or Stabyl pre-funds the payout
    // before the client pays (P2)
    // A rate lock with nothing paid yet: the client deposits (C2), or Stabyl pre-funds it: P1
    // applies part of the KongaPay facility to the trade, then P2 pays it out to the desk or LP
    const applied = of(P1).length > 0;
    if (lock && !deposits.length && !prefunding.length && !c3s.length)
      actions.push(
        ...(applied
          ? [{ kind: "next", code: "P2", event_type: EV.P2, label: "Pay out" }]
          : [{ kind: "next", code: "C2", event_type: EV.C2, label: "Deposit" }, { kind: "prefund", code: "P1", event_type: P1, label: "Pre-fund" }]),
      );
    // A top-up: the lock is short, or there is no lock (nothing due, so a further deposit is always a top-up)
    else if ((short || !lock) && deposits.length && !prefunding.length && !c3s.length && !batch) actions.push({ kind: "topup", code: "C2", event_type: EV.C2, label: "Top-up" });
    const sources = (unfilled > 0.005 ? deposits : prefunding.length && !c3s.length ? prefunding : []).map((j) => j.id);
    // A pre-funded trade after its payout (P1, P2, C3, payout, P6, P3, P4, C4, P5): interest accrues
    // (P6) until the facility is repaid; the client pays the receivable (P3, links to the P2) once
    // the C3 has booked it on 11010; what they paid moves to own funds (P4); then the facility is
    // repaid (P5). C4 stays on each fill.
    if (pf) {
      const receivable = openIn(lotBookFor(prefunding.map((j) => j.id)), "11010");
      const pre = [];
      if (receivable > 0.005) pre.push({ kind: "p3", code: "P3", event_type: P3, label: pf.paid > 0.005 ? "Client pays more" : "Client pays", sources: prefunding.map((j) => j.id) });
      if (pf.to_release > 0.005) pre.push({ kind: "p4", code: "P4", event_type: P4, label: "Reclassify" });
      if (pf.released > 0.005 && pf.to_release <= 0.005 && !pf.repaid) pre.push({ kind: "p5", code: "P5", event_type: P5, label: "Repay facility" });
      // The step to take next: the first of P3, P4, P5 that's open (P6 accrues automatically)
      const main = pre.find((a) => a.code !== "P6");
      if (main && !actions.some((a) => a.kind === "next")) main.kind = "next";
      actions.push(...pre);
    }
    if (sources.length) actions.unshift({ kind: c3s.length ? "fill_more" : "next", code: "C3", event_type: EV.C3, label: c3s.length ? "Fill more" : "Convert", fill: c3s.length ? Math.max(...c3s.map(fillOf)) + 1 : null, sources });
    // Naira still open on 21010 can go back to the client (C2R): before any fill, a cancellation;
    // after one, the unfilled rest. Once the fills have converted the lock's whole principal, what
    // is left is the lock's fee no fill took (kept as revenue, 40120) and any excess (refunded).
    if (unfilled > 0.005 && deposits.length && !prefunding.length && !batch) {
      const base = { code: "C2R", event_type: "otc.client_refund", sources: deposits.map((j) => j.id) };
      const lp = lock?.payload;
      const corridor = p.corridor || "NGN-USD";
      // A cancellation keeps the console's cancellation fee (OTC charges), capped at what's open
      const cancelFee = Math.min(r2(Number(otcCharges().cancellationFeeNgn) || 0), unfilled);
      if (!c3s.length) actions.push({ ...base, kind: "cancel", label: "Cancel", prefill: { trade_id: tradeId, corridor, reason: "CANCELLED", amount_ngn: r2(unfilled - cancelFee), cancellation_fee_ngn: cancelFee, route: lp?.route || "" } });
      else {
        const converted = r2(c3s.reduce((t, j) => t + ngn(j.payload?.principal_ngn), 0));
        const lockDone = lp && converted >= ngn(lp.principal_ngn) - 0.005;
        const feeLeft = lockDone && hasValue(lp.fee_ngn) ? Math.max(0, Math.min(unfilled, r2(ngn(lp.fee_ngn) - c3s.reduce((t, j) => t + ngn(j.payload?.fee_ngn), 0)))) : 0;
        const rest = r2(unfilled - feeLeft);
        // The lock is fully converted: nothing is left to fill
        const more = lockDone ? actions.findIndex((a) => a.kind === "fill_more") : -1;
        if (more >= 0) actions.splice(more, 1);
        const route = c3s.map((j) => j.payload?.route).filter(Boolean).pop() || null;
        if (feeLeft > 0.005) actions.push({ ...base, kind: "keep_fee", label: "Keep fee", prefill: { trade_id: tradeId, corridor, reason: "UNFILLED", amount_ngn: 0, cancellation_fee_ngn: feeLeft, route: route || "" } });
        if (rest > 0.005) actions.push({ ...base, kind: "refund", label: lockDone ? "Refund excess" : "Refund unfilled", prefill: { trade_id: tradeId, corridor, reason: lockDone ? "EXCESS" : "UNFILLED", amount_ngn: rest, cancellation_fee_ngn: 0, route: "" } });
      }
    }
    // Client naira received outside 10130 (C2 / P3 received_into) and not yet swept into it (C2S):
    // A1 / B1 pay from 10130, so the sweep comes first
    const received = [...deposits, ...of(P3)].filter((j) => receivedKey(j) !== "KONGAPAY");
    const unswept = [...new Set(received.map(receivedKey))]
      .map((k) => {
        const ids = received.filter((j) => receivedKey(j) === k).map((j) => j.id);
        return { key: k, account: OTC_RECEIVING[k].account, label: OTC_RECEIVING[k].label, ngn: openIn(lotBookFor(ids), OTC_RECEIVING[k].account, false, "SETTYL"), sources: ids };
      })
      .filter((u) => u.ngn > 0.005);
    for (const u of unswept) actions.push({ kind: `sweep_${u.key.toLowerCase()}`, code: "C2S", event_type: SWEEP, label: u.key === "KONGAPAY_DIRECT" ? "KongaPay credit" : "Sweep", sources: u.sources });
    // Agent commission accrued at C3 and not yet paid (AC): one button per agent
    for (const [id, o] of Object.entries(agentAccrual(tradeId)).filter(([, x]) => x.ngn > 0.005)) actions.push({ kind: `agent_${id}`, code: "AC", event_type: AC, label: `Pay ${agentById(id)?.name || id}`, prefill: { trade_id: tradeId, agent_id: id, amount_ngn: o.ngn } });
    rows.push({
      trade_id: tradeId,
      client_id: p.client_id || null,
      client_name: p.client_name || null,
      route: p.route || fills[0]?.route || null,
      corridor: p.corridor || null,
      value_date: first.value_date,
      last_activity: all[all.length - 1].value_date,
      prefunded,
      state,
      due,
      fee_locked: !!lock && hasValue(lock.payload.fee_ngn),
      deposited,
      deposit_currency: "NGN",
      // Where the deposits landed, and the naira not yet in 10130
      received_into: [...new Set([...deposits, ...of(P3)].map(receivedKey))],
      unswept: unswept.map(({ sources, ...u }) => u),
      converted: batch ? batchedNgn : converted,
      // Converted in a batch C3 under another trade ID (its fills, payout and C4 are there)
      batched_into: batch ? { trade_id: String(batch.payload?.trade_id || ""), c3_id: batch.id, document_no: batch.document_no || null, status: batch.status } : null,
      // A batch trade: the client trades whose deposits its C3 converted
      batch_of: c3s.flatMap((c) => (c.payload?.legs || []).map((l) => l.trade_id)).filter((x, i, a) => x && x !== tradeId && a.indexOf(x) === i),
      refunded,
      unfilled,
      filled_pct: deposited > 0 ? Math.min(100, r2(((batch ? batchedNgn : converted) / deposited) * 100)) : null,
      destination,
      // Over the fills converted so far (null before the first C3)
      expected_spread: total("expected_spread"),
      spread_tax_ngn: total("spread_tax_ngn"),
      execution_variance: total("execution_variance"),
      variance_tax_ngn: total("variance_tax_ngn"),
      fx_forward_ngn: total("fx_forward_ngn"),
      arbitrage_gain_ngn: total("arbitrage_gain_ngn"),
      // Charges, fees & recharges: the fills' and the trade's own (P2, C2R, …)
      charges_ngn: hasPnl ? r2((total("charges_ngn") || 0) + tradeCharges.total) : null,
      trade_charges: tradeCharges.items,
      // Customer fee and other income: the fills' (C3 40120, A2b 40210) and the trade's own (C2R)
      income_ngn: hasPnl ? r2((total("income_ngn") || 0) + tradeIncome.total) : null,
      trade_income: tradeIncome.items,
      gross_pnl: hasPnl ? r2((total("gross_pnl") || 0) - tradeCharges.total + tradeIncome.total) : null,
      fills,
      trade_steps: all.filter((j) => !STEP_EVENT[j.event_type] && j.event_type !== EV.C3).map(brief),
      actions,
      issues,
    });
  }
  // A trade converted in a batch follows the batch trade: settling until its fills complete
  const rowOf = new Map(rows.map((r) => [r.trade_id, r]));
  for (const r of rows) if (r.batched_into) r.state = rowOf.get(r.batched_into.trade_id)?.state === "complete" ? "complete" : "in_progress";
  const q = String(query.q || "").trim().toLowerCase();
  const filtered = rows
    .filter((r) => !query.state || query.state === "all" || (query.state === "open" ? r.state !== "complete" && r.state !== "refunded" : r.state === query.state))
    .filter((r) => !q || [r.trade_id, r.client_id, r.client_name, r.batched_into?.trade_id, ...(r.batch_of || []), ...r.fills.map((f) => f.c3.document_no)].some((v) => String(v || "").toLowerCase().includes(q)))
    .reverse();
  const counts = Object.fromEntries(TRACKER_STATES.map((s) => [s, rows.filter((r) => r.state === s).length]));
  return { as_of: now().slice(0, 10), counts, total: rows.length, rows: filtered };
}

// ── Route A arbitrage ──────────────────────────────────────────────────────────────────────────
// POST /api/v1/trades/:trade_id/arbitrage: one form stages the arbitrage sale (A2X) and the re-route
// C3 (C3R) together. dry_run previews the sale and works out the re-route's figures; a C3R that
// fails validation rejects the A2X it was staged with, so nothing is left half done. direct
// (technical user) approves and posts both, the sale first.
const REROUTES = ["B-DIRECT", "B-VIA", "B-INC"];
export async function stageArbitrage(tradeId, body = {}, actor, { dryRun = false, direct = false, source = "console" } = {}) {
  const live = liveJournals();
  const fill = Number(body.fill) || 1;
  const c3 = fillC3(live, String(tradeId), fill);
  if (!c3) throw new ApiError(404, `Trade ${tradeId} has no live C3${fill > 1 ? ` for fill ${fill}` : ""}`);
  const valueDate = body.value_date || now().slice(0, 10);
  const route = String(body.route || "").toUpperCase();
  const lpCode = String(body.lp_code || "").toUpperCase();
  const lpRate = ngn(body.lp_rate);
  const base = String(body.external_id || `${tradeId}-${fill}-ARB-${Date.now()}`);
  const checks = [];
  // Sell only what the LP needs: with sale_rate (the order-book price, NGN per coin) and no
  // amount_sold, the coin to sell is the LP's naira (USD owed × lp_rate) ÷ sale_rate, rounded up
  // to the cent so the naira covers it, and proceeds_ngn = that × sale_rate unless sent. The rest of
  // the coin A2 bought stays on the desk's hot wallet (HOLDER = OWN): the gain is kept in the coin,
  // not naira. Without sale_rate the whole coin is sold, as before.
  const saleRateIn = ngn(body.sale_rate);
  const a2 = live.filter((j) => j.event_type === "otc.desk_purchase" && j.payload?.trade_id === c3.payload.trade_id && fillOf(j) === fill).at(-1);
  const held = a2 ? r2(ngn(a2.payload.amount_received)) : null;
  let sizing = null;
  let amountSold = hasValue(body.amount_sold) ? ngn(body.amount_sold) : null;
  let proceedsIn = hasValue(body.proceeds_ngn) ? ngn(body.proceeds_ngn) : null;
  if (hasValue(body.sale_rate) && !(saleRateIn > 0)) checks.push("sale_rate must be positive (NGN per coin on the order book)");
  if (saleRateIn > 0 && amountSold == null && lpRate > 0) {
    const ngnNeeded = r2(c3Economics(c3.payload).usdOwed * lpRate);
    amountSold = Math.ceil(r2((ngnNeeded / saleRateIn) * 100)) / 100;
    if (held != null && amountSold - held > 0.005) checks.push(`The LP needs NGN ${fmtNum(ngnNeeded)}: ${fmtNum(amountSold)} at ${fmtNum(saleRateIn)}, more than the ${fmtNum(held)} A2 bought`);
    if (proceedsIn == null) proceedsIn = r2(amountSold * saleRateIn);
    sizing = { mode: "LP_ONLY", sale_rate: saleRateIn, ngn_needed: ngnNeeded, amount_sold: amountSold, coin_held: held, coin_kept: held != null ? r2(Math.max(held - amountSold, 0)) : null };
  } else if (saleRateIn > 0 && proceedsIn == null && amountSold != null) proceedsIn = r2(amountSold * saleRateIn);
  const saleEvent = {
    event_type: ARB,
    external_id: `${base}-A2X`,
    value_date: valueDate,
    payload: {
      trade_id: c3.payload.trade_id,
      ...(fill > 1 ? { fill_seq: fill } : {}),
      funding_journal_id: c3.id,
      ...(hasValue(body.asset) ? { asset: body.asset } : {}),
      ...(amountSold != null ? { amount_sold: amountSold } : {}),
      proceeds_ngn: proceedsIn ?? 0,
    },
  };
  const rerouteEvent = (saleId) => ({
    event_type: C3R,
    external_id: `${base}-C3R`,
    value_date: valueDate,
    payload: { trade_id: c3.payload.trade_id, funding_journal_id: saleId, route, lp_code: lpCode, lp_rate: lpRate },
  });
  // The re-route's figures, as C3R will post them
  const figures = (proceedsNgn, saleUsd) => {
    const usd = c3Economics(c3.payload).usdOwed;
    const ngnToLp = r2(usd * lpRate);
    const saleRate = saleUsd ? proceedsNgn / saleUsd : null;
    const gainUsd = saleRate ? r2(usd - r2(ngnToLp / saleRate)) : null;
    const ar = Number(actualBuy(c3.payload)) || 0;
    const sold = amountSold ?? held;
    return { usd_owed: usd, sale_rate: saleRate ? Math.round(saleRate * 10000) / 10000 : null, ngn_to_lp: ngnToLp, ngn_left: r2(proceedsNgn - ngnToLp), gain_usd: gainUsd, gain_ngn: gainUsd != null ? r2(gainUsd * ar) : null, amount_sold: sold, coin_kept: held != null && sold != null ? r2(Math.max(held - sold, 0)) : null };
  };
  if (!REROUTES.includes(route)) checks.push(`route must be ${REROUTES.join(", ")}`);
  if (!/^LP\d{2}$/.test(lpCode)) checks.push("lp_code must be the LP's code (LP01…LP99)");
  if (!(lpRate > 0)) checks.push("lp_rate must be positive (NGN per USD the LP charges)");
  if (dryRun) {
    const sale = preview(saleEvent, { source });
    const saleLine = (sale.documents || []).flatMap((d) => d.lines || []).find((l) => l.account_no === "10310" && l.debit > 0);
    const f = figures(proceedsIn ?? 0, saleLine ? saleLine.debit : null);
    if (f.ngn_left < -0.005) checks.push(`The LP needs NGN ${fmtNum(f.ngn_to_lp)}, more than the NGN ${fmtNum(proceedsIn ?? 0)} the sale raises`);
    const warnings = f.gain_usd != null && f.gain_usd < 0 ? [`The arbitrage loses USD ${fmtNum(-f.gain_usd)}: the LP's rate is above the sale rate`] : [];
    return { dry_run: true, valid: sale.valid && !checks.length, errors: [...sale.errors, ...checks], warnings: [...sale.warnings, ...warnings], trade_id: c3.payload.trade_id, fill, c3_id: c3.id, sale, sizing, reroute: { route, lp_code: lpCode, lp_rate: lpRate, ...f } };
  }
  if (checks.length) throw new ApiError(422, checks.join("; "));
  const sale = submit(saleEvent, actor, { source });
  if (sale.status !== "draft") return { trade_id: c3.payload.trade_id, fill, sale, reroute: null, errors: sale.errors || [] };
  const reroute = submit(rerouteEvent(sale.id), actor, { source });
  if (reroute.status !== "draft") {
    reject(reroute.id, actor, "Arbitrage aborted: the re-route C3 failed validation; its sale is rejected with it");
    reject(sale.id, actor, `Arbitrage aborted: the re-route C3 ${reroute.id} failed (${(reroute.errors || []).join("; ")})`);
    return { trade_id: c3.payload.trade_id, fill, sale: find(sale.id), reroute: find(reroute.id), errors: reroute.errors || [] };
  }
  if (!direct) return { trade_id: c3.payload.trade_id, fill, sale, reroute, errors: [], sizing, figures: figures(ngn(sale.payload?.proceeds_ngn), saleOf(sale).usd) };
  // direct: the sale first, so the re-route's link is posted when it is approved
  approve(sale.id, actor, { self: true });
  const postedSale = await post(sale.id, actor);
  if (postedSale.status !== "posted") return { trade_id: c3.payload.trade_id, fill, sale: postedSale, reroute, errors: [`${sale.id} didn't post: the re-route ${reroute.id} stays staged`] };
  approve(reroute.id, actor, { self: true });
  const postedReroute = await post(reroute.id, actor);
  return { trade_id: c3.payload.trade_id, fill, sale: postedSale, reroute: postedReroute, errors: [], sizing, figures: figures(ngn(sale.payload?.proceeds_ngn), saleOf(sale).usd) };
}

/**
 * Resolve and check an event's funding link. Returns the payload to build with (link ids, trade_id
 * and prefunded filled in), the pricing book to build with, and any errors. Unlinked event types
 * get the pooled book unchanged.
 */
function resolveFunding(event, excludeId) {
  // A C2 or P2 starts a lot: nothing before it is its own, so it posts at its value (C2 the daily
  // rate, P2 the deal rate) and relieves nothing at another trade's rate (no 79010)
  if (event.event_type === EV.C2 || event.event_type === EV.P2) return { payload: event.payload, book: () => null, errors: [], funding: null };
  const spec = LINKS[event.event_type];
  if (!spec) return { payload: event.payload, book: bookFor(excludeId), errors: [], funding: null };
  const errors = [];
  const warnings = [];
  const p = { ...event.payload };
  delete p.legs; // a batch C3's legs are built here, never taken from the payload
  const live = liveJournals(excludeId);
  const label = spec.targets.map((t) => STEP_OF[t]).join(" or ");
  let ids = linkIdsOf(p);
  let auto = false;

  if (!ids.length) {
    if (p.trade_id) {
      let found = live.filter((j) => spec.targets.includes(j.event_type) && j.payload?.trade_id === p.trade_id);
      // A sweep takes only the deposits received outside 10130 (and, with from sent, that account)
      if (event.event_type === SWEEP) found = found.filter((j) => receivedKey(j) !== "KONGAPAY" && (!hasValue(p.from) || receivedKey(j) === String(p.from).trim().toUpperCase()));
      // A trade filled in parts has a C3 per fill: take the fill resolveFill picked
      if (found.length > 1 && found.every((j) => j.event_type === EV.C3)) found = found.filter((j) => fillOf(j) === (Number(p.fill_seq) || 1));
      // Matched only when it's unambiguous: one live C2 / P2 / C3 carries this trade ID
      // A C3 takes all of a trade's deposits (a short deposit and its top-ups)
      if (found.length > 1 && !(spec.multi && (found.every((j) => j.event_type === EV.C2) || event.event_type === SWEEP))) {
        errors.push(`Trade ${p.trade_id} has ${found.length} live ${label} journals (${found.map((j) => j.id).join(", ")}): send funding_journal_id${spec.multi ? "s" : ""}`);
        return { payload: p, book: bookFor(excludeId), errors, funding: null };
      }
      ids = found.map((j) => j.id);
      auto = ids.length > 0;
    }
    if (!ids.length) {
      errors.push(
        p.trade_id
          ? `No live ${label} found for trade ${p.trade_id} in this ledger: stage it first, or send funding_journal_id${spec.multi ? "s" : ""}`
          : `funding_journal_id${spec.multi ? "s" : ""} is required (the ${label} this step settles), or send trade_id to match it`,
      );
      return { payload: p, book: bookFor(excludeId), errors, funding: null };
    }
  }
  if (!spec.multi && ids.length > 1) errors.push(`Link one ${label} only (got ${ids.join(", ")})`);

  const targets = [];
  for (const id of ids) {
    const t = S().journals.find((j) => j.id === id);
    if (!t) errors.push(`funding journal ${id} not found`);
    else if (!spec.targets.includes(t.event_type)) errors.push(`${id} is ${t.step || t.event_type}: this step links to ${label}`);
    else if (t.id === excludeId) errors.push(`A journal can't fund itself`);
    else if (!LEDGER_STATUSES.includes(t.status)) errors.push(`${id} is ${t.status}: link a staged, queued or posted ${label}`);
    else if (!inThisLedger(t)) errors.push(`${id} was posted to the ${t.bc.mode} ledger, not this one: restage the trade here`);
    else targets.push(t);
  }
  if (errors.length) return { payload: p, book: bookFor(excludeId), errors, funding: null };

  // A C3's sources are its C2s or P2s; other steps inherit the sources of what they link to
  const sources = [...new Set(targets.flatMap((t) => (t.event_type === EV.C3 ? t.funding?.sources || [] : [t.id])))];
  if (!sources.length) errors.push(`${targets[0].id} (C3) has no funding link of its own: correct it first`);
  const kinds = new Set(targets.map((t) => (t.event_type === EV.C3 ? (isTrue(t.payload?.prefunded) ? EV.P2 : EV.C2) : t.event_type)));
  if (kinds.size > 1) errors.push("Don't mix client deposits (C2) and pre-funding (P2) in one trade");
  const prefundedLot = kinds.has(EV.P2);

  // trade_id: inherit from a single link; a different one is a mistake
  const tradeIds = [...new Set(targets.map((t) => t.payload?.trade_id).filter(Boolean))];
  let assigned = null;
  if (isNewTradeId(p.trade_id)) delete p.trade_id;
  if (!p.trade_id && tradeIds.length === 1) p.trade_id = tradeIds[0];
  // A batch C3 converts several trades' deposits as one trade: it gets a trade ID of its own,
  // which the A1 / B1 / C4 linked to it inherit
  else if (!p.trade_id && tradeIds.length > 1) p.trade_id = assigned = nextTradeId();
  else if (p.trade_id && targets.length === 1 && tradeIds[0] && tradeIds[0] !== p.trade_id && !(event.event_type === EV.C3 && p.parent_trade_id === tradeIds[0]))
    errors.push(`trade_id ${p.trade_id} doesn't match ${targets[0].id} (${tradeIds[0]})`);

  // A C3 on one rate-locked trade converts at the lock's client rate (every fill): left out, it is
  // taken from the C1; a different rate is refused
  if (event.event_type === EV.C3 && !errors.length && tradeIds.length === 1) {
    const lockRate = Number(clientSell(tradeDeposits(tradeIds[0], excludeId)?.lock?.payload)) || 0;
    if (lockRate) {
      if (!hasValue(p.client_sell_rate)) p.client_sell_rate = lockRate;
      else if (Math.abs(Number(p.client_sell_rate) - lockRate) > 1e-9) errors.push(`client_sell_rate ${p.client_sell_rate} doesn't match the rate lock (C1) for ${tradeIds[0]}: ${lockRate}. Leave it out to take the lock's`);
    }
  }

  // A pre-funded C3 converts what P2 already paid out: P2's route, its LP (route B: rail = lp_code)
  // and its rate (actual_buy_rate) are the C3's. Left out, they are taken; a different value is refused
  if (event.event_type === EV.C3 && !errors.length && prefundedLot) {
    const fixed = p2Terms(targets.filter((t) => t.event_type === EV.P2));
    if (fixed.error) errors.push(fixed.error);
    else
      for (const [k, v] of Object.entries(fixed.terms)) {
        const same = k === "actual_buy_rate" ? Math.abs(Number(p[k]) - Number(v)) < 1e-9 : String(p[k]) === String(v);
        if (!hasValue(p[k])) p[k] = v;
        else if (!same) errors.push(`${k} ${p[k]} doesn't match the pre-funding (P2 ${fixed.ids}): ${v}. Leave it out to take it`);
      }
  }

  // A C3's corridor is its deposits' (C2 / P2), so it relieves 21010 / 11010 on the same CORRIDOR
  // it was booked on: left out, it is taken from the link; a different one is refused
  if (event.event_type === EV.C3) {
    const corridors = [...new Set(targets.map((t) => t.payload?.corridor).filter(Boolean))];
    if (corridors.length === 1) {
      if (!hasValue(p.corridor)) p.corridor = corridors[0];
      else if (p.corridor !== corridors[0]) errors.push(`corridor ${p.corridor} doesn't match ${targets.map((t) => t.id).join(", ")} (${corridors[0]}): leave it out to take it from the link`);
    }
  }

  // A later fill: a C3 on deposits an earlier C3 has already part-converted (a partial fill
  // completed later). It keeps the trade ID; fill_seq numbers it, and the number replaces the
  // hyphen in its Document No. (TRD-261214-00012C3) and in its later steps' (see resolveFill)
  if (event.event_type === EV.C3 && !errors.length) {
    const earlier = live.filter((j) => j.event_type === EV.C3 && (j.funding?.sources || []).some((s) => sources.includes(s)) && (!excludeId || jrnNo(j.id) < jrnNo(excludeId)));
    delete p.parent_trade_id; // an earlier version gave a later fill its own trade ID
    if (earlier.length) {
      const first = earlier[earlier.length - 1]; // journals are newest first
      if (first.payload?.trade_id) p.trade_id = first.payload.trade_id;
      p.fill_seq = Math.max(...earlier.map(fillOf)) + 1;
      // Every fill keeps fill 1's quoted rate: left out, it is taken from fill 1; a different one is refused
      const quoted = Number(quotedBuy(earlier.find((j) => fillOf(j) === 1)?.payload) || quotedBuy(first.payload)) || 0;
      if (quoted) {
        if (!hasValue(p.quoted_buy_rate)) p.quoted_buy_rate = quoted;
        else if (Math.abs(Number(p.quoted_buy_rate) - quoted) > 1e-9) errors.push(`quoted_buy_rate ${p.quoted_buy_rate} doesn't match fill 1 of ${p.trade_id} (${quoted}): a later fill keeps fill 1's quoted buy rate. Leave it out to take it`);
      }
      if (p.fill_seq > 9) errors.push(`Trade ${p.trade_id} has 9 fills already: refund the rest (C2R) or start a new trade`);
      else warnings.push(`Fill ${p.fill_seq} of trade ${p.trade_id}: its C3 posts as step ${p.fill_seq}C3, and its later steps carry fill ${p.fill_seq} too`);
    } else {
      delete p.fill_seq;
      // Fill 1 on a rate-locked trade: the quoted buy rate the lock (C1) was priced against. Left
      // out, it is taken; a different one is refused, as the client sell rate is. (A lock without a
      // quote, or a trade with no lock, takes the C3's own.)
      const lockQuote = tradeIds.length === 1 ? Number(quotedBuy(tradeDeposits(tradeIds[0], excludeId)?.lock?.payload)) || 0 : 0;
      if (lockQuote) {
        if (!hasValue(p.quoted_buy_rate)) p.quoted_buy_rate = lockQuote;
        else if (Math.abs(Number(p.quoted_buy_rate) - lockQuote) > 1e-9) errors.push(`quoted_buy_rate ${p.quoted_buy_rate} doesn't match the rate lock (C1) for ${tradeIds[0]}: ${lockQuote}. Leave it out to take the lock's`);
      }
    }
    // A lock that carries a customer fee: a C3 that leaves fee_ngn out takes it pro rata to the
    // principal it converts; the fill that completes the lock takes what the earlier fills left.
    // (A batch over several trades splits its fee by the legs instead.)
    const lockP = tradeIds.length === 1 && !errors.length ? tradeDeposits(tradeIds[0], excludeId)?.lock?.payload : null;
    if (lockP && hasValue(lockP.fee_ngn) && !hasValue(p.fee_ngn) && hasValue(p.principal_ngn)) {
      const lockFee = ngn(lockP.fee_ngn), lockPrincipal = ngn(lockP.principal_ngn);
      const fills = earlier.map((j) => j.payload || {});
      const feeTaken = r2(fills.reduce((t, f) => t + ngn(f.fee_ngn), 0));
      const before = r2(fills.reduce((t, f) => t + ngn(f.principal_ngn), 0));
      const principal = ngn(p.principal_ngn);
      const left = Math.max(0, r2(lockFee - feeTaken));
      const completes = lockPrincipal > 0 && before + principal >= lockPrincipal - 0.005;
      const fee = completes ? left : Math.min(left, lockPrincipal > 0 ? r2((lockFee * principal) / lockPrincipal) : 0);
      p.fee_ngn = fee;
      if (fee > 0.005)
        warnings.push(`fee_ngn ${fmtNum(fee)} taken from the rate lock (C1) for ${tradeIds[0]}: ${completes ? `what the lock's fee of ${fmtNum(lockFee)} has left${feeTaken ? ` after ${fmtNum(feeTaken)} on earlier fills` : ""}` : `pro rata, NGN ${fmtNum(principal)} of ${fmtNum(lockPrincipal)}`}`);
    }
  }

  // prefunded follows the source (C3, C4); A1 / B1 don't exist on a pre-funded trade (P2 did that)
  if (event.event_type === EV.C3 || event.event_type === "otc.margin_remitted") {
    if (p.prefunded !== undefined && p.prefunded !== "" && isTrue(p.prefunded) !== prefundedLot)
      errors.push(prefundedLot ? "Linked to pre-funding (P2): prefunded must be true" : "Linked to a client deposit (C2): prefunded must be false");
    p.prefunded = prefundedLot;
  } else if ((event.event_type === "otc.desk_funded" || event.event_type === "otc.lp_funded") && prefundedLot) {
    errors.push(`Trade ${p.trade_id || ""} is pre-funded: the desk / LP was funded at P2, so there is no ${event.event_type === "otc.desk_funded" ? "A1" : "B1"}`.replace("  ", " "));
  }

  // A1 / B1 / C4 / C2R pay out of 10130: client naira received elsewhere (C2 received_into) and not
  // yet swept (C2S) isn't there yet
  if (["otc.desk_funded", "otc.lp_funded", "otc.margin_remitted", "otc.client_refund"].includes(event.event_type) && !errors.length) {
    const deps = sources.map((id) => S().journals.find((j) => j.id === id)).filter((j) => j && receivedKey(j) !== "KONGAPAY");
    if (deps.length) {
      const book = lotBookFor(sources, excludeId);
      const unswept = [...new Set(deps.map(receivedKey))].map((k) => [k, openIn(book, OTC_RECEIVING[k].account, false, "SETTYL")]).filter(([, n]) => n > 0.005);
      if (unswept.length)
        warnings.push(`${unswept.map(([k, n]) => `NGN ${fmtNum(n)} on ${OTC_RECEIVING[k].account} (${k})`).join(" and ")} not yet swept into 10130 for ${p.trade_id || sources.join(", ")}: stage the sweep (C2S) before this payment leaves 10130`);
    }
  }

  // A1 / B1 / C4 take their amounts from the C3 they settle: a value sent must match it
  let derived = null;
  const c3 = targets.length === 1 && targets[0].event_type === EV.C3 ? targets[0] : null;
  // A step linked to a later fill's C3 carries its fill number (its Document No. follows it)
  if (c3) {
    if (fillOf(c3) > 1) p.fill_seq = fillOf(c3);
    else delete p.fill_seq;
  }
  if (c3 && FROM_C3[event.event_type]) {
    const cp = c3.payload || {};
    const route = String(cp.route || "");
    if (!route) errors.push(`${c3.id} (C3) has no route: correct the C3 first`);
    else if (event.event_type === "otc.desk_funded" && route !== "A") errors.push(`${c3.id} is a route ${route} trade: only route A funds the desk wallet (A1); use B1`);
    else if (event.event_type === "otc.lp_funded" && !route.startsWith("B")) errors.push(`${c3.id} is a route ${route} trade: only route B pays a fiat LP (B1); use A1`);
    derived = FROM_C3[event.event_type](cp, c3Economics(cp));
    for (const [k, v] of Object.entries(derived)) {
      if (v === undefined || v === null || v === "") {
        delete derived[k];
        continue;
      }
      const sent = p[k];
      if (sent !== undefined && sent !== null && sent !== "") {
        const differs = typeof v === "number" ? Math.abs(Number(sent) - v) > 0.005 : String(sent) !== String(v);
        if (differs) errors.push(`${k} ${typeof v === "number" ? fmtNum(Number(sent)) : sent} doesn't match the C3 ${c3.id} (${typeof v === "number" ? fmtNum(v) : v}): leave it out to take it from the C3`);
      }
      p[k] = v;
    }
  }
  // P3: a client paying in parts posts each payment as a top-up (P3B, P3C…) on the same P2
  if (event.event_type === "otc.prefunded_client_paid" && targets.length === 1) {
    const before = live.filter((j) => j.event_type === event.event_type && (j.funding?.links || []).includes(targets[0].id) && (!excludeId || jrnNo(j.id) < jrnNo(excludeId)));
    if (before.length) p.payment_seq = before.length + 1;
    else delete p.payment_seq;
    if (p.payment_seq > 26) errors.push(`${targets[0].id} has 26 client payments already`);
  }
  // C2R: a second refund from the same deposits posts as C2RB, C2RC…
  if (event.event_type === "otc.client_refund") {
    const before = live.filter((j) => j.event_type === event.event_type && (j.funding?.sources || []).some((s) => sources.includes(s)) && (!excludeId || jrnNo(j.id) < jrnNo(excludeId)));
    if (before.length) p.refund_seq = before.length + 1;
    else delete p.refund_seq;
    if (p.refund_seq > 26) errors.push(`${sources.join(", ")} has 26 refunds already`);
    // KongaPay's payout fee on the refund posts to 50110, which carries ROUTE: take it from the
    // trade's rate lock (C1) when the platform leaves it out
    // trade's rate lock (C1) when the platform leaves it out; a lock with no route (fills can take
    // different routes) falls back to the trade's last fill (C3)
    // A cancellation keeps the console's cancellation fee (OTC charges) when the payload leaves it
    // out, capped at the naira open; the refund is then what's open less the fee
    const reason = String(p.reason || "CANCELLED").toUpperCase();
    if (reason === "CANCELLED" && !hasValue(p.cancellation_fee_ngn) && sources.length && !errors.length) {
      const open = openIn(lotBookFor(depositPot(sources, excludeId), excludeId), "21010", true);
      const fee = Math.min(r2(Number(otcCharges().cancellationFeeNgn) || 0), open);
      p.cancellation_fee_ngn = fee;
      if (fee > 0.005) {
        warnings.push(`cancellation_fee_ngn ${fmtNum(fee)} taken from the console's cancellation fee (OTC charges); send cancellation_fee_ngn 0 to waive it`);
        if (ngn(p.amount_ngn) + fee - open > 0.005) {
          const refund = Math.max(0, r2(open - fee));
          warnings.push(`amount_ngn ${fmtNum(ngn(p.amount_ngn))} cut to ${fmtNum(refund)}: NGN ${fmtNum(open)} is open, less the fee`);
          p.amount_ngn = refund;
        }
      }
    }
    if (!p.route && p.trade_id) {
      const lastFill = live.filter((j) => j.event_type === EV.C3 && j.payload?.trade_id === p.trade_id).sort((a, b) => fillOf(b) - fillOf(a))[0];
      const route = tradeDeposits(p.trade_id, excludeId)?.lock?.payload?.route || lastFill?.payload?.route;
      if (route) p.route = route;
    }
  }

  // C2S: from and amount_ngn default to where the linked deposits landed and what is still open there
  if (event.event_type === SWEEP && !errors.length) {
    const keys = [...new Set(targets.map(receivedKey))];
    if (keys.includes("KONGAPAY")) errors.push(`${targets.filter((t) => receivedKey(t) === "KONGAPAY").map((t) => t.id).join(", ")} landed in the KongaPay settlement account (10130): nothing to sweep`);
    else if (!hasValue(p.from)) {
      if (keys.length > 1) errors.push(`The linked deposits landed in ${keys.join(" and ")}: send from, and sweep each account separately`);
      else p.from = keys[0];
    } else {
      p.from = String(p.from).trim().toUpperCase();
      const off = targets.filter((t) => receivedKey(t) !== p.from);
      if (off.length) errors.push(`${off.map((t) => `${t.id} landed in ${receivedKey(t)}`).join("; ")}, not ${p.from}`);
    }
    if (!errors.length) {
      const open = openIn(lotBookFor(sources, excludeId), OTC_RECEIVING[p.from].account, false, "SETTYL");
      if (!hasValue(p.amount_ngn)) p.amount_ngn = open;
      if (open <= 0.005) errors.push(`Nothing is open on ${OTC_RECEIVING[p.from].account} for ${sources.join(", ")}: already swept`);
      else if (open - ngn(p.amount_ngn) > 0.005) warnings.push(`NGN ${fmtNum(r2(open - ngn(p.amount_ngn)))} still to sweep from ${OTC_RECEIVING[p.from].account} for ${sources.join(", ")}`);
    }
    // A second sweep from the same deposits posts as C2SB, C2SC…
    const before = live.filter((j) => j.event_type === SWEEP && (j.funding?.sources || []).some((x) => sources.includes(x)) && (!excludeId || jrnNo(j.id) < jrnNo(excludeId)));
    if (before.length) p.sweep_seq = before.length + 1;
    else delete p.sweep_seq;
    if (!p.client_id) p.client_id = targets[0].payload?.client_id;
    if (!p.client_name && targets[0].payload?.client_name) p.client_name = targets[0].payload.client_name;
    if (!p.corridor && targets[0].payload?.corridor) p.corridor = targets[0].payload.corridor;
  }

  if (spec.multi) {
    p.funding_journal_ids = ids;
    delete p.funding_journal_id;
  } else {
    p.funding_journal_id = ids[0];
    delete p.funding_journal_ids;
  }

  // A batch C3 over several trades: one leg per client trade, so client money and revenue post
  // by client (rules.js C3). Locks give each leg's principal, fee and USD owed.
  let lotBooks = {};
  if (event.event_type === EV.C3 && !errors.length) {
    const groups = new Map();
    for (const t of targets) {
      const key = t.payload?.trade_id || t.id;
      groups.set(key, [...(groups.get(key) || []), t]);
    }
    if (groups.size > 1) {
      const legs = [...groups.entries()].map(([key, ts]) => {
        const lock = tradeDeposits(ts[0].payload?.trade_id)?.lock?.payload || null;
        const cp = ts[0].payload || {};
        const ids = ts.map((t) => t.id);
        const lotBook = lotBookFor(ids, excludeId);
        return {
          key,
          trade_id: cp.trade_id || null,
          client_id: lock?.client_id || cp.client_id || null,
          client_name: lock?.client_name || cp.client_name || null,
          sources: ids,
          ...(lock ? { principal_ngn: ngn(lock.principal_ngn), fee_ngn: ngn(lock.fee_ngn), fee_locked: hasValue(lock.fee_ngn), client_sell_rate: Number(clientSell(lock)), quoted_buy_rate: Number(quotedBuy(lock)) || null, usd_owed: lockUsdOwed(lock) } : {}),
          amount_ngn: prefundedLot ? null : openIn(lotBook, "21010", true),
          lotBook,
        };
      });
      const full = legs.every((l) => l.principal_ngn != null);
      const sum = (k) => r2(legs.reduce((t, l) => t + ngn(l[k]), 0));
      const list = (k) => legs.map((l) => `${l.key} ${fmtNum(l[k])}`).join(" + ");
      let split = true;
      if (full) {
        if (Math.abs(sum("principal_ngn") - ngn(p.principal_ngn)) > 0.005) errors.push(`principal_ngn ${fmtNum(ngn(p.principal_ngn))} doesn't match the batch's rate locks: ${list("principal_ngn")} = ${fmtNum(sum("principal_ngn"))}`);
        // Locks without a fee: the C3's fee is split over the trades by principal (rounding on the largest)
        if (!legs.every((l) => l.fee_locked)) {
          const fee = ngn(p.fee_ngn), base = sum("principal_ngn");
          const big = legs.reduce((b, l) => (l.principal_ngn > b.principal_ngn ? l : b), legs[0]);
          for (const l of legs) l.fee_ngn = base ? r2((fee * l.principal_ngn) / base) : 0;
          big.fee_ngn = r2(big.fee_ngn + fee - sum("fee_ngn"));
          if (fee > 0.005) warnings.push(`Customer fee ${fmtNum(fee)} split over the batch by principal: ${list("fee_ngn")}`);
        } else if (Math.abs(sum("fee_ngn") - ngn(p.fee_ngn)) > 0.005) errors.push(`fee_ngn ${fmtNum(ngn(p.fee_ngn))} doesn't match the batch's rate locks: ${list("fee_ngn")} = ${fmtNum(sum("fee_ngn"))}`);
        if (p.usd_owed === undefined || p.usd_owed === null || p.usd_owed === "") p.usd_owed = sum("usd_owed");
        else if (Math.abs(ngn(p.usd_owed) - sum("usd_owed")) > 0.005) errors.push(`usd_owed ${fmtNum(ngn(p.usd_owed))} doesn't match the batch's rate locks (each client rounded down): ${list("usd_owed")} = ${fmtNum(sum("usd_owed"))}`);
        // Each client converts at its own lock's rates: the leg carries them (a lock without a quote
        // takes the batch's quoted_buy_rate). The batch's own rates are then the blend: Σ principal ÷
        // Σ USD owed, and the quote weighted by USD owed. Left out they are filled in; a value sent
        // must be the locks' common rate or that blend.
        const blendOf = (k, rate) => {
          const rates = legs.map((l) => Number(l[k]));
          const same = rates.every((r) => Math.abs(r - rates[0]) < 1e-9);
          const value = same ? rates[0] : Math.round(rate() * 1e6) / 1e6;
          if (!hasValue(p[k])) {
            p[k] = value;
            if (!same) warnings.push(`${k} differs by client (${legs.map((l) => `${l.key} ${l[k]}`).join(", ")}): each client converts at its own lock's; the batch shows the blend, ${value}`);
          } else if (Math.abs(Number(p[k]) - value) > 1e-6)
            errors.push(
              same
                ? `${k} ${p[k]} doesn't match the batch's rate locks (${value}). Leave it out to take theirs`
                : `${k} ${p[k]}: the batch's rate locks differ by client (${legs.map((l) => `${l.key} ${l[k]}`).join(", ")}), and each converts at its own. Leave it out`,
            );
        };
        blendOf("client_sell_rate", () => sum("principal_ngn") / sum("usd_owed"));
        if (legs.every((l) => l.quoted_buy_rate)) blendOf("quoted_buy_rate", () => legs.reduce((t, l) => t + ngn(l.usd_owed) * l.quoted_buy_rate, 0) / sum("usd_owed"));
        else if (hasValue(p.quoted_buy_rate)) for (const l of legs) if (!l.quoted_buy_rate) l.quoted_buy_rate = Number(p.quoted_buy_rate);
        if (!prefundedLot)
          for (const l of legs) {
            const due = r2(l.principal_ngn + l.fee_ngn);
            if (due - l.amount_ngn > 0.005) errors.push(`${l.key} has NGN ${fmtNum(l.amount_ngn)} deposited, short of its lock's NGN ${fmtNum(due)}: stage a top-up deposit first`);
          }
      } else {
        const unlocked = legs.filter((l) => l.principal_ngn == null).map((l) => l.key);
        // Without locks the client split is the deposits themselves: only when they are exactly the batch
        if (prefundedLot || Math.abs(sum("amount_ngn") - r2(ngn(p.principal_ngn) + ngn(p.fee_ngn))) > 0.005) {
          split = false;
          warnings.push(`${unlocked.join(", ")} ${unlocked.length > 1 ? "have" : "has"} no rate lock, and the deposits don't match the batch exactly: the C3 isn't split by client`);
        } else warnings.push(`${unlocked.join(", ")} ${unlocked.length > 1 ? "have" : "has"} no rate lock: client money is split by client, revenue isn't`);
      }
      if (split) {
        p.legs = legs.map(({ lotBook, fee_locked, ...l }) => l);
        lotBooks = Object.fromEntries(legs.map((l) => [l.key, l.lotBook]));
      }
    }
  }

  // A lock settling later than T+2 is an FX forward: the C3 splits the market move since the
  // lock out of the spread, to 79050 (set by the server; recomputed on every staging)
  if (event.event_type === EV.C3) {
    delete p.forward;
    if (!errors.length) {
      const deals = Array.isArray(p.legs) && p.legs.length > 1
        ? p.legs.filter((l) => l.trade_id && l.principal_ngn != null).map((l) => [l.trade_id, ngn(l.principal_ngn), l.client_id])
        : p.trade_id ? [[p.trade_id, ngn(p.principal_ngn), p.client_id]] : [];
      const fwd = deals.map(([t, principal, client]) => forwardMove(t, principal, event.value_date, warnings, client)).filter(Boolean);
      if (fwd.length) p.forward = fwd;
    }
  }

  // A C3 or a refund drawing on deposits draws on their pot (depositPot): an earlier fill may have
  // converted part of it under another deposit's link
  const book = lotBookFor([EV.C3, "otc.client_refund"].includes(event.event_type) ? depositPot(sources, excludeId) : sources, excludeId);
  const rel = spec.relieves(p);
  const fmt = (n) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (rel && !errors.length) {
    const open = openIn(book, rel.account, rel.credit, rel.company);
    if (rel.amount - open > 0.005)
      errors.push(
        event.event_type === "otc.prefunded_client_paid"
          ? `NGN ${fmt(rel.amount)} is more than the NGN ${fmt(open)} still due on 11010 for ${sources.join(", ")}: the client paid more than the receivable; book the excess as a client deposit (C2)`
          : `NGN ${fmt(rel.amount)} is more than the NGN ${fmt(open)} open on ${rel.account} for ${sources.join(", ")}`,
      );
    // A client paying part of a pre-funded trade: the rest is still due
    else if (event.event_type === "otc.prefunded_client_paid" && open - rel.amount > 0.005)
      warnings.push(`NGN ${fmt(r2(open - rel.amount))} still due on 11010 for ${sources.join(", ")}: stage a top-up payment (P3) when the client pays the rest`);
    // A deposit larger than the trade: the rest stays the client's money on 21010
    else if (event.event_type === EV.C3 && open - rel.amount > 0.005)
      warnings.push(`NGN ${fmt(r2(open - rel.amount))} stays open on 21010 for ${sources.join(", ")}: it can fund a later C3 or be refunded`);
  }
  return { payload: p, book, lotBooks, errors, warnings, funding: { links: ids, sources, auto }, assigned, derived };
}

// What a step can link to, with each lot's open naira: GET /api/v1/funding-sources?event_type=…
export function fundingSources(eventType) {
  const spec = LINKS[eventType];
  if (!spec) throw new ApiError(400, `${eventType || "event_type"} doesn't take a funding link`);
  const live = liveJournals();
  const lockOf = (tradeId) => tradeId && live.concat(S().journals.filter((j) => j.status === "recorded")).find((j) => j.event_type === "otc.rate_agreed" && j.payload?.trade_id === tradeId);
  // Deposits are read as their pot (depositPot): a deposit on its own is its own pot
  const deps = live.filter((j) => j.event_type === EV.C2);
  const OPEN_ACCTS = [["21010", true], ["13013", false], ["11010", false], ["10310", false]];
  const rows = [];
  for (const t of live.filter((j) => spec.targets.includes(j.event_type))) {
    const sources = t.event_type === EV.C3 ? t.funding?.sources || [] : [t.id];
    if (!sources.length) continue;
    const pot = t.event_type === EV.C2 ? depositPot([t.id]) : sources;
    const book = lotBookFor(pot);
    const open = {};
    const potOpen = {};
    for (const [acct, credit] of OPEN_ACCTS) {
      if (acct === "10310" && eventType !== C3R) continue; // desk naira: only what a re-route C3 pays the LP from
      const b = book("STABYL-PAY", acct, "NGN");
      let amt = openIn(book, acct, credit);
      potOpen[acct] = amt;
      // A pot of several deposits: what's open is held by the newest deposits first (the oldest
      // were converted first), so picking them all adds up to the pot's open naira
      if (pot.length > 1 && amt > 0.005) {
        let left = amt;
        for (const d of pot.map((id) => deps.find((j) => j.id === id)).filter(Boolean).sort((a, b2) => jrnNo(b2.id) - jrnNo(a.id))) {
          const share = Math.min(ngn(d.payload?.amount_ngn), left);
          left = r2(left - share);
          if (d.id === t.id) {
            amt = r2(share);
            break;
          }
        }
      } else if (pot.length > 1) amt = 0;
      if (Math.abs(amt) > 0.005) open[acct] = { ngn: amt, book_rate: b?.lcy ? Math.abs(b.fcy / b.lcy) : null };
    }
    // A deposit received outside 10130: what is still to sweep (C2S) from Settyl's receiving account
    const recv = [EV.C2, "otc.prefunded_client_paid"].includes(t.event_type) ? receivedKey(t) : "KONGAPAY";
    if (recv !== "KONGAPAY") {
      const acct = OTC_RECEIVING[recv].account;
      const n = openIn(lotBookFor([t.id]), acct, false, "SETTYL");
      if (n > 0.005) open[acct] = { ngn: n, book_rate: null };
    }
    const prefunded = t.event_type === EV.P2 || (t.event_type === EV.C3 && isTrue(t.payload?.prefunded));
    const linked = live.filter((j) => (j.funding?.links || []).includes(t.id)).map((j) => ({ id: j.id, step: j.step, status: j.status }));
    // Only what this step can still use
    const usable =
      eventType === SWEEP
        ? recv !== "KONGAPAY" && (open[OTC_RECEIVING[recv].account]?.ngn || 0) > 0.005
        : eventType === "otc.client_refund"
        ? (open["21010"]?.ngn || 0) > 0.005
        : eventType === EV.C3
        ? t.event_type === EV.C2
          ? (potOpen["21010"] || 0) > 0.005 // every deposit of a pot with naira open: a fill draws on them together
          : !live.some((j) => j.event_type === EV.C3 && (j.funding?.sources || []).includes(t.id))
        : eventType === "otc.prefunded_client_paid"
          ? (open["11010"]?.ngn || 0) > 0.005
          : eventType === ARB // a route A fill with its A2 in and the coin still on the desk
          ? String(t.payload?.route || "") === "A" && live.some((j) => j.event_type === "otc.desk_purchase" && j.payload?.trade_id === t.payload?.trade_id && fillOf(j) === fillOf(t)) && !live.some((j) => (PAST_A2.has(j.event_type) || j.event_type === ARB) && j.payload?.trade_id === t.payload?.trade_id && fillOf(j) === fillOf(t))
          : eventType === C3R // the sale's naira still on 10310, not yet re-routed
          ? (open["10310"]?.ngn || 0) > 0.005 && !live.some((j) => j.event_type === C3R && (j.funding?.links || []).includes(t.id))
          : (open["13013"]?.ngn || 0) > 0.005 && !(prefunded && eventType !== "otc.margin_remitted");
    if (!usable) continue;
    // A C3 is one fill: A1 / A-route steps only for a route A fill, B1 / B-route steps only for a
    // route B one, and a fill that already has this step isn't offered again
    if (t.event_type === EV.C3) {
      const r = String(t.payload?.route || "");
      if (ROUTE_A_STEPS.has(eventType) && r !== "A") continue;
      if (ROUTE_B_STEPS.has(eventType) && !r.startsWith("B")) continue;
      if (live.some((j) => j.event_type === eventType && (j.funding?.links || []).includes(t.id))) continue;
    }
    const p = t.payload || {};
    const lock = lockOf(p.trade_id)?.payload;
    rows.push({
      id: t.id,
      step: STEP_OF[t.event_type],
      status: t.status,
      document_no: t.document_no,
      trade_id: p.trade_id || null,
      client_id: p.client_id || lock?.client_id || null,
      client_name: p.client_name || lock?.client_name || null,
      route: p.route || lock?.route || null,
      corridor: p.corridor || null,
      value_date: t.value_date,
      received_into: recv,
      amount_ngn: ngn(p.amount_ngn) || ngn(p.principal_ngn) + ngn(p.fee_ngn),
      prefunded,
      sources,
      open,
      lock: lock ? { principal_ngn: lock.principal_ngn, fee_ngn: lock.fee_ngn, client_sell_rate: Number(clientSell(lock)) || null, quoted_buy_rate: Number(quotedBuy(lock)) || null } : null,
      linked,
      // A P2: the route, rail and rate its C3 takes (p2Terms)
      ...(t.event_type === EV.P2 ? { p2_terms: p2Terms([t]).terms } : {}),
      // A deposit or pre-funding: what its fills (C3s) have converted so far, so the next fill can
      // start from what's left of the lock
      ...([EV.C2, EV.P2].includes(t.event_type)
        ? (() => {
            const c3s = live.filter((j) => j.event_type === EV.C3 && (j.funding?.sources || []).some((id) => pot.includes(id))); // the pot's fills
            const sum = (k) => r2(c3s.reduce((a, j) => a + ngn(j.payload?.[k]), 0));
            const fill1 = c3s.find((j) => fillOf(j) === 1) || c3s[c3s.length - 1];
            return { converted: { fills: c3s.length, principal_ngn: sum("principal_ngn"), fee_ngn: sum("fee_ngn"), quoted_buy_rate: Number(quotedBuy(fill1?.payload)) || null } };
          })()
        : {}),
      // A C3 (one fill): its fill number and what this step takes from it (A1 / B1 NGN paid, C4 margin)
      ...(t.event_type === EV.C3
        ? (() => {
            const e = c3Economics(p);
            const d = FROM_C3[eventType]?.(p, e);
            return { fill: fillOf(t), step_amount_ngn: d ? r2(ngn(d.amount_ngn)) : null };
          })()
        : {}),
    });
  }
  return rows;
}

// A journal's funding links both ways, with its lot's open naira: GET /api/v1/journals/:id/funding
export function journalFunding(id) {
  const j = find(id);
  const brief = (x) => ({ id: x.id, step: x.step, document_no: x.document_no, status: x.status, value_date: x.value_date });
  const fundedBy = (j.funding?.links || []).map((l) => S().journals.find((x) => x.id === l)).filter(Boolean).map(brief);
  const linked = S().journals.filter((x) => (x.funding?.links || []).includes(j.id)).map(brief).reverse();
  // A deposit converted in a batch shares the batch C3's lot: show that whole lot, not its own slice
  const joined = [EV.C2, EV.P2].includes(j.event_type) && liveJournals().find((x) => x.event_type === EV.C3 && (x.funding?.sources || []).includes(j.id));
  const sources = [EV.C2, EV.P2].includes(j.event_type) ? joined?.funding.sources || [j.id] : j.funding?.sources || [];
  const open = {};
  if (sources.length && LEDGER_STATUSES.includes(j.status)) {
    const book = lotBookFor(sources);
    for (const [acct, credit] of [["21010", true], ["13013", false], ["11010", false]]) {
      const b = book("STABYL-PAY", acct, "NGN");
      if (b && (Math.abs(b.fcy) > 0.005 || Math.abs(b.lcy) > 0.005)) open[acct] = { ngn: openIn(book, acct, credit), usd: r2((credit ? -1 : 1) * b.lcy), book_rate: b.lcy ? Math.abs(b.fcy / b.lcy) : null };
    }
  }
  // A deposit converted in a batch: the batch's trade ID, so the trade's trail shows where it went
  const batchedInto = joined && joined.payload?.trade_id !== j.payload?.trade_id ? { id: joined.id, trade_id: joined.payload?.trade_id || null } : null;
  return { funded_by: fundedBy, linked, sources, auto: !!j.funding?.auto, backfilled: !!j.funding?.backfilled, open, batched_into: batchedInto };
}

// One-off: link journals staged before funding links existed, oldest first, by trade_id (a C3
// with no trade-matched C2 falls back to the same client and amount). Records the link only;
// amounts already posted don't change. POST /api/v1/admin/backfill-funding
export function backfillFunding() {
  const live = liveJournals().slice().reverse();
  const used = new Set(live.flatMap((j) => j.funding?.sources || []));
  const linked = [], unlinked = [];
  for (const j of live) {
    const spec = LINKS[j.event_type];
    if (!spec || j.funding) continue;
    const p = j.payload || {};
    const before = live.slice(0, live.indexOf(j));
    let targets = p.trade_id ? before.filter((t) => spec.targets.includes(t.event_type) && t.payload?.trade_id === p.trade_id) : [];
    if (!targets.length && j.event_type === EV.C3 && !isTrue(p.prefunded)) {
      const amt = r2(ngn(p.principal_ngn) + ngn(p.fee_ngn));
      targets = before.filter((t) => t.event_type === EV.C2 && !used.has(t.id) && t.payload?.client_id === p.client_id && r2(ngn(t.payload?.amount_ngn)) === amt).slice(0, 1);
    }
    if (!spec.multi) targets = targets.slice(0, 1);
    const sources = [...new Set(targets.flatMap((t) => (t.event_type === EV.C3 ? t.funding?.sources || [] : [t.id])))];
    if (!sources.length) {
      unlinked.push({ id: j.id, step: j.step, trade_id: p.trade_id || null });
      continue;
    }
    sources.forEach((s) => used.add(s));
    j.funding = { links: targets.map((t) => t.id), sources, auto: true, backfilled: true };
    j.history.push({ at: now(), action: "linked", by: "engine", note: `${fundingNote(j.funding)} (backfilled; amounts unchanged)` });
    linked.push({ id: j.id, step: j.step, links: j.funding.links });
  }
  store.save();
  return { linked, unlinked };
}

// A rate or fee set on the console (OTC / Pro and cNGN charges) is saved on the journal when the
// payload doesn't send one, so the controls check it at the rate it was posted at and a later
// change on the console doesn't restate it
const CHARGE_STAMPS = {
  "cngn.client_deposit": ["fee_bps", (c) => c.cngnDepositFeeBps],
  "cngn.client_withdrawal": ["fee_bps", (c) => c.cngnWithdrawalFeeBps],
  "cngn.vantage_accrual": ["rate_pa", (c) => Number(c.vantageRatePct) / 100],
  "cngn.polytope_accrual": ["bps", (c) => c.polytopeRebateBps],
};
function stampCharges(event) {
  const s = CHARGE_STAMPS[event.event_type];
  if (!s) return;
  const p = event.payload || {};
  if (p[s[0]] == null || p[s[0]] === "") event.payload = { ...p, [s[0]]: Number(s[1](otcCharges())) };
}

// P5 repays the facility applied to the trade and the interest owed on it: the accruals (P6) so
// far and the days still to accrue up to the repayment (the schedule posts them; P5's own day
// isn't accrued unless it is also the payout's)
function resolveRepayment(event, excludeId) {
  if (event.event_type !== P5 || !event.payload?.trade_id) return [];
  const js = liveJournals(excludeId).filter((j) => j.payload?.trade_id === event.payload.trade_id);
  const f = prefundState(js, event.value_date);
  const p = event.payload, out = [];
  if (f.applied && Math.abs(ngn(p.amount_ngn) - f.applied) > 0.005) out.push(`Repays ${fmtNgn(ngn(p.amount_ngn))}; ${fmtNgn(f.applied)} of the facility was applied to ${p.trade_id} (P1)`);
  if (Math.abs(ngn(p.interest_ngn) - f.interest_due) > 0.005)
    out.push(`Interest ${fmtNgn(ngn(p.interest_ngn))}; ${fmtNgn(f.interest_due)} is owed to ${event.value_date}: ${fmtNgn(f.interest)} accrued (${f.accruals} P6)${f.pending_days ? ` and ${f.pending_days} day(s) still to accrue, ${fmtNgn(f.interest_pending)}` : ""}`);
  else if (f.pending_days) out.push(`${f.pending_days} day(s) of interest (${fmtNgn(f.interest_pending)}) aren't accrued yet: the daily schedule posts them once the P2 is posted, before 25020 is cleared`);
  return out;
}

// The month's OTC USD volume by route and corridor: each C3's payable credit in Stabyl Payments
// (21020, or 21022 / 21023 at their USD value), as route margin counts it. A re-routed trade (C3R)
// stays on its C3's route, as in route margin.
const PAYABLES = Object.values(PAYOUT_PAYABLE);
export function monthVolumeByRoute(journals, period) {
  const by = new Map();
  for (const j of journals) {
    if (j.event_type !== EV.C3 || String(j.value_date).slice(0, 7) !== period) continue;
    for (const d of j.documents || [])
      if (d.company === "STABYL-PAY")
        for (const l of d.lines || []) {
          if (!PAYABLES.includes(l.account_no) || !(l.credit > 0) || !l.dims?.ROUTE) continue;
          const k = `${l.dims.ROUTE}|${l.dims.CORRIDOR || "NGN-USD"}`;
          by.set(k, r2((by.get(k) || 0) + l.credit));
        }
  }
  return [...by].sort(([a], [b]) => a.localeCompare(b)).map(([k, usd_volume]) => ({ route: k.split("|")[0], corridor: k.split("|")[1], usd_volume }));
}

// The month's naira principal converted by route and corridor (C3 principal_ngn), C5's weights
export function monthPrincipalByRoute(journals, period) {
  const by = new Map();
  for (const j of journals) {
    const p = j.payload || {};
    if (j.event_type !== EV.C3 || String(j.value_date).slice(0, 7) !== period || !p.route) continue;
    const k = `${p.route}|${p.corridor || "NGN-USD"}`;
    by.set(k, r2((by.get(k) || 0) + ngn(p.principal_ngn)));
  }
  return [...by].filter(([, v]) => v > 0).sort(([a], [b]) => a.localeCompare(b)).map(([k, principal_ngn]) => ({ route: k.split("|")[0], corridor: k.split("|")[1], principal_ngn }));
}
// C5 sent without allocations (and without a route of its own) is split across every route and
// corridor active in its month by the principal each converted; period defaults to the value date's month
function resolveServiceFee(event, excludeId) {
  if (event.event_type !== "otc.settlement_service_fee") return;
  const p = { ...(event.payload || {}) };
  if ((Array.isArray(p.allocations) && p.allocations.length) || hasValue(p.route)) return;
  const period = /^\d{4}-\d{2}$/.test(p.period || "") ? p.period : String(event.value_date || "").slice(0, 7);
  const split = monthPrincipalByRoute(liveJournals(excludeId), period);
  if (split.length) event.payload = { ...p, allocations: split };
}

// Facility and transfer-pricing figures from the ledger (transferPricing.js, report §14), for what the
// payload leaves out: P0 what 25010 is missing of the facility; P6I the loan outstanding and what
// trades use that day (a catch-up: the idle balance summed day by day); P7 the month's P6 by route and
// corridor and its P6I; C5T Settyl's cost base, group charges and the fees charged in the year.
function resolveFacility(event, excludeId) {
  const t = event.event_type;
  if (![tp.EV.P0, tp.EV.P6I, tp.EV.P7, tp.EV.C5T].includes(t)) return { errors: [], warnings: [] };
  const p = { ...(event.payload || {}) };
  const errors = [];
  const warnings = [];
  const live = liveJournals(excludeId);
  const openings = S().openings;
  const charges = otcCharges();
  if (t === tp.EV.P0 && !hasValue(p.amount_ngn)) {
    p.amount_ngn = tp.facilityShortfall(live, openings, charges.facilitySizeNgn);
    if (!(p.amount_ngn > 0)) errors.push(`25010 already holds the whole facility (NGN ${fmtNum(Number(charges.facilitySizeNgn) || 0)}): nothing to book`);
    if (!hasValue(p.disbursed_on)) p.disbursed_on = charges.facilityDisbursedOn || event.value_date;
  }
  if (t === tp.EV.P6I && event.value_date) {
    const catchUp = isTrue(p.catch_up);
    const days = Math.max(1, Number(p.days) || 1);
    const span = Array.from({ length: days }, (_, i) => addDays(event.value_date, -i));
    const done = tp.idleDaysAccrued(live);
    const dup = span.filter((d) => done.has(d));
    if (dup.length) errors.push(`Idle interest for ${dup.length === 1 ? dup[0] : `${dup.at(-1)} to ${dup[0]}`} is already accrued: P6I posts once a day`);
    const from = charges.facilityDisbursedOn;
    if (from && span.at(-1) < from) errors.push(`The facility was disbursed on ${from} (OTC charges): no idle interest before it`);
    if (catchUp && days > 1) {
      const x = tp.idleSpan(live, openings, event.value_date, days);
      if (!hasValue(p.idle_ngn_days)) p.idle_ngn_days = x.idle_ngn_days;
      if (!hasValue(p.outstanding_ngn)) p.outstanding_ngn = x.outstanding;
      if (!hasValue(p.applied_ngn)) p.applied_ngn = x.applied;
    } else {
      const x = tp.idleOn(live, openings, event.value_date);
      if (!hasValue(p.outstanding_ngn)) p.outstanding_ngn = x.outstanding;
      if (!hasValue(p.applied_ngn)) p.applied_ngn = x.applied;
    }
    if (!(Number(p.outstanding_ngn) > 0)) errors.push(`No facility outstanding on 25010 on ${event.value_date}: book the disbursement (P0) first`);
  }
  if (t === tp.EV.P7) {
    const period = /^\d{4}-\d{2}$/.test(p.period || "") ? p.period : String(event.value_date || "").slice(0, 7);
    p.period = period;
    // Each part is proposed from the ledger unless it is sent: the applied interest (P6, by route)
    // and the idle interest (P6I).
    const appliedGiven = (Array.isArray(p.allocations) && p.allocations.length) || hasValue(p.interest_ngn);
    if (!appliedGiven || !hasValue(p.idle_interest_ngn)) {
      const x = tp.costOfFundsProposal(live, period);
      if (!appliedGiven && x.allocations.length) {
        p.allocations = x.allocations;
        if (x.allocations.some((a) => !a.route)) errors.push(`P6 accruals in ${period} with no route (no P2 for their trade): send allocations [{ route, corridor, interest_ngn }]`);
      }
      if (!hasValue(p.idle_interest_ngn) && x.idle_interest_ngn) p.idle_interest_ngn = x.idle_interest_ngn;
    }
    const other = live.find((j) => j.event_type === t && j.payload?.period === period);
    if (other) warnings.push(`${other.id} already recharges the cost of funds for ${period}: this adds to it`);
  }
  if (t === tp.EV.C5T && /^\d{4}$/.test(String(p.year || ""))) {
    const x = tp.trueUpProposal(live, p.year);
    for (const k of ["cost_base_ngn", "imported_ngn", "fees_charged_ngn"]) if (!hasValue(p[k])) p[k] = x[k];
    if (!(Array.isArray(p.allocations) && p.allocations.length) && !hasValue(p.route) && x.allocations.length) p.allocations = x.allocations;
    if (String(event.value_date || "").slice(0, 7) !== `${p.year}-12`) warnings.push(`The true-up for ${p.year} belongs in December ${p.year}, so neither company's return needs adjusting`);
    const other = live.find((j) => j.event_type === t && String(j.payload?.year) === String(p.year));
    if (other) errors.push(`${other.id} already trues up ${p.year}: correct or reject it`);
  }
  event.payload = p;
  return { errors, warnings };
}

// Augustus (augustusFees.js) takes its figures from the ledger (staged, queued and posted journals):
// A3d the month's conversion volume before it (its tier), AU1–AU3 the previous month's average
// Aggregate Daily Balance (the deposit tier), AU2 each day's balance, AU3 the month's fees. One of
// each month-end event per month.
const AUGUSTUS_MONTHLY = ["augustus.platform_fee", "augustus.interest", "augustus.txn_fee_discount", "augustus.fbo_account_fees"];
export const AUGUSTUS_ACCOUNTS = ["10450", "10451"];
const usdLines = (journals, pred) => journals.flatMap((j) => (j.documents || []).filter((d) => d.company === "STABYL-PAY").flatMap((d) => (d.lines || []).filter((l) => l.currency === "USD" && pred(l, j)).map((l) => ({ ...l, value_date: j.value_date, event_type: j.event_type }))));
const signedUsd = (l) => (l.debit > 0 ? 1 : -1) * Number(l.amount_fcy || 0);
const periodDays = (period) => {
  const n = new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0)).getUTCDate();
  return Array.from({ length: n }, (_, i) => `${period}-${String(i + 1).padStart(2, "0")}`);
};
const prevPeriod = (period) => {
  const d = new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)) - 2, 1));
  return d.toISOString().slice(0, 7);
};
/** Each day's closing balance of 10450 + 10451 (the Aggregate Daily Balance, before holds) in a month. */
export function augustusDailyBalances(journals, period, openings = {}) {
  const lines = usdLines(journals, (l) => AUGUSTUS_ACCOUNTS.includes(l.account_no));
  const opening = AUGUSTUS_ACCOUNTS.reduce((x, a) => x + Number(openings[a] || 0), 0);
  const out = {};
  for (const date of periodDays(period)) out[date] = r2(opening + lines.filter((l) => String(l.value_date) <= date).reduce((x, l) => x + signedUsd(l), 0));
  return out;
}
/** The month's Augustus fees by kind, from its fee lines (RAIL = AUGUSTUS): rail (50110, not the FBO account fees) and conversion (50130). */
export function augustusMonthFees(journals, period) {
  const inMonth = (l, j) => String(j.value_date).slice(0, 7) === period && l.dims?.RAIL === "AUGUSTUS" && !AUGUSTUS_MONTHLY.includes(j.event_type);
  const sum = (acct) => r2(usdLines(journals, (l, j) => l.account_no === acct && inMonth(l, j)).reduce((x, l) => x + signedUsd(l), 0));
  return { rail_fees_usd: sum("50110"), conversion_fees_usd: sum("50130") };
}
function resolveAugustus(event, excludeId) {
  const t = event.event_type;
  const out = { errors: [], mtd: 0, derived: null };
  // A conversion at Augustus: an off-ramp (A3d) or an on-ramp (D6 through Augustus). Schedule A
  // prices both on the same tiers, on the month's conversion volume before this one.
  const augustusOnramp = (j) => j.event_type === "pro.bridge_va_onramp" && String(j.payload?.provider || "").toUpperCase() === "AUGUSTUS";
  const isConversion = t === "otc.bank_offramp" || augustusOnramp(event);
  if (!isConversion && !AUGUSTUS_MONTHLY.includes(t)) return out;
  const live = liveJournals(excludeId);
  const p = { ...(event.payload || {}) };
  if (isConversion) {
    const date = String(event.value_date || "");
    const before = (j) => String(j.value_date) < date || (String(j.value_date) === date && (!excludeId || jrnNo(j.id) < jrnNo(excludeId)));
    const inMonth = live.filter((j) => String(j.value_date).slice(0, 7) === date.slice(0, 7) && before(j));
    const offramped = usdLines(inMonth.filter((j) => j.event_type === "otc.bank_offramp"), (l) => l.account_no === "10450" && l.debit > 0).reduce((x, l) => x + Number(l.amount_fcy || 0), 0);
    const onramped = inMonth.filter(augustusOnramp).reduce((x, j) => x + ngn(j.payload?.usd_deposited), 0);
    out.mtd = r2(offramped + onramped);
    return out;
  }
  if (!/^\d{4}-\d{2}$/.test(p.period || "")) return out;
  const other = live.find((j) => j.event_type === t && j.payload?.period === p.period);
  if (other) out.errors.push(`${other.id} already books ${t} for ${p.period}: correct or reject it`);
  const openings = S().openings["STABYL-PAY"] || {};
  const derived = [];
  if (!hasValue(p.prior_avg_adb_usd) && t !== "augustus.fbo_account_fees") {
    const prev = augustusDailyBalances(live, prevPeriod(p.period), openings);
    const vals = Object.values(prev);
    p.prior_avg_adb_usd = r2(vals.reduce((x, v) => x + v, 0) / vals.length);
    derived.push("prior_avg_adb_usd");
  }
  if (t === "augustus.interest" && !p.adb_by_day) {
    p.adb_by_day = augustusDailyBalances(live, p.period, openings);
    derived.push("adb_by_day");
  }
  if (t === "augustus.txn_fee_discount") {
    const f = augustusMonthFees(live, p.period);
    for (const k of ["rail_fees_usd", "conversion_fees_usd"]) if (!hasValue(p[k])) { p[k] = f[k]; derived.push(k); }
  }
  event.payload = p;
  out.derived = Object.fromEntries(derived.map((k) => [k, p[k]]));
  return out;
}

// Bridge fees (BI, BP, BM) take the month's figures from the ledger (staged, queued and posted
// journals): BI the fees and minimum accrued for its billing month, BM the month's fees (the
// invoice total once its BI is in), BP the invoice's total. One of each per month or invoice.
const BRIDGE = ctl.BRIDGE_EVENTS;
function resolveBridge(event, excludeId) {
  const t = event.event_type;
  if (![BRIDGE.BI, BRIDGE.BP, BRIDGE.BM].includes(t)) return { errors: [], derived: null };
  const p = { ...(event.payload || {}) };
  const errors = [];
  const live = liveJournals(excludeId);
  const invoiceTotal = (q) => (hasValue(q?.total) ? r2(Number(q.total)) : r2((q?.lines || []).reduce((x, l) => x + (Number(l.amount) || 0), 0)));
  const biOf = (pred) => live.find((j) => j.event_type === BRIDGE.BI && pred(j.payload || {}));
  if (t === BRIDGE.BI && /^\d{4}-\d{2}$/.test(p.period || "")) {
    const other = biOf((q) => q.period === p.period || (p.invoice_no && q.invoice_no === p.invoice_no));
    if (other) errors.push(`${other.id} already books Bridge's invoice ${other.payload.invoice_no} for ${other.payload.period}: correct or reject it`);
    const l = ctl.bridgeLedger(live, p.period);
    if (!hasValue(p.accrued_usd)) p.accrued_usd = l.fees_accrued;
    if (!hasValue(p.minimum_accrued_usd)) p.minimum_accrued_usd = l.minimum_accrued;
    if (!hasValue(p.total) && Array.isArray(p.lines)) p.total = invoiceTotal(p);
  }
  if (t === BRIDGE.BM && /^\d{4}-\d{2}$/.test(p.period || "")) {
    const other = live.find((j) => j.event_type === BRIDGE.BM && j.payload?.period === p.period);
    if (other) errors.push(`${other.id} already accrues the Bridge minimum for ${p.period}: the invoice (BI) re-measures it`);
    const bi = biOf((q) => q.period === p.period);
    if (!hasValue(p.fees_usd)) p.fees_usd = bi ? invoiceTotal(bi.payload) : ctl.bridgeLedger(live, p.period).fees_accrued;
    // The shortfall is shared by every route and corridor active in the month, by USD volume
    if (!(Array.isArray(p.allocations) && p.allocations.length)) {
      const split = monthVolumeByRoute(live, p.period);
      if (split.length) p.allocations = split;
    }
  }
  if (t === BRIDGE.BP && p.invoice_no) {
    const bi = biOf((q) => q.invoice_no === p.invoice_no);
    if (!bi) errors.push(`No invoice journal (BI) for ${p.invoice_no}: stage Bridge's invoice first`);
    else {
      if (!hasValue(p.amount_usd)) p.amount_usd = invoiceTotal(bi.payload);
      p.period = bi.payload.period;
      const paid = live.find((j) => j.event_type === BRIDGE.BP && j.payload?.invoice_no === p.invoice_no);
      if (paid) errors.push(`${paid.id} already books Bridge's debit of ${p.invoice_no}`);
    }
  }
  event.payload = p;
  const keys = { [BRIDGE.BI]: ["accrued_usd", "minimum_accrued_usd", "total"], [BRIDGE.BM]: ["fees_usd", "allocations"], [BRIDGE.BP]: ["amount_usd", "period"] }[t];
  return { errors, derived: Object.fromEntries(keys.filter((k) => hasValue(p[k])).map((k) => [k, p[k]])) };
}

// USDT off-ramp. O1 fixes the corridor (USDT-USD), route A via Bridge. O2 takes the client, the
// destination and the fee from its O1 (a different value is refused), defaults amount_received to
// what's due (destination + fee) and warns when the USDT is short (receivable, 11011) or over (the
// client's Stabyl Pro balance, 21110).
function resolveOfframp(event, excludeId) {
  const t = event.event_type;
  const errors = [], warnings = [];
  if (t !== OFF.O1 && t !== OFF.O2) return { errors, warnings };
  // Route A always; O2 picks the variant (O1 agrees only the terms with the client)
  const p = { ...event.payload, corridor: OFFRAMP_CORRIDOR, route: "A" };
  if (t === OFF.O1) delete p.variant;
  delete p.deposit_seq;
  delete p.shortfall_open;
  const step = "O2";
  const o1 = t !== OFF.O1 && p.trade_id ? S().journals.find((j) => j.event_type === OFF.O1 && j.status === "recorded" && j.payload?.trade_id === p.trade_id) : null;
  if (t !== OFF.O1) {
    if (!p.trade_id) errors.push(`${step} needs the off-ramp's trade_id (its O1)`);
    else if (!o1) errors.push(`No off-ramp agreed (O1) for ${p.trade_id}: enter the O1 first`);
    if (o1) for (const k of ["client_id", "client_name", "beneficiary"]) if (!hasValue(p[k]) && hasValue(o1.payload?.[k])) p[k] = o1.payload[k];
  }
  const js = p.trade_id ? liveJournals(excludeId).filter((j) => j.payload?.trade_id === p.trade_id) : [];
  const st = offrampState(js);
  const earlier = (list) => (excludeId ? list.filter((j) => jrnNo(j.id) < jrnNo(excludeId)) : list);
  // A further O2: a top-up, as a C2's (O2B, O2C…), against the shortfall open on 11011. It keeps
  // the first O2's variant and LP
  if (t === OFF.O2 && st.anchor) {
    const ap = st.anchor.payload || {};
    const fixed = { variant: variantOf({ route: "A", ...ap }) || "BRIDGE", rail: ap.rail || "" };
    for (const [k, v] of Object.entries(fixed)) {
      if (hasValue(p[k]) && String(p[k]).toUpperCase() !== String(v).toUpperCase()) errors.push(`${k} ${p[k]} differs from the first receipt's (${st.anchor.id}: ${v || "none"}): a top-up keeps it. Leave it out to take it`);
      if (v) p[k] = v;
      else delete p[k];
    }
    p.deposit_seq = earlier(st.receipts).length + 1;
    if (p.deposit_seq > 26) errors.push(`${p.trade_id} has 26 receipts already`);
    if (st.short_open <= 0.005) errors.push(`${p.trade_id} already has its USDT (${st.anchor.id}) and nothing is short: there is nothing to top up`);
    p.shortfall_open = st.short_open;
    if (!hasValue(p.amount_received)) p.amount_received = st.short_open;
    const over = r2(ngn(p.amount_received) - st.short_open);
    if (over > 0.005 && st.short_open > 0.005) warnings.push(`USDT ${fmtNum(ngn(p.amount_received))} received; USD ${fmtNum(st.short_open)} was short: USDT ${fmtNum(over)} goes to the client's Stabyl Pro balance (21110)`);
    else if (over < -0.005) warnings.push(`USDT ${fmtNum(ngn(p.amount_received))} received; USD ${fmtNum(-over)} is still short (11011): stage another top-up when the client sends the rest`);
    event.payload = p;
    return { errors, warnings };
  }
  if (t === OFF.O2) {
    // The variant the USDT goes out by: BRIDGE (default), BANK (Augustus) or LP (rail = the LP's
    // code, LP01…), checked as a C3's is; the fill's later steps must belong to it
    if (hasValue(p.lp_code) && !hasValue(p.rail)) p.rail = p.lp_code;
    delete p.lp_code;
    if (!hasValue(p.rail)) delete p.rail;
    try {
      p.variant = checkVariant(p);
    } catch (e) {
      errors.push(e.message);
    }
    if (p.variant === "BANK") p.rail = "AUGUSTUS";
    if (o1) {
      const op = o1.payload || {};
      // Less USDT than is due: the beneficiary is paid pro rata (the O1's destination × received /
      // due) and the fee is the rest, so nothing is left short. Sending the O1's full destination
      // instead keeps the full payout and books the shortfall as receivable (11011) for a top-up
      let full = null;
      try {
        full = offrampTerms(op);
      } catch {}
      const recv = hasValue(p.amount_received) ? r2(ngn(p.amount_received)) : null;
      const pro = full && recv !== null && recv > 0 && recv < full.due - 0.005 ? r2((full.destination * recv) / full.due) : null;
      const sent = hasValue(p.destination_amount) ? r2(ngn(p.destination_amount)) : null;
      const prorate = pro !== null && (sent === null || Math.abs(sent - pro) <= 0.005);
      if (prorate) {
        p.destination_amount = pro;
        p.fee_usd = r2(recv - pro);
        p.destination_locked = full.destination;
        warnings.push(`USDT ${fmtNum(recv)} received of ${fmtNum(full.due)} due: the beneficiary is paid USD ${fmtNum(pro)} pro rata (of USD ${fmtNum(full.destination)}), fee USD ${fmtNum(p.fee_usd)}`);
      }
      for (const k of ["client_id", "client_name", "destination_amount", "fee_pct", "beneficiary"]) {
        if (!hasValue(op[k]) || (prorate && k === "destination_amount")) continue;
        if (!hasValue(p[k])) p[k] = op[k];
        else if (String(p[k]) !== String(op[k]) && k !== "client_name")
          errors.push(k === "destination_amount" && pro !== null ? `destination_amount ${p[k]} is neither the O1's (${op[k]}) nor pro rata for USDT ${fmtNum(recv)} received (${fmtNum(pro)}): leave it out to pay pro rata` : `${k} ${p[k]} differs from the O1's (${op[k]}): leave it out to take it`);
      }
      try {
        const terms = offrampTerms(p);
        p.fee_usd = terms.fee;
        if (!hasValue(p.amount_received)) p.amount_received = terms.due;
        const diff = r2(ngn(p.amount_received) - terms.due);
        if (diff > 0.005) warnings.push(`USDT ${fmtNum(ngn(p.amount_received))} received; ${fmtNum(terms.due)} was due (USD ${fmtNum(terms.destination)} + fee ${fmtNum(terms.fee)}): USDT ${fmtNum(diff)} goes to the client's Stabyl Pro balance (21110), to trade, withdraw or off-ramp later`);
        if (diff < -0.005) warnings.push(`USDT ${fmtNum(ngn(p.amount_received))} received; ${fmtNum(terms.due)} was due (USD ${fmtNum(terms.destination)} + fee ${fmtNum(terms.fee)}): USD ${fmtNum(-diff)} is receivable from the client (11011); the beneficiary is still paid USD ${fmtNum(terms.destination)}. Stage a top-up (O2) when the client sends the rest`);
      } catch {
        // the rule reports bad terms
      }
    }
  }
  event.payload = p;
  return { errors, warnings };
}

// ── Stabyl Pro order book (T1) and credit-backed orders ──
const PRO = { T1: "pro.order_match", T4: "pro.credit_trade_funded", T5: "pro.credit_trade_closeout" };
const DESK_BUYS = ["otc.desk_purchase"]; // A2: the desk buys the coin on Stabyl Pro
const DESK_SELLS = ["otc.desk_arbitrage_sale"]; // A2X: the desk sells it
const isCreditMatch = (j) => j.event_type === PRO.T1 && !!j.payload?.credit_side;
const termsHours = () => num(otcCharges().creditTermsHours) || 48;
const spLinesOf = (j) => (j.documents || []).filter((d) => d.company === "STABYL-PAY").flatMap((d) => d.lines || []);
// A credit-backed T1 and what's still open on it: owed (11710), relieved by T4 / T5, the reserved
// asset still held for the client (released pro rata as it pays)
function proCreditTrade(ref, excludeId) {
  if (!ref) return null;
  const js = liveJournals(excludeId).filter((j) => j.payload?.trade_ref === ref);
  const t1 = js.find(isCreditMatch);
  if (!t1) return null;
  const p = t1.payload;
  const line = spLinesOf(t1).find((l) => l.account_no === "11710" && l.debit > 0);
  const owed = r2(Number(line?.amount_fcy) || Number(p.owed_amount) || 0);
  const owedLcy = r2(Number(line?.debit) || 0);
  const relieved = r2(js.filter((j) => j.event_type === PRO.T4 || j.event_type === PRO.T5).flatMap(spLinesOf).filter((l) => l.account_no === "11710" && l.credit > 0).reduce((t, l) => t + (Number(l.amount_fcy) || 0), 0));
  const open = r2(Math.max(0, owed - relieved));
  const share = owed > 0 ? open / owed : 0;
  return {
    t1,
    trade_ref: ref,
    client_id: p.client_id,
    client_name: p.client_name || null,
    credit_side: p.credit_side,
    owed_asset: p.owed_asset,
    owed,
    open,
    open_lcy: r2(owedLcy * share),
    reserved_asset: p.reserved_asset,
    reserved: r2(Number(p.reserved_amount) || 0),
    reserved_left: r2((Number(p.reserved_amount) || 0) * share),
    // Its own trading fee on the match (taken out of the reserve), and what's left of it after a part payment
    fee: r2(Number(p[`${String(p.credit_side).toLowerCase()}_fee`]) || 0),
    fee_left: r2((Number(p[`${String(p.credit_side).toLowerCase()}_fee`]) || 0) * share),
    fee_counterparty: p[`${String(p.credit_side).toLowerCase()}_fee_counterparty`] || "EXTERNAL",
    due_at: p.due_at || null,
    overdue: open > 0.005 && !!p.due_at && now() > p.due_at,
  };
}
// What's reserved on each client's balance against its open credit-backed orders (no withdrawal)
function proReserved(excludeId) {
  const refs = [...new Set(liveJournals(excludeId).filter(isCreditMatch).map((j) => j.payload.trade_ref))];
  return refs.map((r) => proCreditTrade(r, excludeId)).filter((t) => t && t.reserved_left > 0.005).map((t) => ({ customer: t.client_id, asset: t.reserved_asset, amount: t.reserved_left, trade_ref: t.trade_ref }));
}
// A client's open credit (11710, by CUSTOMER), in USD at carrying value
const openCreditUsd = (clientId, excludeId) =>
  r2(liveJournals(excludeId).flatMap(spLinesOf).filter((l) => l.account_no === "11710" && l.dims?.CUSTOMER === clientId).reduce((t, l) => t + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0));
// A client's balance in an asset on 21110 (posted and staged) less what's reserved against its open
// credit-backed orders
function clientFreeBalance(id, asset, excludeId) {
  const bal = r2(-liveJournals(excludeId).flatMap(spLinesOf).filter((l) => l.account_no === "21110" && l.dims?.CUSTOMER === id && (l.dims?.ASSET || l.currency) === asset).reduce((s2, l) => s2 + (l.debit > 0 ? 1 : -1) * (Number(l.amount_fcy) || 0), 0));
  const held = r2(proReserved(excludeId).filter((r) => r.customer === id && r.asset === asset).reduce((s2, r) => s2 + r.amount, 0));
  return { bal, held, free: r2(bal - held) };
}
// A client's trading fee on a match: none for Atrium (the market maker), else its own rate or the default
function proFeeTerms(id) {
  const c = clientById(id);
  if (c?.pro_role === "ATRIUM") return { atrium: true, bps: 0, counterparty: "EXTERNAL" };
  const bps = c && c.trading_fee_bps !== null && c.trading_fee_bps !== undefined ? Number(c.trading_fee_bps) : Number(otcCharges().proTradingFeeBps) || 0;
  return { atrium: false, bps, counterparty: c?.pro_role === "LP" ? "LP" : "EXTERNAL" };
}
function resolveProCredit(event, excludeId) {
  const t = event.event_type;
  const errors = [], warnings = [];
  // T2: the matches (T1) book their own fees now; a day's total on top would count them twice
  if (t === "pro.trading_fee") {
    const p = event.payload || {};
    const day = p.trade_date || event.value_date;
    const asset = String(p.asset || "").toUpperCase();
    const booked = r2(liveJournals(excludeId).filter((j) => j.event_type === PRO.T1 && j.value_date === day).flatMap(spLinesOf).filter((l) => l.account_no === "40210" && l.currency === asset).reduce((s2, l) => s2 + (Number(l.amount_fcy) || 0), 0));
    if (booked > 0.005) warnings.push(`The ${day} matches (T1) already booked ${asset} ${fmtNum(booked)} of trading fees (40210): T2 is for fees not charged on a match, so this must not repeat them`);
    return { errors, warnings };
  }
  if (!Object.values(PRO).includes(t)) return { errors, warnings };
  const p = { ...event.payload };
  if (t === PRO.T1) {
    let m;
    try {
      m = orderMatchTerms(p);
    } catch {
      return { errors, warnings }; // the rule reports it
    }
    p.buyer_id = m.buyer;
    p.seller_id = m.seller;
    // Kept on the journal: the quote amount (base × rate) and the rate it was entered at
    p.quote_amount = m.quoteAmt;
    if (!hasValue(p.quote_rate)) p.quote_rate = m.price;
    // The trade date: the day it matched. executed_at (the platform's time) gives it when sent;
    // a trade date alone is that day's start, or now when it is today. Credit terms run from executed_at
    const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
    if (hasValue(p.trade_date) && !isDay(p.trade_date)) errors.push(`trade_date ${p.trade_date} is not a date (YYYY-MM-DD)`);
    else {
      const todayUtc = now().slice(0, 10);
      if (!p.executed_at) p.executed_at = !hasValue(p.trade_date) || p.trade_date === todayUtc ? now() : `${p.trade_date}T00:00:00.000Z`;
      const execDay = String(p.executed_at).slice(0, 10);
      if (!hasValue(p.trade_date)) p.trade_date = execDay;
      else if (p.trade_date !== execDay) errors.push(`trade_date ${p.trade_date} is not the day of executed_at (${p.executed_at})`);
      if (p.trade_date > todayUtc) errors.push(`trade_date ${p.trade_date} is in the future`);
    }
    for (const side of ["buyer", "seller"]) {
      const id = p[`${side}_id`];
      if (id === PRO_DESK) {
        p[`${side}_name`] = "OTC desk";
        continue;
      }
      const c = clientById(id);
      if (c) p[`${side}_name`] = c.name;
      else warnings.push(`${side} ${id} isn't on the client list`);
    }
    if (m.desk) {
      // The desk's side is its OTC step's: link the match to it
      const ref = String(p.otc_trade_id || "").trim();
      const steps = m.desk === "buyer" ? DESK_BUYS : DESK_SELLS;
      if (!ref) warnings.push(`Link the OTC desk's trade (otc_trade_id): its ${m.desk === "buyer" ? "A2" : "A2X"} books the desk's side of this match`);
      else {
        const desk = liveJournals(excludeId).filter((j) => j.payload?.trade_id === ref && steps.includes(j.event_type));
        if (!desk.length) errors.push(`${ref} has no desk ${m.desk === "buyer" ? "purchase (A2)" : "sale (A2X)"}: the desk is the ${m.desk} here`);
        else {
          const coin = m.base;
          const got = r2(desk.filter((j) => (j.payload?.asset || "USDT") === coin).reduce((s2, j) => s2 + ngn(m.desk === "buyer" ? j.payload?.amount_received : j.payload?.amount_sold), 0));
          const matched = r2(m.baseAmt + liveJournals(excludeId).filter((j) => j.event_type === PRO.T1 && j.payload?.otc_trade_id === ref && j.payload?.[`${m.desk}_id`] === PRO_DESK).reduce((s2, j) => s2 + ngn(j.payload?.base_amount), 0));
          if (matched - got > 0.005) warnings.push(`Matches against the desk on ${ref} come to ${coin} ${fmtNum(matched)}; its ${m.desk === "buyer" ? "A2 bought" : "sale sold"} ${coin} ${fmtNum(got)}`);
        }
      }
    }
    // Trading fees: each external side, on the asset it receives, at its own rate or the default
    const feeOf = {};
    for (const side of ["buyer", "seller"]) {
      const id = p[`${side}_id`];
      const k = `${side}_fee`;
      const asset = side === "buyer" ? m.base : m.quote;
      const got = side === "buyer" ? m.baseAmt : m.quoteAmt;
      delete p[`${k}_bps`];
      delete p[`${k}_counterparty`];
      if (id === PRO_DESK) {
        if (hasValue(p[k]) && ngn(p[k]) > 0) warnings.push(`The OTC desk pays no trading fee: ${k} dropped`);
        p[k] = 0;
        continue;
      }
      const c = clientById(id);
      if (c?.pro_role === "ATRIUM") {
        if (hasValue(p[k]) && ngn(p[k]) > 0) warnings.push(`${id} is Atrium, the market maker: it pays no trading fee; ${k} dropped`);
        p[k] = 0;
        continue;
      }
      const bps = c && c.trading_fee_bps !== null && c.trading_fee_bps !== undefined ? Number(c.trading_fee_bps) : Number(otcCharges().proTradingFeeBps) || 0;
      const due = r2((got * bps) / 10000);
      if (!hasValue(p[k])) p[k] = due;
      else if (Math.abs(ngn(p[k]) - due) > 0.01) warnings.push(`${side} ${id}: fee ${asset} ${fmtNum(ngn(p[k]))} as sent; at its ${bps} bps it would be ${asset} ${fmtNum(due)}`);
      p[`${k}_bps`] = bps;
      p[`${k}_counterparty`] = c?.pro_role === "LP" ? "LP" : "EXTERNAL";
      feeOf[side] = ngn(p[k]);
    }
    // COUNTERPARTY (the dimension on 40210) comes from the two sides: the OTC desk, else Atrium, else
    // an LP, else EXTERNAL
    const roleOf = (id) => (id === PRO_DESK ? "DESK" : clientById(id)?.pro_role || "EXTERNAL");
    const roles = [roleOf(m.buyer), roleOf(m.seller)];
    const cpty = ["DESK", "ATRIUM", "LP"].find((r) => roles.includes(r)) || "EXTERNAL";
    if (hasValue(p.counterparty) && String(p.counterparty).toUpperCase() !== cpty) warnings.push(`counterparty ${p.counterparty} as sent; the sides make it ${cpty}`);
    p.counterparty = cpty;
    if (m.credit) {
      const c = m.credit;
      p.credit_side = c.side;
      p.client_id = c.client;
      p.client_name = p[`${c.side}_name`] || c.name || null;
      p.owed_asset = c.owed.asset;
      p.owed_amount = c.owed.amount;
      p.reserved_asset = c.reserved.asset;
      p.reserved_amount = r2(c.reserved.amount - (feeOf[c.side] || 0)); // what it got, net of its fee
      p.due_at = new Date(Date.parse(p.executed_at) + termsHours() * 3600000).toISOString();
      if (!p.trade_ref) errors.push("A credit-backed order needs its trade_ref: T4 (paid) and T5 (closed out) settle by it");
      else if (liveJournals(excludeId).some((j) => isCreditMatch(j) && j.payload?.trade_ref === p.trade_ref)) errors.push(`${p.trade_ref} is already a credit-backed order`);
    } else for (const k of ["client_id", "client_name", "owed_asset", "owed_amount", "reserved_asset", "reserved_amount", "due_at"]) delete p[k];
  }
  // T4 / T5 on a credit-backed T1: the trade's client, owed asset and what's open
  if ((t === PRO.T4 || t === PRO.T5) && p.trade_ref) {
    // The trade's document number: its later steps reuse the stamp of the journal that opened it
    // (the credit-backed T1), as an OTC trade's steps do; a T4 part payment counts up (1T4, 2T4)
    delete p.trade_stamp;
    delete p.doc_fill;
    const opened = liveJournals(excludeId).find((j) => j.payload?.trade_ref === p.trade_ref && isCreditMatch(j));
    const stamp = /^(STB-\d+)-\d*[A-Z][A-Z0-9]*$/.exec(String(opened?.document_no || ""))?.[1];
    if (stamp) {
      p.trade_stamp = stamp;
      // The next fill after any number already given on this trade (a failed posting keeps its number)
      const step = t === PRO.T4 ? "T4" : "T5";
      const fills = numberedJournals(excludeId).map((j) => new RegExp(`^${stamp}-(\\d+)${step}$`).exec(String(j.document_no || ""))?.[1]).filter(Boolean).map(Number);
      p.doc_fill = fills.length ? Math.max(...fills) + 1 : 1;
    }
    const ct = proCreditTrade(p.trade_ref, excludeId);
    if (!ct) errors.push(`${p.trade_ref} isn't a credit-backed order (a T1 with credit_side)`);
    if (ct) {
      if (hasValue(p.client_id) && p.client_id !== ct.client_id) errors.push(`${p.trade_ref} is ${ct.client_id}'s credit, not ${p.client_id}'s`);
      if (hasValue(p.asset) && String(p.asset).toUpperCase() !== ct.owed_asset) errors.push(`${p.trade_ref} owes ${ct.owed_asset}, not ${p.asset}`);
      p.client_id = ct.client_id;
      p.client_name = ct.client_name || p.client_name;
      p.asset = ct.owed_asset;
      if (ct.open <= 0.005) errors.push(`Nothing is open on ${p.trade_ref}: it's paid or closed out`);
      if (t === PRO.T4 && !hasValue(p.amount)) p.amount = ct.open;
      if (t === PRO.T4 && String(p.funded_from || "").toUpperCase() === "BALANCE" && ngn(p.amount) - ct.open > 0.005) errors.push(`Pays ${ct.owed_asset} ${fmtNum(ngn(p.amount))} from the balance; ${fmtNum(ct.open)} is open on ${p.trade_ref}`);
      if (t === PRO.T5) {
        if (hasValue(p.amount) && ngn(p.amount) - ct.open > 0.005) errors.push(`Closes out ${ct.owed_asset} ${fmtNum(ngn(p.amount))}; ${fmtNum(ct.open)} is open on ${p.trade_ref}`);
        p.amount = ct.open;
        p.reserved_asset = ct.reserved_asset;
        p.credit_side = ct.credit_side;
        p.owed_lcy = ct.open_lcy;
        // sold_amount follows from amount and execution_rate (the rule works it out; spot_rate is its old name)
        // The reserve as it is (net of the client's fee, which T5 reverses), and that fee
        p.reserved_left = ct.reserved_left;
        p.reversed_fee = ct.fee_left;
        p.fee_counterparty = ct.fee_counterparty;
        if (hasValue(p.spot_rate) && !hasValue(p.execution_rate)) p.execution_rate = p.spot_rate;
        delete p.spot_rate;
        // The replacement trade's counterparty: a client (Atrium included), not the desk or the defaulter
        const cid = String(p.counterparty_id || "").trim();
        for (const k of ["counterparty_fee", "counterparty_fee_bps", "counterparty_fee_counterparty"]) delete p[k];
        if (!cid) errors.push(`Pick the counterparty: the client (Atrium included) the ${ct.owed_asset} owed is traded with`);
        else if (cid.toUpperCase() === PRO_DESK) errors.push("The replacement trade is with a client (Atrium included), not the OTC desk");
        else if (cid === ct.client_id) errors.push(`The counterparty can't be ${cid}, the defaulting client`);
        else if (!clientById(cid)) errors.push(`${cid} isn't on the client list`);
        else {
          p.counterparty_id = cid;
          p.counterparty_name = clientById(cid).name;
          const rate = ngn(p.execution_rate);
          const seller = String(ct.credit_side).toLowerCase() === "seller";
          const conv = (amt) => r2(seller ? amt * rate : amt / rate);
          if (rate > 0) {
            // Its trading fee, on the reserve asset it receives, as on any match
            const f = proFeeTerms(cid);
            p.counterparty_fee = f.atrium ? 0 : r2((conv(ct.open) * f.bps) / 10000);
            p.counterparty_fee_bps = f.bps;
            p.counterparty_fee_counterparty = f.counterparty;
            // It gives what's owed: does it hold it?
            const cb = clientFreeBalance(cid, ct.owed_asset, excludeId);
            if (ct.open - cb.free > 0.005) warnings.push(`${cid} has ${ct.owed_asset} ${fmtNum(Math.max(cb.free, 0))} free on 21110; the replacement trade takes ${ct.owed_asset} ${fmtNum(ct.open)} from it`);
            // The default fee comes off the defaulter's other balance in the reserve asset
            const fee = conv(r2((ct.open * (Number(otcCharges().creditDefaultFeePct) || 0)) / 100));
            const db = clientFreeBalance(ct.client_id, ct.reserved_asset, excludeId);
            const free = r2(db.free + ct.fee_left); // its fee comes back first
            if (fee - free > 0.005) warnings.push(`${ct.client_id} has ${ct.reserved_asset} ${fmtNum(Math.max(free, 0))} free besides the reserve; the default fee of ${ct.reserved_asset} ${fmtNum(fee)} leaves its balance ${ct.reserved_asset} ${fmtNum(r2(fee - Math.max(free, 0)))} short (it owes it)`);
          }
        }
        if (ct.due_at && now() < ct.due_at) warnings.push(`${p.trade_ref} isn't due until ${ct.due_at.slice(0, 16).replace("T", " ")} UTC: the client can still pay (T4)`);
      }
    }
  }
  // T4 from the client's balance: it must hold the amount in the asset (posted and staged, less what's
  // reserved against its other credit-backed orders)
  if (t === PRO.T4 && String(p.funded_from || "").toUpperCase() === "BALANCE") {
    const id = p.client_id;
    const asset = String(p.asset || "").toUpperCase();
    if (!id) errors.push("Pick the client: paying from its balance draws on its 21110 balance");
    else if (asset) {
      const { bal, held, free } = clientFreeBalance(id, asset, excludeId);
      if (ngn(p.amount) - free > 0.005)
        errors.push(`${id} has ${asset} ${fmtNum(Math.max(bal, 0))} on 21110${held > 0.005 ? ` (${asset} ${fmtNum(held)} reserved against its credit-backed orders)` : ""}; paying ${asset} ${fmtNum(ngn(p.amount))} from it leaves ${asset} ${fmtNum(ngn(p.amount) - Math.max(free, 0))} short: the client sends new funds (funded_from EXTERNAL)`);
    }
  }
  event.payload = p;
  return { errors, warnings };
}
// After the build: a credit-backed order (T1) needs a client with the credit
// privilege and headroom in its USD limit
function creditLimitCheck(event, built, excludeId) {
  const errors = [];
  const t = event.event_type;
  const p = event.payload || {};
  if (!(t === PRO.T1 && p.credit_side)) return errors;
  const id = p.client_id;
  const c = id ? clientById(id) : null;
  if (!c) return [`${id || "The credit client"} isn't on the client list: a credit-backed order needs a client with the credit privilege (Clients)`];
  if (!c.credit_enabled) return [`${c.id} (${c.name}) doesn't have the credit privilege: enable it under Clients, or the order must be funded`];
  const add = r2((built.documents || []).flatMap((d) => (d.company === "STABYL-PAY" ? d.lines : [])).filter((l) => l.account_no === "11710" && l.debit > 0).reduce((s2, l) => s2 + l.debit, 0));
  const open = openCreditUsd(c.id, excludeId);
  const limit = num(c.credit_limit_usd);
  if (open + add - limit > 0.005) errors.push(`${c.id} (${c.name}) has USD ${fmtNum(open)} of credit open; this adds USD ${fmtNum(add)}, over its USD ${fmtNum(limit)} limit (headroom USD ${fmtNum(Math.max(0, limit - open))})`);
  return errors;
}

// Build with the funding link resolved: the link's errors fail the journal like any other
// ── Agent commission (OTC) ──
// A C3 carries its client's agent terms (agent, set by the server: a value sent is replaced; a
// batch C3's legs each carry their own client's), so the rule accrues the commission on 20130. AC
// pays one agent what a trade accrued, less WHT: the amount defaults to what's open, and more is
// refused. 20130 is relieved at the rate it was accrued at (accrual, set by the server).
export const AC = "otc.agent_commission_paid";
// What each agent has open on 20130 in a trade's journals: { [agent_id]: { ngn, lcy } }
function agentAccrual(tradeId, excludeId) {
  const out = {};
  if (!tradeId) return out;
  for (const j of liveJournals(excludeId).filter((x) => x.payload?.trade_id === tradeId))
    for (const d of j.documents || [])
      if (d.company === "STABYL-PAY")
        for (const l of d.lines || []) {
          if (l.account_no !== "20130" || !l.dims?.AGENT) continue;
          const o = (out[l.dims.AGENT] ||= { ngn: 0, lcy: 0 });
          const sign = l.credit > 0 ? 1 : -1; // credit-positive: what's owed to the agent
          o.ngn = r2(o.ngn + sign * ngn(l.amount_fcy));
          o.lcy = r2(o.lcy + sign * ngn(l.credit || l.debit));
        }
  return out;
}
function resolveAgent(event, excludeId) {
  const errors = [], warnings = [];
  const p = { ...event.payload };
  if (event.event_type === EV.C3) {
    delete p.agent;
    // The client is the C3's, else its trade's (the deposit, pre-funding or rate lock it converts)
    const tradeClient = (tradeId) =>
      tradeId ? [...liveJournals(excludeId), ...S().journals.filter((j) => j.status === "recorded")].find((j) => j.payload?.trade_id === tradeId && j.event_type !== EV.C3 && j.payload?.client_id)?.payload.client_id : null;
    if (Array.isArray(p.legs) && p.legs.length > 1) p.legs = p.legs.map(({ agent, ...l }) => ({ ...l, ...(agentTermsFor(l.client_id || tradeClient(l.trade_id)) ? { agent: agentTermsFor(l.client_id || tradeClient(l.trade_id)) } : {}) }));
    else if (agentTermsFor(p.client_id || tradeClient(p.trade_id))) p.agent = agentTermsFor(p.client_id || tradeClient(p.trade_id));
    event.payload = p;
    return { errors, warnings };
  }
  if (event.event_type !== AC) return { errors, warnings };
  delete p.accrual;
  if (!hasValue(p.trade_id)) {
    errors.push("trade_id is required: AC pays the commission a trade's conversions (C3) accrued");
    event.payload = p;
    return { errors, warnings };
  }
  const open = Object.entries(agentAccrual(p.trade_id, excludeId)).filter(([, o]) => o.ngn > 0.005);
  if (!hasValue(p.agent_id) && open.length === 1) p.agent_id = open[0][0];
  const mine = open.find(([id]) => id === p.agent_id)?.[1];
  if (!hasValue(p.agent_id)) errors.push(open.length ? `agent_id is required: ${p.trade_id} owes ${open.map(([id]) => id).join(" and ")}` : `${p.trade_id} has no agent commission open on 20130`);
  else if (!mine) errors.push(`${p.trade_id} has no commission open for ${p.agent_id}${open.length ? ` (open: ${open.map(([id]) => id).join(", ")})` : ""}`);
  else {
    if (!hasValue(p.amount_ngn)) p.amount_ngn = mine.ngn;
    if (ngn(p.amount_ngn) - mine.ngn > 0.005) errors.push(`NGN ${fmtNum(ngn(p.amount_ngn))} is more than the NGN ${fmtNum(mine.ngn)} ${p.trade_id} accrued for ${p.agent_id}`);
    else if (mine.ngn - ngn(p.amount_ngn) > 0.005) warnings.push(`NGN ${fmtNum(r2(mine.ngn - ngn(p.amount_ngn)))} stays open on 20130 for ${p.agent_id}: pay it with another AC`);
    p.accrual = mine;
    p.agent_name = agentById(p.agent_id)?.name || p.agent_name || null;
  }
  if (!hasValue(p.wht_pct)) p.wht_pct = Number(otcCharges().agentWhtPct) || 0;
  // The trade's corridor and route (its first C3's) tag the FX line; a second payment is ACB…
  const c3 = liveJournals(excludeId).find((j) => j.event_type === EV.C3 && j.payload?.trade_id === p.trade_id);
  if (c3) for (const k of ["corridor", "route"]) if (!hasValue(p[k]) && c3.payload?.[k]) p[k] = c3.payload[k];
  const earlier = liveJournals(excludeId).filter((j) => j.event_type === AC && j.payload?.trade_id === p.trade_id && (!excludeId || jrnNo(j.id) < jrnNo(excludeId)));
  if (earlier.length) p.payment_seq = earlier.length + 1;
  else delete p.payment_seq;
  event.payload = p;
  return { errors, warnings };
}

function buildLinked(event, state, docNoFactory, excludeId, source = "api") {
  const started = assignTradeId(event);
  const client = resolveClient(event, source);
  event.payload = client.payload;
  const lockWarnings = resolveLock(event);
  resolveFill(event, excludeId);
  stampCharges(event);
  const arbErrors = resolveArbitrage(event, excludeId);
  const variantErrors = [...arbErrors, ...resolveFillDims(event, excludeId), ...resolveVariant(event, excludeId), ...resolveAccrual(event, excludeId)];
  const repayment = resolveRepayment(event, excludeId);
  const bridge = resolveBridge(event, excludeId);
  const augustus = resolveAugustus(event, excludeId);
  const facility = resolveFacility(event, excludeId);
  resolveServiceFee(event, excludeId);
  const offramp = resolveOfframp(event, excludeId);
  const proCredit = resolveProCredit(event, excludeId);
  if (PAYOUTS.has(event.event_type)) resolvePayout(event, excludeId);
  const deposit = event.event_type === EV.C2 ? resolveDeposit(event, excludeId) : event.event_type === EV.P2 ? resolvePrefunding(event) : { errors: [], warnings: [] };
  if (deposit.payload) event.payload = deposit.payload;
  const link = resolveFunding(event, excludeId);
  event.payload = link.payload;
  const agent = resolveAgent(event, excludeId);
  const sweepFill = fillSweep(event, excludeId);
  const built = build(event, state, { docNoFactory, book: link.book, lotBooks: link.lotBooks || {}, augustusMtdUsd: augustus.mtd });
  if (sweepFill.errors.length) built.errors = built.errors.filter((e) => !e.includes("amount is required"));
  if (proCredit.errors.length && event.event_type === PRO.T5) built.errors = built.errors.filter((e) => !/nothing is open on 11710|counterparty_id is required|not the OTC desk|the defaulting client/.test(e)); // the service said it
  built.errors.unshift(...sweepFill.errors, ...(sweepFill.errors.length ? [] : checkSweep(event, excludeId)), ...client.errors, ...variantErrors, ...bridge.errors, ...augustus.errors, ...facility.errors, ...offramp.errors, ...proCredit.errors, ...deposit.errors, ...link.errors, ...agent.errors);
  built.warnings.push(...client.warnings, ...lockWarnings, ...facility.warnings, ...deposit.warnings, ...offramp.warnings, ...proCredit.warnings, ...repayment, ...(link.warnings || []), ...agent.warnings);
  if (built.documents?.length) built.errors.push(...creditLimitCheck(event, built, excludeId));
  // A withdrawal can't take more than the client has; a short hot wallet is a warning
  if (WITHDRAWALS.has(event.event_type) && built.documents?.length) {
    const bal = withdrawalChecks(event.event_type, built.documents, liveJournals(excludeId).map((j) => j.documents || []), proReserved(excludeId));
    built.errors.push(...bal.errors);
    built.warnings.push(...bal.warnings);
  }
  // Stabyl's own USD at Bridge below the console's minimum after a payout from it: a warning
  if (built.documents?.length) {
    const float = bridgeFloatCheck(built.documents, liveJournals(excludeId).map((j) => j.documents || []), { opening: S().openings["STABYL-PAY"]?.[BRIDGE_FLOAT_ACCOUNT] || 0, minimum: otcCharges().bridgeFloatMinUsd });
    built.warnings.push(...float.warnings);
  }
  built.clientToAdd = client.add;
  built.funding = link.funding;
  built.assignedTradeId = started || link.assigned || null;
  built.derived = link.derived || bridge.derived || augustus.derived || sweepFill.derived || null;
  built.warnings.push(...sweepFill.warnings);
  // Arbitrage: the fields the server set, shown read-only in the console (as FROM_C3's are)
  if (event.event_type === C3R || event.event_type === ARB) {
    const keys = event.event_type === C3R ? ["usd_owed", "sale_rate", "proceeds_ngn", "corridor"] : ["route", "corridor", "asset", "amount_sold"];
    built.derived = { ...(built.derived || {}), ...Object.fromEntries(keys.filter((k) => hasValue(event.payload?.[k])).map((k) => [k, event.payload[k]])) };
  }
  return built;
}
const assignedNote = (built) => built.assignedTradeId && { action: "trade_id", by: "engine", note: `Trade ID ${built.assignedTradeId} assigned (its steps post as ${built.assignedTradeId}-<fill><step>)` };
const fundingNote = (f) => f && `Linked to ${f.links.join(", ")}${f.auto ? " (matched by trade_id)" : ""}; lot ${f.sources.join(", ")}`;

// The platform's own ID for an event (its idempotency key, and BC's External Document No.)
const refOf = (j) => j.reference ?? j.external_id;

// Every step of a trade posts under its trade's stamp + fill + step code. The same step twice for one trade
// would reuse a Document No., and posting checks BC by Document No. before sending, so the second
// would be taken as already posted. Refuse it at staging instead.
function checkTradeDocument(built, selfId) {
  const chosen = built.rule?.code === "manual.journal" && built.chosenDocumentNo; // a manual journal sent with its own document_no
  const creditStep = [PRO.T4, PRO.T5].includes(built.rule?.code); // under its credit trade's stamp
  if ((!built.tradeDocument && !chosen && !creditStep) || built.errors.length) return;
  const other = S().journals.find((j) => j.id !== selfId && j.document_no === built.documentNo && j.status !== "rejected" && !(j.status === "failed" && j.failure_stage === "validation"));
  if (other && chosen) built.errors.push(`Document No. ${built.documentNo} is already used by ${other.id} (${other.step}, ${refOf(other)}): choose another document_no`);
  else if (other)
    built.errors.push(
      `Document No. ${built.documentNo} is already used by ${other.id} (${other.step}, ${refOf(other)}): this trade already has step ${built.stage}${built.fill > 1 ? ` (fill ${built.fill})` : ""}. Correct or reject that journal, or check the trade_id.`,
    );
}

function flatten(documents) {
  return documents.flatMap((d) => d.lines.map((l) => ({ ...l, company: d.company })));
}

function toUsd(amount, currency, date) {
  const r = ratesOn(S(), date).rates[currency];
  return r ? r2(amount / r) : null;
}

// Build at the rates of the event's value date (rate history), and say so on the lines that use them.
function build(event, state, opts) {
  const on = ratesOn(state, event.value_date);
  const built = buildJournal(event, { ...opts, rates: on.rates, charges: otcCharges(state), taxDefaults: taxDefaultsOf(state) });
  const daily = built.documents.flatMap((d) => d.lines.filter((l) => l.rate_source === "BC daily rate" && l.currency !== d.lcy));
  for (const l of daily) l.rate_date = on.rate_date;
  if (daily.length && !on.exact && event.value_date)
    built.warnings.push(on.rate_date ? `No daily rates for ${event.value_date}; used ${on.rate_date}'s` : `No daily rates for ${event.value_date}; used the current rates`);
  return built;
}

export function preview(body, { source = "api" } = {}) {
  const event = normaliseEvent(body);
  const state = S();
  const built = buildLinked(event, state, docNoFactory(state, true), undefined, source);
  checkTradeDocument(built);
  return shapePreview(event, built);
}

function shapePreview(event, built) {
  return {
    event_type: event.event_type,
    step: built.rule?.step,
    product: built.product,
    valid: built.errors.length === 0,
    document_no: built.documentNo || null,
    errors: built.errors,
    warnings: built.warnings,
    documents: built.documents,
    memo: built.memo,
    headline: built.headline,
    intercompany: built.documents.length > 1,
    memo_only: !!built.memoOnly,
    funding: built.funding || null,
    assigned_trade_id: built.assignedTradeId || null,
    derived: built.derived || null,
    payload: event.payload,
  };
}

export function submit(body, actor, { source = "api" } = {}) {
  const event = normaliseEvent(body);
  const state = S();
  if (!event.external_id) throw new ApiError(400, "external_id is required (the Stabyl platform transaction or batch ID; used for idempotency)");
  const dup = state.journals.find((j) => refOf(j) === event.external_id);
  if (dup) throw new ApiError(409, `external_id ${event.external_id} was already received`, { journal_id: dup.id, existing_status: dup.status });

  const built = buildLinked(event, state, docNoFactory(state, false), undefined, source);
  checkTradeDocument(built);
  if (!built.errors.length) syncClient(built, event, actor, source);
  const at = now();
  const failed = built.errors.length > 0;
  const headline = built.headline || { amount: 0, currency: "USD" };
  const journal = {
    id: `JRN-${String(++state.seq.journal).padStart(6, "0")}`,
    reference: event.external_id, // the platform's ID: idempotency key and BC External Document No.
    // trade ID + step for per-transaction OTC; a journal that fails validation keeps the platform's ID until corrected
    external_id: built.tradeDocument && !failed ? built.documentNo : event.external_id,
    event_type: event.event_type,
    step: built.rule?.step || null,
    title: built.rule?.title || event.event_type,
    product: built.product || null,
    route: built.route || null,
    corridor: built.corridor || null,
    value_date: event.value_date,
    transaction_date: event.value_date,
    status: failed ? "failed" : built.memoOnly ? "recorded" : "draft",
    failure_stage: failed ? "validation" : null,
    source,
    payload: event.payload,
    funding: built.funding || null,
    documents: built.documents,
    lines: flatten(built.documents),
    document_no: built.documentNo || null,
    errors: built.errors,
    warnings: built.warnings,
    memo: built.memo,
    intercompany: built.documents.length > 1,
    amount: headline.amount,
    currency: headline.currency,
    reporting_amount: toUsd(headline.amount, headline.currency, event.value_date),
    counterparty: headline.counterparty || "",
    submitted_by: actor,
    submitted_at: at,
    approved_by: null,
    approved_at: null,
    posted_at: null,
    bc: null,
    history: [
      { at, action: "received", by: actor, note: `${event.event_type} via ${source}` },
      ...(built.assignedTradeId ? [{ at, ...assignedNote(built) }] : []),
      ...(built.funding ? [{ at, action: "linked", by: "engine", note: fundingNote(built.funding) }] : []),
    ],
  };
  journal.history.push(
    failed
      ? { at, action: "validation_failed", by: "engine", note: `${built.errors.length} error(s)` }
      : built.memoOnly
        ? { at, action: "recorded", by: "engine", note: `Memo only (${built.rule.step}): no G/L entry, nothing to approve or post` }
        : { at, action: "staged", by: "engine", note: `${journal.documents.length} document(s), ${journal.lines.length} lines, balanced` },
  );
  state.journals.unshift(journal);
  if (!failed) noteTradeId(journal.payload?.trade_id); // a journal refused at validation never used its ID
  store.save();
  return journal;
}

export function resubmit(id, body, actor) {
  const state = S();
  const j = find(id);
  if (!["failed", "draft", "rejected", "recorded"].includes(j.status)) throw new ApiError(409, `Only staged, recorded, failed or rejected journals can be corrected (status is ${j.status})`);
  if (j.status === "failed" && RETRYABLE_STAGES.includes(j.failure_stage)) {
    throw new ApiError(409, "Business Central may already hold some of this journal's documents; post it again instead (it sends only what's missing). Correcting would assign new document numbers.");
  }
  requireNoDependents(j, "corrected");
  const event = normaliseEvent({ event_type: j.event_type, external_id: refOf(j), value_date: body.value_date || j.value_date, payload: body.payload || j.payload });
  const source = actor === "stabyl-platform" ? "api" : "console";
  const built = buildLinked(event, state, docNoFactory(state, false, j.id, j.document_no), j.id, source);
  checkTradeDocument(built, j.id);
  if (!built.errors.length) syncClient(built, event, actor, source);
  const at = now();
  const failed = built.errors.length > 0;
  const headline = built.headline || { amount: j.amount, currency: j.currency };
  Object.assign(j, {
    value_date: event.value_date,
    transaction_date: event.value_date,
    payload: event.payload,
    funding: built.funding || null,
    documents: built.documents,
    lines: flatten(built.documents),
    document_no: built.documentNo,
    reference: event.external_id,
    external_id: built.tradeDocument && !failed ? built.documentNo : event.external_id,
    errors: built.errors,
    warnings: built.warnings,
    memo: built.memo,
    route: built.route || null,
    corridor: built.corridor || null,
    status: failed ? "failed" : built.memoOnly ? "recorded" : "draft",
    failure_stage: failed ? "validation" : null,
    amount: headline.amount,
    currency: headline.currency,
    reporting_amount: toUsd(headline.amount, headline.currency, event.value_date),
    counterparty: headline.counterparty || j.counterparty,
    approved_by: null,
    approved_at: null,
    bc: null,
  });
  if (built.assignedTradeId) j.history.push({ at, ...assignedNote(built) });
  if (!failed) noteTradeId(j.payload?.trade_id);
  if (built.funding) j.history.push({ at, action: "linked", by: "engine", note: fundingNote(built.funding) });
  j.history.push({ at, action: failed ? "resubmit_failed" : "resubmitted", by: actor, note: failed ? built.errors[0] : "Corrected and re-staged" });
  store.save();
  return j;
}

export function find(id) {
  const j = S().journals.find((x) => x.id === id || x.external_id === id || x.reference === id);
  if (!j) throw new ApiError(404, `Journal ${id} not found`);
  return j;
}

// A journal as the lists show it: no lines, documents or history (GET /journals?view=summary)
const journalSummary = (j) => ({
  id: j.id,
  reference: j.reference,
  external_id: j.external_id,
  event_type: j.event_type,
  step: j.step,
  title: j.title,
  product: j.product,
  counterparty: j.counterparty,
  accounts: [...new Set((j.lines || []).map((l) => l.account_no))],
  amount: j.amount,
  currency: j.currency,
  reporting_amount: j.reporting_amount,
  status: j.status,
  failure_stage: j.failure_stage,
  document_no: j.document_no,
  transaction_date: j.transaction_date,
  value_date: j.value_date,
  trade_id: j.payload?.trade_id || null,
  submitted_by: j.submitted_by,
});
// One page of the journals matching the filters, with the count and totals of all of them
export function listPage(query = {}) {
  const rows = list({ ...query, limit: undefined });
  const limit = Math.min(Math.max(Number(query.limit) || 0, 0), 500) || null;
  const offset = Math.max(Number(query.offset) || 0, 0);
  const page = limit ? rows.slice(offset, offset + limit) : offset ? rows.slice(offset) : rows;
  return {
    total: rows.length,
    offset,
    limit,
    totals: {
      debits: r2(rows.reduce((s, j) => s + (j.lines || []).reduce((x, l) => x + (Number(l.debit) || 0), 0), 0)),
      value: r2(rows.reduce((s, j) => s + (j.reporting_amount || 0), 0)),
    },
    data: query.view === "summary" ? page.map(journalSummary) : page,
  };
}

export function list({ status, product, q, company, account, from, to, limit } = {}) {
  let rows = S().journals;
  if (status && status !== "all") rows = rows.filter((j) => j.status === status);
  if (product && product !== "all") rows = rows.filter((j) => j.product === product);
  if (company) rows = rows.filter((j) => j.documents.some((d) => d.company === company));
  if (account && account !== "all") rows = rows.filter((j) => j.lines.some((l) => l.account_no === account));
  if (from) rows = rows.filter((j) => j.value_date >= from);
  if (to) rows = rows.filter((j) => j.value_date <= to);
  if (q) {
    const s = q.toLowerCase();
    rows = rows.filter((j) => [j.id, j.external_id, j.reference, j.counterparty, j.title, j.document_no, j.event_type, ...j.lines.map((l) => l.description)].some((v) => String(v || "").toLowerCase().includes(s)));
  }
  return limit ? rows.slice(0, Number(limit)) : rows;
}

// Guards on funding links. A linked step waits for what funds it to be posted, so BC never holds
// a relief before the balance it relieves. And a C2 / P2 / C3 that other steps link to can't be
// rejected or corrected while those steps stand: they were built on its amounts and rate.
function requireFundingPosted(j, verb) {
  const pending = (j.funding?.links || []).map((id) => S().journals.find((x) => x.id === id) || { id, step: "?", status: "missing" }).filter((t) => t.status !== "posted");
  if (pending.length)
    throw new ApiError(409, `${j.id} can't be ${verb} until what funds it is posted: ${pending.map((t) => `${t.id} (${t.step}, ${t.status})`).join(", ")}`, { pending: pending.map((t) => t.id) });
}
function requireNoDependents(j, verb) {
  const deps = S().journals.filter((x) => x.id !== j.id && x.status !== "rejected" && (x.funding?.links || []).includes(j.id));
  if (deps.length) {
    const many = deps.length > 1;
    throw new ApiError(409, `${j.id} can't be ${verb}: ${deps.map((x) => `${x.id} (${x.step}, ${x.status})`).join(", ")} ${many ? "are" : "is"} linked to it. Reject ${many ? "them" : "it"} first.`, { dependents: deps.map((x) => x.id) });
  }
}

// self: the technical user, which may approve its own journals (direct posting)
export function approve(id, actor, { self = false } = {}) {
  const j = find(id);
  if (j.status !== "draft") throw new ApiError(409, `Only staged journals can be approved (status is ${j.status})`);
  requireFundingPosted(j, "approved");
  const own = j.submitted_by === actor;
  if (S().settings.makerChecker && own && !self) throw new ApiError(403, "Maker-checker: the person who submitted a journal cannot approve it");
  j.status = "queued";
  j.approved_by = actor;
  j.approved_at = now();
  j.history.push({ at: j.approved_at, action: "approved", by: actor, note: own && self ? "Approved by the technical user that staged it (direct posting, no second person); queued for Business Central" : "Queued for Business Central" });
  store.save();
  return j;
}

export function reject(id, actor, reason) {
  const j = find(id);
  if (!["draft", "queued", "failed", "recorded"].includes(j.status)) throw new ApiError(409, `Cannot reject a ${j.status} journal`);
  requireNoDependents(j, "rejected");
  j.status = "rejected";
  j.history.push({ at: now(), action: "rejected", by: actor, note: reason || "Rejected" });
  store.save();
  return j;
}

export function bcRequestFor(id) {
  return buildBcRequest(find(id), S().settings);
}

function recordPost(j, actor, request, res, started, mode) {
  const state = S();
  const at = now();
  const log = {
    id: `BC-${String(++state.seq.bc).padStart(5, "0")}`,
    at,
    mode,
    journal_id: j.id,
    external_id: j.external_id,
    companies: j.documents.map((d) => d.company),
    lines: j.lines.length,
    status: res.status,
    ok: res.ok,
    duration_ms: Date.now() - started + (mode === "live" ? 0 : 180 + Math.round(Math.random() * 320)),
    request,
    response: res.body,
  };
  state.bcLog.unshift(log);
  // Keep the latest 300; the request and response of the ones dropped go too
  const dropped = state.bcLog.slice(300).map((b) => b.id);
  state.bcLog = state.bcLog.slice(0, 300);
  store.dropDetails(dropped).catch((e) => console.error(e));
  if (res.ok) {
    j.status = "posted";
    if (j.event_type === OPENING_EVENT) carryOpenings(j);
    // a retried partial or transport failure: clear what the earlier failure recorded
    j.errors = [];
    delete j.failure_stage;
    delete j.bc_partial_entries;
    j.posted_at = at;
    j.bc = { request_id: log.id, mode, entries: res.entries };
    j.history.push({ at, action: "posted", by: actor, note: res.entries.map((e) => `${e.company} G/L ${e.gl_entry_from ?? "?"}–${e.gl_entry_to ?? "?"}`).join(" · ") });
  } else {
    j.status = "failed";
    // Transport failures and partial posts keep their document numbers so they can be posted again
    // safely (see findPostable): posting again checks BC first and sends only what's missing
    const code = res.body.error.code;
    j.failure_stage = code === "Stabyl_Transport" ? "bc_transport" : code === "Stabyl_PartiallyPosted" ? "bc_partial" : "business_central";
    if (res.entries?.some((e) => e.gl_entry_from != null)) j.bc_partial_entries = res.entries;
    j.errors = [`Business Central ${res.status}: ${res.body.error.message}`];
    j.bc = { request_id: log.id, mode, error: res.body.error };
    j.history.push({ at, action: "bc_rejected", by: "Business Central", note: res.body.error.message });
  }
  store.save();
  return j;
}

// Failures where BC may hold some or all of the documents: post again (same numbers), never resubmit
const RETRYABLE_STAGES = ["bc_transport", "bc_partial"];

function findPostable(id) {
  const j = find(id);
  const retryable = j.status === "failed" && RETRYABLE_STAGES.includes(j.failure_stage);
  if (j.status !== "queued" && !retryable) throw new ApiError(409, `Only approved (queued) journals can be posted (status is ${j.status})`);
  requireFundingPosted(j, "posted");
  return j;
}

/** Post synchronously against the local simulator (used by the seed, and in simulated mode). */
export function postSimulated(id, actor) {
  const state = S();
  const j = findPostable(id);
  const started = Date.now();
  const request = buildBcRequest(j, state.settings);
  return recordPost(j, actor, request, simulatePost(j, state), started, "simulated");
}

/** Post to Business Central: a real environment when BC_MODE=live, otherwise the simulator.
 *  A posted pre-funding (P2) enrols its trade in the daily facility interest and posts the first
 *  P6 at once, whichever way it was posted (one journal, bulk, or a direct event). */
export async function post(id, actor) {
  const j = await sendToBc(id, actor);
  if (j?.event_type === EV.P2 && j.status === "posted" && j.payload?.trade_id) {
    const interest = await accrueFacilityInterest({ tradeId: j.payload.trade_id }).catch((e) => ({ problems: [e.message] }));
    return { ...j, interest_schedule: interest };
  }
  return j;
}
// One post to Business Central at a time from this server: the daily interest and a user's post
// otherwise write into the same company's journal batch at once, and each batch's post action posts
// every line in it. (Another instance is caught in bc.js, which waits for the batch to empty.)
let bcQueue = Promise.resolve();
function sendToBc(id, actor) {
  const run = bcQueue.then(() => sendToBcNow(id, actor));
  bcQueue = run.catch(() => {});
  return run;
}
async function sendToBcNow(id, actor) {
  if (!isLive()) return postSimulated(id, actor);
  const state = S();
  const j = findPostable(id);
  j.status = "posting"; // blocks a second post while the request is in flight
  const started = Date.now();
  let res;
  try {
    res = await livePost(j, state.settings, { customerName: (id) => clientById(id)?.name, agentName: (id) => agentById(id)?.name });
  } catch (e) {
    if (e instanceof BcError && !e.status) {
      // Set-up problem found before anything was written (settings, company, batch): stay queued
      j.status = "queued";
      throw new ApiError(502, e.message);
    }
    // Transport failure: BC may or may not have committed. Posting again (after resubmit) checks
    // BC for existing G/L entries on these document numbers before sending anything.
    res = {
      ok: false,
      status: e.status || 502,
      body: { error: { code: "Stabyl_Transport", message: `${e.message}. Post again to retry: it checks Business Central for existing entries first.` } },
      entries: [],
      request: null,
    };
  }
  return recordPost(j, actor, res.request || buildBcRequest(j, state.settings), res, started, "live");
}

export async function bulk(action, ids, actor, { self = false } = {}) {
  const results = [];
  // Oldest first, so a C2 is posted before the C3 linked to it; rejects newest first, so linked
  // steps go before what funds them
  const ordered = [...ids].sort((a, b) => (action === "reject" ? b.localeCompare(a) : a.localeCompare(b)));
  for (const id of ordered) {
    try {
      const j = action === "approve" ? approve(id, actor, { self }) : action === "post" ? await post(id, actor) : reject(id, actor, "Bulk reject");
      results.push({ id, ok: true, status: j.status });
    } catch (e) {
      results.push({ id, ok: false, error: e.message });
    }
  }
  return { action, results, ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
}

// ───────────────────────── Ledger views ─────────────────────────

// asOf (YYYY-MM-DD): only journals with a value date on or before it, as the balance sheet does
function movements(company, asOf) {
  const map = {};
  for (const j of S().journals) {
    if (asOf && j.value_date > asOf) continue;
    const kind = j.status === "posted" ? "posted" : j.status === "draft" || j.status === "queued" ? "pending" : null;
    if (!kind) continue;
    for (const d of j.documents) {
      if (d.company !== company) continue;
      for (const l of d.lines) {
        const m = (map[l.account_no] ||= { posted: 0, pending: 0 });
        m[kind] += l.debit - l.credit;
      }
    }
  }
  return map;
}

export function balances(company = "STABYL-PAY", asOf) {
  if (!companyById(company)) throw new ApiError(404, `Unknown company ${company}`);
  const mv = movements(company, asOf);
  const openings = S().openings[company] || {};
  const rows = ACCOUNTS.filter((a) => a.companies.includes(company)).map((a) => {
    const opening = openings[a.no] || 0;
    const movement = r2(mv[a.no]?.posted || 0);
    const pending = r2(mv[a.no]?.pending || 0);
    const net = r2(opening + movement);
    return {
      account_no: a.no,
      name: a.name,
      category: a.category,
      currency: a.currency,
      account_type: a.type,
      indentation: a.indentation || 0,
      opening_balance: opening,
      movement,
      pending,
      net, // this account's own postings only, so trial balances never count a total twice
      balance: Math.abs(net),
      side: net > 0 ? "Dr" : net < 0 ? "Cr" : "",
    };
  });
  // Total accounts (e.g. 13010) display the sum of the accounts in their totaling range, as BC does
  for (const t of rows.filter((r) => r.account_type === "Total")) {
    const [from, to] = accountByNo(t.account_no).totaling.split("..");
    const sum = r2(rows.filter((r) => r.account_type === "Posting" && r.account_no >= from && r.account_no <= to).reduce((s, r) => s + r.net, t.net));
    Object.assign(t, { total_net: sum, balance: Math.abs(sum), side: sum > 0 ? "Dr" : sum < 0 ? "Cr" : "" });
  }
  return rows;
}

export function setOpening(company, accountNo, amount) {
  if (!companyById(company)) throw new ApiError(404, `Unknown company ${company}`);
  const a = accountByNo(accountNo);
  if (!a || !a.companies.includes(company)) throw new ApiError(404, `Account ${accountNo} is not set up in ${company}`);
  if (a.type !== "Posting") throw new ApiError(400, `${accountNo} ${a.name} is a ${a.type} account; enter opening balances on ${a.totaling}`);
  const live = liveOpeningJournal();
  if (live && live.documents.some((d) => d.company === company && d.lines.some((l) => l.account_no === accountNo)))
    throw new ApiError(409, `${accountNo}'s opening balance is in ${live.id}, which is ${live.status === "draft" ? "staged" : "approved"}: post or reject it before changing the opening`);
  S().openings[company][accountNo] = r2(amount);
  store.save();
  return { company, account_no: accountNo, opening_balance: r2(amount) };
}

// ── Opening balances of the operating accounts (banks and wallets), dated and posted to BC ──
const OPENING_EVENT = "opening.balances";
const DEFAULT_OPENING_DATE = "2026-11-01";
export const openingDate = () => S().settings.openingDate || DEFAULT_OPENING_DATE;
const liveOpeningJournal = () => S().journals.find((j) => j.event_type === OPENING_EVENT && ["draft", "queued"].includes(j.status) && inThisLedger(j));

// Posting moves the amounts out of the console's openings and into the ledger: each line's LCY
// (30010 included) comes off the opening it was taken from, so balances don't count it twice
function carryOpenings(j) {
  const o = S().openings;
  for (const d of j.documents)
    for (const l of d.lines) {
      const row = (o[d.company] ||= {});
      const left = r2((row[l.account_no] || 0) - (l.debit - l.credit));
      if (Math.abs(left) < 0.005) delete row[l.account_no];
      else row[l.account_no] = left;
    }
}

export function openingBalances() {
  const state = S();
  const asOf = openingDate();
  const { rates, rate_date } = ratesOn(state, asOf);
  const obs = state.journals.filter((j) => j.event_type === OPENING_EVENT && inThisLedger(j));
  const posted = {};
  for (const j of obs.filter((x) => x.status === "posted"))
    for (const d of j.documents) for (const l of d.lines) if (l.account_no !== OPENING_EQUITY_ACCOUNT) posted[`${d.company}|${l.account_no}`] = r2((posted[`${d.company}|${l.account_no}`] || 0) + l.debit - l.credit);
  const live = liveOpeningJournal();
  const accounts = OPERATING_ACCOUNTS.map(({ company, account, holder }) => {
    const a = accountByNo(account);
    const lcy = companyById(company).lcy;
    const currency = a.currency || lcy;
    const unposted = r2(state.openings[company]?.[account] || 0);
    const inBc = posted[`${company}|${account}`] || 0;
    const opening = r2(unposted + inBc);
    return {
      company,
      account_no: account,
      name: a.name,
      currency,
      lcy,
      holder,
      opening_lcy: opening,
      opening_fcy: currency === lcy ? opening : r2((opening / (rates[lcy] || 1)) * (rates[currency] || 1)),
      posted_lcy: inBc,
      unposted_lcy: unposted,
    };
  });
  const earlier = state.journals.filter((j) => LEDGER_STATUSES.includes(j.status) && inThisLedger(j) && j.event_type !== OPENING_EVENT && String(j.value_date) < asOf).length;
  return {
    as_of: asOf,
    rate_date,
    accounts,
    to_post: accounts.filter((x) => Math.abs(x.unposted_lcy) >= 0.005).length,
    live: live ? { id: live.id, status: live.status } : null,
    journals: obs.map((j) => ({ id: j.id, status: j.status, value_date: j.value_date, document_no: j.document_no || null })),
    journals_before: earlier,
  };
}

export function setOpeningDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) throw new ApiError(400, "date must be yyyy-mm-dd");
  const live = liveOpeningJournal();
  if (live) throw new ApiError(409, `${live.id} is ${live.status === "draft" ? "staged" : "approved"} as at ${live.value_date}: post or reject it before changing the opening date`);
  if (S().journals.some((j) => j.event_type === OPENING_EVENT && j.status === "posted" && inThisLedger(j) && j.value_date !== date))
    throw new ApiError(409, "Opening balances are already posted to BC at another date: reverse them in BC before moving the opening date");
  S().settings.openingDate = date;
  store.save();
  return openingBalances();
}

// Stages one OB journal for every operating account whose opening isn't in BC yet
export function stageOpeningJournal(actor) {
  const state = S();
  const live = liveOpeningJournal();
  if (live) throw new ApiError(409, `${live.id} is already ${live.status === "draft" ? "staged" : "approved"}: post or reject it first`, { journal_id: live.id });
  const ob = openingBalances();
  const lines = ob.accounts
    .filter((a) => Math.abs(a.unposted_lcy) >= 0.005)
    .map((a) => {
      const { rates } = ratesOn(state, ob.as_of);
      const amount = a.currency === a.lcy ? a.unposted_lcy : r2((a.unposted_lcy / (rates[a.lcy] || 1)) * (rates[a.currency] || 1));
      return { company: a.company, account_no: a.account_no, currency: a.currency, amount, amount_lcy: a.unposted_lcy, holder: a.holder };
    });
  if (!lines.length) throw new ApiError(400, "Every operating account's opening balance is already in BC (or zero)");
  const n = state.journals.filter((j) => j.event_type === OPENING_EVENT).length + 1;
  return submit({ event_type: OPENING_EVENT, external_id: `OPENING-${ob.as_of}-${n}`, value_date: ob.as_of, payload: { as_of: ob.as_of, lines } }, actor, { source: "console" });
}

export function accountHistory(company, accountNo) {
  const a = accountByNo(accountNo);
  if (!a) throw new ApiError(404, `Account ${accountNo} not found`);
  const rows = [];
  for (const j of S().journals) {
    if (!["posted", "draft", "queued"].includes(j.status)) continue;
    for (const d of j.documents) {
      if (d.company !== company) continue;
      for (const l of d.lines) {
        if (l.account_no !== accountNo) continue;
        rows.push({ journal_id: j.id, reference: refOf(j), status: j.status, value_date: j.value_date, document_no: d.document_no, description: l.description, currency: l.currency, amount_fcy: l.amount_fcy, debit: l.debit, credit: l.credit, dims: l.dims, step: j.step });
      }
    }
  }
  rows.sort((x, y) => (x.value_date < y.value_date ? -1 : x.value_date > y.value_date ? 1 : x.journal_id < y.journal_id ? -1 : 1));
  let run = S().openings[company]?.[accountNo] || 0;
  for (const r of rows) {
    if (r.status === "posted") run = r2(run + r.debit - r.credit);
    r.running_balance = r.status === "posted" ? run : null;
  }
  const company_ = companyById(company);
  return { account: a, company: company_, opening_balance: S().openings[company]?.[accountNo] || 0, rows: rows.reverse() };
}

export function trialBalance(company = "STABYL-PAY", asOf) {
  if (asOf !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new ApiError(400, "as_of must be a date (YYYY-MM-DD)");
  if (company === "GROUP") return { ...groupTrialBalance(asOf), as_of: asOf || null };
  const c = companyById(company);
  if (!c) throw new ApiError(404, `Unknown company ${company}`);
  const rows = balances(company, asOf)
    .filter((b) => b.net !== 0)
    .map((b) => ({ account_no: b.account_no, name: b.name, category: b.category, debit: b.net > 0 ? b.net : 0, credit: b.net < 0 ? -b.net : 0 }));
  return { ...totals({ company: c.id, company_name: c.name, currency: c.lcy, rows }), as_of: asOf || null };
}

// Income statement, balance sheet and cash flow for one company or the group (managementAccounts.js)
export function managementAccounts({ company, from, to } = {}) {
  try {
    return buildManagementAccounts(S(), { company: company || "STABYL-PAY", from, to, inLedger: inThisLedger });
  } catch (e) {
    throw e.status ? new ApiError(e.status, e.message) : e;
  }
}

// Tax report per company and period (tax.js): taxable and exempt supplies, output and input tax and
// WHT by tax code, in LCY (and CAD for Stabyl Payments)
export function taxReport({ company, from, to } = {}) {
  try {
    return buildTaxReport(S(), { company: company || "STABYL-PAY", from, to, inLedger: inThisLedger });
  } catch (e) {
    throw e.status ? new ApiError(e.status, e.message) : e;
  }
}

// Default tax codes per company and account (tax.js; the Tax page): the built-in ones with the
// console's settings over them, and the history of changes
export function taxDefaults({ company } = {}) {
  try {
    return taxDefaultsView(S(), company || "STABYL-PAY");
  } catch (e) {
    throw e.status ? new ApiError(e.status, e.message) : e;
  }
}
export function taxDefaultsPut(body, actor) {
  let out;
  try {
    out = setTaxDefaults(S(), body || {}, actor);
  } catch (e) {
    throw e.status ? new ApiError(e.status, e.message) : e;
  }
  if (out.changed.length) store.save();
  return out;
}

// The engine's tax lines against BC's tax entries and WHT balances for a month (controls/tax.js)
export async function taxReconciliation(month) {
  try {
    return await buildTaxReconciliation(S(), month, { inLedger: inThisLedger });
  } catch (e) {
    throw e.status ? new ApiError(e.status, e.message) : e;
  }
}

// Client profitability for the same period and entity as the management accounts (clientProfitability.js)
export function clientProfitability({ company, from, to } = {}) {
  try {
    return buildClientProfitability(S(), { company: company || "STABYL-PAY", from, to, inLedger: inThisLedger });
  } catch (e) {
    throw e.status ? new ApiError(e.status, e.message) : e;
  }
}

function groupTrialBalance(asOf) {
  // The management view's translation (managementAccounts.js): every balance at today's closing
  // rate, an intercompany balance held in another currency than its company's LCY from its currency
  // amount (the rest to 79020), intercompany balances and recharges eliminated
  const { net, icDiff } = groupBalances(S(), { to: asOf || undefined, inLedger: inThisLedger });
  const map = {};
  for (const [no, v] of Object.entries(net)) {
    const a = managementAccountByNo(no);
    const usd = r2(v);
    if (usd) map[no] = { account_no: no, name: a?.name || no, category: a?.category, net: usd };
  }
  const elimination = icDiff;
  const rows = Object.values(map)
    .filter((r) => r.net)
    .sort((a, b) => a.account_no.localeCompare(b.account_no))
    .map((r) => ({ account_no: r.account_no, name: r.name, category: r.category, debit: r.net > 0 ? r.net : 0, credit: r.net < 0 ? -r.net : 0 }));
  const tb = totals({ company: "GROUP", company_name: "Stabyl group · management view (USD, closing rate)", currency: "USD", rows });
  const diff = r2(tb.total_debit - tb.total_credit);
  if (diff) {
    // Every balance is at one closing rate, so each company stays balanced: the only difference
    // left is intercompany that doesn't eliminate. It's an exception to investigate, not a plug.
    tb.rows.push({ account_no: "IC-DIFF", name: "Unreconciled intercompany difference (investigate)", category: "exception", debit: diff < 0 ? -diff : 0, credit: diff > 0 ? diff : 0 });
    Object.assign(tb, totals(tb));
  }
  tb.ic_eliminated_usd = r2(elimination);
  tb.ic_difference_usd = diff;
  tb.view = "management";
  tb.note =
    "Management view, not the books: every account, P&L and equity included, is translated at today's closing rate, and intercompany balances (13011–13016) and recharges (40510 / 40520 against 50150 / 50160, 40530 against 61010) are eliminated; VAT the provider charges on a recharge stays as the group's irrecoverable VAT (IC-VAT). Statutory consolidation (P&L at average rates, equity at historical rates) is done in the BC consolidation company.";
  return tb;
}

function totals(tb) {
  tb.total_debit = r2(tb.rows.reduce((s, r) => s + r.debit, 0));
  tb.total_credit = r2(tb.rows.reduce((s, r) => s + r.credit, 0));
  tb.balanced = Math.abs(tb.total_debit - tb.total_credit) < 0.005;
  return tb;
}

// ───────────────────────── Controls ─────────────────────────

// Posted journals in this ledger only (BC's): simulated and live postings of the same event must not add up
function fcySum(company, accountFilter, lineFilter = () => true) {
  let s = 0;
  for (const j of S().journals) {
    if (j.status !== "posted" || !inThisLedger(j)) continue;
    for (const d of j.documents) {
      if (d.company !== company) continue;
      for (const l of d.lines) if (accountFilter(l.account_no) && lineFilter(l)) s += (l.debit > 0 ? 1 : -1) * l.amount_fcy;
    }
  }
  return r2(s);
}

// T3: what's left to sweep in each Pro asset. The client-funds control's surplus (client money held
// over 21110, plus the open credit trades that explain a shortfall: posted journals) is Stabyl's
// fees still in client money; sweeps staged but not yet posted have already claimed part of it.
export function sweepable({ excludeId } = {}) {
  const staged = {};
  for (const j of S().journals) {
    if (j.id === excludeId || j.event_type !== "pro.fee_sweep" || !["draft", "queued"].includes(j.status) || !inThisLedger(j)) continue;
    const a = String(j.payload?.asset || "").toUpperCase();
    staged[a] = r2((staged[a] || 0) + (Number(j.payload?.amount) || 0));
  }
  return Object.fromEntries(
    clientFunds().pro.map((r) => {
      const surplus = r2(r.difference + (r.credit_receivable || 0));
      return [r.asset, { surplus, staged: staged[r.asset] || 0, available: r2(Math.max(0, surplus) - (staged[r.asset] || 0)) }];
    }),
  );
}
// T3 sent without an amount sweeps what's left in the asset
function fillSweep(event, excludeId) {
  const p = event.payload || {};
  if (event.event_type !== "pro.fee_sweep" || !(p.amount === undefined || p.amount === null || p.amount === "")) return { errors: [], warnings: [], derived: null };
  const asset = String(p.asset || "").toUpperCase();
  if (!asset) return { errors: [], warnings: [], derived: null };
  const s = sweepable({ excludeId })[asset];
  if (!s) return { errors: [`No client-money account for ${asset}: nothing to sweep`], warnings: [], derived: null };
  if (s.available <= 0.005) return { errors: [`Nothing left to sweep in ${asset}${s.staged ? ` (sweeps already staged take the surplus of ${fmtNum(Math.max(0, s.surplus))})` : ""}`], warnings: [], derived: null };
  event.payload = { ...p, amount: s.available };
  return { errors: [], warnings: [`amount not sent: sweeps ${asset} ${fmtNum(s.available)}, what's left to sweep`], derived: { amount: s.available } };
}
// T3 can't sweep more than is left: the rest would be client money moved into own funds
function checkSweep(event, excludeId) {
  if (event.event_type !== "pro.fee_sweep") return [];
  const p = event.payload || {};
  const asset = String(p.asset || "").toUpperCase();
  const amt = Number(p.amount) || 0;
  if (!asset || amt <= 0) return [];
  const s = sweepable({ excludeId })[asset];
  if (!s) return [`No client-money account for ${asset}: nothing to sweep`];
  if (amt - s.available <= 0.005) return [];
  const why = s.staged ? ` (surplus ${fmtNum(Math.max(0, s.surplus))}, less ${fmtNum(s.staged)} in sweeps already staged)` : "";
  return [`Sweeps ${asset} ${fmtNum(amt)}; the unswept fees in client money are ${asset} ${fmtNum(s.available)}${why}: sweep at most that, or the rest is client money moved into own funds`];
}

export function clientFunds() {
  // Client naira wherever Settyl holds it: 10130, the Wema / Providus collection accounts, in transit at KongaPay
  const settyl = fcySum("SETTYL", (a) => OTC_CLIENT_NAIRA_ACCOUNTS.includes(a), (l) => l.dims.HOLDER === "CLIENT");
  const payable = -fcySum("STABYL-PAY", (a) => a === "21010");
  const otc = {
    name: "OTC client naira",
    test: "Settyl client naira (10130, 10140, 10141, 11110; HOLDER = CLIENT) vs Stabyl Payments 21010",
    currency: "NGN",
    held: settyl,
    owed: payable,
    difference: r2(settyl - payable),
    pass: Math.abs(settyl - payable) < 0.01,
    explain: Math.abs(settyl - payable) < 0.01 ? "All three equal after C4" : settyl > payable ? "Stabyl margin or unsettled LP/desk legs still in Settyl's client account (post C4 / A1 / B1)" : "Shortfall: client liability exceeds client naira held — escalate same day",
  };
  // Stabyl Pro (Pro guide §8): client money by asset vs 21110. A pooled account (10440, 10325)
  // counts only its lines in that asset. Stabyl's own money sits in some of these accounts too
  // (HOLDER = OWN, plus opening balances): when a fee paid from it leaves it below zero, client
  // money paid the difference, so an overdrawn OWN balance counts as a shortfall.
  const SPAY = "STABYL-PAY";
  const pro = Object.entries(CLIENT_MONEY_ACCOUNTS)
    .map(([asset, accts]) => {
      const ofAsset = (l) => !l.dims.ASSET || l.dims.ASSET === asset;
      const owed = -fcySum(SPAY, (a) => a === "21110", (l) => l.dims.ASSET === asset);
      const client = fcySum(SPAY, (a) => accts.includes(a), (l) => l.dims.HOLDER === "CLIENT" && ofAsset(l));
      let ownOverdrawn = 0;
      for (const no of accts) {
        const ccy = accountByNo(no).currency;
        const opening = ccy ? (S().openings[SPAY]?.[no] || 0) * (S().rates[ccy] || 1) : 0; // openings are in LCY
        ownOverdrawn += Math.min(0, r2(opening + fcySum(SPAY, (a) => a === no, (l) => l.dims.HOLDER === "OWN" && ofAsset(l))));
      }
      ownOverdrawn = r2(ownOverdrawn);
      const held = r2(client + ownOverdrawn);
      const credit = fcySum(SPAY, (a) => a === "11710", (l) => l.dims.ASSET === asset);
      const diff = r2(held - owed);
      const explain =
        Math.abs(diff) < 0.01
          ? "Matched"
          : diff > 0
            ? "Unswept fees in client money (post T3 fee sweep)"
            : ownOverdrawn < 0 && Math.abs(diff - ownOverdrawn) < 0.01
              ? "Stabyl's own money in a client-money account is overdrawn (a rail fee paid before own funds were there): top it up from own funds"
              : credit > 0 && diff + credit > -0.01
                ? `Open credit trades (11710: ${credit}) account for the shortfall until the credit client pays (T4)${diff + credit > 0.01 ? `; the other ${r2(diff + credit)} is unswept fees (T3)` : ""}`
                : "Shortfall: escalate same day";
      return { asset, held, owed, difference: diff, own_overdrawn: ownOverdrawn, credit_receivable: credit, pass: Math.abs(diff) < 0.01, explain };
    })
    .filter((r) => r.held || r.owed);
  return { as_at: now(), otc, pro, credit: creditTrades() };
}

// Stabyl Pro credit trades (Pro guide §8): 11710 open by customer and asset, oldest unfunded trade
// first (FIFO). Overdue past the credit terms (Settings: creditTermsHours, 48 hours by default).
function creditTrades(asOf = now().slice(0, 10)) {
  const lots = new Map();
  const posted = S().journals.filter((j) => j.status === "posted" && inThisLedger(j)).sort((a, b) => String(a.value_date).localeCompare(String(b.value_date)));
  for (const j of posted)
    for (const d of j.documents)
      if (d.company === "STABYL-PAY")
        for (const l of d.lines) {
          if (l.account_no !== "11710") continue;
          const key = `${l.dims.CUSTOMER || "—"}|${l.dims.ASSET}`;
          if (!lots.has(key)) lots.set(key, []);
          const q = lots.get(key);
          if (l.debit > 0) q.push({ date: j.value_date, open: l.amount_fcy });
          else {
            let left = l.amount_fcy;
            while (left > 0.005 && q.length) {
              const take = Math.min(left, q[0].open);
              q[0].open = r2(q[0].open - take);
              left = r2(left - take);
              if (q[0].open < 0.005) q.shift();
            }
          }
        }
  return [...lots.entries()]
    .filter(([, q]) => q.length)
    .map(([key, q]) => {
      const [customer, asset] = key.split("|");
      const age = Math.round((Date.parse(asOf) - Date.parse(q[0].date)) / 86400000);
      const hours = termsHours();
      return { customer, asset, open: r2(q.reduce((s, x) => s + x.open, 0)), oldest: q[0].date, age_days: age, overdue: age * 24 > hours, terms_days: r2(hours / 24), terms_hours: hours };
    })
    .sort((a, b) => b.age_days - a.age_days);
}

// ── Stabyl Pro tracker ─────────────────────────────────────────────────────────────────────────
// Pro has no per-trade lifecycle like OTC. What moves through the ledger is client money in and
// out (D1–D6, W1–W4), each match between client balances (T1), credit-backed orders (a credit T1 or
// T5, then T4 funded or T5 closed out at spot) and the fees taken from client money (T2,
// withdrawal and deposit fees) until the sweep (T3). GET /api/v1/pro-tracker?q=…
const PRO_KIND = {
  "pro.ngn_deposit": "deposit", "pro.usd_deposit": "deposit", "pro.stablecoin_deposit": "deposit", "pro.bridge_va_onramp": "deposit", "pro.multigate_deposit": "deposit",
  "pro.ngn_withdrawal": "withdrawal", "pro.usd_withdrawal": "withdrawal", "pro.stablecoin_withdrawal": "withdrawal", "pro.multigate_payout": "withdrawal",
  "pro.credit_trade_funded": "credit", "pro.credit_trade_closeout": "credit",
  "pro.trading_fee": "fee", "pro.fee_sweep": "sweep",
  "pro.order_match": "trade",
  // cNGN (its own product) counts in the client's NGN balance on the Pro portal
  "cngn.client_deposit": "deposit", "cngn.client_withdrawal": "withdrawal",
  // An off-ramp's USDT over what it needed (O2 or a top-up) is credited to the client's Pro balance
  "otc.offramp_received": "deposit",
};
const creditsPro = (j) => (j.documents || []).some((d) => d.company === "STABYL-PAY" && (d.lines || []).some((l) => l.account_no === "21110"));
// The rules a client's deposit and withdrawal take, by asset (the asset field only where the rule has one)
const PRO_RAILS = (asset) =>
  asset === "NGN" ? { deposit: "pro.ngn_deposit", withdrawal: "pro.ngn_withdrawal", asset: false }
  : asset === "USD" ? { deposit: "pro.usd_deposit", withdrawal: "pro.usd_withdrawal", asset: false }
  : asset === "GHS" || asset === "XOF" ? { deposit: "pro.multigate_deposit", withdrawal: "pro.multigate_payout", asset: true }
  : asset === "CNGN" ? { deposit: "cngn.client_deposit", withdrawal: "cngn.client_withdrawal", asset: false } // cNGN is its own product (CD1–CD3), with its deposit fee
  : { deposit: "pro.stablecoin_deposit", withdrawal: "pro.stablecoin_withdrawal", asset: true };
export function proTracker(query = {}) {
  const today = now().slice(0, 10);
  const all = S().journals.filter((j) => (j.product === "PRO" || (j.product === "CNGN" && j.event_type.startsWith("cngn.client_")) || (j.event_type === OFF.O2 && creditsPro(j))) && inThisLedger(j) && j.status !== "rejected" && PRO_KIND[j.event_type]);
  all.sort((a, b) => String(a.value_date).localeCompare(String(b.value_date)) || String(a.created_at || "").localeCompare(String(b.created_at || "")));
  const live = (j) => LEDGER_STATUSES.includes(j.status) || j.status === "recorded";
  const spLines = (j) => (j.documents || []).filter((d) => d.company === "STABYL-PAY").flatMap((d) => d.lines || []);
  const fcy = (l) => (l.debit > 0 ? 1 : -1) * (Number(l.amount_fcy) || 0); // debit positive
  // One journal as a movement: what it did to client balances (21110, credit positive), the fees
  // Stabyl earned on it (4xxxx) and the costs it carried (5xxxx), each in its own currency
  const movement = (j) => {
    const lines = spLines(j);
    const p = j.payload || {};
    const liab = lines.filter((l) => l.account_no === "21110");
    const asset = p.asset || liab[0]?.dims?.ASSET || liab[0]?.currency || lines[0]?.currency || null;
    const pick = (re, sign) => lines.filter((l) => re.test(l.account_no) && sign * fcy(l) > 0.005).map((l) => ({ account_no: l.account_no, account_name: accountByNo(l.account_no)?.name || null, currency: l.currency, amount: r2(sign * fcy(l)) }));
    return {
      id: j.id,
      step: j.step || null,
      event_type: j.event_type,
      kind: PRO_KIND[j.event_type],
      title: ruleByCode(j.event_type)?.title || j.event_type,
      status: j.status,
      failure_stage: j.failure_stage || null,
      document_no: j.document_no || null,
      reference: j.reference ?? j.external_id ?? null,
      value_date: j.value_date,
      asset,
      trade_ref: p.trade_ref || null,
      withdrawal_ref: p.withdrawal_ref || null,
      client_change: r2(-liab.reduce((t, l) => t + fcy(l), 0)),
      fees: pick(/^4\d{4}$/, -1),
      costs: pick(/^5\d{4}$/, 1),
      _11710: r2(lines.filter((l) => l.account_no === "11710").reduce((t, l) => t + fcy(l), 0)),
    };
  };
  const moves = all.map((j) => ({ j, m: movement(j) }));
  const strip = ({ _11710, ...m }) => m;

  // Credit trades: the credit-backed T1, then T4 (paid) and / or T5 (closed out), by trade_ref
  const creditMap = new Map();
  for (const { j, m } of moves) {
    if (m.kind !== "credit" && !isCreditMatch(j)) continue;
    const p = j.payload || {};
    const asset = isCreditMatch(j) ? p.owed_asset : p.asset || m.asset;
    const key = p.trade_ref || `${p.client_id || "—"}|${asset}`;
    if (!creditMap.has(key)) creditMap.set(key, { trade_ref: p.trade_ref || null, client_id: p.client_id || null, client_name: p.client_name || null, counterparty: null, asset, steps: [] });
    const c = creditMap.get(key);
    c.steps.push({ j, m });
    if (isCreditMatch(j)) {
      c.counterparty = p.credit_side === "buyer" ? p.seller_name || p.seller_id : p.buyer_name || p.buyer_id;
      c.asset = p.owed_asset;
    }
    c.client_name = c.client_name || p.client_name || null;
  }
  const credit = [...creditMap.values()].map((c) => {
    const ok = c.steps.filter(({ j }) => live(j));
    const sum = (type, f) => r2(ok.filter(({ j }) => j.event_type === type).reduce((t, x) => t + f(x), 0));
    const amount = sum("pro.order_match", ({ m }) => m._11710);
    const funded = sum("pro.credit_trade_funded", ({ m }) => -m._11710);
    const closed = sum("pro.credit_trade_closeout", ({ m }) => -m._11710);
    const open = r2(Math.max(0, amount - funded - closed));
    const t1 = ok.find(({ j }) => isCreditMatch(j))?.j || null;
    const age = t1 ? Math.round((Date.parse(today) - Date.parse(t1.value_date)) / 86400000) : null;
    // A credit T1: due at executed_at + the credit terms; what it reserved on the client's balance
    const ct = t1 ? proCreditTrade(c.trade_ref) : null;
    const dueAt = ct?.due_at || null;
    const hoursLeft = dueAt && open > 0.005 ? Math.round((Date.parse(dueAt) - Date.now()) / 360000) / 10 : null;
    const hasClose = ok.some(({ j }) => j.event_type === "pro.credit_trade_closeout");
    const state = !t1 ? "unmatched" : open <= 0.005 ? (hasClose ? "closed_out" : "funded") : funded > 0.005 || closed > 0.005 ? "part_funded" : "open";
    const who = { trade_ref: c.trade_ref, client_id: c.client_id, client_name: c.client_name, asset: c.asset };
    const actions =
      open > 0.005 && ct
        ? [
            { kind: "next", code: "T4", event_type: "pro.credit_trade_funded", label: "Client pays", prefill: { ...who, amount: open, funded_from: "EXTERNAL" } /* new funds or its balance: funded_from on the form */ },
            { kind: "closeout", code: "T5", event_type: "pro.credit_trade_closeout", label: ct.overdue ? "Default: close out at spot" : "Close out at spot", prefill: { ...who, counterparty_id: "", amount: open, execution_rate: "", sold_amount: "", reserved_asset: ct.reserved_asset, credit_side: ct.credit_side, reserved_left: ct.reserved_left } },
          ]
        : [];
    return {
      key: c.trade_ref || `${c.client_id}|${c.asset}`,
      ...who,
      counterparty: c.counterparty,
      state,
      value_date: t1?.value_date || c.steps[0].j.value_date,
      amount,
      funded,
      closed_out: closed,
      open,
      age_days: open > 0.005 ? age : null,
      terms_days: r2(termsHours() / 24),
      terms_hours: termsHours(),
      due_at: dueAt,
      hours_left: hoursLeft,
      reserved_asset: ct?.reserved_asset || null,
      reserved: ct?.reserved ?? null,
      reserved_left: ct ? ct.reserved_left : null,
      credit_side: ct?.credit_side || null,
      overdue: ct ? ct.overdue : open > 0.005 && age != null && age * 24 > termsHours(),
      steps: c.steps.map(({ m }) => strip(m)),
      issues: c.steps.filter(({ j }) => j.status === "failed").map(({ m }) => strip(m)),
      actions,
    };
  });

  // Clients: every journal with a client, newest first
  const clientMap = new Map();
  const into = (id, name, j, m) => {
    if (!clientMap.has(id)) clientMap.set(id, { client_id: id, client_name: null, moves: [] });
    const c = clientMap.get(id);
    c.client_name = name || c.client_name;
    c.moves.push({ j, m });
  };
  for (const { j, m } of moves) {
    // A match (T1) or a close-out at spot moves several clients' balances, or several assets: one
    // movement for each client and asset, from its 21110 lines
    const byClient = new Map();
    for (const l of spLines(j).filter((l) => l.account_no === "21110" && l.dims?.CUSTOMER)) {
      const k = `${l.dims.CUSTOMER}|${l.dims.ASSET || l.currency}`;
      byClient.set(k, r2((byClient.get(k) || 0) - fcy(l)));
    }
    const own = j.payload?.client_id;
    if (j.event_type === "pro.order_match" || byClient.size > 1 || (byClient.size && [...byClient.keys()].some((k) => !k.startsWith(`${own}|`)))) {
      const p = j.payload || {};
      const nameOf = (id) => (id === p.buyer_id ? p.buyer_name : id === p.seller_id ? p.seller_name : id === p.client_id ? p.client_name : id === p.counterparty_id ? p.counterparty_name : null);
      for (const [k, change] of byClient) {
        const [id, asset] = k.split("|");
        // This client's fees on the journal only (a match charges each side its own)
        const fees = spLines(j).filter((l) => /^4\d{4}$/.test(l.account_no) && l.currency === asset && (l.dims?.CUSTOMER || id) === id && -fcy(l) > 0.005).map((l) => ({ account_no: l.account_no, account_name: accountByNo(l.account_no)?.name || null, currency: l.currency, amount: r2(-fcy(l)) }));
        into(id, nameOf(id), j, { ...m, asset, client_change: change, fees });
      }
      continue;
    }
    const id = j.payload?.client_id || j.payload?.customer || null;
    if (!id) continue;
    into(id, j.payload?.client_name, j, m);
  }
  const clients = [...clientMap.values()].map((c) => {
    const ok = c.moves.filter(({ j }) => live(j));
    const assets = [...new Set(c.moves.map(({ m }) => m.asset).filter(Boolean))];
    const balances = assets.map((asset) => {
      const of = ok.filter(({ m }) => m.asset === asset);
      const add = (kind, f) => r2(of.filter(({ m }) => !kind || m.kind === kind).reduce((t, x) => t + f(x), 0));
      return {
        asset,
        deposited: add("deposit", ({ m }) => Math.max(0, m.client_change)),
        withdrawn: add("withdrawal", ({ m }) => Math.max(0, -m.client_change)),
        credit: add("credit", ({ m }) => m.client_change),
        traded: add("trade", ({ m }) => m.client_change),
        fees: r2(of.flatMap(({ m }) => m.fees).filter((f) => f.currency === asset).reduce((t, f) => t + f.amount, 0)),
        net: add(null, ({ m }) => m.client_change),
      };
    });
    // The Pro portal's balances (TigerBeetle): NGN (NGN + cNGN) and USD (USD + the coins), at face value
    const portal = [];
    for (const b of balances) {
      const ccy = PORTAL_BALANCE[b.asset] || b.asset;
      let p = portal.find((x) => x.currency === ccy);
      if (!p) portal.push((p = { currency: ccy, assets: [], deposited: 0, withdrawn: 0, credit: 0, traded: 0, fees: 0, net: 0 }));
      p.assets.push(b.asset);
      for (const k of ["deposited", "withdrawn", "credit", "traded", "fees", "net"]) p[k] = r2(p[k] + b[k]);
    }
    const rank = (c) => ({ NGN: 0, USD: 1 })[c] ?? 2;
    portal.sort((a, b) => rank(a.currency) - rank(b.currency) || a.currency.localeCompare(b.currency));
    const mine = credit.filter((t) => t.client_id === c.client_id);
    const openCredit = mine.filter((t) => t.open > 0.005);
    const state = openCredit.some((t) => t.overdue) ? "credit_overdue" : openCredit.length ? "credit_open" : "active";
    const name = { client_id: c.client_id, client_name: c.client_name };
    // The credit privilege (Clients) and what's left of the limit
    const rec = clientById(c.client_id);
    const creditOpenUsd = openCreditUsd(c.client_id);
    const creditLine = rec?.credit_enabled ? { enabled: true, limit_usd: num(rec.credit_limit_usd), open_usd: creditOpenUsd, headroom_usd: r2(Math.max(0, num(rec.credit_limit_usd) - creditOpenUsd)) } : { enabled: false, open_usd: creditOpenUsd };
    const actions = assets.flatMap((asset) => {
      const r = PRO_RAILS(asset);
      const pre = { ...name, ...(r.asset ? { asset } : {}) };
      return [
        { kind: `deposit_${asset}`, code: ruleByCode(r.deposit)?.step, event_type: r.deposit, label: `${asset} in`, prefill: pre },
        { kind: `withdrawal_${asset}`, code: ruleByCode(r.withdrawal)?.step, event_type: r.withdrawal, label: `${asset} out`, prefill: pre },
      ];
    });
    return {
      ...name,
      state,
      first_date: c.moves[0].j.value_date,
      last_activity: c.moves[c.moves.length - 1].j.value_date,
      balances,
      portal,
      movements: c.moves.map(({ m }) => strip(m)).reverse(),
      credit_trades: mine.map((t) => t.key),
      open_credit: openCredit.map(({ key, asset, open, age_days, overdue, due_at, hours_left, reserved_asset, reserved_left }) => ({ key, asset, open, age_days, overdue, due_at, hours_left, reserved_asset, reserved_left })),
      credit_line: creditLine,
      issues: c.moves.filter(({ j }) => j.status === "failed").map(({ m }) => strip(m)),
      actions,
    };
  });

  // Fees: what Stabyl earned from client money (4xxxx on Pro journals) and swept out (T3), by
  // asset, against the client-funds control's surplus (client money over 21110, less open credit)
  const control = clientFunds().pro;
  const sweep = sweepable();
  const proMoves = moves.filter(({ j }) => j.product === "PRO"); // cNGN's deposit fee is its own product's, not swept by T3
  const feeAssets = [...new Set([...proMoves.flatMap(({ m }) => m.fees.map((f) => f.currency)), ...proMoves.filter(({ m }) => m.kind === "sweep").map(({ m }) => m.asset), ...control.map((r) => r.asset)])].filter(Boolean);
  const okMoves = proMoves.filter(({ j }) => live(j));
  const fees = feeAssets
    .map((asset) => {
      const ctl = control.find((r) => r.asset === asset) || null;
      const earned = r2(okMoves.flatMap(({ m }) => m.fees).filter((f) => f.currency === asset).reduce((t, f) => t + f.amount, 0));
      // Trading fees: the matches' (T1, by client) and the T2 totals
      const trading = r2(okMoves.filter(({ j, m }) => m.kind === "fee" || m.kind === "trade" || j.event_type === PRO.T5).reduce((t, { m }) => t + m.fees.filter((f) => f.account_no === "40210" && f.currency === asset).reduce((s, f) => s + f.amount, 0), 0));
      const swept = r2(okMoves.filter(({ m }) => m.kind === "sweep" && m.asset === asset).reduce((t, { j }) => t + (Number(j.payload?.amount) || 0), 0));
      // Unswept: the surplus of client money over 21110 the open credit trades don't explain
      const toSweep = ctl ? r2(ctl.difference + (ctl.credit_receivable || 0)) : 0;
      const left = sweep[asset]?.available ?? 0; // less the sweeps already staged
      return {
        asset,
        earned,
        trading,
        other: r2(earned - trading),
        swept,
        held: ctl?.held ?? null,
        owed: ctl?.owed ?? null,
        credit_receivable: ctl?.credit_receivable ?? 0,
        difference: ctl?.difference ?? null,
        to_sweep: left > 0.005 ? left : 0,
        staged_sweeps: sweep[asset]?.staged || 0,
        shortfall: toSweep < -0.005 ? -toSweep : 0,
        explain: ctl?.explain || null,
        actions: left > 0.005 ? [{ kind: "next", code: "T3", event_type: "pro.fee_sweep", label: "Sweep", prefill: { asset, amount: left } }] : [],
      };
    })
    .filter((r) => r.earned || r.swept || r.to_sweep || r.shortfall)
    .sort((a, b) => b.to_sweep - a.to_sweep || a.asset.localeCompare(b.asset));
  const feeDays = proMoves
    .filter(({ m }) => m.kind === "fee" || m.kind === "sweep")
    .map(({ j, m }) => ({ ...strip(m), amount: m.kind === "sweep" ? Number(j.payload?.amount) || 0 : m.fees.reduce((t, f) => t + f.amount, 0), trades: j.payload?.trades ?? null, trade_date: j.payload?.trade_date || j.value_date }))
    .reverse();

  const q = String(query.q || "").trim().toLowerCase();
  const hit = (...vals) => !q || vals.some((v) => String(v || "").toLowerCase().includes(q));
  const clientRows = clients
    .filter((c) => hit(c.client_id, c.client_name, ...c.movements.flatMap((m) => [m.document_no, m.reference, m.trade_ref, m.withdrawal_ref])))
    .sort((a, b) => b.last_activity.localeCompare(a.last_activity));
  const creditRows = credit
    .filter((t) => hit(t.trade_ref, t.client_id, t.client_name, t.counterparty, ...t.steps.flatMap((m) => [m.document_no, m.reference])))
    .sort((a, b) => (b.open > 0.005) - (a.open > 0.005) || b.value_date.localeCompare(a.value_date));
  return {
    as_of: today,
    counts: {
      clients: clients.length,
      credit_open: credit.filter((t) => t.open > 0.005).length,
      credit_overdue: credit.filter((t) => t.overdue).length,
      credit: credit.length,
      to_sweep: fees.filter((f) => f.to_sweep > 0).length,
      issues: all.filter((j) => j.status === "failed").length,
    },
    clients: clientRows,
    credit: creditRows,
    fees,
    fee_days: feeDays.filter((d) => hit(d.asset, d.document_no, d.reference, d.trade_date)),
  };
}

// Treasury controls (Treasury guide §7). Posted journals only, like the client-funds test.
const monthEnd = (period) => {
  const [y, m] = String(period).split("-").map(Number);
  return y && m ? new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) : null;
};
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export function treasury(asOf = now().slice(0, 10)) {
  // This ledger only: simulated and live postings of the same event must not add up
  const posted = S().journals.filter((j) => j.status === "posted" && inThisLedger(j));
  const sumOf = (account, lineFilter) => {
    let t = 0;
    for (const j of posted) for (const d of j.documents) if (d.company === "STABYL-PAY") for (const l of d.lines) if (l.account_no === account && lineFilter(l)) t += (l.debit > 0 ? 1 : -1) * l.amount_fcy;
    return r2(t);
  };
  const ofType = (t) => posted.filter((j) => j.event_type === t);
  const periodOf = (j) => j.payload?.period || j.value_date.slice(0, 7);

  // Open Standard accrual and receipt: by period, accrued (OS2 + OS4) vs settled (OS3)
  const periods = new Map();
  const row = (p) => periods.get(p) || periods.set(p, { period: p, accrued: 0, trued_up: 0, received_usd: 0, receipts: [] }).get(p);
  for (const j of ofType("treasury.os_fee_accrual")) row(periodOf(j)).accrued += num(j.payload.amount_usd);
  for (const j of ofType("treasury.os_fee_trueup")) row(periodOf(j)).trued_up += num(j.payload.statement_usd) - num(j.payload.accrued_usd);
  for (const j of ofType("treasury.os_fee_received")) {
    const r = row(periodOf(j));
    r.received_usd += num(j.payload.accrued_usd); // what the receipt cleared from 11610
    r.receipts.push({ id: j.id, value_date: j.value_date, ousd: num(j.payload.ousd_received) });
  }
  const openStandard = [...periods.values()]
    .map((r) => {
      const end = monthEnd(r.period);
      const due = end ? addDays(end, OS_PAYMENT_DAYS) : null;
      const open = r2(r.accrued + r.trued_up - r.received_usd);
      const late = r.receipts.filter((x) => due && x.value_date > due);
      const overdue = open > 0.005 && due && asOf > due;
      return {
        ...r,
        accrued: r2(r.accrued),
        trued_up: r2(r.trued_up),
        received_usd: r2(r.received_usd),
        open,
        due_by: due,
        pass: !overdue && !late.length && open > -0.005,
        explain: open < -0.005 ? "Receipt cleared more than was accrued: post the true-up (OS4)" : overdue ? `Unpaid ${OS_PAYMENT_DAYS} days after month-end: chase Open Standard` : late.length ? "Paid after the 30-day term" : open > 0.005 ? "Awaiting payment" : "Settled",
      };
    })
    .sort((a, b) => b.period.localeCompare(a.period));
  const receivable = sumOf("11610", () => true);

  // Wallet registration (OS1): OUSD held, by wallet account and holder
  const wallets = OUSD_WALLETS.map((w) => {
    const held = (h) => sumOf(w.account, (l) => l.currency === "OUSD" && l.dims.HOLDER === h);
    const client = held("CLIENT"), own = held("OWN");
    return { ...w, client, own, total: r2(client + own), pass: w.registered || !(client + own), explain: w.registered ? w.note || "Registered" : "Holds OUSD but not registered: no fee accrues on it" };
  });

  // Treasury conversions: 50135 / 50140 with PRODUCT = TREASURY, by partner, to agree to Codex and OpenFX statements and on-chain gas
  const conv = new Map();
  for (const j of posted)
    for (const d of j.documents)
      for (const l of d.lines) {
        if (!["50135", "50140"].includes(l.account_no) || l.dims.PRODUCT !== "TREASURY") continue;
        const c = conv.get(l.dims.RAIL) || conv.set(l.dims.RAIL, { rail: l.dims.RAIL, spread: 0, gas: 0 }).get(l.dims.RAIL);
        c[l.account_no === "50135" ? "spread" : "gas"] += l.debit - l.credit;
      }
  const conversions = [...conv.values()].map((c) => ({ ...c, spread: r2(c.spread), gas: r2(c.gas) }));

  // Bridge USDB rewards cut-off (BR2): nothing in 40320 after 31 Oct 2026, and no USDB left in 10325 once switched
  const late = posted.filter((j) => j.value_date > BRIDGE_REWARDS_END && j.documents.some((d) => d.lines.some((l) => l.account_no === "40320")));
  const usdbLeft = sumOf("10325", (l) => l.currency === "USDB");
  const bridge = {
    cutoff: BRIDGE_REWARDS_END,
    rewards_after_cutoff: late.map((j) => j.id),
    usdb_in_bridge_wallets: usdbLeft,
    pass: !late.length && (asOf <= BRIDGE_REWARDS_END || Math.abs(usdbLeft) < 0.01),
    explain: late.length ? "USDB rewards posted after the cut-off: reverse them" : Math.abs(usdbLeft) >= 0.01 && asOf > BRIDGE_REWARDS_END ? "USDB still on 10325: post the switch to OUSD (BR3)" : "No rewards after the cut-off; balances switched to OUSD",
  };

  return { as_at: now(), as_of: asOf, open_standard: openStandard, receivable_11610: receivable, wallets, conversions, bridge };
}

// cNGN controls (cNGN guide §9). Posted journals only. The external sides (on-chain wallets,
// Vantage's statement, Wrapped CBDC confirmations, Polytope's report) are not in this console:
// each row gives the ledger figure to agree to them.
const addBusinessDays = (d, n) => {
  let t = Date.parse(`${d}T00:00:00Z`);
  for (let left = n; left > 0; ) {
    t += 86400000;
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return new Date(t).toISOString().slice(0, 10);
};
// The Friday that ends a value date's Vantage week (Saturday to Friday)
const vantageWeekEnd = (d) => {
  const t = Date.parse(`${d}T00:00:00Z`);
  const wd = new Date(t).getUTCDay(); // 0 Sun … 5 Fri, 6 Sat
  return new Date(t + ((5 - wd + 7) % 7) * 86400000).toISOString().slice(0, 10);
};
export const POLYTOPE_PAYMENT_DAYS = 5; // T+1 to T+5 business days
export function cngn(asOf = now().slice(0, 10)) {
  const posted = S().journals.filter((j) => j.status === "posted" && inThisLedger(j));
  const SPAY = "STABYL-PAY";
  const isCngn = (l) => l.dims.PRODUCT === "CNGN";
  const linesOf = (pred) => posted.flatMap((j) => j.documents.filter((d) => d.company === SPAY).flatMap((d) => d.lines.filter(pred).map((l) => ({ ...l, value_date: j.value_date, journal_id: j.id }))));
  const signed = (l) => (l.debit > 0 ? 1 : -1) * l.amount_fcy;

  // cNGN position: 10324 by holder, to agree to the on-chain designated wallets and Vantage's weekly statement
  const holder = (h) => fcySum(SPAY, (a) => a === "10324", (l) => l.dims.HOLDER === h);
  const client = holder("CLIENT"), own = holder("OWN");
  const position = { account: "10324", client, own, total: r2(client + own) };

  // Client cNGN: 10324 (CLIENT) vs 21110 (ASSET = CNGN); TigerBeetle is the third side
  const owed = -fcySum(SPAY, (a) => a === "21110", (l) => l.dims.ASSET === "CNGN");
  const clientCngn = { held: client, owed, difference: r2(client - owed), pass: Math.abs(client - owed) < 0.01 };
  clientCngn.explain = clientCngn.pass ? "10324 (CLIENT) equals 21110; agree both to TigerBeetle" : clientCngn.difference > 0 ? "Client wallet holds more than is owed: a fee or recovery not moved to OWN" : "Shortfall: client liability exceeds client cNGN held — escalate same day";

  // Mint and redemption receivables: open items (FIFO) older than one business day
  const openItems = (account) => {
    const ls = linesOf((l) => l.account_no === account).sort((a, b) => a.value_date.localeCompare(b.value_date));
    let credits = ls.filter((l) => l.credit > 0).reduce((s, l) => s + l.amount_fcy, 0);
    const items = [];
    for (const l of ls.filter((x) => x.debit > 0)) {
      const used = Math.min(credits, l.amount_fcy);
      credits -= used;
      const open = r2(l.amount_fcy - used);
      if (open > 0.005) items.push({ journal_id: l.journal_id, value_date: l.value_date, open, due_by: addBusinessDays(l.value_date, 1) });
    }
    const late = items.filter((i) => asOf > i.due_by);
    return { account, balance: fcySum(SPAY, (a) => a === account), open_items: items, pass: !late.length, explain: late.length ? `${late.length} item(s) open more than one business day: get the Wrapped CBDC confirmation or explain` : items.length ? "In flight, within one business day" : "Cleared" };
  };
  const mintRedemption = [openItems("11640"), openItems("11650")];

  // Vantage incentive by week (Saturday to Friday): accrued (V2) vs paid (V3), true-ups
  const weeks = new Map();
  const wk = (end) => weeks.get(end) || weeks.set(end, { week_ending: end, accrued: 0, expected: 0, paid: 0, true_up: 0 }).get(end);
  for (const j of posted.filter((x) => x.event_type === "cngn.vantage_accrual")) {
    const w = wk(vantageWeekEnd(j.value_date));
    const p = j.payload || {};
    w.expected += r2((num(p.eod_balance_cngn) * num(p.rate_pa, num(otcCharges().vantageRatePct) / 100) * num(p.days, 1)) / 365); // per day, as V2 rounds
    for (const d of j.documents) for (const l of d.lines) if (l.account_no === "40410") w.accrued += -signed(l);
  }
  for (const j of posted.filter((x) => x.event_type === "cngn.vantage_payment")) {
    const w = wk(j.payload?.week_ending || vantageWeekEnd(j.value_date));
    w.paid += num(j.payload?.amount_cngn);
    for (const d of j.documents) for (const l of d.lines) if (l.account_no === "40410") w.true_up += -signed(l);
  }
  const vantage = [...weeks.values()]
    .map((w) => {
      const accrued = r2(w.accrued), expected = r2(w.expected), paid = r2(w.paid), trueUp = r2(w.true_up);
      const open = r2(accrued + trueUp - paid);
      const overdue = open > 0.005 && asOf > addBusinessDays(w.week_ending, 1);
      const pass = Math.abs(accrued - expected) < 0.01 && !overdue;
      return { week_ending: w.week_ending, accrued, expected, paid, true_up: trueUp, open, pass, explain: Math.abs(accrued - expected) >= 0.01 ? "40410 differs from the Vantage rate × balance ÷ 365 at the rate in force" : overdue ? "Friday payment not received: chase Vantage" : open > 0.005 ? "Awaiting Friday payment" : "Paid" };
    })
    .sort((a, b) => b.week_ending.localeCompare(a.week_ending));

  // Polytope rebate: 11630 open items past T+5
  const polytope = openItems("11630");
  polytope.revenue_40420 = -fcySum(SPAY, (a) => a === "40420");
  polytope.open_items = polytope.open_items.map((i) => ({ ...i, due_by: addBusinessDays(i.value_date, POLYTOPE_PAYMENT_DAYS) }));
  const pLate = polytope.open_items.filter((i) => asOf > i.due_by);
  polytope.pass = !pLate.length;
  polytope.explain = pLate.length ? `${pLate.length} day(s) unpaid after T+${POLYTOPE_PAYMENT_DAYS}: chase Polytope` : polytope.open_items.length ? "Within T+1 to T+5; agree 11630 and 40420 to Polytope's daily report" : "Settled; agree 40420 to Polytope's daily report";

  // Deposit fee: 40430 from deposits vs fee_bps (2) × cNGN deposits
  const deposits = posted.filter((j) => j.event_type === "cngn.client_deposit");
  const depositVolume = r2(deposits.reduce((s, j) => s + num(j.payload?.amount_cngn), 0));
  const expectedFee = r2(deposits.reduce((s, j) => s + (num(j.payload?.amount_cngn) * num(j.payload?.fee_bps, otcCharges().cngnDepositFeeBps)) / 10000, 0));
  const booked = r2(-linesOf((l) => l.account_no === "40430").filter((l) => posted.find((j) => j.id === l.journal_id)?.event_type === "cngn.client_deposit").reduce((s, l) => s + signed(l), 0));
  const depositFee = { deposits: deposits.length, volume: depositVolume, expected: expectedFee, booked, pass: Math.abs(expectedFee - booked) < 0.01, explain: Math.abs(expectedFee - booked) < 0.01 ? "Agree the volume to TigerBeetle cNGN deposits" : "40430 differs from the deposit fee (bps) × deposits" };

  // Gas: 50140 with PRODUCT = CNGN, to agree to on-chain gas on Base
  const gas = r2(linesOf((l) => l.account_no === "50140" && isCngn(l)).reduce((s, l) => s + l.debit - l.credit, 0));

  return { as_at: now(), as_of: asOf, position, client_cngn: clientCngn, mint_redemption: mintRedemption, vantage, receivable_11620: fcySum(SPAY, (a) => a === "11620"), polytope, deposit_fee: depositFee, gas_usd: gas };
}

// Intercompany control: each pair of companies must agree, per currency, on what they owe each
// other. A's position against B (its Due From B less its Due To B) must equal minus B's against A.
// Partly posted journals (one company posted, the other failed) are listed with their age.
export const PARTIAL_POST_ALERT_MINUTES = 15;

export function intercompany() {
  const position = (company, counterparty) => {
    const accts = [IC.DUE_FROM[counterparty], IC.DUE_TO[counterparty]];
    const lcy = companyById(company).lcy;
    const lines = S()
      .journals.filter((j) => j.status === "posted" && inThisLedger(j))
      .flatMap((j) => j.documents.filter((d) => d.company === company).flatMap((d) => d.lines))
      .filter((l) => accts.includes(l.account_no));
    // An LCY-only line on an account held in a foreign currency (a residual clearing or revaluation)
    // only translates this company's balance; the partner has nothing to match it.
    const foreign = new Set(lines.filter((l) => l.currency !== lcy).map((l) => l.account_no));
    const out = {};
    for (const l of lines) {
      if (l.currency === lcy && foreign.has(l.account_no)) continue;
      out[l.currency] = r2((out[l.currency] || 0) + (l.debit > 0 ? 1 : -1) * l.amount_fcy);
    }
    return out;
  };
  const pairs = [];
  COMPANIES.forEach((a, i) =>
    COMPANIES.slice(i + 1).forEach((b) => {
      const pa = position(a.id, b.id);
      const pb = position(b.id, a.id);
      for (const currency of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
        const diff = r2((pa[currency] || 0) + (pb[currency] || 0));
        pairs.push({
          companies: [a.id, b.id],
          accounts: [`${a.id} ${IC.DUE_FROM[b.id]}/${IC.DUE_TO[b.id]}`, `${b.id} ${IC.DUE_FROM[a.id]}/${IC.DUE_TO[a.id]}`],
          currency,
          [a.id]: pa[currency] || 0,
          [b.id]: pb[currency] || 0,
          difference: diff,
          pass: Math.abs(diff) < 0.01,
        });
      }
    }),
  );
  const t = Date.now();
  const partial = S()
    .journals.filter((j) => j.status === "failed" && j.failure_stage === "bc_partial")
    .map((j) => {
      const failedAt = [...j.history].reverse().find((h) => h.action === "bc_rejected")?.at || j.submitted_at;
      const age = Math.round((t - new Date(failedAt).getTime()) / 60000);
      return {
        id: j.id,
        external_id: j.external_id,
        event_type: j.event_type,
        posted: (j.bc_partial_entries || []).filter((e) => e.gl_entry_from != null).map((e) => e.company),
        missing: (j.bc_partial_entries || j.documents).filter((e) => e.gl_entry_from == null).map((e) => e.company),
        failed_at: failedAt,
        age_minutes: age,
        overdue: age >= PARTIAL_POST_ALERT_MINUTES,
        action: "Fix the cause in BC, then post again: only the missing side is sent. Don't reverse the side that posted.",
      };
    });
  return {
    as_at: now(),
    pairs,
    partial_posts: partial,
    alert_after_minutes: PARTIAL_POST_ALERT_MINUTES,
    pass: pairs.every((p) => p.pass) && !partial.some((p) => p.overdue),
  };
}

// FX residual control: an account in a foreign currency whose currency balance is zero must also
// be zero in LCY. Anything left is FX that was never recognised (post it to 79010). Open balances
// are compared with today's rate; the difference is unrealised FX for the month-end revaluation.
const BALANCE_SHEET = ["asset", "liability"];
const FX_TOLERANCE = 0.05; // LCY; cent rounding per line (79030) stays below this

// Posted foreign-currency balances of one company in this ledger (BC's), per account and currency.
// An LCY-only line on a foreign-currency account (a residual clearing, a revaluation) moves the
// account's LCY, so it is folded into that account's currency balance. `dims` keeps the latest
// line's balance-sheet dimensions, for revaluation lines.
// Tax accounts (11950 / 11960 / 11970, 20150 / 20160 / 20170) are left out: a tax line takes its
// base line's currency, but the tax is fixed in LCY at the supply and filed in LCY (or CAD from it),
// never settled in that currency, so its currency amount is memo only. Revaluing it would book FX on
// a tax balance; BC also derives it differently (from the tax rounded in LCY).
function fcyBalances(c, asOf = null) {
  const map = {};
  const ordered = S().journals.filter((j) => j.status === "posted" && inThisLedger(j) && (!asOf || j.value_date <= asOf)).reverse();
  const lines = ordered.flatMap((j) => j.documents.filter((d) => d.company === c.id).flatMap((d) => d.lines));
  // An account with no fixed currency (13013 takes any) folds LCY lines into its only foreign currency
  const seen = {};
  for (const l of lines) if (l.currency !== c.lcy) (seen[l.account_no] ||= new Set()).add(l.currency);
  const foreignOf = (acct) => (acct.currency && acct.currency !== c.lcy ? acct.currency : seen[acct.no]?.size === 1 ? [...seen[acct.no]][0] : null);
  for (const l of lines) {
    const acct = accountByNo(l.account_no);
    if (!BALANCE_SHEET.includes(acct?.category) || TAX_ACCOUNTS.includes(l.account_no)) continue;
    const ccy = l.currency !== c.lcy ? l.currency : foreignOf(acct);
    if (!ccy) continue;
    // A balance is kept per value of each dimension its account makes mandatory (AGENT on 20130,
    // WALLET on the DFNS wallets…), so a revaluation line carries them and BC accepts it
    const must = requiredDims(acct, l.dims?.PRODUCT).filter((d) => !["COMPANY", "PRODUCT", "CORRIDOR", "HOLDER", "ASSET", "ROUTE"].includes(d) && l.dims?.[d]);
    const k = [l.account_no, ccy, ...must.map((d) => `${d}=${l.dims[d]}`)].join("|");
    const m = (map[k] ||= { account_no: l.account_no, currency: ccy, fcy: 0, lcy: 0, dims: {} });
    if (l.currency !== c.lcy) {
      m.fcy += (l.debit > 0 ? 1 : -1) * l.amount_fcy;
      const { PRODUCT, CORRIDOR, HOLDER, ASSET } = l.dims || {};
      m.dims = Object.fromEntries(Object.entries({ PRODUCT, CORRIDOR, HOLDER, ASSET, ...Object.fromEntries(must.map((d) => [d, l.dims[d]])) }).filter(([, v]) => v));
    }
    m.lcy += l.debit - l.credit;
  }
  return Object.values(map);
}

export function fxResiduals() {
  const rates = S().rates;
  const rows = [];
  for (const c of COMPANIES) {
    for (const m of fcyBalances(c)) {
      const fcy = r2(m.fcy);
      const lcy = r2(m.lcy);
      const atRate = rates[m.currency] ? r2((fcy / rates[m.currency]) * rates[c.lcy]) : null;
      const cleared = Math.abs(fcy) < 0.005;
      const residual = cleared && Math.abs(lcy) > FX_TOLERANCE ? lcy : 0;
      const revaluation = !cleared && atRate != null && Math.abs(atRate - lcy) > FX_TOLERANCE ? r2(atRate - lcy) : 0;
      if (!residual && !revaluation) continue;
      rows.push({
        company: c.id,
        lcy_currency: c.lcy,
        account_no: m.account_no,
        name: accountByNo(m.account_no)?.name,
        currency: m.currency,
        balance_fcy: fcy,
        balance_lcy: lcy,
        realised_residual: residual,
        unrealised_revaluation: revaluation,
        action: residual ? "Currency balance is zero but LCY isn't: post the residual to 79010" : "Open balance: revalue to 79020 at month end (Stage month-end revaluation; it reverses on the 1st)",
      });
    }
  }
  return { as_at: now(), rows, pass: !rows.some((r) => r.realised_residual) };
}

// ── Month-end revaluation (IAS 21.23) ────────────────────────────────────────────────────────
// Open foreign-currency balances posted in this ledger up to as_of, revalued at that day's
// closing rates. GET /api/v1/fx/revaluation?as_of=YYYY-MM-DD
export function revaluationLines(asOf) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf || "")) throw new ApiError(400, "as_of is required (YYYY-MM-DD)");
  const on = ratesOn(S(), asOf);
  const lines = [];
  for (const c of COMPANIES) {
    for (const m of fcyBalances(c, asOf)) {
      const fcy = r2(m.fcy);
      const lcy = r2(m.lcy);
      const rate = on.rates[m.currency];
      if (Math.abs(fcy) < 0.005 || !rate) continue;
      const atRate = r2((fcy / rate) * on.rates[c.lcy]);
      const amount = r2(atRate - lcy);
      if (Math.abs(amount) <= FX_TOLERANCE) continue;
      lines.push({ company: c.id, lcy: c.lcy, account_no: m.account_no, currency: m.currency, balance_fcy: fcy, balance_lcy: lcy, closing_rate: r2(rate / on.rates[c.lcy] * 1e6) / 1e6, amount_lcy: amount, dims: m.dims });
    }
  }
  // Open rate locks settling later than T+2 (FX forwards): MTM to 11910 / 79050
  for (const f of openForwards(asOf)) {
    if (Math.abs(f.usd) <= FX_TOLERANCE) continue;
    lines.push({ kind: "forward", company: "STABYL-PAY", lcy: "USD", account_no: "11910", trade_id: f.trade_id, currency: "NGN", balance_fcy: f.open_ngn, closing_rate: f.rate, lock_rate: f.lock_rate, locked_on: f.locked_on, amount_lcy: f.usd, dims: { PRODUCT: "OTC", ...(f.corridor ? { CORRIDOR: f.corridor } : {}), ...(f.client_id ? { CUSTOMER: f.client_id } : {}) } });
  }
  return { as_of: asOf, rate_date: on.rate_date, exact: on.exact, lines };
}

// Rate locks open at as_of that settle later than T+2, with the naira not yet converted (C3) and
// its mark-to-market since the lock day
export function openForwards(asOf) {
  const js = S().journals;
  const c3s = js.filter((j) => j.event_type === EV.C3 && LEDGER_STATUSES.includes(j.status) && j.value_date <= asOf);
  const converted = (t) =>
    r2(c3s.reduce((s, j) => {
      const legs = Array.isArray(j.payload?.legs) && j.payload.legs.length > 1 ? j.payload.legs : null;
      if (legs) return s + legs.filter((l) => l.trade_id === t).reduce((x, l) => x + ngn(l.principal_ngn), 0);
      return s + (j.payload?.trade_id === t ? ngn(j.payload.principal_ngn) : 0);
    }, 0));
  const out = [];
  for (const lock of js.filter((j) => j.event_type === "otc.rate_agreed" && j.status === "recorded" && j.value_date <= asOf && lockDays(j) > 2)) {
    const open = r2(ngn(lock.payload.principal_ngn) - converted(lock.payload.trade_id));
    if (open <= 0.005) continue;
    const f = forwardValue(lock, open, asOf);
    if (f) out.push({ ...f, open_ngn: open, client_id: lock.payload.client_id || null, corridor: lock.payload.corridor || null });
  }
  return out;
}

const nextDay = (d) => new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

// Stage the revaluation and its reversal on the next day (the 1st, for a month end). Both go
// through maker-checker. Funding lots don't include them, so trades keep their booking rates.
// POST /api/v1/fx/revaluation { as_of }
export function stageRevaluation(asOf, actor) {
  const prep = revaluationLines(asOf);
  if (!prep.lines.length) throw new ApiError(409, `Nothing to revalue at ${asOf}: no open foreign-currency balance differs from the closing rate`);
  if (!prep.exact) throw new ApiError(409, `No daily rates for ${asOf}${prep.rate_date ? ` (latest is ${prep.rate_date})` : ""}: load that day's closing rates first`);
  const ref = `FXREVAL-${asOf}`;
  const revaluation = submit({ event_type: "fx.revaluation", external_id: ref, value_date: asOf, payload: { as_of: asOf, lines: prep.lines } }, actor, { source: "console" });
  const reversal = submit(
    { event_type: "fx.revaluation", external_id: `${ref}-REV`, value_date: nextDay(asOf), payload: { as_of: asOf, reversal_of: revaluation.id, lines: prep.lines.map((l) => ({ ...l, amount_lcy: -l.amount_lcy })) } },
    actor,
    { source: "console" },
  );
  return { revaluation, reversal, next: `Once the revaluation is posted, check GET /api/v1/controls/bc-fx-reconciliation?as_of=${asOf}: BC's foreign-currency balances must match this ledger's` };
}

// ── Month-end FX reconciliation with BC ──────────────────────────────────────────────────────
// After the revaluation is posted, BC's balances on every foreign-currency account must equal
// this ledger's: currency balance per currency, and LCY. A difference means something posted in
// BC that the console didn't (a manual entry, BC's own Exch. Rate Adjustment) or the reverse.
// GET /api/v1/controls/bc-fx-reconciliation?as_of=YYYY-MM-DD
export const EXCH_ADJ_SOURCE_CODE = (process.env.BC_EXCH_ADJ_SOURCE_CODE || "EXCHRATADJ").trim();

// This ledger's posted lines of one company up to as_of, per account: LCY and currency balances.
function consoleAccountTotals(c, asOf) {
  const out = {};
  const js = S().journals.filter((j) => j.status === "posted" && inThisLedger(j) && j.value_date <= asOf);
  for (const j of js)
    for (const d of j.documents.filter((x) => x.company === c.id))
      for (const l of d.lines) {
        const t = (out[l.account_no] ||= { lcy: 0, fcy: {} });
        t.lcy += l.debit - l.credit;
        if (l.currency && l.currency !== c.lcy) t.fcy[l.currency] = (t.fcy[l.currency] || 0) + (l.debit > 0 ? 1 : -1) * l.amount_fcy;
      }
  return out;
}

/** Compare one company's console totals with BC's G/L entries (pure; selftest covers it). */
export function reconcileFxAccounts(c, accountNos, consoleTotals, bcEntriesByAccount) {
  const rows = [];
  for (const no of accountNos) {
    const con = consoleTotals[no] || { lcy: 0, fcy: {} };
    const entries = bcEntriesByAccount[no] || [];
    const bc = { lcy: 0, fcy: {}, adjustments: 0 };
    for (const e of entries) {
      bc.lcy += (e.debitAmount || 0) - (e.creditAmount || 0);
      const ccy = e.sourceCurrencyCode;
      if (ccy && ccy !== c.lcy) bc.fcy[ccy] = (bc.fcy[ccy] || 0) + (e.sourceCurrencyAmount || 0);
      if (e.sourceCode === EXCH_ADJ_SOURCE_CODE) bc.adjustments++;
    }
    const ccys = [...new Set([...Object.keys(con.fcy), ...Object.keys(bc.fcy)])].sort();
    if (!ccys.length && !entries.length && !consoleTotals[no]) continue;
    const lcyDiff = r2(bc.lcy - con.lcy);
    // A tax account's currency amounts are memo (see fcyBalances): BC derives each tax entry's from the
    // tax rounded in LCY, the console carves it from the line's currency amount, so they differ by a
    // rounding. Its LCY must still match.
    const memo = TAX_ACCOUNTS.includes(no);
    const fcyDiffs = ccys.map((ccy) => ({ currency: ccy, console_fcy: r2(con.fcy[ccy] || 0), bc_fcy: r2(bc.fcy[ccy] || 0), difference: r2((bc.fcy[ccy] || 0) - (con.fcy[ccy] || 0)), ...(memo ? { memo: true } : {}) }));
    const issues = [];
    if (Math.abs(lcyDiff) > FX_TOLERANCE) issues.push(`LCY differs by ${lcyDiff.toFixed(2)}`);
    if (!memo) for (const f of fcyDiffs) if (Math.abs(f.difference) > FX_TOLERANCE) issues.push(`${f.currency} balance differs by ${f.difference}`);
    if (bc.adjustments) issues.push(`${bc.adjustments} BC Exch. Rate Adjustment entr${bc.adjustments === 1 ? "y" : "ies"} (${EXCH_ADJ_SOURCE_CODE}): reverse that register`);
    rows.push({
      company: c.id,
      lcy_currency: c.lcy,
      account_no: no,
      name: accountByNo(no)?.name,
      console_lcy: r2(con.lcy),
      bc_lcy: r2(bc.lcy),
      lcy_difference: lcyDiff,
      currencies: fcyDiffs,
      bc_exch_adjustments: bc.adjustments,
      ...(memo ? { note: "Tax account: compared in LCY only; its currency amounts are memo (BC derives them from the tax rounded in LCY)" } : {}),
      ok: !issues.length,
      issues,
    });
  }
  return rows;
}

export async function bcFxReconciliation(asOf) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf || "")) throw new ApiError(400, "as_of is required (YYYY-MM-DD)");
  if (!isLive()) return { as_of: asOf, skipped: "simulated", message: "Set BC_MODE=live to reconcile with Business Central", rows: [], pass: true };
  const ids = await resolveCompanies();
  const rows = [];
  for (const c of COMPANIES) {
    const totals = consoleAccountTotals(c, asOf);
    // Foreign-currency accounts: fixed to a foreign currency, multi-asset balance accounts (no fixed
    // currency, ASSET tells the coins apart, e.g. 10325 USDB / OUSD), or holding foreign lines in
    // this ledger. The multi-asset ones are listed even when this ledger has no lines on them, so a
    // balance only BC holds still shows up.
    const multiAsset = (a) => !a.currency && a.dims?.includes("ASSET") && Number(a.no[0]) < 4;
    const nos = new Set(ACCOUNTS.filter((a) => a.companies.includes(c.id) && a.type !== "Total" && ((a.currency && a.currency !== c.lcy) || multiAsset(a))).map((a) => a.no));
    for (const [no, t] of Object.entries(totals)) if (Object.keys(t.fcy).length) nos.add(no);
    const sorted = [...nos].sort();
    const entries = {};
    try {
      await Promise.all(sorted.map(async (no) => (entries[no] = await glEntriesUpTo(ids[c.id], no, asOf))));
    } catch (e) {
      if (e.status === 400 && /sourceC/i.test(e.message)) throw new ApiError(409, "Business Central's G/L entry API has no source-currency fields: publish Stabyl Posting API 1.0.0.6 or later (npm run bc:publish)");
      throw new ApiError(502, `Business Central: ${e.message}`);
    }
    rows.push(...reconcileFxAccounts(c, sorted, totals, entries));
  }
  const failing = rows.filter((r) => !r.ok);
  return { as_of: asOf, rows, failing: failing.length, pass: !failing.length };
}

// Open locked quotes (OTC guide §10, D3): C1 rate locks with no executed C3 for the same trade.
// A lock that settles later than T+2 is not regular-way and may need a mark-to-market at month-end.
export function lockedQuotes(asOf = now().slice(0, 10)) {
  const js = S().journals;
  const c3s = js.filter((j) => j.event_type === "otc.conversion_executed" && LEDGER_STATUSES.includes(j.status));
  const executed = new Map(c3s.map((j) => [j.payload?.trade_id || j.document_no, j]));
  // A lock converted in a batch: its trade's deposit (C2 / P2) is one of a C3's funding sources
  for (const c3 of c3s)
    for (const src of c3.funding?.sources || []) {
      const t = js.find((j) => j.id === src)?.payload?.trade_id;
      if (t && !executed.has(t)) executed.set(t, c3);
    }
  const rows = js
    .filter((j) => j.event_type === "otc.rate_agreed" && j.status === "recorded" && !executed.has(j.payload?.trade_id))
    .map((j) => {
      const p = j.payload;
      const settle = p.expected_settlement_date || j.value_date;
      const lockDays = Math.round((Date.parse(settle) - Date.parse(j.value_date)) / 86400000);
      return {
        id: j.id,
        trade_id: p.trade_id,
        client: j.counterparty,
        locked_on: j.value_date,
        expected_settlement_date: settle,
        principal_ngn: num(p.principal_ngn),
        client_sell_rate: num(clientSell(p)),
        usd_owed: lockUsdOwed(p),
        days_open: Math.max(0, Math.round((Date.parse(asOf) - Date.parse(j.value_date)) / 86400000)),
        regular_way: lockDays <= 2,
        // An FX forward's mark-to-market since the lock day (USD; booked at month-end to 11910 / 79050)
        mtm_usd: lockDays > 2 ? forwardValue(j, num(p.principal_ngn), asOf)?.usd ?? null : null,
        overdue: settle < asOf,
      };
    });
  return { as_at: now(), rows, non_regular_way: rows.filter((r) => !r.regular_way).length };
}

const num = (v, d = 0) => (v === undefined || v === null || v === "" ? d : Number(v));

export function stats() {
  const js = S().journals;
  const by = (s) => js.filter((j) => j.status === s);
  const usd = (rows) => r2(rows.reduce((s, j) => s + (j.reporting_amount || 0), 0));
  const products = ["OTC", "PRO", "TREASURY", "CNGN", "REBALANCING"].map((p) => {
    const rows = js.filter((j) => j.product === p && j.status !== "rejected");
    return { product: p, count: rows.length, value: usd(rows), posted: rows.filter((j) => j.status === "posted").length };
  });
  const bc = S().bcLog;
  return {
    counts: { draft: by("draft").length, queued: by("queued").length, posted: by("posted").length, failed: by("failed").length, rejected: by("rejected").length, total: js.length },
    values: { draft: usd(by("draft")), queued: usd(by("queued")), posted: usd(by("posted")) },
    products,
    bc: {
      mode: bcConfig.mode,
      environment: isLive() ? bcConfig.environment : S().settings.environment,
      tenant: isLive() ? bcConfig.tenantId : S().settings.tenant,
      allow_posting_from: S().settings.allowPostingFrom,
      allow_posting_to: S().settings.allowPostingTo,
      requests: bc.length,
      errors: bc.filter((b) => !b.ok).length,
      last: bc[0] ? { at: bc[0].at, status: bc[0].status, journal_id: bc[0].journal_id } : null,
    },
  };
}

export function rulesCatalog() {
  const state = S();
  return RULES.map((r) => {
    let sample_documents = [];
    try {
      const built = build({ event_type: r.code, external_id: "SAMPLE", value_date: r.sampleDate || "2026-12-09", payload: r.sample }, state, { docNoFactory: () => "SAMPLE" });
      sample_documents = built.documents.map((d) => ({ company: d.company, lines: d.lines.map((l) => ({ account_no: l.account_no, account_name: l.account_name, side: l.debit > 0 ? "Dr" : "Cr" })) }));
    } catch {
      /* ignore */
    }
    return { code: r.code, step: r.step, product: r.product, title: r.title, description: r.description, entities: r.entities, required: r.required, sample: r.code === "otc.client_refund" ? { ...r.sample, cancellation_fee_ngn: Number(otcCharges().cancellationFeeNgn) || 0 } : r.sample, sample_date: r.sampleDate || null, sample_documents, options: r.options || {}, trade_step: !!r.tradeStep, starts_trade: STARTS_TRADE.has(r.code) };
  });
}

export function ruleSample(code) {
  const r = ruleByCode(code);
  if (!r) throw new ApiError(404, `Unknown event_type ${code}`);
  return r.sample;
}

// ───────────────────────── OTC daily controls (OTC guide §13) ─────────────────────────
// The controls live in ./controls; these wrap them with this ledger's journals and the store.
export const controlCatalog = () => ctl.catalog();
export const runControl = (id, asOf) => ctl.runOne(S(), id, { asOf, inLedger: inThisLedger });
export const controlGroup = (group, asOf) => ctl.latest(S(), group, { asOf, inLedger: inThisLedger });
export function saveControlRun(group, asOf, actor) {
  const run = ctl.saveRun(S(), group, { asOf, inLedger: inThisLedger, actor });
  store.save();
  return run;
}
export const controlRuns = (q) => ctl.listRuns(S(), { group: q.group, asOf: q.as_of });
export const controlRun = (id) => ctl.getRun(S(), id);
export function signOffControlRun(id, actor, note) {
  const run = ctl.signOff(S(), id, { actor, note });
  store.save();
  return run;
}
// OTC charges (Settings → OTC charges, Bridge & Augustus, Transfer pricing): KongaPay payout fee schedule, recharge markups and Settyl's
// monthly service fee. Stored in settings.otcCharges; a value missing there uses the default.
export const otcCharges = (state = S()) => {
  const c = state.settings?.otcCharges || {};
  const multigate = Object.fromEntries(Object.entries(OTC_CHARGE_DEFAULTS.multigate).map(([a, d]) => [a, { ...d, ...(c.multigate?.[a] || {}) }]));
  // bridgeFee was a flat fee before the dated order form (bridgeFeeSchedule): no longer used
  const { bridgeFee, ...rest } = c;
  return {
    ...OTC_CHARGE_DEFAULTS,
    ...rest,
    bridgeFeeSchedule: Array.isArray(c.bridgeFeeSchedule) && c.bridgeFeeSchedule.length ? c.bridgeFeeSchedule : OTC_CHARGE_DEFAULTS.bridgeFeeSchedule,
    augustusFeeSchedule: Array.isArray(c.augustusFeeSchedule) && c.augustusFeeSchedule.length ? c.augustusFeeSchedule : OTC_CHARGE_DEFAULTS.augustusFeeSchedule,
    multigate,
  };
};
// The Bridge order form, by amendment date (bridgeFees.js). Each entry: from (YYYY-MM-DD), note, and
// any of the terms; a term left out carries forward from the entry before.
const BRIDGE_NUMBERS = ["orchestrationBps", "swiftBps", "swiftFlatUsd", "returnFlatUsd", "vaDepositBps", "ousdOnrampBps", "ousdOnrampCapUsd", "gbpFxBps", "monthlyMinimumUsd"];
function cleanBridgeSchedule(rows) {
  if (!Array.isArray(rows) || !rows.length) throw new ApiError(400, "bridgeFeeSchedule needs at least one { from, … } entry");
  const seen = new Set();
  const nonNeg = (v, what) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new ApiError(400, `${what} must be zero or more`);
    return n;
  };
  const out = rows.map((r) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r?.from || "")) throw new ApiError(400, "Each Bridge order-form entry needs a start date (from: YYYY-MM-DD)");
    if (seen.has(r.from)) throw new ApiError(400, `Two Bridge order-form entries start on ${r.from}`);
    seen.add(r.from);
    const e = { from: r.from, note: String(r.note || "").slice(0, 200) };
    for (const k of BRIDGE_NUMBERS) if (r[k] !== undefined && r[k] !== null && r[k] !== "") e[k] = nonNeg(r[k], `${r.from} ${k}`);
    if (r.ousdCredit !== undefined) e.ousdCredit = r.ousdCredit === true || r.ousdCredit === "true";
    for (const k of ["railFlatUsd", "accountFeesUsd"])
      if (r[k] && typeof r[k] === "object") e[k] = Object.fromEntries(Object.entries(r[k]).filter(([, v]) => v !== "" && v !== null && v !== undefined).map(([x, v]) => [String(x).toUpperCase(), nonNeg(v, `${r.from} ${k}.${x}`)]));
    return e;
  });
  return out.sort((a, b) => a.from.localeCompare(b.from));
}
// The dated transfer-pricing settings (report §14): each a list by start date, with a note
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const pctOf = (v, what, { max = 100 } = {}) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > max) throw new ApiError(400, `${what} must be a percentage from 0 to ${max}`);
  return n;
};
const optNum = (v, what) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new ApiError(400, `${what} must be zero or more`);
  return n;
};
const datedList = (rows, what, { month = false } = {}) => {
  if (!Array.isArray(rows)) throw new ApiError(400, `${what} must be a list of { from, … } entries`);
  const re = month ? MONTH_RE : DATE_RE;
  for (const r of rows) if (!re.test(r?.from || "")) throw new ApiError(400, `Each ${what} entry needs a start (from: ${month ? "YYYY-MM" : "YYYY-MM-DD"})`);
  return rows;
};
const SHARED_POOLS = ["PEOPLE", "TECH", "PROVIDER", "PROFESSIONAL", "PREMISES", "OWNER"];
const SHARED_KEYS = ["time", "users", "transactions", "volume", "headcount", "direct"];
const PASS_THROUGH_COSTS = ["KONGAPAY_FEE", "MERCURY_FEE", "AGENT_COMMISSION", "BRIDGE_GBP"];
function cleanTransferPricing(body, next) {
  if (body?.facilitySizeNgn !== undefined) {
    const v = Number(body.facilitySizeNgn);
    if (!Number.isFinite(v) || v <= 0) throw new ApiError(400, "facilitySizeNgn must be a naira amount above zero");
    next.facilitySizeNgn = r2(v);
  }
  if (body?.facilityDisbursedOn !== undefined) {
    if (!DATE_RE.test(body.facilityDisbursedOn || "")) throw new ApiError(400, "facilityDisbursedOn must be YYYY-MM-DD");
    next.facilityDisbursedOn = body.facilityDisbursedOn;
  }
  for (const k of ["costOfFundsHandlingMarkupPct", "importWhtPct", "importVatPct"]) if (body?.[k] !== undefined) next[k] = pctOf(body[k], k);
  if (body?.caInterestWhtSchedule !== undefined) {
    const seen = new Set();
    next.caInterestWhtSchedule = datedList(body.caInterestWhtSchedule, "Canadian withholding")
      .map((r) => {
        if (seen.has(r.from)) throw new ApiError(400, `Two Canadian withholding entries start on ${r.from}`);
        seen.add(r.from);
        return { from: r.from, pct: pctOf(r.pct, `Canadian withholding from ${r.from}`, { max: 99 }), note: String(r.note || "").slice(0, 200) };
      })
      .sort((a, b) => a.from.localeCompare(b.from));
  }
  if (body?.settlementFeeSchedule !== undefined) {
    const seen = new Set();
    next.settlementFeeSchedule = datedList(body.settlementFeeSchedule, "settlement fee")
      .map((r) => {
        if (seen.has(r.from)) throw new ApiError(400, `Two settlement fee entries start on ${r.from}`);
        seen.add(r.from);
        const e = { from: r.from, fee_pct: optNum(r.fee_pct, `settlement fee % from ${r.from}`), markup_pct: pctOf(r.markup_pct ?? 0, `settlement markup from ${r.from}`), budget_cost_ngn: optNum(r.budget_cost_ngn, "budget_cost_ngn"), expected_margin_ngn: optNum(r.expected_margin_ngn, "expected_margin_ngn"), note: String(r.note || "").slice(0, 200) };
        if (e.fee_pct === null && !(e.expected_margin_ngn > 0)) throw new ApiError(400, `Settlement fee from ${r.from}: send fee_pct, or budget_cost_ngn and expected_margin_ngn to work it out`);
        if (e.fee_pct !== null && e.fee_pct > 100) throw new ApiError(400, `Settlement fee from ${r.from}: fee_pct is a share of the margin, at most 100`);
        return e;
      })
      .sort((a, b) => a.from.localeCompare(b.from));
  }
  if (body?.markupRanges !== undefined) {
    const out = {};
    for (const [k, v] of Object.entries(body.markupRanges || {})) {
      if (!["settlement", "handling", "shared"].includes(k)) throw new ApiError(400, `markupRanges.${k}: one of settlement, handling, shared`);
      if (!Array.isArray(v) || v.length !== 2) throw new ApiError(400, `markupRanges.${k} must be [low, high]`);
      const [lo, hi] = v.map((x) => pctOf(x, `markupRanges.${k}`));
      if (lo > hi) throw new ApiError(400, `markupRanges.${k}: low is above high`);
      out[k] = [lo, hi];
    }
    next.markupRanges = { ...next.markupRanges, ...out };
  }
  if (body?.sharedCostPools !== undefined) {
    const seen = new Set();
    next.sharedCostPools = datedList(body.sharedCostPools, "shared-cost pool", { month: true })
      .map((r) => {
        const pool = String(r.pool || "").toUpperCase();
        if (!SHARED_POOLS.includes(pool)) throw new ApiError(400, `pool must be one of ${SHARED_POOLS.join(", ")}`);
        const key = String(r.key || "direct").toLowerCase();
        if (!SHARED_KEYS.includes(key)) throw new ApiError(400, `${pool} key must be one of ${SHARED_KEYS.join(", ")}`);
        if (seen.has(`${pool}|${r.from}`)) throw new ApiError(400, `Two ${pool} keys start in ${r.from}`);
        seen.add(`${pool}|${r.from}`);
        const shares = {};
        for (const [c, w] of Object.entries(r.shares || {})) {
          if (!["STABYL-PAY", "SETTYL"].includes(c)) throw new ApiError(400, `${pool} ${r.from}: a share goes to STABYL-PAY or SETTYL, not ${c}`);
          const n = optNum(w, `${pool} ${r.from} share of ${c}`);
          if (n) shares[c] = n;
        }
        if (pool === "OWNER" && Object.keys(shares).length) throw new ApiError(400, "OWNER costs stay with Stabyl, Inc.: they have no shares");
        return { pool, from: r.from, key, shares, markup_pct: r.markup_pct === null || r.markup_pct === undefined || r.markup_pct === "" ? null : pctOf(r.markup_pct, `${pool} markup`), note: String(r.note || "").slice(0, 200) };
      })
      .sort((a, b) => a.pool.localeCompare(b.pool) || a.from.localeCompare(b.from));
  }
  if (body?.passThroughVatRecovery !== undefined) {
    next.passThroughVatRecovery = datedList(body.passThroughVatRecovery, "pass-through VAT recovery").map((r) => {
      if (!["STABYL-PAY", "SETTYL", "STABYL-INC"].includes(r.company)) throw new ApiError(400, "Each VAT recovery entry needs company: STABYL-PAY, SETTYL or STABYL-INC");
      if (!PASS_THROUGH_COSTS.includes(r.cost)) throw new ApiError(400, `cost must be one of ${PASS_THROUGH_COSTS.join(", ")}`);
      return { from: r.from, company: r.company, cost: r.cost, pct: pctOf(r.pct, `VAT recovery on ${r.cost}`), note: String(r.note || "").slice(0, 200) };
    });
  }
}
export function otcChargesPut(body, actor = null) {
  const s = S();
  const before = otcCharges(s);
  const next = { ...before };
  cleanTransferPricing(body, next);
  const pct = (k) => {
    if (body?.[k] === undefined) return;
    const v = Number(body[k]);
    if (!Number.isFinite(v) || v < 0 || v > 100) throw new ApiError(400, `${k} must be a percentage from 0 to 100`);
    next[k] = v;
  };
  pct("kongapayFeeMarkupPct");
  pct("costOfFundsMarkupPct");
  pct("incRechargeMarkupPct");
  pct("facilityRatePct");
  pct("agentWhtPct");
  pct("vantageRatePct");
  for (const k of ["cngnDepositFeeBps", "cngnWithdrawalFeeBps", "polytopeRebateBps", "onrampDeveloperFeeBps"]) {
    if (body?.[k] === undefined) continue;
    const v = Number(body[k]);
    if (!Number.isFinite(v) || v < 0 || v > 10000) throw new ApiError(400, `${k} must be basis points from 0 to 10,000`);
    next[k] = v;
  }
  if (body?.multigate !== undefined) {
    const m = JSON.parse(JSON.stringify(next.multigate));
    for (const asset of Object.keys(m)) {
      for (const k of ["payinPct", "payoutFee"]) {
        if (body.multigate?.[asset]?.[k] === undefined) continue;
        const v = Number(body.multigate[asset][k]);
        if (!Number.isFinite(v) || v < 0 || (k === "payinPct" && v > 100)) throw new ApiError(400, `Multigate ${asset} ${k === "payinPct" ? "pay-in fee must be a percentage from 0 to 100" : "payout fee must be zero or more"}`);
        m[asset][k] = v;
      }
    }
    next.multigate = m;
  }
  if (body?.bridgeFee !== undefined) throw new ApiError(400, "bridgeFee is replaced by bridgeFeeSchedule: the Bridge order form by the date each amendment took effect");
  if (body?.bridgeFeeSchedule !== undefined) next.bridgeFeeSchedule = cleanBridgeSchedule(body.bridgeFeeSchedule);
  // Augustus: the day its final approval lets banking start, the month platform fees start (GBTC
  // 5.4), and Schedule A by date (augustusFees.js). null clears a date.
  if (body?.augustusLiveFrom !== undefined) {
    const v = body.augustusLiveFrom;
    if (v !== null && v !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw new ApiError(400, "augustusLiveFrom must be a date (YYYY-MM-DD), or null while Augustus has no final approval");
    next.augustusLiveFrom = v || null;
  }
  if (body?.augustusFeesDueFrom !== undefined) {
    const v = body.augustusFeesDueFrom;
    if (v !== null && v !== "" && !/^\d{4}-\d{2}$/.test(String(v))) throw new ApiError(400, "augustusFeesDueFrom must be a month (YYYY-MM): the month after production approval");
    next.augustusFeesDueFrom = v || null;
  }
  if (body?.augustusFeeSchedule !== undefined) {
    const rows = body.augustusFeeSchedule;
    if (!Array.isArray(rows) || !rows.length) throw new ApiError(400, "augustusFeeSchedule needs at least one { from, … } entry");
    const seen = new Set();
    for (const r of rows) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(r?.from || "")) throw new ApiError(400, "Each Augustus Schedule A entry needs a start date (from: YYYY-MM-DD)");
      if (seen.has(r.from)) throw new ApiError(400, `Two Augustus Schedule A entries start on ${r.from}`);
      seen.add(r.from);
      for (const k of ["achReturnUsd", "conversionMinUsd", "platformFeeUsd", "platformWaiverMonths", "minimumDepositUsd", "minimumBreachDays", "clientRateSpreadPct"])
        if (r[k] !== undefined && !(Number.isFinite(Number(r[k])) && Number(r[k]) >= 0)) throw new ApiError(400, `Augustus ${k} (${r.from}) must be zero or more`);
      for (const k of ["railInUsd", "railOutUsd"])
        for (const [rail, v] of Object.entries(r[k] || {})) {
          if (!AUGUSTUS_RAILS.includes(rail)) throw new ApiError(400, `Augustus ${k}.${rail} (${r.from}): the rails are ${AUGUSTUS_RAILS.join(", ")}`);
          if (v !== "" && v !== null && !(Number.isFinite(Number(v)) && Number(v) >= 0)) throw new ApiError(400, `Augustus ${k}.${rail} (${r.from}) must be zero or more`);
        }
      for (const k of ["railInWaived", "railOutWaived", "onchainFeeOnOfframp"])
        if (r[k] !== undefined && typeof r[k] !== "boolean") throw new ApiError(400, `Augustus ${k} (${r.from}) must be true or false`);
    }
    // Blank cells carry the earlier entry's value forward (termsOn merges entries in date order):
    // they're left out, and the rest stored as numbers
    const NUMERIC = ["achReturnUsd", "conversionMinUsd", "platformFeeUsd", "platformWaiverMonths", "minimumDepositUsd", "minimumBreachDays", "clientRateSpreadPct"];
    next.augustusFeeSchedule = rows.map((r) => {
      const c = JSON.parse(JSON.stringify(r));
      for (const k of NUMERIC) if (c[k] === "" || c[k] === null) delete c[k]; else if (c[k] !== undefined) c[k] = Number(c[k]);
      for (const k of ["railInUsd", "railOutUsd"])
        if (c[k]) {
          for (const [rail, v] of Object.entries(c[k])) if (v === "" || v === null) delete c[k][rail]; else c[k][rail] = Number(v);
          if (!Object.keys(c[k]).length) delete c[k];
        }
      return c;
    });
  }
  if (body?.bridgeFloatMinUsd !== undefined) {
    const v = Number(body.bridgeFloatMinUsd);
    if (!Number.isFinite(v) || v < 0) throw new ApiError(400, "bridgeFloatMinUsd must be a USD amount of zero or more");
    next.bridgeFloatMinUsd = Math.round(v * 100) / 100;
  }
  if (body?.mercuryPayoutFeeUsd !== undefined) {
    const v = Number(body.mercuryPayoutFeeUsd);
    if (!Number.isFinite(v) || v < 0) throw new ApiError(400, "mercuryPayoutFeeUsd must be a USD amount of zero or more");
    next.mercuryPayoutFeeUsd = Math.round(v * 100) / 100;
  }
  pct("creditDefaultFeePct");
  if (body?.creditTermsHours !== undefined) {
    const v = Number(body.creditTermsHours);
    if (!Number.isFinite(v) || v <= 0 || v > 24 * 90) throw new ApiError(400, "creditTermsHours must be a number of hours above 0 (at most 90 days)");
    next.creditTermsHours = v;
  }
  if (body?.cancellationFeeNgn !== undefined) {
    const v = Number(body.cancellationFeeNgn);
    if (!Number.isFinite(v) || v < 0) throw new ApiError(400, "cancellationFeeNgn must be a naira amount of zero or more");
    next.cancellationFeeNgn = Math.round(v * 100) / 100;
  }
  if (body?.serviceFeeMonthlyNgn !== undefined) {
    const v = Number(body.serviceFeeMonthlyNgn);
    if (!Number.isFinite(v) || v < 0) throw new ApiError(400, "serviceFeeMonthlyNgn must be a naira amount of zero or more");
    next.serviceFeeMonthlyNgn = Math.round(v * 100) / 100;
  }
  if (body?.kongapayFeeSchedule !== undefined) {
    const rows = body.kongapayFeeSchedule;
    if (!Array.isArray(rows) || !rows.length) throw new ApiError(400, "kongapayFeeSchedule needs at least one { from, amount_ngn } entry");
    const seen = new Set();
    next.kongapayFeeSchedule = rows
      .map((r) => {
        const amount = Number(r?.amount_ngn);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(r?.from || "")) throw new ApiError(400, "Each KongaPay fee entry needs a start date (YYYY-MM-DD)");
        if (!Number.isFinite(amount) || amount < 0) throw new ApiError(400, `KongaPay fee from ${r.from} must be zero or more`);
        if (seen.has(r.from)) throw new ApiError(400, `Two KongaPay fee entries start on ${r.from}`);
        seen.add(r.from);
        return { from: r.from, amount_ngn: Math.round(amount * 100) / 100 };
      })
      .sort((a, b) => a.from.localeCompare(b.from));
  }
  // History: each change, what it was and what it became (the dated lists keep their own past too)
  const changed = Object.keys(next).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(before[k]));
  if (changed.length) {
    const hist = (s.settings.otcChargesHistory ||= []);
    const at = now();
    for (const k of changed) hist.push({ at, by: actor, key: k, from: before[k] ?? null, to: next[k], ...(body?.note ? { note: String(body.note).slice(0, 500) } : {}) });
    if (hist.length > 1000) hist.splice(0, hist.length - 1000);
  }
  s.settings.otcCharges = next;
  store.save();
  return next;
}
export const otcChargesHistory = ({ key } = {}) => (S().settings.otcChargesHistory || []).filter((h) => !key || h.key === key).slice().reverse();

// C4's settlement fee % from the year's figures (report §14, Step 4): budget × (1 + markup) ÷ the
// expected margin. Without a budget, the year before as the base: Settyl's cost base and the C4
// margins on trades that made a gain, from the ledger.
export function settlementFeeProposal({ year, markup_pct, budget_cost_ngn, expected_margin_ngn } = {}) {
  const y = /^\d{4}$/.test(String(year || "")) ? String(year) : String(Number(now().slice(0, 4)) + 1);
  const base = String(Number(y) - 1);
  const live = liveJournals();
  const tu = tp.trueUpProposal(live, base);
  const margins = r2(live.filter((j) => j.event_type === tp.EV.C4 && String(j.value_date).slice(0, 4) === base).reduce((s, j) => s + Math.max(0, ngn(j.payload?.amount_ngn)), 0));
  const terms = settlementFeeOn(`${y}-01-01`, otcCharges());
  const markup = hasValue(markup_pct) ? Number(markup_pct) : terms ? terms.markup_pct : 8;
  const cost = hasValue(budget_cost_ngn) ? Number(budget_cost_ngn) : tu.cost_base_ngn;
  const margin = hasValue(expected_margin_ngn) ? Number(expected_margin_ngn) : margins;
  const fee = margin > 0 ? Math.round(((cost * (1 + markup / 100)) / margin) * 1000000) / 10000 : null;
  return { year: y, based_on: base, cost_base_ngn: r2(cost), markup_pct: markup, expected_margin_ngn: r2(margin), fee_pct: fee, cost_base_note: tp.costBaseNote, in_force: terms };
}

// Every intercompany charge in a year, by company pair, type and month: the base of the local file
export function intercompanyExport({ year, format } = {}) {
  const y = /^\d{4}$/.test(String(year || "")) ? String(year) : now().slice(0, 4);
  const rows = tp.icChargesExport(S().journals.filter(inThisLedger), y);
  const totals = {};
  for (const r of rows) {
    const k = `${r.pair}|${r.type}|${r.currency}`;
    totals[k] ||= { pair: r.pair, type: r.type, currency: r.currency, amount: 0, journals: 0 };
    totals[k].amount = r2(totals[k].amount + r.amount);
    totals[k].journals++;
  }
  return { year: y, rows, totals: Object.values(totals), ...(format === "csv" ? { csv: tp.icChargesCsv(rows) } : {}) };
}

// One-off settings changes the transfer-pricing policy makes (report §14), applied once at start-up
// and recorded in the Tax page's history: Settyl's settlement income (40510, C4 / C5 / C5T) is an
// exported service to Stabyl Payments in Canada, zero-rated (NG-EXPORT), not 7.5% VAT.
export function applyPolicySettings(actor = "system:transfer-pricing") {
  const s = S();
  s.settings ||= {};
  const done = (s.settings.policyApplied ||= {});
  if (done["tp-ng-export-40510"]) return [];
  const out = setTaxDefaults(s, { company: "SETTYL", changes: [{ account_no: "40510", tax_code: "NG-EXPORT" }], note: "Transfer-pricing policy (report §14, Step 3): Settyl's settlement service to Stabyl Payments is an exported service (NTA 2025 s.202), zero-rated" }, actor);
  done["tp-ng-export-40510"] = now();
  store.save();
  return out.changed;
}

export const controlSettingsGet = () => ctl.controlSettings(S());
export function controlSettingsPut(body) {
  const s = S();
  const allowed = Object.keys(ctl.DEFAULT_CONTROL_SETTINGS);
  const bad = Object.keys(body || {}).filter((k) => !allowed.includes(k));
  if (bad.length) throw new ApiError(400, `Unknown setting(s) ${bad.join(", ")} (${allowed.join(", ")})`);
  s.settings.controls = { ...(s.settings.controls || {}), ...body };
  store.save();
  return ctl.controlSettings(s);
}
export const statementTypes = () => ctl.STATEMENT_TYPES;
export const listStatements = (q) => ({ data: ctl.listStatements(S(), { asOf: q.as_of, type: q.type }) });
export const statementsNeeded = (asOf) => ctl.statementsNeeded(S(), { asOf, inLedger: inThisLedger });
export function addStatement(body, actor) {
  const st = ctl.addStatement(S(), body, actor);
  store.save();
  return st;
}
export function deleteStatement(id) {
  const out = ctl.deleteStatement(S(), id);
  store.save();
  return out;
}

// ── Reconciling items and transaction matching ──
export const reconCategories = () => ctl.RECON_CATEGORIES;
export const listReconItems = (q) => ({ data: ctl.listReconItems(S(), { rec: q.rec, asOf: q.as_of, status: q.status }) });
export const addReconItem = (body, actor) => saved(ctl.addReconItem(S(), body, actor));
export const clearReconItem = (id, body, actor) => saved(ctl.clearReconItem(S(), id, { actor, note: body?.note, journal_id: body?.journal_id, cleared_on: body?.cleared_on }));
export const deleteReconItem = (id) => saved(ctl.deleteReconItem(S(), id));
export const matchedAccounts = () => ctl.MATCHED_ACCOUNTS;
export const importStatementLines = (body, actor) => saved(ctl.importStatementLines(S(), body, actor));
export const matchingView = (company, account, asOf) => ctl.matchingView(S(), company, account, { asOf, inLedger: inThisLedger });
export const autoMatch = (company, account, asOf, actor) => saved(ctl.autoMatch(S(), company, account, { asOf, inLedger: inThisLedger, actor }));
export const manualMatch = (body, actor) => saved(ctl.manualMatch(S(), body, { asOf: body?.as_of, inLedger: inThisLedger, actor }));
export const unmatch = (id) => saved(ctl.unmatch(S(), id));
export const deleteStatementImport = (id) => saved(ctl.deleteStatementImport(S(), id));
function saved(x) {
  store.save();
  return x;
}

// ── Bridge invoices: transaction history, invoices, their reconciliation and journal ──
export const bridgeActivity = (q) => ctl.listBridgeActivity(S(), { period: q.period || undefined });
export const importBridgeActivity = (body, actor) => saved(ctl.importBridgeActivity(S(), body, actor));
export const deleteBridgeActivity = (q) => saved(ctl.deleteBridgeActivity(S(), { period: q.period }));
export const bridgeInvoices = () => ctl.listBridgeInvoices(S());
export const addBridgeInvoice = (body, actor) => saved(ctl.addBridgeInvoice(S(), body, actor));
export const deleteBridgeInvoice = (invoiceNo) => saved(ctl.deleteBridgeInvoice(S(), invoiceNo));
export const bridgeInvoiceRecon = (period, asOf) => ctl.bridgeInvoiceView(S(), period, { asOf, inLedger: inThisLedger });
// Stage the invoice journal (BI) from a keyed invoice: its lines, total and billing month
export function stageBridgeInvoice(invoiceNo, body, actor, { source = "api" } = {}) {
  const inv = (S().bridgeInvoices || []).find((i) => i.invoice_no === invoiceNo);
  if (!inv) throw new ApiError(404, `Bridge invoice ${invoiceNo} isn't keyed: POST it to /api/v1/bridge/invoices first`);
  const b = body || {};
  const monthEndOf = (p) => new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const payload = { invoice_no: inv.invoice_no, period: inv.period, total: inv.total, lines: inv.lines.map(({ name, qty, rate, amount }) => ({ name, qty, rate, amount })) };
  for (const k of ["release_minimum", "route", "corridor", "accrued_usd", "minimum_accrued_usd", "minimum_usd"]) if (hasValue(b[k])) payload[k] = b[k];
  return submit({ event_type: BRIDGE.BI, external_id: b.external_id || `BRIDGE-${inv.invoice_no}`, value_date: b.value_date || inv.invoice_date || monthEndOf(inv.period), payload }, actor, { source });
}
