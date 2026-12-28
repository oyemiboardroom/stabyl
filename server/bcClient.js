// Minimal Business Central REST client: Entra ID client-credentials token, retry on
// throttling (429 / 503 / 504), company and journal-batch lookups.
import { bcConfig, consolidationOn, customApiPath, missingLiveSettings, serviceRoot, standardApiPath } from "./bcConfig.js";

export class BcError extends Error {
  constructor(message, status = 0, body = null) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

let token = null; // { value, expiresAt }

export async function getToken() {
  const missing = missingLiveSettings();
  if (missing.length) throw new BcError(`Business Central settings missing: ${missing.join(", ")} (see .env.example)`);
  if (token && token.expiresAt - 120_000 > Date.now()) return token.value;
  const res = await fetch(`${bcConfig.loginBaseUrl}/${encodeURIComponent(bcConfig.tenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: bcConfig.clientId,
      client_secret: bcConfig.clientSecret,
      scope: "https://api.businesscentral.dynamics.com/.default",
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new BcError(`Entra ID token request failed (${res.status}): ${body.error_description || body.error || res.statusText}`, res.status, body);
    err.entra = true;
    throw err;
  }
  token = { value: body.access_token, expiresAt: Date.now() + Number(body.expires_in || 3600) * 1000 };
  return token.value;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Call Business Central. `path` is relative to the environment root, e.g.
 * "api/v2.0/companies" or `${customApiPath()}/$batch`. Returns { status, ok, data, headers }.
 */
// retryOn: statuses that are retried. 503/504 can arrive after BC has run the request, so callers
// sending non-idempotent writes (the posting $batch) pass [429] only: a throttled request never ran.
export async function bcFetch(path, { method = "GET", body, headers = {}, retries = 5, retryOn = [429, 503, 504] } = {}) {
  const url = /^https?:/.test(path) ? path : `${serviceRoot()}/${path}`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${await getToken()}`,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (retryOn.includes(res.status) && attempt < retries) {
      const retryAfter = Number(res.headers.get("retry-after"));
      await sleep(retryAfter > 0 ? retryAfter * 1000 : Math.min(30_000, 1000 * 2 ** attempt));
      continue;
    }
    if (res.status === 401 && attempt === 0) {
      token = null; // token revoked or expired early: retry once with a fresh one
      continue;
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, ok: res.ok, data, headers: res.headers };
  }
}

/** Like bcFetch, but throws BcError on a non-2xx status. */
export async function bcCall(path, opts) {
  const r = await bcFetch(path, opts);
  if (!r.ok) throw new BcError(`${opts?.method || "GET"} ${path} → ${r.status}: ${errorMessage(r.data)}`, r.status, r.data);
  return r.data;
}

export function errorMessage(data) {
  if (!data) return "no response body";
  if (typeof data === "string") return data.slice(0, 500);
  return data.error?.message || data.error?.code || JSON.stringify(data).slice(0, 500);
}

const odataStr = (s) => `'${String(s).replace(/'/g, "''")}'`;
export const filter = (expr) => `$filter=${encodeURIComponent(expr)}`;
export const eq = (field, value) => `${field} eq ${odataStr(value)}`;

// ── lookups (cached for the life of the process) ──

let companyCache = null;

/** BC companies in the environment: [{ id, name, displayName }] */
export async function listCompanies() {
  const data = await bcCall(`${standardApiPath()}/companies`);
  return data.value;
}

/** Map of Stabyl company id -> BC company GUID. Throws if a company can't be found. */
export async function resolveCompanies({ refresh = false } = {}) {
  if (companyCache && !refresh) return companyCache;
  const bc = await listCompanies();
  const out = {};
  const missing = [];
  for (const [id, want] of Object.entries(bcConfig.companies)) {
    const w = want.toLowerCase();
    const hit = bc.find((c) => c.id.toLowerCase() === w || c.name.toLowerCase() === w || (c.displayName || "").toLowerCase() === w);
    if (hit) out[id] = hit.id;
    else missing.push(`${id} ("${want}")`);
  }
  if (missing.length) {
    throw new BcError(
      `Business Central company not found for ${missing.join(", ")}. Companies in ${bcConfig.environment}: ${bc.map((c) => `"${c.name}"`).join(", ")}. Set BC_COMPANY_<ID> in .env to a company name or id.`,
    );
  }
  companyCache = out;
  return out;
}

let groupCache;

/**
 * The BC consolidation company (BC_COMPANY_STABYL_GROUP, default "Stabyl Group"):
 * { id, name }, or null when consolidation is off or the company isn't in the environment.
 */
export async function resolveGroupCompany({ refresh = false } = {}) {
  if (!consolidationOn()) return null;
  if (groupCache !== undefined && !refresh) return groupCache;
  const w = bcConfig.groupCompany.toLowerCase();
  const hit = (await listCompanies()).find((c) => c.id.toLowerCase() === w || c.name.toLowerCase() === w || (c.displayName || "").toLowerCase() === w);
  groupCache = hit ? { id: hit.id, name: hit.name } : null;
  return groupCache;
}

const batchCache = new Map();

/** GUID of a journal batch (custom API journalBatches entity), cached. */
export async function resolveBatchId(companyGuid, batchName) {
  const key = `${companyGuid}|${batchName}`;
  if (batchCache.has(key)) return batchCache.get(key);
  const q = filter(`${eq("templateName", bcConfig.journalTemplate)} and ${eq("name", batchName)}`);
  const data = await bcCall(`${customApiPath()}/companies(${companyGuid})/journalBatches?${q}`);
  const id = data.value?.[0]?.id;
  if (!id) throw new BcError(`Journal batch ${bcConfig.journalTemplate}/${batchName} does not exist in company ${companyGuid}. Run npm run bc:setup.`);
  batchCache.set(key, id);
  return id;
}

/** G/L entry numbers already posted for a document number (custom API; see StabylGLEntryAPI.Page.al). */
export async function glEntriesFor(companyGuid, documentNo) {
  const q = `${filter(eq("documentNumber", documentNo))}&$select=entryNumber,documentNumber,postingDate,accountNumber,debitAmount,creditAmount`;
  const data = await bcCall(`${customApiPath()}/companies(${companyGuid})/generalLedgerEntries?${q}`);
  return data.value || [];
}

/**
 * G/L entries of one account posted up to `asOf` (YYYY-MM-DD), for the month-end FX
 * reconciliation. Needs extension 1.0.0.6 (sourceCode and source-currency fields).
 */
export async function glEntriesUpTo(companyGuid, accountNo, asOf) {
  const q = `${filter(`${eq("accountNumber", accountNo)} and postingDate le ${asOf}`)}&$select=entryNumber,postingDate,documentNumber,accountNumber,debitAmount,creditAmount,sourceCode,sourceCurrencyCode,sourceCurrencyAmount`;
  const rows = [];
  let next = `${customApiPath()}/companies(${companyGuid})/generalLedgerEntries?${q}`;
  while (next) {
    const data = await bcCall(next);
    rows.push(...(data.value || []));
    next = data["@odata.nextLink"];
  }
  return rows;
}
