// Daily rate history: one set of rates (units per 1 USD) per date. NGN (and CNGN, pegged to it)
// is the CBN official rate (cbn.js); every other currency comes from Open Exchange Rates. Journals translate at the rates of their value date (BC uses the Currency Exchange
// Rate in force on the posting date, so the console and BC agree).
//
//   state.rateHistory     { "2026-12-09": { NGN: 1448.5, ... }, ... }
//   state.rateHistoryMeta { "2026-12-09": { source: "historical" | "latest" | "manual", as_of, fetched_at,
//                           ngn: { source: "cbn" | "oxr", rate_date, final } } }
//   state.rates           the latest day's rates: today's closing view (group TB, controls)
//
// Past days are stored as OXR's end-of-day ("historical") rates. Today is stored as OXR's latest
// rates and replaced by the end-of-day rates once the day has closed. A day only counts as closed
// once the CBN has published NGN for it (normally the next morning; weekends and holidays carry
// the last business day's rate); until then it stays "latest" and is fetched again. A past day
// edited by hand is never overwritten; today's manual rates are replaced only by a forced refresh.
import * as store from "./store.js";
import { dateRange, fetchOxrRates, NGN_PEGGED, oxrConfigured, USD_PEGGED } from "./oxr.js";
import { cbnEnabled, cbnNgnOn, fetchCbnUsdNgn } from "./cbn.js";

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

const sameRates = (a = {}, b = {}) => Object.keys({ ...a, ...b }).every((k) => Math.abs((a[k] ?? 0) - (b[k] ?? 0)) < 1e-9);

/** Record a day's rates; the latest day also becomes state.rates. A day whose rates change is loaded into BC again. */
function putDay(state, date, rates, meta) {
  if (state.bcRates?.loaded?.[date] && !sameRates(state.rateHistory?.[date], rates)) {
    const { [date]: _, ...loaded } = state.bcRates.loaded;
    state.bcRates = { ...state.bcRates, loaded };
  }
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

/**
 * Days from `from` to today that still need fetching: missing, held as intraday rates of a day
 * that has closed, or (with the CBN on) holding an NGN rate that is not the CBN's.
 */
export function datesToFetch(state, from = RATE_HISTORY_FROM, { force = false, cbn = cbnEnabled() } = {}) {
  const meta = state.rateHistoryMeta || {};
  const t = today();
  return dateRange(from, t).filter((d) => {
    const m = meta[d];
    if (!m) return true;
    if (d === t) return force || (cbn && m.source !== "manual" && m.ngn?.source !== "cbn");
    if (m.source === "manual") return false;
    return m.source === "latest" || (cbn && m.ngn?.source !== "cbn");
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
    let dates = datesToFetch(store.get(), from, { force });
    let cbn = null;
    if (dates.length && cbnEnabled()) {
      try {
        cbn = await fetchCbnUsdNgn();
      } catch (e) {
        failed.push({ date: "CBN", error: `${e.message}; NGN from Open Exchange Rates until it is back` });
        // without the CBN, fetch only what is missing (and today); days already held wait for the next run
        const h = store.get().rateHistory || {};
        dates = dates.filter((d) => d === t || !h[d]);
      }
    }
    for (const date of dates) {
      try {
        // today: latest (the day is still open); past days: end-of-day rates
        const r = await fetchOxrRates(date === t ? undefined : date);
        const rates = { ...r.rates };
        const ngnOn = cbn && cbnNgnOn(cbn, date);
        let ngn = { source: "oxr" };
        if (ngnOn) {
          rates.NGN = ngnOn.rate;
          for (const c of NGN_PEGGED) rates[c] = ngnOn.rate;
          ngn = { source: "cbn", rate_date: ngnOn.rate_date, final: ngnOn.final };
        }
        // a past day is closed only once its NGN rate is final (or the CBN is off)
        const closed = date !== t && (!cbnEnabled() || (ngnOn && ngnOn.final));
        putDay(store.get(), date, rates, { source: closed ? "historical" : "latest", as_of: r.timestamp, fetched_at: new Date().toISOString(), ngn });
        fetched.push(date);
      } catch (e) {
        failed.push({ date, error: e.message });
      }
    }
    const s = store.get();
    const latest = Object.keys(s.rateHistory || {}).sort().pop();
    if (fetched.length && latest) {
      const m = s.rateHistoryMeta[latest];
      s.ratesSource =
        m.source === "manual"
          ? { source: "manual", date: latest, edited_at: m.edited_at }
          : { source: "openexchangerates", date: latest, as_of: m.as_of, fetched_at: m.fetched_at, ngn: m.ngn };
    }
    if (failed.length) {
      const cbnDown = failed.find((f) => f.date === "CBN");
      const days = failed.filter((f) => f !== cbnDown);
      const error = [cbnDown && cbnDown.error, days.length && `${days.length} day(s) failed, e.g. ${days[0].date}: ${days[0].error}`].filter(Boolean).join("; ");
      s.ratesSource = { ...(s.ratesSource || { source: "default" }), error, failed_at: new Date().toISOString() };
    }
    else if (fetched.length && s.ratesSource) delete s.ratesSource.error;
    store.save();
    if (fetched.length) console.log(`Rates fetched (NGN: ${cbn ? "CBN" : "Open Exchange Rates"}; others: Open Exchange Rates): ${fetched.length} day(s), ${fetched[0]}..${fetched.at(-1)}`);
    for (const f of failed) console.error(f.date === "CBN" ? `CBN rates: ${f.error}` : `Rate fetch for ${f.date} failed: ${f.error}`);
    return { fetched, failed };
  })().finally(() => (running = null));
  return running;
}
