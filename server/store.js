// Tiny JSON-file store. Good enough for a demo; swap for Postgres in production.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_RATES } from "./domain.js";

// On Vercel the deployment is read-only: keep the demo data in /tmp, which lasts only as long as
// the function instance (a cold start re-seeds).
const ON_VERCEL = !!process.env.VERCEL;
const DIR = ON_VERCEL ? "/tmp/stabyl-data" : path.join(path.dirname(fileURLToPath(import.meta.url)), "data");
const FILE = path.join(DIR, "db.json");

export function emptyState() {
  return {
    version: 1,
    seq: { journal: 0, doc: 0, bc: 0, client: 0, gl: { "STABYL-PAY": 1000, SETTYL: 1000, "STABYL-INC": 1000 } },
    journals: [],
    clients: [],
    bcLog: [],
    statements: [], // outside balances keyed in for the controls (OTC guide §13)
    controlRuns: [], // saved control runs, with sign-off
    reconItems: [], // reconciling items: why a statement and the ledger differ, until cleared
    statementImports: [], // statement-line imports per matched account
    statementLines: [],
    matches: [], // statement lines matched to ledger lines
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

export function load() {
  if (state) return state;
  try {
    state = JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch {
    state = null;
  }
  return state;
}

export function set(next) {
  state = next;
  saveNow();
  return state;
}

export function get() {
  return state;
}

export function save() {
  // A serverless function may be frozen right after it responds, so write at once there.
  if (ON_VERCEL) return saveNow();
  clearTimeout(timer);
  timer = setTimeout(saveNow, 150);
}

function saveNow() {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(state, null, 1));
}
