// Tiny state store: the whole console state is one JSON object.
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
export const backend = () => (supabase() ? "supabase" : "file");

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
