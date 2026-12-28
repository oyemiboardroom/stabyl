// Daily exchange rates into Business Central (Currency Exchange Rates), one per currency and
// date in every company. Used by `bc:setup --rates` and, in live mode, by the API server, which
// loads each day from the rate history once the day has closed (its end-of-day rates fetched),
// so BC and the console translate at the same rate for every date.
//
// `bc:setup --rates` never overwrites a rate already in BC. The server's automatic load does
// replace a rate that differs from the console's history (a day re-sourced, e.g. NGN moved to
// the CBN rate), so BC holds the same rate as the console for every date. Posted entries are not
// affected: each Stabyl line carries its own LCY amount.
//
// The consolidation company (Stabyl Group) gets the same daily rates when it exists: BC translates
// equity at historical rates from its Currency Exchange Rates (docs/BC-SETUP.md step 2c).
import { COMPANIES, DEFAULT_RATES, GROUP_COMPANY } from "./domain.js";
import { customApiPath, isLive } from "./bcConfig.js";
import { bcCall, resolveCompanies, resolveGroupCompany } from "./bcClient.js";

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
    const perUsd = (code) => (code === "USD" ? 1 : (day[code] ?? DEFAULT_RATES[code]));
    for (const code of Object.keys(DEFAULT_RATES)) {
      if (code === lcy || have.has(`${code}|${date}`)) continue;
      // only where the cross rate can have moved: this currency or the LCY has a rate that day
      if (day[code] == null && day[lcy] == null) continue;
      out.push({ currencyCode: code, startingDate: date, exchangeRateAmount: perUsd(code), relationalExchangeRateAmount: perUsd(lcy) });
    }
  }
  return out;
}

/**
 * Rates a company already has that differ from the history: `have` is a Map of "CODE|date" to
 * { id, exchangeRateAmount, relationalExchangeRateAmount }. Returns { id, body } per rate to
 * replace. Pure.
 */
export function ratesToReplace(lcy, have, days) {
  const out = [];
  for (const date of Object.keys(days).sort()) {
    const day = days[date];
    const perUsd = (code) => (code === "USD" ? 1 : (day[code] ?? DEFAULT_RATES[code]));
    for (const code of Object.keys(DEFAULT_RATES)) {
      const cur = code === lcy ? null : have.get?.(`${code}|${date}`);
      if (!cur) continue;
      const body = { currencyCode: code, startingDate: date, exchangeRateAmount: perUsd(code), relationalExchangeRateAmount: perUsd(lcy) };
      // compare as a cross rate, so 1:1368 and 0.000731:1 count as the same rate
      const want = body.relationalExchangeRateAmount / body.exchangeRateAmount;
      const got = Number(cur.relationalExchangeRateAmount) / Number(cur.exchangeRateAmount);
      if (!(Math.abs(got - want) <= Math.abs(want) * 1e-9)) out.push({ id: cur.id, body });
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

/** Existing exchange rates of one company from `from` on, as a Map of "CODE|date" to the rate. */
export async function existingRates(base, from) {
  const rows = await all(`${base}/exchangeRates?$select=id,currencyCode,startingDate,exchangeRateAmount,relationalExchangeRateAmount${from ? `&$filter=startingDate ge ${from}` : ""}`);
  return new Map(rows.map((r) => [`${r.currencyCode}|${r.startingDate}`, r]));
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
 * companies (and Stabyl Group, when it exists) have it. Concurrent callers share one run.
 * @returns {Promise<{ loaded: string[], added: number, error?: string }>}
 */
export function loadClosedRatesIntoBc(store) {
  if (!isLive()) return Promise.resolve({ loaded: [], added: 0, replaced: 0 });
  running ||= (async () => {
    const state = store.get();
    const dates = daysToLoad(state);
    if (!dates.length) return { loaded: [], added: 0, replaced: 0 };
    const days = Object.fromEntries(dates.map((d) => [d, state.rateHistory[d]]));
    let added = 0;
    let replaced = 0;
    try {
      const ids = await resolveCompanies();
      const targets = COMPANIES.map((c) => ({ lcy: c.lcy, guid: ids[c.id] }));
      const group = await resolveGroupCompany();
      if (group) targets.push({ lcy: GROUP_COMPANY.lcy, guid: group.id });
      for (const c of targets) {
        const base = `${customApiPath()}/companies(${c.guid})`;
        const have = await existingRates(base, dates[0]);
        for (const body of ratesToAdd(c.lcy, have, days)) {
          await bcCall(`${base}/exchangeRates`, { method: "POST", body });
          added++;
        }
        // delete and insert again (not PATCH), so BC's insert trigger keeps the adjustment amounts in step
        for (const { id, body } of ratesToReplace(c.lcy, have, days)) {
          await bcCall(`${base}/exchangeRates(${id})`, { method: "DELETE", headers: { "If-Match": "*" } });
          await bcCall(`${base}/exchangeRates`, { method: "POST", body });
          replaced++;
        }
      }
    } catch (e) {
      const s = store.get();
      s.bcRates = { ...(s.bcRates || {}), last_error: e.message, failed_at: new Date().toISOString() };
      store.save();
      console.error(`Loading daily rates into Business Central failed (${dates.join(", ")}): ${e.message}`);
      return { loaded: [], added, replaced, error: e.message };
    }
    const s = store.get();
    const at = new Date().toISOString();
    s.bcRates = { loaded: { ...(s.bcRates?.loaded || {}), ...Object.fromEntries(dates.map((d) => [d, at])) }, last_run: at };
    store.save();
    console.log(`Daily rates loaded into Business Central: ${dates[0]}${dates.length > 1 ? `..${dates.at(-1)}` : ""} (${added} added, ${replaced} replaced)`);
    return { loaded: dates, added, replaced };
  })().finally(() => (running = null));
  return running;
}
