// State store: the whole console state is one JSON object, in memory.
// STABYL_STORE=tables (with Supabase) keeps it in one table per collection, one row per record
// (supabase/stabyl-tables.sql): each write sends only the records that changed, in one
// transaction (stabyl_apply); a load reads the tables in parallel, and a reload only the rows
// changed since. Otherwise,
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
// STABYL_DATA_DIR: another folder for the file store (a scratch copy for load tests)
const DIR = process.env.STABYL_DATA_DIR || (ON_VERCEL ? "/tmp/stabyl-data" : path.join(path.dirname(fileURLToPath(import.meta.url)), "data"));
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
let loadShared = null; // a table load or rev check in flight, shared by the requests waiting on it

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
    // Requests that arrive together (a page asks for several things at once) share one check
    return (loadShared ||= (async () => {
      if (state && (await tablesRev(cfg)) === rev) return state;
      const got = await tablesLoad(cfg);
      if (dirty) return state; // changed here while loading: keep this instance's changes
      if (got) adopt(got);
      else {
        state = null;
        rev = null;
        known = null;
        loaded = null;
      }
      return state;
    })().finally(() => (loadShared = null)));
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
// Stored forms. A journal's lines are its documents' lines with the company (service.js
// flatten): a third of the state, twice. They are left out when they match and rebuilt on load.
const flattenDocs = (documents) => documents.flatMap((d) => d.lines.map((l) => ({ ...l, company: d.company })));
const canonical = (v) => (Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v);
const PACK = {
  journals: {
    pack(j) {
      if (!j || !Array.isArray(j.lines) || !Array.isArray(j.documents) || !j.documents.every((d) => Array.isArray(d.lines))) return j;
      const rebuilt = flattenDocs(j.documents);
      const same = JSON.stringify(rebuilt) === JSON.stringify(j.lines) || JSON.stringify(canonical(rebuilt)) === JSON.stringify(canonical(j.lines));
      if (!same) return j;
      const { lines, ...rest } = j;
      return { ...rest, lines_from_documents: true };
    },
    unpack(d) {
      if (!d?.lines_from_documents) return d;
      const { lines_from_documents, ...rest } = d;
      rest.lines = flattenDocs(rest.documents);
      return rest;
    },
  },
};
const packOf = (key) => PACK[key]?.pack || ((x) => x);
const unpackOf = (key) => PACK[key]?.unpack || ((x) => x);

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
// The whole state, read table by table in parallel (plain selects: cheap for the database, unlike
// building one 4 MB value). With prev (the last load), only rows changed since then are fetched,
// and a table's ids only when its row count says something was deleted. Every write changes
// stabyl_meta.rev in its transaction: a rev that moved during the reads means a write landed
// in between, so the reads are done again.
const PAGE = 1000; // Supabase answers at most 1000 rows a request
const JOURNAL_PAGE = 200; // journals (a few KB each) in pages of 200, fetched together
const SINCE_MARGIN_MS = 60000; // updated_at is a transaction's start: re-read a minute back
async function restWithCount(cfg, q) {
  const res = await fetch(`${cfg.url}/rest/v1/${q}`, { signal: AbortSignal.timeout(30000), headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}`, Prefer: "count=exact" } });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase GET ${q.split("?")[0]}: ${res.status} ${text}`);
  const total = Number((res.headers.get("content-range") || "").split("/")[1]);
  return { rows: text ? JSON.parse(text) : [], total: Number.isFinite(total) ? total : null, date: res.headers.get("date") };
}
// The first page says how many rows there are; the rest are fetched in parallel, so a big table
// (journals) comes back as several smaller answers at once rather than one large one
async function selectRows(cfg, table, { since = null, select = "id,pos,data,updated_at", page = PAGE } = {}) {
  const base = `stabyl_${table}?state_id=eq.${encodeURIComponent(cfg.id)}&select=${select}${since ? `&updated_at=gt.${encodeURIComponent(since)}` : ""}&order=pos,id`;
  const first = await restWithCount(cfg, `${base}&limit=${page}&offset=0`);
  const rows = [...first.rows];
  if (first.rows.length === page) {
    const total = first.total ?? Infinity;
    if (Number.isFinite(total)) {
      const offsets = [];
      for (let from = page; from < total; from += page) offsets.push(from);
      const pages = await Promise.all(offsets.map((from) => restWithCount(cfg, `${base}&limit=${page}&offset=${from}`)));
      for (const p of pages) rows.push(...p.rows);
    } else
      for (let from = page; ; from += page) {
        const p = await restWithCount(cfg, `${base}&limit=${page}&offset=${from}`);
        rows.push(...p.rows);
        if (p.rows.length < page) break;
      }
  }
  return { rows, total: first.total };
}
async function readTable(cfg, table, prev, at) {
  if (!prev || !at) {
    const { rows } = await selectRows(cfg, table, { page: table === "journals" ? JOURNAL_PAGE : PAGE });
    return new Map(rows.map((r) => [r.id, r]));
  }
  const since = new Date(at - SINCE_MARGIN_MS).toISOString();
  const changed = await selectRows(cfg, table, { since });
  const map = new Map(prev);
  for (const r of changed.rows) map.set(r.id, r);
  // count=exact on the changed-rows query counts only those: ask for the table's own count
  const { total } = await restWithCount(cfg, `stabyl_${table}?state_id=eq.${encodeURIComponent(cfg.id)}&select=id&limit=1`);
  if (total != null && total !== map.size) {
    const { rows } = await selectRows(cfg, table, { select: "id" });
    const ids = new Set(rows.map((r) => r.id));
    for (const id of [...map.keys()]) if (!ids.has(id)) map.delete(id);
  }
  return map;
}
// at: the server's clock when the load began (its Date header); the next load reads rows
// changed since then, less the margin
let loaded = null; // the last load: { rev, meta, at, rows: { <table>: Map(id -> { id, pos, data, updated_at }) } }
async function fetchState(cfg, prev) {
  for (let attempt = 1; ; attempt++) {
    const first = await restWithCount(cfg, `stabyl_meta?state_id=eq.${encodeURIComponent(cfg.id)}&select=data,rev`);
    const head = first.rows[0];
    if (!head) return null;
    const at = Date.parse(first.date) || null;
    const rows = {};
    await Promise.all(Object.values(COLLECTIONS).map(async ({ table }) => (rows[table] = await readTable(cfg, table, prev?.rows?.[table], prev?.at))));
    const [after] = await rest(cfg, `stabyl_meta?state_id=eq.${encodeURIComponent(cfg.id)}&select=rev`);
    if (after?.rev === head.rev || attempt >= 3) return { rev: head.rev, meta: head.data, at, rows };
  }
}
async function tablesLoad(cfg) {
  return readOnce("load", () => fetchState(cfg, loaded));
}

// A record's row id: its own id, else a hash of its content; a repeat gets #2, #3. pos orders
// the rows: a record keeps the pos it had (prevPos) while the order allows, so adding one at
// either end, or trimming the oldest, rewrites no other row.
function rowsOf(key, arr, prevPos = new Map()) {
  const { newestFirst, object } = COLLECTIONS[key];
  const items = object
    ? Object.entries(arr || {}).map(([id, data]) => ({ id, data, text: JSON.stringify(data) }))
    : (() => {
        const seen = new Map();
        const pack = packOf(key);
        return (arr || []).map((r) => {
          const data = pack(r);
          const text = JSON.stringify(data);
          let id = r && typeof r === "object" && r.id != null ? String(r.id) : `h:${digest(text).slice(0, 16)}`;
          const n = (seen.get(id) || 0) + 1;
          seen.set(id, n);
          if (n > 1) id = `${id}#${n}`;
          return { id, data, text };
        });
      })();
  // Oldest first: a newest-first collection is walked from its end
  const order = !object && newestFirst ? [...items].reverse() : items;
  let last = -1;
  for (const it of order) {
    const p = prevPos.get(it.id);
    it.pos = p != null && p > last ? p : last + 1;
    last = it.pos;
  }
  return items.map(({ id, pos, data, text }) => ({ id, pos, data, hash: digest(`${pos}|${text}`) }));
}
const metaOf = (st) => Object.fromEntries(Object.entries(st).filter(([k]) => !COLLECTIONS[k]));
const posOf = (table) => new Map([...(known?.[table] || new Map())].map(([id, v]) => [id, v.pos]));

// Rebuild the state from a load, and remember what the tables hold
function adopt(got) {
  const next = { ...got.meta };
  const k = { meta: digest(JSON.stringify(got.meta)) };
  for (const [key, { table, newestFirst, object }] of Object.entries(COLLECTIONS)) {
    const rows = [...got.rows[table].values()].sort((a, b) => a.pos - b.pos || (a.id < b.id ? -1 : 1));
    const unpack = unpackOf(key);
    if (object) next[key] = Object.fromEntries(rows.map((r) => [r.id, r.data]));
    else {
      const arr = rows.map((r) => unpack(r.data));
      next[key] = newestFirst ? arr.reverse() : arr;
    }
    const stored = new Map(rows.map((r) => [r.id, Number(r.pos)]));
    k[table] = new Map(rowsOf(key, next[key], stored).map((r) => [r.id, { hash: r.hash, pos: r.pos }]));
    // A row stored before packing (journals with their lines) is rewritten, smaller, by the next write
    if (PACK[key]) for (const r of rows) if (!r.data?.lines_from_documents && packOf(key)(unpack(r.data)) !== unpack(r.data)) k[table].set(r.id, { ...k[table].get(r.id), hash: "unpacked" });
  }
  state = next;
  rev = got.rev;
  known = k;
  loaded = got;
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
    const rows = rowsOf(key, state[key], whole ? new Map() : posOf(table));
    const before = whole ? new Map() : known[table];
    const upsert = rows.filter((r) => before.get(r.id)?.hash !== r.hash).map(({ id, pos, data }) => ({ id, pos, data }));
    const ids = new Set(rows.map((r) => r.id));
    const del = whole ? [] : [...before.keys()].filter((id) => !ids.has(id));
    if (whole || upsert.length || del.length) changes.tables[table] = { ...(whole ? { clear: true } : {}), upsert, delete: del };
    k[table] = new Map(rows.map((r) => [r.id, { hash: r.hash, pos: r.pos }]));
  }
  // A BC log entry that has left the log (trimmed, or the console cleared) takes its request and
  // response with it
  if (!whole) for (const id of changes.tables.bc_log?.delete || []) droppedDetails.add(id);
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
// A whole state as stabyl_load gives it ({ rev, meta, tables: { <table>: [{ id, pos, data }] } }), or null
export async function readTables(cfg) {
  const got = await fetchState(cfg, null);
  if (!got) return null;
  const tables = {};
  const keyOf = Object.fromEntries(Object.entries(COLLECTIONS).map(([k, c]) => [c.table, k]));
  for (const [t, m] of Object.entries(got.rows)) {
    const unpack = unpackOf(keyOf[t]);
    tables[t] = [...m.values()].sort((a, b) => a.pos - b.pos || (a.id < b.id ? -1 : 1)).map(({ id, pos, data }) => ({ id, pos, data: unpack(data) }));
  }
  return { rev: got.rev, meta: got.meta, tables };
}
