// Augustus National Bank's charges as the pilot agreement's Schedule A sets them, and the deposit
// terms of its General Banking Terms and Conditions (GBTC). Pure: no state, so the postings
// (rules.js), the controls and the self-test all use the same figures.
//
// What the agreement (signed 20 Oct 2026) says:
// - The pilot is sandbox and API testing only. No banking service starts until Augustus has its
//   final approval (OCC, FDIC, Federal Reserve); then Schedule A and the GBTC apply automatically.
//   The console holds that date as augustusLiveFrom (null until the bank confirms it).
// - Two account types: an ordinary deposit account (DDA) in Stabyl Payments' own name, for its own
//   money only (GBTC 1.5, 8.3c: no agency or banking-as-a-service use), and a For-Benefit-Of (FBO)
//   programme for customers' money (Schedule B). The build books the DDA to 10450 and the FBO to 10451.
// - Fees are debited from the account when they fall due (GBTC 5.2), so they post as paid, not accrued.
// - Rail fees are flat per payment; on- and off-ramps (USD ↔ USDC) cost a % of volume in tiers,
//   with a $5 minimum a conversion. The tiers don't say what the volume is measured on: the build
//   prices each conversion on the month's running volume (marginal), to confirm with Augustus (D24).
// - Platform fee $30,000 a month, due from the month after production approval (GBTC 5.4), waived
//   for the first three months (Schedule A note 1).
// - Deposit tiers by the previous month's average Aggregate Daily Balance (ADB): a platform-fee
//   discount, the share of EFFR paid as interest (yield participation) and a month-end discount on
//   rail and conversion fees.
// - Interest (GBTC 2.5): Client Rate = the lesser of yield participation × EFFR and EFFR − 0.25%,
//   never below zero; accrues daily on the ADB, actual/360, no compounding, a day's amount under a
//   cent rounds down to zero; credited monthly in arrears. No interest on USDC.
// - Minimum Deposit Balance $2,000,000 across all accounts: ten calendar days in a row below it and
//   the bank may stop interest and remove discounts (GBTC 5.5).

import { sortedSchedule, termsOn } from "./bridgeFees.js";

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100 + 0;
const num = (v, d = 0) => (v === undefined || v === null || v === "" ? d : Number(v));

// Payment rails Schedule A prices (BOOK: an intra-company or intra-network book transfer, free)
export const AUGUSTUS_RAILS = ["ACH", "ACH_SAMEDAY", "FEDWIRE", "RTP", "FEDNOW", "SWIFT", "ONCHAIN_USDC", "BOOK"];
export const AUGUSTUS_FEE_KINDS = ["RAIL_IN", "RAIL_OUT", "ACH_RETURN", "ONRAMP", "OFFRAMP"];

/**
 * Schedule A, by the date each version takes effect. An entry changes only the terms it names; the
 * others carry forward. The first entry is dated the day the pilot agreement was signed; its fees
 * apply from the day Augustus goes live (augustusLiveFrom on the console).
 */
export const AUGUSTUS_FEE_SCHEDULE = [
  {
    from: "2026-10-20",
    note: "Schedule A of the pilot agreement of 20 Oct 2026 (applies on Augustus's approval)",
    railInUsd: { ACH: 0.5, ACH_SAMEDAY: 1, FEDWIRE: 15, RTP: 2, FEDNOW: 2, SWIFT: 35, ONCHAIN_USDC: 2, BOOK: 0 },
    railOutUsd: { ACH: 0.5, ACH_SAMEDAY: 1, FEDWIRE: 15, RTP: 2, FEDNOW: 2, SWIFT: 35, ONCHAIN_USDC: 2, BOOK: 0 },
    achReturnUsd: 30,
    // A waiver Augustus grants on its rail fees (incoming, outgoing), for as long as the entry is in
    // force: a later entry with the waiver off ends it
    railInWaived: false,
    railOutWaived: false,
    // Whether USDC received on-chain to be off-ramped (A3d) also pays the on-chain incoming rail fee
    // on top of the off-ramp fee. Off: the off-ramp fee alone (the conversion covers the receipt).
    onchainFeeOnOfframp: false,
    // Same tiers for the on-ramp (USD → USDC) and the off-ramp (USDC → USD); upToUsd null = no limit
    conversionTiers: [
      { upToUsd: 10000000, bps: 7 },
      { upToUsd: 25000000, bps: 6 },
      { upToUsd: null, bps: 4 },
    ],
    conversionMinUsd: 5,
    platformFeeUsd: 30000,
    platformWaiverMonths: 3,
    minimumDepositUsd: 2000000,
    minimumBreachDays: 10,
    clientRateSpreadPct: 0.25,
    // By the previous month's average ADB (fromUsd and up)
    depositTiers: [
      { fromUsd: 0, platformDiscountPct: 0, yieldParticipationPct: 0, txnDiscountPct: 0 },
      { fromUsd: 5000000, platformDiscountPct: 50, yieldParticipationPct: 30, txnDiscountPct: 5 },
      { fromUsd: 25000000, platformDiscountPct: 50, yieldParticipationPct: 35, txnDiscountPct: 10 },
      { fromUsd: 50000000, platformDiscountPct: 50, yieldParticipationPct: 40, txnDiscountPct: 15 },
    ],
    // Program fees: the DDA includes one account; the FBO programme charges per virtual account.
    // FBO implementation ($10,000) is waived: both parties signed before 31 Oct 2026 (note 2).
    dda: { implementationUsd: 0, includedAccounts: 1, issuanceUsd: 0, maintenanceUsd: 0, monthlyMinimumUsd: 0 },
    fbo: { implementationUsd: 10000, implementationWaived: true, includedAccounts: 0, issuanceUsd: 2, maintenanceUsd: 1, monthlyMinimumUsd: 0 },
  },
];

/** The Schedule A terms in force on a date. */
export const augustusTermsOn = (date, schedule) => termsOn(date, schedule, AUGUSTUS_FEE_SCHEDULE);
/** Each entry with the terms in force from its date (the console shows and edits these). */
export const augustusScheduleResolved = (schedule) => sortedSchedule(schedule, AUGUSTUS_FEE_SCHEDULE).map((e) => ({ ...augustusTermsOn(e.from, schedule), from: e.from, note: e.note || "" }));

const pct = (bps) => `${num(bps) / 100}%`;
const usdM = (n) => (n >= 1e6 ? `${r2(n / 1e6)}M` : String(r2(n)));

/**
 * A conversion's fee on the tiers, priced marginally on the month's running volume: the part of
 * `usd` that falls in each tier pays that tier's rate, then the minimum applies to the whole.
 * @returns {{ total, parts: { from, to, usd, bps, fee }[], minimum_applied }}
 */
export function conversionFee(t, usd, mtdBefore = 0) {
  const tiers = Array.isArray(t.conversionTiers) && t.conversionTiers.length ? t.conversionTiers : AUGUSTUS_FEE_SCHEDULE[0].conversionTiers;
  let left = num(usd);
  let pos = Math.max(0, num(mtdBefore));
  let lower = 0;
  const parts = [];
  for (const tier of tiers) {
    const upper = tier.upToUsd === null || tier.upToUsd === undefined ? Infinity : num(tier.upToUsd);
    if (left > 0 && pos < upper) {
      const inTier = Math.min(left, upper - pos);
      parts.push({ from: lower, to: upper, usd: r2(inTier), bps: num(tier.bps), fee: (inTier * num(tier.bps)) / 10000 });
      left -= inTier;
      pos += inTier;
    }
    lower = upper;
  }
  const raw = r2(parts.reduce((s, x) => s + x.fee, 0));
  const min = num(t.conversionMinUsd);
  const total = num(usd) > 0 ? Math.max(raw, min) : 0;
  return { total: r2(total), parts: parts.map((x) => ({ ...x, fee: r2(x.fee) })), minimum_applied: num(usd) > 0 && raw < min };
}

/**
 * What Augustus charges on one transaction under Schedule A.
 * kind: RAIL_IN (a payment received on `rail`), RAIL_OUT (a payment sent), ACH_RETURN, ONRAMP
 * (USD → USDC) or OFFRAMP (USDC → USD, priced at mtdUsd, the month's conversion volume before it).
 * @returns {{ total, parts: [label, amount][], kind, rail, terms_from, conversion? }}
 */
export function augustusFeeFor(date, { kind = "RAIL_OUT", rail = "FEDWIRE", usd = 0, mtdUsd = 0, count = 1 } = {}, schedule) {
  const t = augustusTermsOn(date, schedule);
  const K = String(kind).toUpperCase();
  if (!AUGUSTUS_FEE_KINDS.includes(K)) throw new Error(`Augustus fee kind must be ${AUGUSTUS_FEE_KINDS.join(", ")}, not ${kind}`);
  const n = Math.max(1, num(count, 1));
  if (K === "ONRAMP" || K === "OFFRAMP") {
    const c = conversionFee(t, usd, mtdUsd);
    const label = K === "ONRAMP" ? "On-ramp (USD → USDC)" : "Off-ramp (USDC → USD)";
    const parts = c.minimum_applied
      ? [[`${label} minimum USD ${num(t.conversionMinUsd)}`, c.total]]
      : c.parts.map((x) => [`${label} ${pct(x.bps)} (month volume ${usdM(x.from)}–${x.to === Infinity ? "" : usdM(x.to)})`, x.fee]);
    return { total: c.total, parts, kind: K, rail: null, terms_from: t.from, conversion: c };
  }
  if (K === "ACH_RETURN") {
    const total = r2(num(t.achReturnUsd) * n);
    return { total, parts: [[`ACH return${n > 1 ? ` × ${n}` : ""}`, total]], kind: K, rail: "ACH", terms_from: t.from };
  }
  const R = String(rail || "FEDWIRE").toUpperCase();
  if (!AUGUSTUS_RAILS.includes(R)) throw new Error(`payment_rail must be ${AUGUSTUS_RAILS.join(", ")}, not ${rail}`);
  const dir = K === "RAIL_IN" ? "incoming" : "outgoing";
  if (K === "RAIL_IN" ? t.railInWaived : t.railOutWaived) {
    const would = r2(num((K === "RAIL_IN" ? t.railInUsd : t.railOutUsd)?.[R]) * n);
    return { total: 0, parts: would ? [[`${R} ${dir} fee USD ${would} waived (Schedule A from ${t.from})`, 0]] : [], kind: K, rail: R, terms_from: t.from, waived: true };
  }
  const table = K === "RAIL_IN" ? t.railInUsd : t.railOutUsd;
  const total = r2(num(table?.[R]) * n);
  return { total, parts: total ? [[`${R} ${dir} fee${n > 1 ? ` × ${n}` : ""}`, total]] : [], kind: K, rail: R, terms_from: t.from };
}

/** The deposit tier for an average Aggregate Daily Balance (the previous month's). */
export function depositTierFor(avgAdbUsd, t) {
  const tiers = [...(t.depositTiers || AUGUSTUS_FEE_SCHEDULE[0].depositTiers)].sort((a, b) => num(a.fromUsd) - num(b.fromUsd));
  let pick = tiers[0];
  for (const x of tiers) if (num(avgAdbUsd) >= num(x.fromUsd)) pick = x;
  return pick;
}

/** The Client Rate (% a year): the lesser of yield participation × EFFR and EFFR − spread, floored at zero. */
export function clientRatePct(effrPct, yieldParticipationPct, spreadPct = 0.25) {
  const e = num(effrPct);
  if (e <= num(spreadPct)) return 0;
  return Math.max(0, Math.min((num(yieldParticipationPct) / 100) * e, e - num(spreadPct)));
}

/** A day's interest: actual/360, no compounding, rounded down to the cent (under a cent is zero). */
export const dailyInterest = (balanceUsd, ratePct) => Math.max(0, Math.floor(((num(balanceUsd) * num(ratePct)) / 100 / 360) * 100 + 1e-9) / 100);

const periodIndex = (period) => {
  const [y, m] = String(period).split("-").map(Number);
  return y * 12 + (m - 1);
};
const daysIn = (period) => {
  const [y, m] = String(period).split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};

/**
 * The month's platform fee: nothing before `dueFrom` (YYYY-MM, the month after production approval,
 * GBTC 5.4), waived for the first platformWaiverMonths, then the fee less the deposit tier's discount
 * (unless a minimum-balance notice has removed discounts).
 * @returns {{ gross, discount, total, waived, due, note }}
 */
export function platformFeeFor(period, { dueFrom, tier, discountsRemoved = false } = {}, schedule) {
  if (!/^\d{4}-\d{2}$/.test(String(period || ""))) throw new Error("period must be YYYY-MM");
  const t = augustusTermsOn(`${period}-01`, schedule);
  const gross = r2(num(t.platformFeeUsd));
  if (!dueFrom || periodIndex(period) < periodIndex(dueFrom)) return { gross: 0, discount: 0, total: 0, waived: false, due: false, note: dueFrom ? `Platform fee due from ${dueFrom}` : "No production approval yet: no platform fee is due" };
  const month = periodIndex(period) - periodIndex(dueFrom) + 1;
  if (month <= num(t.platformWaiverMonths)) return { gross, discount: 0, total: 0, waived: true, due: true, note: `Waived: month ${month} of ${num(t.platformWaiverMonths)} (Schedule A note 1)` };
  const discountPct = discountsRemoved ? 0 : num(tier?.platformDiscountPct);
  const discount = r2((gross * discountPct) / 100);
  return { gross, discount, total: r2(gross - discount), waived: false, due: true, note: discountPct ? `Deposit tier discount ${discountPct}%` : "Full fee" };
}

/**
 * The month's interest from each day's Aggregate Daily Balance (YYYY-MM-DD → USD) and EFFR
 * (YYYY-MM-DD → %, a day without its own uses the last one before it). A day with no balance counts
 * as zero. Days on or after `stopFrom` (a minimum-balance notice) earn nothing.
 * @returns {{ total, days: { date, adb, effr, rate, interest }[], average_adb }}
 */
export function monthInterest(period, { adbByDay = {}, effrByDay = {}, effrPct, tier, spreadPct = 0.25, stopFrom = null } = {}) {
  const days = daysIn(period);
  const out = [];
  let lastEffr = effrPct ?? null;
  let sum = 0;
  let total = 0;
  for (let d = 1; d <= days; d++) {
    const date = `${period}-${String(d).padStart(2, "0")}`;
    if (effrByDay[date] !== undefined) lastEffr = num(effrByDay[date]);
    const adb = num(adbByDay[date]);
    sum += adb;
    const stopped = stopFrom && date >= stopFrom;
    const rate = stopped || lastEffr === null ? 0 : clientRatePct(lastEffr, tier?.yieldParticipationPct, spreadPct);
    const interest = dailyInterest(adb, rate);
    total += interest;
    out.push({ date, adb, effr: lastEffr, rate: r2(rate * 10000) / 10000, interest });
  }
  return { total: r2(total), days: out, average_adb: r2(sum / days) };
}

/**
 * Days the Aggregate Daily Balance stood below the minimum: the longest run of consecutive days
 * (a day with no balance counts as zero), and the day a run first reached minimumBreachDays.
 * @returns {{ minimum, longest_run, breach_on, days_below }}
 */
export function minimumBalanceRuns(adbByDay, t, { from, to } = {}) {
  const min = num(t.minimumDepositUsd);
  const limit = num(t.minimumBreachDays, 10);
  const dates = Object.keys(adbByDay).sort();
  const start = from || dates[0];
  const end = to || dates[dates.length - 1];
  let run = 0, longest = 0, breachOn = null, below = 0;
  if (!start || !end) return { minimum: min, longest_run: 0, breach_on: null, days_below: 0 };
  for (let d = new Date(`${start}T00:00:00Z`); d <= new Date(`${end}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    const date = d.toISOString().slice(0, 10);
    if (num(adbByDay[date]) < min) {
      run += 1;
      below += 1;
      if (run > longest) longest = run;
      if (run === limit && !breachOn) breachOn = date;
    } else run = 0;
  }
  return { minimum: min, longest_run: longest, breach_on: breachOn, days_below: below };
}

/** The month's FBO programme fees: issuance per account opened, maintenance per account open at month end. */
export function fboAccountFeesFor(period, { opened = 0, openAtMonthEnd = 0 } = {}, schedule) {
  const t = augustusTermsOn(`${period}-01`, schedule);
  const f = t.fbo || {};
  const billable = Math.max(0, num(openAtMonthEnd) - num(f.includedAccounts));
  const issuance = r2(num(opened) * num(f.issuanceUsd));
  const maintenance = r2(billable * num(f.maintenanceUsd));
  return { issuance, maintenance, total: r2(issuance + maintenance) };
}
