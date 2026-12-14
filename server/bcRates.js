// Daily exchange rates into Business Central (Currency Exchange Rates), one per currency and
// date in every company. Used by `bc:setup --rates` and, in live mode, by the API server, which
// loads each day from the rate history once the day has closed (its end-of-day rates fetched),
// so BC and the console translate at the same rate for every date.
//
// BC never has a rate overwritten here: a date that already has a rate keeps it.
import { COMPANIES, DEFAULT_RATES } from "./domain.js";
import { customApiPath, isLive } from "./bcConfig.js";
import { bcCall, resolveCompanies } from "./bcClient.js";

/**
 * Exchange rates a company is missing for the given days. `days` is { date: { ccy: perUsd } }
 * (a day may list only some currencies, e.g. from a CSV); `have` is a Set of "CODE|date".
 * Each rate is relative to the company's LCY on the same date, so an NGN company gets
 * USD = NGN per USD that day. Pure.
 */
export function ratesToAdd(lcy, have, days) {
  const out = [];
  for (const date of Object.keys(days).sort()) {
    const day = days[date];
    const perUsd = (code) => (code === "USD" ? 1 : day[code] ?? DEFAULT_RATES[code]);
    for (const code of Object.keys(DEFAULT_RATES)) {
      if (code === lcy || have.has(`${code}|${date}`)) continue;
      // only where the cross rate can have moved: this currency or the LCY has a rate that day
      if (day[code] == null && day[lcy] == null) continue;
      out.push({ currencyCode: code, startingDate: date, exchangeRateAmount: perUsd(code), relationalExchangeRateAmount: perUsd(lcy) });
    }
  }
  return out;
}

async function all(path) {
  const rows = [];
  let next = path;
  while (next) {
    const data = await bcCall(next);
    rows.push(...(data.value || []));
    next = data["@odata.nextLink"];
  }
  return rows;
}

/** Existing exchange rates of one company from `from` on, as a Set of "CODE|date". */
export async function existingRates(base, from) {
  const rows = await all(`${base}/exchangeRates?$select=currencyCode,startingDate${from ? `&$filter=startingDate ge ${from}` : ""}`);
  return new Set(rows.map((r) => `${r.currencyCode}|${r.startingDate}`));
}

const today = () => new Date().toISOString().slice(0, 10);

/** Closed days in the rate history not yet loaded into BC: end-of-day or manual rates, before today. */
export function daysToLoad(state) {
  const meta = state.rateHistoryMeta || {};
  const loaded = state.bcRates?.loaded || {};
  return Object.keys(state.rateHistory || {})
    .filter((d) => d < today() && ["historical", "manual"].includes(meta[d]?.source) && !loaded[d])
    .sort();
}

let running = null;

/**
 * Load every closed day not yet in BC (live mode only). A day counts as loaded once all three
 * companies have it. Concurrent callers share one run.
 * @returns {Promise<{ loaded: string[], added: number, error?: string }>}
 */
export function loadClosedRatesIntoBc(store) {
  if (!isLive()) return Promise.resolve({ loaded: [], added: 0 });
  running ||= (async () => {
    const state = store.get();
    const dates = daysToLoad(state);
    if (!dates.length) return { loaded: [], added: 0 };
    const days = Object.fromEntries(dates.map((d) => [d, state.rateHistory[d]]));
    let added = 0;
    try {
      const ids = await resolveCompanies();
      for (const c of COMPANIES) {
        const base = `${customApiPath()}/companies(${ids[c.id]})`;
        const have = await existingRates(base, dates[0]);
        for (const body of ratesToAdd(c.lcy, have, days)) {
          await bcCall(`${base}/exchangeRates`, { method: "POST", body });
          added++;
        }
      }
    } catch (e) {
      const s = store.get();
      s.bcRates = { ...(s.bcRates || {}), last_error: e.message, failed_at: new Date().toISOString() };
      store.save();
      console.error(`Loading daily rates into Business Central failed (${dates.join(", ")}): ${e.message}`);
      return { loaded: [], added, error: e.message };
    }
    const s = store.get();
    const at = new Date().toISOString();
    s.bcRates = { loaded: { ...(s.bcRates?.loaded || {}), ...Object.fromEntries(dates.map((d) => [d, at])) }, last_run: at };
    store.save();
    console.log(`Daily rates loaded into Business Central: ${dates[0]}${dates.length > 1 ? `..${dates.at(-1)}` : ""} (${added} rate${added === 1 ? "" : "s"} added)`);
    return { loaded: dates, added };
  })().finally(() => (running = null));
  return running;
}
