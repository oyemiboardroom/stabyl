// Client for the staging API (server/index.js). Calls carry the signed-in user's session token.
export const API_BASE = "/api/v1";
const TOKEN_KEY = "stabyl.session";

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}
const headers = () => ({ "Content-Type": "application/json", ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}) });

// The session ended (expired, password changed elsewhere, account deactivated): sign out
function signedOut() {
  setToken(null);
  window.dispatchEvent(new Event("stabyl:signed-out"));
}

export async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(`${API_BASE}${path}`, { method, headers: headers(), body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/auth/login")) signedOut();
    if (data?.error?.code === "password_change_required") window.dispatchEvent(new Event("stabyl:password-change"));
    const err = new Error(data?.error?.message || `${res.status} ${res.statusText}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  // A change: reads already in flight may predate it (useApi.js stops sharing them)
  if (method !== "GET") window.dispatchEvent(new Event("stabyl:changed"));
  return data;
}

export async function rawRequest(method, path, body) {
  const started = performance.now();
  const res = await fetch(path, {
    method,
    headers: headers(),
    body: body && method !== "GET" ? body : undefined,
  });
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { status: res.status, ms: Math.round(performance.now() - started), data };
}

// Route A arbitrage: stage the arbitrage sale (A2X) and the re-route C3 (C3R) for a trade's fill;
// dryRun previews them (server: stageArbitrage)
export const arbitrage = (tradeId, body, { dryRun = false } = {}) =>
  api(`/trades/${encodeURIComponent(tradeId)}/arbitrage${dryRun ? "?dry_run=true" : ""}`, { method: "POST", body });
