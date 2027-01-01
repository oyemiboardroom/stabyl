// Stabyl GL staging API (demo). Plain Node, no framework.
// Run: node server/index.js   (PORT defaults to 8787)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ACCOUNTS, COMPANIES, DIMENSIONS } from "./domain.js";
import { requiredDims } from "./engine.js";
import * as store from "./store.js";
import * as svc from "./service.js";
import * as auth from "./auth.js";
import { seed } from "./seed.js";
import { oxrConfigured } from "./oxr.js";
import { RATE_HISTORY_FROM, setManualRates, syncRateHistory } from "./rateHistory.js";
import { loadClosedRatesIntoBc } from "./bcRates.js";
import { consolidationEliminations, getConsolidationRates, setConsolidationRates } from "./consolidation.js";
import { groupStatements } from "./groupStatements.js";
import { waitUntil } from "@vercel/functions";

const PORT = Number(process.env.PORT || 8787);
const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");

// Load (or seed) the state once per process. A journal left "posting" means a long-running server
// stopped mid-request: BC may or may not have committed, so mark it as a transport failure
// (re-posting checks BC for existing entries first). Not on Vercel, where another instance may
// still be posting it.
// If loading fails (e.g. Supabase is unreachable), the next request tries again.
let readyPromise = null;
const ready = () =>
  (readyPromise ||= (async () => {
    if (!(await store.load())) {
      // Seed only a store that has never held a state. One that exists but loaded empty is left
      // alone, and the start fails (the next request tries again) rather than overwrite it.
      if (await store.exists()) throw new Error(`The ${store.backend()} store holds a state but it loaded empty: not seeding over it`);
      seed();
    }
    auth.ensureUsers(); // first start: the console's users, an admin and the technical user
    svc.applyPolicySettings(); // once: the transfer-pricing policy's settings changes (report §14)
    if (!process.env.VERCEL) {
      for (const j of store.get().journals.filter((x) => x.status === "posting")) {
        j.status = "failed";
        j.failure_stage = "bc_transport";
        j.errors = ["Server stopped while posting to Business Central. Post again to retry: it checks for existing entries first."];
        j.history.push({ at: new Date().toISOString(), action: "bc_rejected", by: "system", note: j.errors[0] });
        store.save();
      }
    }
    await store.flush();
    console.log(`State store: ${store.backend()}`);
  })().catch((e) => {
    readyPromise = null;
    throw e;
  }));
ready().catch((e) => console.error("Could not load the state store:", e));

const routes = [];
// opts.auth: false for the few routes open without signing in. opts.perm: what the caller's role
// must allow (auth.js ROLES); by default GET needs read, settings and admin routes settings,
// approving / rejecting / posting check, and any other change make. opts.duringPasswordChange: a
// user who must change a temporary password may call it (the others wait until it is changed).
const route = (method, pattern, handler, { auth = true, perm = null, duringPasswordChange = false } = {}) => {
  const keys = [];
  const re = new RegExp("^" + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "/?$");
  routes.push({ method, re, keys, handler, auth, perm: perm || permFor(method, pattern), duringPasswordChange });
};
function permFor(method, pattern) {
  if (method === "GET") return "read";
  if (/^\/api\/v1\/(settings|rates|admin|controls\/settings|jobs)(\/|$)/.test(pattern) || pattern.endsWith("/opening") || pattern === "/api/v1/openings/date") return "settings";
  if (/\/(approve|reject|post|signoff)$/.test(pattern) || pattern === "/api/v1/journals/bulk") return "check";
  return "make";
}

// ── sign-in and users ──
route("POST", "/api/v1/auth/login", ({ body }) => auth.login(body), { auth: false });
route("GET", "/api/v1/auth/me", ({ user }) => auth.publicUser(user), { duringPasswordChange: true });
route("POST", "/api/v1/auth/password", ({ user, body }) => auth.changePassword(user, body), { perm: "read", duringPasswordChange: true });
route("GET", "/api/v1/users", () => ({ roles: auth.ROLES, data: auth.listUsers() }), { perm: "users" });
route("POST", "/api/v1/users", ({ body, actor, res }) => {
  res.statusCode = 201;
  return auth.createUser(body, actor);
}, { perm: "users" });
route("PATCH", "/api/v1/users/:id", ({ params, body, actor }) => auth.updateUser(params.id, body, actor), { perm: "users" });
route("POST", "/api/v1/users/:id/reset-password", ({ params, actor }) => auth.resetPassword(params.id, actor), { perm: "users" });
route("POST", "/api/v1/users/:id/api-key", ({ params, actor }) => auth.issueApiKey(params.id, actor), { perm: "users" });

// ── meta ──
route("GET", "/api/health", () => ({ ok: true, service: "stabyl-gl-staging", time: new Date().toISOString() }), { auth: false });
route("GET", "/api/v1/meta", () => {
  const s = store.get();
  return {
    companies: COMPANIES,
    accounts: ACCOUNTS.map((a) => ({ ...a, required_dims: requiredDims(a, null), required_dims_otc: requiredDims(a, "OTC") })),
    dimensions: DIMENSIONS,
    rates: s.rates,
    rates_source: s.ratesSource || { source: "default" },
    settings: s.settings,
    otc_charges: svc.otcCharges(s),
  };
});
// Manual override of one day's rates (body.date, default today); that day is not refetched.
route("PUT", "/api/v1/rates", ({ body }) => {
  const s = store.get();
  const { date, ...values } = body || {};
  if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new svc.ApiError(400, "date must be YYYY-MM-DD");
  if (setManualRates(s, values, date)) store.save();
  return s.rates;
});
// Fetch today's rates again, and any day since OXR_HISTORY_FROM (or body.from) still missing.
route("POST", "/api/v1/rates/refresh", async ({ body }) => {
  if (!oxrConfigured()) throw new svc.ApiError(400, "OXR_APP_ID is not set: add it to .env to source rates from Open Exchange Rates");
  if (body?.from !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(body.from)) throw new svc.ApiError(400, "from must be YYYY-MM-DD");
  const { fetched, failed } = await syncRateHistory({ from: body?.from || RATE_HISTORY_FROM, force: true });
  const bc = await loadClosedRatesIntoBc(store);
  const s = store.get();
  if (!fetched.length && failed.length) throw new svc.ApiError(502, failed[0].error, { failed });
  return { fetched, failed, bc, rates: s.rates, rates_source: s.ratesSource };
});
route("GET", "/api/v1/rates/history", ({ query }) => {
  const s = store.get();
  const h = s.rateHistory || {};
  const dates = Object.keys(h).filter((d) => (!query.from || d >= query.from) && (!query.to || d <= query.to)).sort();
  const loaded = s.bcRates?.loaded || {};
  return { bc_error: s.bcRates?.last_error || null, data: dates.map((date) => ({ date, ...(s.rateHistoryMeta?.[date] || {}), bc_loaded_at: loaded[date] || null, rates: h[date] })) };
});
route("PUT", "/api/v1/settings", ({ body }) => {
  const s = store.get();
  for (const k of ["allowPostingFrom", "allowPostingTo", "makerChecker", "environment"]) if (body?.[k] !== undefined) s.settings[k] = body[k];
  store.save();
  return s.settings;
});
// OTC charges: KongaPay payout fee schedule, recharge markups, Settyl's monthly service fee
route("GET", "/api/v1/settings/otc-charges", () => svc.otcCharges());
route("PUT", "/api/v1/settings/otc-charges", ({ body, actor }) => svc.otcChargesPut(body, actor));
route("GET", "/api/v1/settings/otc-charges/history", ({ query }) => ({ data: svc.otcChargesHistory(query) }));
// Transfer pricing (report §14): the settlement fee % proposed from a year's figures, and every
// intercompany charge of a year by company pair, type and month (format=csv adds the CSV)
route("GET", "/api/v1/transfer-pricing/settlement-fee-proposal", ({ query }) => svc.settlementFeeProposal(query));
route("GET", "/api/v1/intercompany/export", ({ query }) => svc.intercompanyExport(query));
route("GET", "/api/v1/rules", () => svc.rulesCatalog());
route("GET", "/api/v1/rules/:code", ({ params }) => svc.rulesCatalog().find((r) => r.code === params.code) || svc.ruleSample(params.code));

// ── events (the staging API the Stabyl platform calls) ──
route("GET", "/api/v1/trades", ({ query }) => svc.trades(query.event_type, query.value_date));
route("GET", "/api/v1/trade-tracker", ({ query }) => svc.tradeTracker(query));
route("GET", "/api/v1/pro-tracker", ({ query }) => svc.proTracker(query));
route("GET", "/api/v1/pro/sweepable", () => svc.sweepable());
// Route A arbitrage: stage the arbitrage sale (A2X) and the re-route C3 (C3R) together; ?dry_run=true
// previews them. direct: true (technical user) also approves and posts both.
route("POST", "/api/v1/trades/:trade_id/arbitrage", async ({ params, body, query, actor, user, via, res }) => {
  const dryRun = query.dry_run === "true" || body?.dry_run === true;
  const direct = !dryRun && wantsDirect(body, query, user);
  const out = await svc.stageArbitrage(params.trade_id, body || {}, actor, { dryRun, direct, source: via === "key" ? "api" : "console" });
  if (!dryRun) res.statusCode = out.errors?.length ? 422 : 201;
  return out;
});
route("GET", "/api/v1/funding-sources", ({ query }) => svc.fundingSources(query.event_type));
route("GET", "/api/v1/fx/revaluation", ({ query }) => svc.revaluationLines(query.as_of));
route("POST", "/api/v1/fx/revaluation", ({ body, actor, res }) => {
  res.statusCode = 201;
  return svc.stageRevaluation(body?.as_of, actor);
});
route("POST", "/api/v1/events/preview", ({ body, via }) => svc.preview(body, { source: via === "key" ? "api" : "console" }));
route("GET", "/api/v1/clients", ({ query }) => svc.listClients({ status: query.status }));
route("GET", "/api/v1/clients/:id", ({ params }) => svc.getClient(params.id));
route("POST", "/api/v1/clients", ({ body, actor, res }) => {
  res.statusCode = 201;
  return svc.createClient(body, actor);
});
route("PATCH", "/api/v1/clients/:id", ({ params, body, actor }) => svc.updateClient(params.id, body, actor));
// OTC agents (introducers): commission terms per agent; a client's agent_id attaches it
route("GET", "/api/v1/agents", ({ query }) => svc.listAgents({ status: query.status }));
route("GET", "/api/v1/agents/:id", ({ params }) => svc.getAgent(params.id));
route("POST", "/api/v1/agents", ({ body, actor, res }) => {
  res.statusCode = 201;
  return svc.createAgent(body, actor);
});
route("PATCH", "/api/v1/agents/:id", ({ params, body, actor }) => svc.updateAgent(params.id, body, actor));
// direct: true (technical user only): stage, approve and post to Business Central in one call
const wantsDirect = (body, query, user) => {
  const direct = body?.direct === true || query.direct === "true";
  if (direct) auth.requirePerm(user, "direct");
  return direct;
};
async function stageAndPost(event, actor, source) {
  const { direct, ...e } = event || {};
  const j = svc.submit(e, actor, { source });
  if (j.status !== "draft") return j; // failed validation, or recorded with no G/L entry (C1)
  svc.approve(j.id, actor, { self: true });
  return postAndEnrol(j.id, actor);
}
route("POST", "/api/v1/events", async ({ body, query, actor, user, via, res }) => {
  res.statusCode = 201;
  const source = via === "key" ? "api" : "console";
  if (wantsDirect(body, query, user)) return stageAndPost(body, actor, source);
  const { direct, ...event } = body || {};
  return svc.submit(event, actor, { source });
});
route("POST", "/api/v1/events/batch", async ({ body, query, actor, user, res }) => {
  const events = Array.isArray(body) ? body : body?.events;
  if (!Array.isArray(events)) throw new svc.ApiError(400, "Send an array of events or { events: [...] }");
  if (events.length > 500) throw new svc.ApiError(413, "At most 500 events per batch");
  // direct (technical user): each event is staged, approved and posted in order, so a step's
  // funding is posted before the step linked to it
  const direct = wantsDirect(Array.isArray(body) ? {} : body, query, user);
  const results = [];
  for (const e of events) {
    try {
      const j = direct ? await stageAndPost(e, actor, "api-batch") : svc.submit(e, actor, { source: "api-batch" });
      results.push({ external_id: e.external_id, journal_id: j.id, status: j.status, document_no: j.document_no, errors: j.errors });
    } catch (err) {
      results.push({ external_id: e?.external_id, error: err.message, status_code: err.status || 500, ...(err.extra || {}) });
    }
  }
  res.statusCode = 207;
  const done = direct ? "posted" : "draft";
  return { received: events.length, [direct ? "posted" : "staged"]: results.filter((r) => r.status === done).length, failed: results.filter((r) => r.status === "failed" || r.error).length, results };
});

// ── journals (staging queue) ──
// ?limit=&offset= pages it (total and totals cover every match); ?view=summary sends list rows
// without lines, documents or history
route("GET", "/api/v1/journals", ({ query }) => svc.listPage(query));
route("POST", "/api/v1/journals/bulk", ({ body, actor, user }) => svc.bulk(body?.action, body?.ids || [], actor, { self: auth.can(user, "direct") }));
route("GET", "/api/v1/journals/:id", ({ params }) => svc.find(params.id));
route("GET", "/api/v1/journals/:id/bc-request", ({ params }) => svc.bcRequestFor(params.id));
route("GET", "/api/v1/journals/:id/funding", ({ params }) => svc.journalFunding(params.id));
route("POST", "/api/v1/journals/:id/approve", ({ params, actor, user }) => svc.approve(params.id, actor, { self: auth.can(user, "direct") }));
route("POST", "/api/v1/journals/:id/reject", ({ params, actor, body }) => svc.reject(params.id, actor, body?.reason));
// Posting a pre-funding (P2) enrols its trade in the daily facility interest (svc.post)
const postAndEnrol = (id, actor) => svc.post(id, actor);
route("POST", "/api/v1/journals/:id/post", ({ params, actor }) => postAndEnrol(params.id, actor));
// Run the daily facility interest (P6) now for the trades enrolled; with trade_id, enrol that
// pre-funded trade (its P2 posted) and accrue it from its P2 day
route("POST", "/api/v1/jobs/facility-interest", ({ body }) => svc.accrueFacilityInterest({ tradeId: body?.trade_id || null }));
route("POST", "/api/v1/journals/:id/resubmit", ({ params, actor, body }) => svc.resubmit(params.id, body || {}, actor));

// ── ledger views ──
route("GET", "/api/v1/balances", ({ query }) => svc.balances(query.company || "STABYL-PAY"));
route("PUT", "/api/v1/balances/:company/:account/opening", ({ params, body }) => svc.setOpening(params.company, params.account, Number(body?.amount) || 0));
// Opening balances of the operating accounts as at the opening date; staged to BC as one OB journal
route("GET", "/api/v1/openings", () => svc.openingBalances());
route("PUT", "/api/v1/openings/date", ({ body }) => svc.setOpeningDate(body?.date));
route("POST", "/api/v1/openings/journal", async ({ body, query, actor, user, res }) => {
  res.statusCode = 201;
  const j = svc.stageOpeningJournal(actor);
  if (!wantsDirect(body || {}, query, user) || j.status !== "draft") return j;
  svc.approve(j.id, actor, { self: true });
  return postAndEnrol(j.id, actor);
});
route("GET", "/api/v1/ledger/:company/:account", ({ params }) => svc.accountHistory(params.company, params.account));
route("GET", "/api/v1/trial-balance", ({ query }) => svc.trialBalance(query.company || "STABYL-PAY", query.as_of || undefined));
// Management accounts: ?company=STABYL-PAY|SETTYL|STABYL-INC|GROUP&from=YYYY-MM-DD&to=YYYY-MM-DD
route("GET", "/api/v1/management-accounts", ({ query }) => svc.managementAccounts(query));
route("GET", "/api/v1/client-profitability", ({ query }) => svc.clientProfitability(query));
// Tax report: ?company=STABYL-PAY|SETTYL|STABYL-INC&from=YYYY-MM-DD&to=YYYY-MM-DD (default year to date)
route("GET", "/api/v1/tax/report", ({ query }) => svc.taxReport(query));
// Default tax code per account (the Tax page): read for anyone, changed with the settings permission
route("GET", "/api/v1/tax/defaults", ({ query }) => svc.taxDefaults(query));
route("PUT", "/api/v1/tax/defaults", ({ body, actor }) => svc.taxDefaultsPut(body, actor), { perm: "settings" });
route("GET", "/api/v1/controls/client-funds", () => svc.clientFunds());
route("GET", "/api/v1/controls/intercompany", () => svc.intercompany());
route("GET", "/api/v1/controls/fx-residuals", () => svc.fxResiduals());
route("GET", "/api/v1/controls/bc-fx-reconciliation", ({ query }) => svc.bcFxReconciliation(query.as_of));
// Statutory consolidation (BC consolidation company Stabyl Group): the business units' average and
// closing rates for a month from the rate history, set on the business units in BC; and after the
// Consolidate run, the intercompany elimination accounts 13091–13093 must net to zero
route("GET", "/api/v1/consolidation/rates", ({ query }) => getConsolidationRates(store.get(), query.month, { provisional: query.provisional === "true" }));
route("POST", "/api/v1/consolidation/rates", ({ body }) => setConsolidationRates(store.get(), body?.month, { force: body?.force === true, provisional: body?.provisional === true }), { perm: "settings" });
route("GET", "/api/v1/controls/consolidation-eliminations", ({ query }) => consolidationEliminations(query.as_of));
// The group statements from Stabyl Group's posted entries (trial balance, income statement, balance
// sheet, cash flow, retained earnings by business unit): ?month=YYYY-MM, or from and to
route("GET", "/api/v1/consolidation/statements", ({ query }) => groupStatements({ month: query.month, from: query.from, to: query.to }));
// Tax: the engine's tax lines against BC's tax entries (GST/HST, VAT) and WHT balances, ?month=YYYY-MM
route("GET", "/api/v1/controls/tax-reconciliation", ({ query }) => svc.taxReconciliation(query.month));
route("GET", "/api/v1/controls/locked-quotes", ({ query }) => svc.lockedQuotes(query?.as_of || undefined));
route("GET", "/api/v1/controls/treasury", ({ query }) => svc.treasury(query?.as_of || undefined));
route("GET", "/api/v1/controls/cngn", ({ query }) => svc.cngn(query?.as_of || undefined));
// OTC daily controls (OTC guide §13): registry, runs with sign-off, and the keyed-in statements
route("GET", "/api/v1/controls", () => svc.controlCatalog());
route("GET", "/api/v1/controls/settings", () => svc.controlSettingsGet());
route("PUT", "/api/v1/controls/settings", ({ body }) => svc.controlSettingsPut(body));
route("GET", "/api/v1/controls/runs", ({ query }) => ({ data: svc.controlRuns(query) }));
route("GET", "/api/v1/controls/runs/:id", ({ params }) => svc.controlRun(params.id));
route("POST", "/api/v1/controls/runs/:id/signoff", ({ params, body, actor }) => svc.signOffControlRun(params.id, actor, body?.note));
route("GET", "/api/v1/controls/group/:group", ({ params, query }) => svc.controlGroup(params.group, query.as_of || undefined));
route("POST", "/api/v1/controls/group/:group/run", ({ params, query, body, actor, res }) => {
  res.statusCode = 201;
  return svc.saveControlRun(params.group, body?.as_of || query.as_of || undefined, actor);
});
route("GET", "/api/v1/controls/run/:id", ({ params, query }) => svc.runControl(params.id, query.as_of || undefined));
route("GET", "/api/v1/statements/types", () => svc.statementTypes());
route("GET", "/api/v1/statements/needed", ({ query }) => svc.statementsNeeded(query.as_of || undefined));
route("GET", "/api/v1/statements", ({ query }) => svc.listStatements(query));
route("POST", "/api/v1/statements", ({ body, actor, res }) => {
  res.statusCode = 201;
  return svc.addStatement(body, actor);
});
route("DELETE", "/api/v1/statements/:id", ({ params }) => svc.deleteStatement(params.id));
// Reconciling items: why a statement and the ledger differ, carried until cleared
route("GET", "/api/v1/recon-items/categories", () => svc.reconCategories());
route("GET", "/api/v1/recon-items", ({ query }) => svc.listReconItems(query));
route("POST", "/api/v1/recon-items", ({ body, actor, res }) => {
  res.statusCode = 201;
  return svc.addReconItem(body, actor);
});
route("POST", "/api/v1/recon-items/:id/clear", ({ params, body, actor }) => svc.clearReconItem(params.id, body, actor));
route("DELETE", "/api/v1/recon-items/:id", ({ params }) => svc.deleteReconItem(params.id));
// Transaction matching: statement lines imported per account, matched to ledger lines
route("GET", "/api/v1/matching/accounts", () => svc.matchedAccounts());
route("POST", "/api/v1/statement-lines/import", ({ body, actor, res }) => {
  res.statusCode = 201;
  return svc.importStatementLines(body, actor);
});
route("GET", "/api/v1/matching/:company/:account", ({ params, query }) => svc.matchingView(params.company, params.account, query.as_of || undefined));
route("POST", "/api/v1/matching/:company/:account/auto", ({ params, query, body, actor }) => svc.autoMatch(params.company, params.account, body?.as_of || query.as_of || undefined, actor));
route("POST", "/api/v1/matches", ({ body, actor, res }) => {
  res.statusCode = 201;
  return svc.manualMatch(body, actor);
});
route("DELETE", "/api/v1/matches/:id", ({ params }) => svc.unmatch(params.id));
route("DELETE", "/api/v1/statement-imports/:id", ({ params }) => svc.deleteStatementImport(params.id));
// Bridge invoices: Bridge's transaction history and monthly invoices, reconciled against each other
// and the order form; the invoice journal (BI) is staged from a keyed invoice
route("GET", "/api/v1/bridge/activity", ({ query }) => svc.bridgeActivity(query));
route("POST", "/api/v1/bridge/activity", ({ body, actor, res }) => {
  res.statusCode = 201;
  return svc.importBridgeActivity(body, actor);
});
route("DELETE", "/api/v1/bridge/activity", ({ query }) => svc.deleteBridgeActivity(query));
route("GET", "/api/v1/bridge/invoices", () => svc.bridgeInvoices());
route("POST", "/api/v1/bridge/invoices", ({ body, actor, res }) => {
  res.statusCode = 201;
  return svc.addBridgeInvoice(body, actor);
});
route("DELETE", "/api/v1/bridge/invoices/:invoice_no", ({ params }) => svc.deleteBridgeInvoice(params.invoice_no));
route("GET", "/api/v1/bridge/invoices/:period/recon", ({ params, query }) => svc.bridgeInvoiceRecon(params.period, query.as_of || undefined));
route("POST", "/api/v1/bridge/invoices/:invoice_no/stage", ({ params, body, actor, via, res }) => {
  res.statusCode = 201;
  return svc.stageBridgeInvoice(params.invoice_no, body, actor, { source: via === "key" ? "api" : "console" });
});
route("GET", "/api/v1/stats", () => svc.stats());

// ── Business Central (simulated) ──
route("GET", "/api/v1/bc/log", ({ query }) => {
  const rows = store.get().bcLog.map(({ request, response, ...rest }) => rest);
  return { total: rows.length, data: query.limit ? rows.slice(0, Number(query.limit)) : rows };
});
route("GET", "/api/v1/bc/log/:id", async ({ params }) => {
  const row = store.get().bcLog.find((b) => b.id === params.id);
  if (!row) throw new svc.ApiError(404, "Not found");
  const { detail, ...rest } = row;
  return { ...rest, ...((await store.getDetail(row.id)) || {}) };
});

route("POST", "/api/v1/admin/backfill-funding", () => svc.backfillFunding());
route("POST", "/api/v1/admin/reset", () => {
  seed();
  return { ok: true, message: "Demo data re-seeded" };
});
// Empty the console: no journals, statements, runs, items or openings. Clients (master data),
// rates (market data), settings and the number sequences are kept. BC keeps what was posted, so
// journal, Document No., trade, request and client numbers carry on rather than start again: a
// reused Document No. would be taken as already in BC. The record of which days' rates are in BC
// is dropped, so the next rate load fills companies recreated in BC (docs/BC-SETUP.md, step 7);
// where BC already has a day's rates, that load adds nothing.
route("POST", "/api/v1/admin/clear", () => {
  const prev = store.get() || {};
  const keep = ["clients", "agents", "seq", "rates", "rateHistory", "rateHistoryMeta", "ratesSource", "settings", "users", "auth"];
  store.set({ ...store.emptyState(), ...Object.fromEntries(keep.filter((k) => prev[k] !== undefined).map((k) => [k, prev[k]])) });
  return { ok: true, message: "Console cleared" };
});

// ── daily rates (Open Exchange Rates) ──
// At start-up, fetch every day since OXR_HISTORY_FROM that is missing; then check hourly, which
// picks up each new day and replaces the previous day's intraday rates with its closing rates.
// wait for the state store to load before touching the rate history
const dailyRates = () => ready().then(() => syncRateHistory()).then(() => loadClosedRatesIntoBc(store));
if (!oxrConfigured()) console.log("OXR_APP_ID not set: using the stored rates (set it to source daily rates from Open Exchange Rates)");
else if (!process.env.VERCEL) {
  // In live mode each closed day then goes into BC's Currency Exchange Rates (server/bcRates.js):
  // shortly after midnight UTC the hourly check fetches yesterday's closing rates and loads them.
  const run = () => dailyRates().catch((e) => console.error(e));
  run();
  setInterval(run, 60 * 60 * 1000).unref();
}

// On Vercel nothing runs between requests, so the first API request of each hour does the hourly
// check (the time is kept in the shared state, so all instances share it). A daily Vercel cron
// calls /api/health (vercel.json), so closing rates arrive even when nobody uses the console.
async function ratesIfDue() {
  if (!process.env.VERCEL || !oxrConfigured()) return;
  const s = store.get();
  if (s.rateSyncAt && Date.now() - Date.parse(s.rateSyncAt) < 60 * 60 * 1000) return;
  s.rateSyncAt = new Date().toISOString();
  store.save();
  try {
    await dailyRates();
  } catch (e) {
    console.error(e);
  }
}

// ── daily facility interest (P6) ──
// Each pre-funded trade enrolled (its P2 posted) accrues one P6 per day until its facility is
// repaid (service.js accrueFacilityInterest). Locally an hourly check posts each new day's
// accruals; on Vercel the first API request of each hour does (the daily /api/health cron makes
// sure one happens every day).
const interest = () =>
  ready()
    .then(() => svc.accrueFacilityInterest())
    .then((r) => r.posted.length + r.problems.length && console.log(`Facility interest: ${r.posted.length} posted${r.problems.length ? `; ${r.problems.join(" | ")}` : ""}`))
    .catch((e) => console.error(e));
if (!process.env.VERCEL) {
  interest();
  setInterval(interest, 60 * 60 * 1000).unref();
}
// On Vercel: run what's due once the response is sent, writing the state when done
let jobsRunning = null;
function backgroundJobs() {
  if (!process.env.VERCEL || jobsRunning) return;
  jobsRunning = (async () => {
    await ratesIfDue();
    await interestIfDue();
    await store.flush();
  })()
    .catch((e) => console.error(e))
    .finally(() => (jobsRunning = null));
  waitUntil(jobsRunning);
}
async function interestIfDue() {
  if (!process.env.VERCEL) return;
  const s = store.get();
  if (s.interestRunAt && Date.now() - Date.parse(s.interestRunAt) < 60 * 60 * 1000) return;
  s.interestRunAt = new Date().toISOString();
  store.save();
  await store.flush(); // claim the hour at once, so another instance's request doesn't run it too
  await interest();
}

// ── server ──
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2" };

function send(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 5e6) reject(new svc.ApiError(413, "Body too large"));
    });
    req.on("end", () => {
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new svc.ApiError(400, "Body is not valid JSON"));
      }
    });
  });
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Actor, Idempotency-Key");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  if (req.method === "OPTIONS") return res.end();

  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname.startsWith("/api/")) {
    try {
      await ready();
      // Vercel: another instance may have written, so check first. Locally this server is the
      // only writer: serve from memory and check for outside writes in the background.
      if (store.LONG_RUNNING) store.recheckInBackground();
      else await store.load({ fresh: true });
      // The hourly rate sync and interest run go on after the response (they call OXR, the CBN
      // and Business Central), so the request that happens to trigger them doesn't wait
      backgroundJobs();
    } catch (e) {
      console.error(e);
      return send(res, 503, { error: { code: "store_unavailable", message: `Could not load data: ${e.message}` } });
    }
    const match = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
    if (!match) return send(res, 404, { error: { code: "not_found", message: `${req.method} ${url.pathname} is not a route` } });
    // Who is calling (a signed-in person's session, or the technical user's API key) and whether
    // their role allows this
    const who = match.auth ? auth.authenticate(req.headers.authorization) : null;
    if (match.auth && !who) {
      return send(res, 401, { error: { code: "unauthorized", message: "Sign in, or send Authorization: Bearer <technical user's API key>" } });
    }
    if (who?.user.must_change && !match.duringPasswordChange) {
      return send(res, 403, { error: { code: "password_change_required", message: "Change your temporary password first (POST /api/v1/auth/password)" } });
    }
    if (who && !auth.can(who.user, match.perm)) {
      return send(res, 403, { error: { code: "forbidden", message: `${auth.ROLES[who.user.role]?.label || who.user.role} users can't ${{ make: "stage or change entries", check: "approve, reject or post journals", settings: "change settings", users: "manage users" }[match.perm] || match.perm}` } });
    }
    try {
      const m = url.pathname.match(match.re);
      const params = Object.fromEntries(match.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const body = ["POST", "PUT", "PATCH"].includes(req.method) ? await readBody(req) : undefined;
      const actor = who?.user.id || "anonymous";
      const result = await match.handler({ params, query: Object.fromEntries(url.searchParams), body, actor, user: who?.user || null, via: who?.via || null, req, res });
      // Vercel may freeze the function once it answers, so write first; a long-running server
      // writes behind (store.save schedules it), so the answer doesn't wait on the upload
      if (!store.LONG_RUNNING) await store.flush();
      return send(res, res.statusCode && res.statusCode !== 200 ? res.statusCode : 200, result);
    } catch (e) {
      if (!store.LONG_RUNNING) await store.flush().catch((err) => console.error(err));
      const status = e.status || 500;
      if (status === 500) console.error(e);
      return send(res, status, { error: { code: status === 500 ? "internal" : "request_error", message: e.message, ...(e.extra || {}) } });
    }
  }

  // Static (production build)
  let file = path.join(DIST, url.pathname);
  if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, "index.html");
  if (!fs.existsSync(file)) {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/plain");
    return res.end("Stabyl GL staging API is running. Start the console with `npm run dev` (http://localhost:5173).");
  }
  res.setHeader("Content-Type", MIME[path.extname(file)] || "application/octet-stream");
  fs.createReadStream(file).pipe(res);
}

// On Vercel, api/index.js exports the handler as a serverless function instead.
if (!process.env.VERCEL) {
  http.createServer(handler).listen(PORT, () => console.log(`Stabyl GL staging API on http://localhost:${PORT}`));
  // Writes go behind the answers: finish the pending one before stopping
  for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"])
    process.once(sig, () => {
      console.log("Writing pending changes before stopping…");
      store
        .flush()
        .catch((e) => console.error(e))
        .finally(() => process.exit(0));
      setTimeout(() => process.exit(1), 30000).unref();
    });
}
