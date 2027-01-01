// State store: the whole console state is one JSON object, in memory.
// STABYL_STORE=tables (with Supabase) keeps it in one table per collection, one row per record
// (supabase/stabyl-tables.sql): each write sends only the records that changed, in one
// transaction (stabyl_apply), and a load reads everything in one call (stabyl_load). Otherwise,
// Bulky details only one screen reads (each Business Central request and response) are kept out of
// it, in rows of their own (id "<state id>:bc:<log id>", or files under data/bc/): every write
// uploads the whole state, and every instance that is behind downloads it.
// With SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY set it lives in one row of a Supabase table
// (SUPABASE_STATE_TABLE, default stabyl_state), so it survives restarts and serverless cold
// starts; otherwise in server/data/db.json. Last write wins: fine for a demo, not for production.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_RATES } from "./domain.js";

// On Vercel without Supabase the deployment is read-only: keep the data in /tmp, which lasts only
// as long as the function instance (a cold start re-seeds).
const ON_VERCEL = !!process.env.VERCEL;
const DIR = ON_VERCEL ? "/tmp/stabyl-data" : path.join(path.dirname(fileURLToPath(import.meta.url)), "data");
const FILE = path.join(DIR, "db.json");

export function emptyState() {
  return {
    version: 1,
    seq: { journal: 0, stamp: 0, bc: 0, client: 0, gl: { "STABYL-PAY": 1000, SETTYL: 1000, "STABYL-INC": 1000 } },
    journals: [],
    clients: [],
    bcLog: [],
    statements: [], // outside balances keyed in for the controls (OTC guide §13)
    controlRuns: [], // saved control runs, with sign-off
    reconItems: [], // reconciling items: why a statement and the ledger differ, until cleared
    statementImports: [], // statement-line imports per matched account
    statementLines: [],
    matches: [], // statement lines matched to ledger lines
    bridgeActivity: [], // Bridge transaction history, imported for the invoice reconciliation
    bridgeInvoices: [], // Bridge's monthly invoices, keyed as printed
    openings: { "STABYL-PAY": {}, SETTYL: {}, "STABYL-INC": {} },
    rates: { ...DEFAULT_RATES },
    settings: {
      tenant: "stabyl-demo-tenant",
      environment: "Sandbox",
      allowPostingFrom: "2026-10-01", // October: the Treasury guide's worked month and the last month of Bridge USDB rewards
      allowPostingTo: "2026-12-31",
      makerChecker: true,
    },
  };
}

let state = null;
let timer = null;
let dirty = false; // changed since the last write
let rev = null; // revision of the Supabase row we hold
let writing = Promise.resolve();

// Read lazily: bcConfig.js loads .env after this module is imported.
function supabase() {
  const url = (process.env.SUPABASE_URL || "").trim().replace(/\/$/, "");
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!url || !key) return null;
  return { url, key, table: (process.env.SUPABASE_STATE_TABLE || "stabyl_state").trim(), id: (process.env.STABYL_STATE_ID || "default").trim() };
}
export const backend = () => (supabase() ? (tablesMode() ? "supabase tables" : "supabase") : "file");
const tablesMode = () => (process.env.STABYL_STORE || "").trim().toLowerCase() === "tables";

async function sb(cfg, query, init = {}) {
  const res = await fetch(`${cfg.url}/rest/v1/${cfg.table}?${query}`, {
    signal: AbortSignal.timeout(30000), // a stuck connection fails the request instead of hanging it
    ...init,
    headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}`, "Content-Type": "application/json", ...init.headers },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${init.method || "GET"} ${cfg.table}: ${res.status} ${text}`);
  // An upsert with return=minimal answers 201 with an empty body.
  return text ? JSON.parse(text) : null;
}

// A long-running server (not Vercel) is the only writer of its Supabase row (STABYL_STATE_ID), so
// it serves from memory and writes behind: no request waits on Supabase. It still looks for an
// outside write (npm run users -- reset) in the background, at most once a minute.
export const LONG_RUNNING = !ON_VERCEL;
const RECHECK_MS = 60 * 1000;
let checkedAt = 0;
let checking = null;
export function recheckInBackground() {
  const cfg = supabase();
  if (!cfg || !state || dirty || checking || Date.now() - checkedAt < RECHECK_MS) return;
  checkedAt = Date.now();
  const id = `id=eq.${encodeURIComponent(cfg.id)}`;
  checking = (async () => {
    if (tablesMode()) {
      if ((await tablesRev(cfg)) === rev || dirty) return;
      const got = await tablesLoad(cfg);
      if (!got || dirty) return;
      adopt(got);
      console.log(`State store: reloaded "${cfg.id}" from the tables (written by another process)`);
      return;
    }
    const [head] = await sb(cfg, `${id}&select=rev`);
    if (!head || head.rev === rev || dirty) return;
    const [row] = await sb(cfg, `${id}&select=data,rev`);
    if (!row || dirty) return; // changed here meanwhile: this server's write wins, as before
    state = row.data;
    rev = row.rev;
    console.log(`State store: reloaded row "${cfg.id}" (written by another process)`);
  })()
    .catch((e) => console.error(`State store: background check failed: ${e.message}`))
    .finally(() => (checking = null));
}

// Load the state (null when there is none yet). fresh: re-read the Supabase row if another
// instance has written since, unless this one holds changes it has not written yet.
export async function load({ fresh = false } = {}) {
  const cfg = supabase();
  if (!cfg) {
    if (state) return state;
    try {
      state = JSON.parse(fs.readFileSync(FILE, "utf8"));
    } catch (e) {
      // No file yet: a first start, which seeds. A file that can't be read must not be seeded over.
      if (e.code !== "ENOENT") throw new Error(`Could not read ${FILE}: ${e.message}`);
      state = null;
    }
    return state;
  }
  if (state && (!fresh || dirty)) return state;
  if (tablesMode()) {
    if (state && (await tablesRev(cfg)) === rev) return state;
    const got = await tablesLoad(cfg);
    if (got) adopt(got);
    else {
      state = null;
      rev = null;
      known = null;
    }
    return state;
  }
  const id = `id=eq.${encodeURIComponent(cfg.id)}`;
  if (state) {
    const [head] = await sb(cfg, `${id}&select=rev`);
    if (head?.rev === rev) return state;
  }
  const [row] = await sb(cfg, `${id}&select=data,rev`);
  state = row?.data ?? null;
  rev = row?.rev ?? null;
  // First use of an empty row: carry over a local server/data/db.json rather than seed demo data
  // (the deployment has no such file, so there it seeds). Written by the next flush().
  if (!row && !ON_VERCEL && fs.existsSync(FILE)) {
    state = JSON.parse(fs.readFileSync(FILE, "utf8"));
    dirty = true;
    console.log(`State store: copied ${FILE} into ${cfg.table} row "${cfg.id}"`);
  }
  return state;
}

// Whether the store already holds a state (the Supabase row, or the file), read afresh. Seeding
// on start-up checks this first: a state that loaded empty but exists must never be replaced by
// demo data (on 2026-12-22 a start that loaded nothing seeded over the local row, users and all).
export async function exists() {
  const cfg = supabase();
  if (!cfg) return fs.existsSync(FILE);
  if (tablesMode()) return (await tablesRev(cfg)) != null;
  const [row] = await sb(cfg, `id=eq.${encodeURIComponent(cfg.id)}&select=id`);
  return !!row;
}

export function set(next) {
  state = next;
  dirty = true;
  if (!supabase()) saveNow();
  else schedule();
  return state;
}

export function get() {
  return state;
}

export function save() {
  dirty = true;
  // A serverless function may be frozen right after it responds, so write at once there.
  if (!supabase() && ON_VERCEL) return saveNow();
  schedule();
}

function schedule(ms = 150) {
  clearTimeout(timer);
  timer = setTimeout(
    () =>
      flush().catch((e) => {
        console.error(e);
        if (LONG_RUNNING) schedule(5000); // nobody else will write it: try again
      }),
    ms
  );
}

// Write pending changes now. The API awaits this before it answers each request.
export function flush() {
  clearTimeout(timer);
  writing = writing.catch(() => {}).then(async () => {
    if (!dirty || !state) return;
    const cfg = supabase();
    if (!cfg) return saveNow();
    extractDetails();
    if (tablesMode()) return tablesFlush(cfg);
    await writeDetails(cfg);
    dirty = false;
    const next = crypto.randomUUID();
    try {
      await sb(cfg, "on_conflict=id", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ id: cfg.id, data: state, rev: next, updated_at: new Date().toISOString() }),
      });
      rev = next;
    } catch (e) {
      dirty = true;
      throw e;
    }
  });
  return writing;
}

// ── details kept outside the state ──
const DETAIL_KEYS = ["request", "response"];
const pendingDetails = new Map(); // log id -> { request, response }, written by the next flush
const detailFile = (id) => path.join(DIR, "bc", `${String(id).replace(/[^\w.-]/g, "_")}.json`);
// Move the request and response of every BC log entry still holding them out of the state
function extractDetails() {
  for (const b of state?.bcLog || []) {
    if (!DETAIL_KEYS.some((k) => k in b)) continue;
    pendingDetails.set(b.id, Object.fromEntries(DETAIL_KEYS.map((k) => [k, b[k] ?? null])));
    for (const k of DETAIL_KEYS) delete b[k];
    b.detail = true;
  }
}
function writeDetailFiles() {
  if (!pendingDetails.size) return;
  fs.mkdirSync(path.join(DIR, "bc"), { recursive: true });
  for (const [id, d] of pendingDetails) fs.writeFileSync(detailFile(id), JSON.stringify(d));
  pendingDetails.clear();
}
async function writeDetails(cfg) {
  if (!pendingDetails.size) return;
  const batch = [...pendingDetails];
  pendingDetails.clear();
  try {
    const at = new Date().toISOString();
    await sb(cfg, "on_conflict=id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(batch.map(([id, d]) => ({ id: `${cfg.id}:bc:${id}`, data: d, rev: "detail", updated_at: at }))),
    });
  } catch (e) {
    for (const [id, d] of batch) if (!pendingDetails.has(id)) pendingDetails.set(id, d);
    throw e;
  }
}
// The request and response of a BC log entry (null when there are none)
export async function getDetail(id) {
  if (pendingDetails.has(id)) return pendingDetails.get(id);
  const inState = state?.bcLog?.find((b) => b.id === id);
  if (inState && DETAIL_KEYS.some((k) => k in inState)) return Object.fromEntries(DETAIL_KEYS.map((k) => [k, inState[k] ?? null]));
  const cfg = supabase();
  if (!cfg) {
    try {
      return JSON.parse(fs.readFileSync(detailFile(id), "utf8"));
    } catch {
      return null;
    }
  }
  if (tablesMode()) {
    const [row] = await rest(cfg, `stabyl_bc_details?state_id=eq.${encodeURIComponent(cfg.id)}&id=eq.${encodeURIComponent(id)}&select=data`);
    return row?.data ?? null;
  }
  const [row] = await sb(cfg, `id=eq.${encodeURIComponent(`${cfg.id}:bc:${id}`)}&select=data`);
  return row?.data ?? null;
}
// Remove the details of BC log entries dropped from the state
export async function dropDetails(ids) {
  if (!ids.length) return;
  for (const id of ids) pendingDetails.delete(id);
  const cfg = supabase();
  if (!cfg) {
    for (const id of ids) fs.rmSync(detailFile(id), { force: true });
    return;
  }
  if (tablesMode()) {
    // the next write deletes them, in its transaction
    for (const id of ids) droppedDetails.add(id);
    return;
  }
  const list = ids.map((id) => `"${cfg.id}:bc:${id}"`).join(",");
  await sb(cfg, `id=in.(${encodeURIComponent(list)})`, { method: "DELETE" });
}

function saveNow() {
  dirty = false;
  extractDetails();
  writeDetailFiles();
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(state, null, 1));
}

// ── one table per collection (STABYL_STORE=tables) ──
// State key -> table (stabyl_<table>). newestFirst: the collection grows at the front (unshift),
// so pos counts from the end and a new record leaves the others' pos alone. Anything not listed
// here is kept in stabyl_meta.
export const COLLECTIONS = {
  journals: { table: "journals", newestFirst: true },
  bcLog: { table: "bc_log", newestFirst: true },
  clients: { table: "clients" },
  agents: { table: "agents" },
  users: { table: "users" },
  statements: { table: "statements", newestFirst: true },
  controlRuns: { table: "control_runs", newestFirst: true },
  reconItems: { table: "recon_items", newestFirst: true },
  statementImports: { table: "statement_imports", newestFirst: true },
  statementLines: { table: "statement_lines" },
  matches: { table: "matches" },
  bridgeActivity: { table: "bridge_activity" },
  bridgeInvoices: { table: "bridge_invoices", newestFirst: true },
  // Objects keyed by date, one row per day: the rate history grows daily, so it stays out of meta
  rateHistory: { table: "rate_history", object: true },
  rateHistoryMeta: { table: "rate_history_meta", object: true },
};
let known = null; // what the tables hold: { meta: hash, <table>: Map(id -> hash) }; null = unknown (write whole)
const droppedDetails = new Set();
const digest = (text) => crypto.createHash("sha1").update(text).digest("base64");

async function rest(cfg, pathAndQuery, init = {}) {
  const res = await fetch(`${cfg.url}/rest/v1/${pathAndQuery}`, {
    signal: AbortSignal.timeout(30000),
    ...init,
    headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}`, "Content-Type": "application/json", ...init.headers },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${init.method || "GET"} ${pathAndQuery.split("?")[0]}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
// Reads are retried once: the first call after a cold start (of the function or the database)
// can fail or time out, and a read is safe to repeat
async function readOnce(what, fn) {
  try {
    return await fn();
  } catch (e) {
    console.error(`State store: ${what} failed (${e.message}); trying again`);
    await new Promise((r) => setTimeout(r, 500));
    return fn();
  }
}
async function tablesRev(cfg) {
  const [row] = await readOnce("rev check", () => rest(cfg, `stabyl_meta?state_id=eq.${encodeURIComponent(cfg.id)}&select=rev`));
  return row?.rev ?? null;
}
async function tablesLoad(cfg) {
  return readOnce("load", () => rest(cfg, "rpc/stabyl_load", { method: "POST", body: JSON.stringify({ p_state: cfg.id }) }));
}

// A record's row id: its own id, else a hash of its content; a repeat gets #2, #3...
function rowsOf(key, arr) {
  const { newestFirst, object } = COLLECTIONS[key];
  if (object) return Object.entries(arr || {}).map(([id, data], pos) => ({ id, pos, data, hash: digest(`${pos}|${JSON.stringify(data)}`) }));
  const seen = new Map();
  return (arr || []).map((r, i) => {
    const text = JSON.stringify(r);
    let id = r && typeof r === "object" && r.id != null ? String(r.id) : `h:${digest(text).slice(0, 16)}`;
    const n = (seen.get(id) || 0) + 1;
    seen.set(id, n);
    if (n > 1) id = `${id}#${n}`;
    const pos = newestFirst ? arr.length - 1 - i : i;
    return { id, pos, data: r, hash: digest(`${pos}|${text}`) };
  });
}
const metaOf = (st) => Object.fromEntries(Object.entries(st).filter(([k]) => !COLLECTIONS[k]));

// Rebuild the state from stabyl_load's answer, and remember what the tables hold
function adopt(got) {
  const next = { ...got.meta };
  const k = { meta: digest(JSON.stringify(got.meta)) };
  for (const [key, { table, newestFirst, object }] of Object.entries(COLLECTIONS)) {
    const rows = got.tables?.[table] || [];
    if (object) next[key] = Object.fromEntries(rows.map((r) => [r.id, r.data]));
    else {
      const arr = rows.map((r) => r.data);
      next[key] = newestFirst ? arr.reverse() : arr;
    }
    k[table] = new Map(rowsOf(key, next[key]).map((r) => [r.id, r.hash]));
  }
  state = next;
  rev = got.rev;
  known = k;
  dirty = false;
}

// Write what changed since the last load or write, in one transaction
async function tablesFlush(cfg) {
  const whole = !known;
  const next = crypto.randomUUID();
  const changes = { rev: next, tables: {} };
  const k = { meta: digest(JSON.stringify(metaOf(state))) };
  if (whole || k.meta !== known.meta) changes.meta = metaOf(state);
  for (const [key, { table }] of Object.entries(COLLECTIONS)) {
    const rows = rowsOf(key, state[key]);
    const before = whole ? new Map() : known[table];
    const upsert = rows.filter((r) => before.get(r.id) !== r.hash).map(({ id, pos, data }) => ({ id, pos, data }));
    const ids = new Set(rows.map((r) => r.id));
    const del = whole ? [] : [...before.keys()].filter((id) => !ids.has(id));
    if (whole || upsert.length || del.length) changes.tables[table] = { ...(whole ? { clear: true } : {}), upsert, delete: del };
    k[table] = new Map(rows.map((r) => [r.id, r.hash]));
  }
  const details = [...pendingDetails];
  const dropped = [...droppedDetails].filter((id) => !pendingDetails.has(id));
  if (details.length || dropped.length) changes.tables.bc_details = { upsert: details.map(([id, d]) => ({ id, pos: 0, data: d })), delete: dropped };
  dirty = false;
  try {
    await rest(cfg, "rpc/stabyl_apply", { method: "POST", body: JSON.stringify({ p_state: cfg.id, p_changes: changes }) });
    rev = next;
    known = k;
    for (const [id] of details) pendingDetails.delete(id);
    for (const id of dropped) droppedDetails.delete(id);
  } catch (e) {
    dirty = true;
    throw e;
  }
}

// For the move from one row to the tables (server/migrate-store.js): write a whole state to
// the tables of the Supabase project and state id given, with its BC details
export async function writeTables(cfg, whole, details = []) {
  const changes = { rev: crypto.randomUUID(), meta: metaOf(whole), tables: {} };
  for (const [key, { table }] of Object.entries(COLLECTIONS)) changes.tables[table] = { clear: true, upsert: rowsOf(key, whole[key]).map(({ id, pos, data }) => ({ id, pos, data })) };
  changes.tables.bc_details = { clear: true, upsert: details.map(([id, d]) => ({ id, pos: 0, data: d })) };
  await rest(cfg, "rpc/stabyl_apply", { method: "POST", body: JSON.stringify({ p_state: cfg.id, p_changes: changes }) });
  return changes;
}
export async function readTables(cfg) {
  return tablesLoad(cfg);
}
