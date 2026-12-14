// Daily rate history: one set of rates (units per 1 USD) per date, sourced from Open Exchange
// Rates. Journals translate at the rates of their value date (BC uses the Currency Exchange
// Rate in force on the posting date, so the console and BC agree).
//
//   state.rateHistory     { "2026-12-09": { NGN: 1448.5, ... }, ... }
//   state.rateHistoryMeta { "2026-12-09": { source: "historical" | "latest" | "manual", as_of, fetched_at } }
//   state.rates           the latest day's rates: today's closing view (group TB, controls)
//
// Past days are stored as OXR's end-of-day ("historical") rates. Today is stored as OXR's latest
// rates and replaced by the end-of-day rates once the day has closed. A past day edited by hand
// is never overwritten; today's manual rates are replaced only by a forced refresh.
import * as store from "./store.js";
import { dateRange, fetchOxrRates, oxrConfigured, USD_PEGGED } from "./oxr.js";

export const RATE_HISTORY_FROM = (process.env.OXR_HISTORY_FROM || "2026-12-01").trim();
const today = () => new Date().toISOString().slice(0, 10);

/**
 * Rates to translate a journal dated `date`: that day's rates, else the latest earlier day's
 * (a day not fetched yet), else the current rates.
 * @returns {{ rates: Record<string, number>, rate_date: string | null, exact: boolean }}
 */
export function ratesOn(state, date) {
  const h = state.rateHistory || {};
  if (date && h[date]) return { rates: { ...state.rates, ...h[date] }, rate_date: date, exact: true };
  const earlier = Object.keys(h)
    .filter((d) => !date || d < date)
    .sort()
    .pop();
  if (earlier) return { rates: { ...state.rates, ...h[earlier] }, rate_date: earlier, exact: false };
  return { rates: state.rates, rate_date: null, exact: false };
}

/** Record a day's rates; the latest day also becomes state.rates. */
function putDay(state, date, rates, meta) {
  state.rateHistory = { ...(state.rateHistory || {}), [date]: rates };
  state.rateHistoryMeta = { ...(state.rateHistoryMeta || {}), [date]: meta };
  const latest = Object.keys(state.rateHistory).sort().pop();
  if (date === latest) state.rates = { ...state.rates, ...rates };
}

/** Manual override for one day (default today). */
export function setManualRates(state, values, date = today()) {
  const base = ratesOn(state, date).rates;
  const changed = Object.entries(values).filter(([k, v]) => !USD_PEGGED.includes(k) && Number(v) > 0 && Number(v) !== base[k]);
  if (!changed.length) return 0;
  const next = { ...base, ...Object.fromEntries(changed.map(([k, v]) => [k, Number(v)])) };
  if (!changed.some(([k]) => k === "CNGN")) next.CNGN = next.NGN; // keep the peg unless CNGN is set on purpose
  putDay(state, date, next, { source: "manual", edited_at: new Date().toISOString() });
  if (date === Object.keys(state.rateHistory).sort().at(-1)) state.ratesSource = { source: "manual", date, edited_at: new Date().toISOString() };
  return changed.length;
}

/** Days from `from` to today that still need fetching: missing, or held as intraday rates of a day that has closed. */
export function datesToFetch(state, from = RATE_HISTORY_FROM, { force = false } = {}) {
  const meta = state.rateHistoryMeta || {};
  const t = today();
  return dateRange(from, t).filter((d) => {
    const m = meta[d];
    if (!m) return true;
    if (d === t) return force;
    if (m.source === "manual") return false;
    return m.source === "latest";
  });
}

let running = null;

/**
 * Fetch every day from `from` to today that is missing (or forced for today) and store it.
 * One fetch at a time; concurrent callers share it.
 * @returns {Promise<{ fetched: string[], failed: { date: string, error: string }[] }>}
 */
export function syncRateHistory({ from = RATE_HISTORY_FROM, force = false } = {}) {
  if (!oxrConfigured()) return Promise.resolve({ fetched: [], failed: [] });
  running ||= (async () => {
    const fetched = [];
    const failed = [];
    const t = today();
    for (const date of datesToFetch(store.get(), from, { force })) {
      try {
        // today: latest (the day is still open); past days: end-of-day rates
        const r = await fetchOxrRates(date === t ? undefined : date);
        putDay(store.get(), date, r.rates, { source: date === t ? "latest" : "historical", as_of: r.timestamp, fetched_at: new Date().toISOString() });
        fetched.push(date);
      } catch (e) {
        failed.push({ date, error: e.message });
      }
    }
    const s = store.get();
    const latest = Object.keys(s.rateHistory || {}).sort().pop();
    if (fetched.length && latest) {
      const m = s.rateHistoryMeta[latest];
      s.ratesSource = m.source === "manual" ? { source: "manual", date: latest, edited_at: m.edited_at } : { source: "openexchangerates", date: latest, as_of: m.as_of, fetched_at: m.fetched_at };
    }
    if (failed.length) s.ratesSource = { ...(s.ratesSource || { source: "default" }), error: `${failed.length} day(s) failed, e.g. ${failed[0].date}: ${failed[0].error}`, failed_at: new Date().toISOString() };
    else if (fetched.length && s.ratesSource) delete s.ratesSource.error;
    store.save();
    if (fetched.length) console.log(`Rates from Open Exchange Rates: ${fetched.length} day(s), ${fetched[0]}..${fetched.at(-1)}`);
    for (const f of failed) console.error(`Rate fetch for ${f.date} failed: ${f.error}`);
    return { fetched, failed };
  })().finally(() => (running = null));
  return running;
}
