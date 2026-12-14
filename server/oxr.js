// Daily exchange rates from Open Exchange Rates (https://openexchangerates.org), the agreed
// single source (D2). OXR quotes units of currency per 1 USD, which is the convention used
// everywhere here (DEFAULT_RATES, BC exchangeRateAmount).
//
// Only fiat currencies are fetched. Stablecoins are held at their peg: USDT, USDC, OUSD and
// USDB at 1 USD, CNGN at the NGN rate (cNGN guide C2).
//
// Needs OXR_APP_ID in the environment or .env. Historical dates need a plan that includes
// the historical endpoint.
import { DEFAULT_RATES } from "./domain.js";

const oxrBase = () => (process.env.OXR_BASE_URL || "https://openexchangerates.org/api").trim().replace(/\/$/, "");
export const USD_PEGGED = ["USD", "USDT", "USDC", "OUSD", "USDB"];
export const NGN_PEGGED = ["CNGN"];
export const OXR_CURRENCIES = Object.keys(DEFAULT_RATES).filter((c) => !USD_PEGGED.includes(c) && !NGN_PEGGED.includes(c));

export const oxrAppId = () => (process.env.OXR_APP_ID || "").trim();
export const oxrConfigured = () => !!oxrAppId();

/**
 * Rates for one day. With no date, the latest rates (OXR updates them hourly or better,
 * depending on plan); with a date (YYYY-MM-DD), that day's end-of-day rates.
 * @returns {Promise<{ date: string, timestamp: string, rates: Record<string, number> }>}
 */
export async function fetchOxrRates(date) {
  const appId = oxrAppId();
  if (!appId) throw new Error("OXR_APP_ID is not set (see .env.example)");
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Bad date "${date}" (YYYY-MM-DD)`);

  const url = new URL(`${oxrBase()}/${date ? `historical/${date}` : "latest"}.json`);
  url.searchParams.set("app_id", appId);
  url.searchParams.set("symbols", OXR_CURRENCIES.join(","));

  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  } catch (e) {
    throw new Error(`Open Exchange Rates unreachable: ${e.message}`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(`Open Exchange Rates ${res.status}: ${body.description || body.message || res.statusText}`);
  if (body.base && body.base !== "USD") throw new Error(`Open Exchange Rates returned base ${body.base}; expected USD`);

  const missing = OXR_CURRENCIES.filter((c) => !(Number(body.rates?.[c]) > 0));
  if (missing.length) throw new Error(`Open Exchange Rates has no rate for ${missing.join(", ")}${date ? ` on ${date}` : ""}`);

  const rates = {};
  for (const c of Object.keys(DEFAULT_RATES)) {
    if (USD_PEGGED.includes(c)) rates[c] = 1;
    else if (NGN_PEGGED.includes(c)) rates[c] = Number(body.rates.NGN);
    else rates[c] = Number(body.rates[c]);
  }
  const timestamp = new Date(body.timestamp * 1000).toISOString();
  return { date: date || timestamp.slice(0, 10), timestamp, rates };
}

/** Every date from `from` to `to` inclusive, YYYY-MM-DD. */
export function dateRange(from, to) {
  const out = [];
  const end = new Date(`${to}T00:00:00Z`);
  for (let d = new Date(`${from}T00:00:00Z`); d <= end; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
}
