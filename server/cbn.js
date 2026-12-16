// NGN per USD from the Central Bank of Nigeria: the CBN official rate (central rate of the
// "US DOLLAR" row, derived from the NFEM weighted average), published for business days only.
// This is the NGN benchmark; every other currency comes from Open Exchange Rates (oxr.js).
//
// The feed (the one cbn.gov.ng's own rate page uses) returns the whole series since 2001, about
// 8 MB, so it is downloaded once per sync run.

const cbnUrl = () => (process.env.CBN_RATES_URL || "https://www.cbn.gov.ng/api/GetAllExchangeRates").trim();

/**
 * The CBN's USD/NGN central rate by date.
 * @returns {Promise<Record<string, number>>} { "YYYY-MM-DD": NGN per USD }
 */
export async function fetchCbnUsdNgn() {
  let res;
  try {
    res = await fetch(cbnUrl(), { headers: { "User-Agent": "Mozilla/5.0 (rates sync)", Accept: "application/json" }, signal: AbortSignal.timeout(60000) });
  } catch (e) {
    throw new Error(`CBN rates unreachable: ${e.message}`);
  }
  if (!res.ok) throw new Error(`CBN rates ${res.status}: ${res.statusText}`);
  const rows = await res.json().catch(() => null);
  if (!Array.isArray(rows)) throw new Error("CBN rates: unexpected response (not a list)");
  const series = {};
  for (const r of rows) {
    if (String(r.currency || "").trim().toUpperCase() !== "US DOLLAR") continue;
    const date = String(r.ratedate || "").slice(0, 10);
    const rate = Number(r.centralrate);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && rate > 0) series[date] = rate;
  }
  if (!Object.keys(series).length) throw new Error("CBN rates: no US DOLLAR rows");
  return series;
}

const dow = (date) => new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 Sun .. 6 Sat
const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * The CBN rate for a date: that day's, or the last business day's before it (weekends and
 * holidays carry the rate forward). `final` once nothing more can be published for the date:
 * the CBN has a rate for it or a later day, or it is a weekend whose Friday is published.
 * Pure.
 * @returns {{ rate: number, rate_date: string, final: boolean } | null}
 */
export function cbnNgnOn(series, date) {
  const dates = Object.keys(series || {}).sort();
  const onOrBefore = dates.filter((d) => d <= date).pop();
  if (!onOrBefore) return null;
  const latest = dates.at(-1);
  const wd = dow(date);
  const friday = wd === 6 ? addDays(date, -1) : wd === 0 ? addDays(date, -2) : null;
  const final = latest >= date || (friday != null && onOrBefore === friday);
  return { rate: series[onOrBefore], rate_date: onOrBefore, final };
}

/** The CBN supplies NGN unless CBN_RATES_URL is "off" (then NGN comes from Open Exchange Rates). */
export const cbnEnabled = () => cbnUrl().toLowerCase() !== "off";
