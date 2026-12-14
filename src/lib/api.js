// Thin client for the demo staging API (server/index.js).
export const API_KEY = "stb_test_6d2f9a1c84e7";
export const API_BASE = "/api/v1";

export const getActor = () => localStorage.getItem("stabyl.actor") || "tunde.bakare";

export async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json", "X-Actor": getActor() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error?.message || `${res.status} ${res.statusText}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export async function rawRequest(method, path, body) {
  const started = performance.now();
  const res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json", "X-Actor": getActor() },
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
