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
import { seed } from "./seed.js";
import { oxrConfigured } from "./oxr.js";
import { RATE_HISTORY_FROM, setManualRates, syncRateHistory } from "./rateHistory.js";
import { loadClosedRatesIntoBc } from "./bcRates.js";

const PORT = Number(process.env.PORT || 8787);
export const DEMO_API_KEY = process.env.STABYL_API_KEY || "stb_test_6d2f9a1c84e7";
const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");

// Load (or seed) the state once per process. A journal left "posting" means a long-running server
// stopped mid-request: BC may or may not have committed, so mark it as a transport failure
// (re-posting checks BC for existing entries first). Not on Vercel, where another instance may
// still be posting it.
// If loading fails (e.g. Supabase is unreachable), the next request tries again.
let readyPromise = null;
const ready = () =>
  (readyPromise ||= (async () => {
    if (!(await store.load())) seed();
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
const route = (method, pattern, handler, { auth = true } = {}) => {
  const keys = [];
  const re = new RegExp("^" + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "/?$");
  routes.push({ method, re, keys, handler, auth });
};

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
route("PUT", "/api/v1/settings/otc-charges", ({ body }) => svc.otcChargesPut(body));
route("GET", "/api/v1/rules", () => svc.rulesCatalog());
route("GET", "/api/v1/rules/:code", ({ params }) => svc.rulesCatalog().find((r) => r.code === params.code) || svc.ruleSample(params.code));

// ── events (the staging API the Stabyl platform calls) ──
route("GET", "/api/v1/trades", ({ query }) => svc.trades(query.event_type, query.value_date));
route("GET", "/api/v1/trade-tracker", ({ query }) => svc.tradeTracker(query));
route("GET", "/api/v1/funding-sources", ({ query }) => svc.fundingSources(query.event_type));
route("GET", "/api/v1/fx/revaluation", ({ query }) => svc.revaluationLines(query.as_of));
route("POST", "/api/v1/fx/revaluation", ({ body, actor, res }) => {
  res.statusCode = 201;
  return svc.stageRevaluation(body?.as_of, actor);
});
route("POST", "/api/v1/events/preview", ({ body, actor }) => svc.preview(body, { source: actor === "stabyl-platform" ? "api" : "console" }));
route("GET", "/api/v1/clients", ({ query }) => svc.listClients({ status: query.status }));
route("GET", "/api/v1/clients/:id", ({ params }) => svc.getClient(params.id));
route("POST", "/api/v1/clients", ({ body, actor, res }) => {
  res.statusCode = 201;
  return svc.createClient(body, actor);
});
route("PATCH", "/api/v1/clients/:id", ({ params, body, actor }) => svc.updateClient(params.id, body, actor));
route("POST", "/api/v1/events", ({ body, actor, res }) => {
  res.statusCode = 201;
  return svc.submit(body, actor, { source: actor === "stabyl-platform" ? "api" : "console" });
});
route("POST", "/api/v1/events/batch", ({ body, actor, res }) => {
  const events = Array.isArray(body) ? body : body?.events;
  if (!Array.isArray(events)) throw new svc.ApiError(400, "Send an array of events or { events: [...] }");
  if (events.length > 500) throw new svc.ApiError(413, "At most 500 events per batch");
  const results = events.map((e) => {
    try {
      const j = svc.submit(e, actor, { source: "api-batch" });
      return { external_id: e.external_id, journal_id: j.id, status: j.status, errors: j.errors };
    } catch (err) {
      return { external_id: e?.external_id, error: err.message, status_code: err.status || 500, ...(err.extra || {}) };
    }
  });
  res.statusCode = 207;
  return { received: events.length, staged: results.filter((r) => r.status === "draft").length, failed: results.filter((r) => r.status === "failed" || r.error).length, results };
});

// ── journals (staging queue) ──
route("GET", "/api/v1/journals", ({ query }) => {
  const rows = svc.list(query);
  return { total: rows.length, data: rows };
});
route("POST", "/api/v1/journals/bulk", ({ body, actor }) => svc.bulk(body?.action, body?.ids || [], actor));
route("GET", "/api/v1/journals/:id", ({ params }) => svc.find(params.id));
route("GET", "/api/v1/journals/:id/bc-request", ({ params }) => svc.bcRequestFor(params.id));
route("GET", "/api/v1/journals/:id/funding", ({ params }) => svc.journalFunding(params.id));
route("POST", "/api/v1/journals/:id/approve", ({ params, actor }) => svc.approve(params.id, actor));
route("POST", "/api/v1/journals/:id/reject", ({ params, actor, body }) => svc.reject(params.id, actor, body?.reason));
route("POST", "/api/v1/journals/:id/post", async ({ params, actor }) => {
  const j = await svc.post(params.id, actor);
  // A posted pre-funding (P2) enrols its trade in the daily facility interest: the first P6 posts now
  if (j?.event_type === "otc.prefunded_funding" && j.status === "posted" && j.payload?.trade_id) {
    const interest = await svc.accrueFacilityInterest({ tradeId: j.payload.trade_id }).catch((e) => ({ problems: [e.message] }));
    return { ...j, interest_schedule: interest };
  }
  return j;
});
// Run the daily facility interest (P6) now for the trades enrolled; with trade_id, enrol that
// pre-funded trade (its P2 posted) and accrue it from its P2 day
route("POST", "/api/v1/jobs/facility-interest", ({ body }) => svc.accrueFacilityInterest({ tradeId: body?.trade_id || null }));
route("POST", "/api/v1/journals/:id/resubmit", ({ params, actor, body }) => svc.resubmit(params.id, body || {}, actor));

// ── ledger views ──
route("GET", "/api/v1/balances", ({ query }) => svc.balances(query.company || "STABYL-PAY"));
route("PUT", "/api/v1/balances/:company/:account/opening", ({ params, body }) => svc.setOpening(params.company, params.account, Number(body?.amount) || 0));
route("GET", "/api/v1/ledger/:company/:account", ({ params }) => svc.accountHistory(params.company, params.account));
route("GET", "/api/v1/trial-balance", ({ query }) => svc.trialBalance(query.company || "STABYL-PAY"));
route("GET", "/api/v1/controls/client-funds", () => svc.clientFunds());
route("GET", "/api/v1/controls/intercompany", () => svc.intercompany());
route("GET", "/api/v1/controls/fx-residuals", () => svc.fxResiduals());
route("GET", "/api/v1/controls/bc-fx-reconciliation", ({ query }) => svc.bcFxReconciliation(query.as_of));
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
route("GET", "/api/v1/stats", () => svc.stats());

// ── Business Central (simulated) ──
route("GET", "/api/v1/bc/log", ({ query }) => {
  const rows = store.get().bcLog.map(({ request, response, ...rest }) => rest);
  return { total: rows.length, data: query.limit ? rows.slice(0, Number(query.limit)) : rows };
});
route("GET", "/api/v1/bc/log/:id", ({ params }) => {
  const row = store.get().bcLog.find((b) => b.id === params.id);
  if (!row) throw new svc.ApiError(404, "Not found");
  return row;
});

route("POST", "/api/v1/admin/backfill-funding", () => svc.backfillFunding());
route("POST", "/api/v1/admin/reset", () => {
  seed();
  return { ok: true, message: "Demo data re-seeded" };
});
// Empty the console: no journals, statements, runs, items or openings. Clients (master data),
// rates (market data), settings, the record of rates loaded into BC and the number sequences are
// kept. BC keeps what was posted, so journal, Document No., trade, request and client numbers
// carry on rather than start again: a reused Document No. would be taken as already in BC.
route("POST", "/api/v1/admin/clear", () => {
  const prev = store.get() || {};
  const keep = ["clients", "seq", "rates", "rateHistory", "rateHistoryMeta", "ratesSource", "settings", "bcRates"];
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
async function interestIfDue() {
  if (!process.env.VERCEL) return;
  const s = store.get();
  if (s.interestRunAt && Date.now() - Date.parse(s.interestRunAt) < 60 * 60 * 1000) return;
  s.interestRunAt = new Date().toISOString();
  store.save();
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
      await store.load({ fresh: true });
      await ratesIfDue();
      await interestIfDue();
    } catch (e) {
      console.error(e);
      return send(res, 503, { error: { code: "store_unavailable", message: `Could not load data: ${e.message}` } });
    }
    const match = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
    if (!match) return send(res, 404, { error: { code: "not_found", message: `${req.method} ${url.pathname} is not a route` } });
    if (match.auth && req.headers.authorization !== `Bearer ${DEMO_API_KEY}`) {
      return send(res, 401, { error: { code: "unauthorized", message: "Send Authorization: Bearer <api key>" } });
    }
    try {
      const m = url.pathname.match(match.re);
      const params = Object.fromEntries(match.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const body = ["POST", "PUT", "PATCH"].includes(req.method) ? await readBody(req) : undefined;
      const actor = String(req.headers["x-actor"] || "stabyl-platform").slice(0, 60);
      const result = await match.handler({ params, query: Object.fromEntries(url.searchParams), body, actor, req, res });
      await store.flush();
      return send(res, res.statusCode && res.statusCode !== 200 ? res.statusCode : 200, result);
    } catch (e) {
      await store.flush().catch((err) => console.error(err));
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
if (!process.env.VERCEL) http.createServer(handler).listen(PORT, () => console.log(`Stabyl GL staging API on http://localhost:${PORT}  (API key: ${DEMO_API_KEY})`));
