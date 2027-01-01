// Copy console states from the old store (one row per state in stabyl_state, with BC details in
// "<state>:bc:<log id>" rows) into the new project's tables (supabase/stabyl-tables.sql).
//
//   npm run store:migrate -- [--dry-run] [--force] [state ids...]      (default: default local)
//
// Source: SOURCE_SUPABASE_URL, SOURCE_SUPABASE_SERVICE_ROLE_KEY (SOURCE_SUPABASE_STATE_TABLE,
// default stabyl_state). Target: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (the new project).
// Set them in the shell or .env for the run. It only reads the source. A state that already
// exists in the target is left alone unless --force. After writing, it reads the target back
// and checks it holds the same state, record for record.
import "./bcConfig.js"; // loads .env
import { COLLECTIONS, readTables, writeTables } from "./store.js";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const force = args.includes("--force");
const ids = args.filter((a) => !a.startsWith("--"));
const stateIds = ids.length ? ids : ["default", "local"];

const env = (k) => (process.env[k] || "").trim();
const source = { url: env("SOURCE_SUPABASE_URL").replace(/\/$/, ""), key: env("SOURCE_SUPABASE_SERVICE_ROLE_KEY"), table: env("SOURCE_SUPABASE_STATE_TABLE") || "stabyl_state" };
const target = { url: env("SUPABASE_URL").replace(/\/$/, ""), key: env("SUPABASE_SERVICE_ROLE_KEY") };
if (!source.url || !source.key) fail("Set SOURCE_SUPABASE_URL and SOURCE_SUPABASE_SERVICE_ROLE_KEY (the old project).");
if (!target.url || !target.key) fail("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (the new project).");
if (source.url === target.url && !force) fail("Source and target are the same project: pass --force if that is meant.");

function fail(msg) {
  console.error(msg);
  process.exit(1);
}
async function get(cfg, q, headers = {}) {
  const res = await fetch(`${cfg.url}/rest/v1/${q}`, { signal: AbortSignal.timeout(60000), headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}`, ...headers } });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${q.split("?")[0]}: ${res.status} ${text}`);
  return JSON.parse(text);
}
// jsonb keeps keys in its own order: compare with keys sorted
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const mb = (o) => (Buffer.byteLength(JSON.stringify(o)) / 1048576).toFixed(2);

for (const id of stateIds) {
  console.log(`\n── ${id} ──`);
  const [row] = await get(source, `${source.table}?id=eq.${encodeURIComponent(id)}&select=data,rev,updated_at`);
  if (!row) {
    console.log(`Not in ${source.table}: skipped`);
    continue;
  }
  const state = row.data;
  // BC request and response bodies: the detail rows, and any still inline in the log
  const details = new Map();
  for (let from = 0; ; from += 500) {
    const page = await get(source, `${source.table}?id=like.${encodeURIComponent(`${id}:bc:`)}*&select=id,data&order=id&limit=500&offset=${from}`);
    for (const r of page) details.set(r.id.slice(`${id}:bc:`.length), r.data);
    if (page.length < 500) break;
  }
  for (const b of state.bcLog || []) {
    if (!("request" in b) && !("response" in b)) continue;
    details.set(b.id, { request: b.request ?? null, response: b.response ?? null });
    delete b.request;
    delete b.response;
    b.detail = true;
  }
  // Details of log entries no longer in the log aren't copied
  const inLog = new Set((state.bcLog || []).map((b) => b.id));
  const kept = [...details].filter(([k]) => inLog.has(k));
  console.log(`Source: ${mb(state)} MB, written ${row.updated_at}; ${kept.length} BC details (${details.size - kept.length} orphaned, not copied)`);
  for (const [key, { table }] of Object.entries(COLLECTIONS)) {
    const n = Array.isArray(state[key]) ? state[key].length : Object.keys(state[key] || {}).length;
    if (n) console.log(`  ${table.padEnd(18)} ${n}`);
  }
  const unknownArrays = Object.entries(state).filter(([k, v]) => Array.isArray(v) && !COLLECTIONS[k]).map(([k, v]) => `${k} (${v.length})`);
  if (unknownArrays.length) console.log(`  kept in stabyl_meta: ${unknownArrays.join(", ")}`);

  const existing = await readTables({ ...target, id });
  if (existing && !force) {
    console.log("Already in the target: skipped (--force to overwrite)");
    continue;
  }
  if (dryRun) {
    console.log("Dry run: nothing written");
    continue;
  }
  const started = Date.now();
  await writeTables({ ...target, id }, state, kept);
  const back = await readTables({ ...target, id });
  const rebuilt = { ...back.meta };
  for (const [key, { table, newestFirst, object }] of Object.entries(COLLECTIONS)) {
    const rows = back.tables[table] || [];
    if (object) rebuilt[key] = Object.fromEntries(rows.map((r) => [r.id, r.data]));
    else rebuilt[key] = newestFirst ? rows.map((r) => r.data).reverse() : rows.map((r) => r.data);
  }
  // A collection the source never had comes back empty: compare like with like
  for (const key of Object.keys(COLLECTIONS)) if (state[key] === undefined && !Object.keys(rebuilt[key]).length) delete rebuilt[key];
  if (!same(state, rebuilt)) {
    const diff = Object.keys({ ...state, ...rebuilt }).filter((k) => !same(state[k], rebuilt[k]));
    fail(`Read back differs from the source in: ${diff.join(", ")}. The target holds a partial copy; fix and rerun with --force.`);
  }
  console.log(`Written and checked in ${((Date.now() - started) / 1000).toFixed(1)} s`);
}
console.log("\nDone. Point the app at the new project: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and STABYL_STORE=tables.");
process.exit(0);
