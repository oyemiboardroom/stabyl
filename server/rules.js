// Posting rules: one per platform event. Each rule turns an event payload into
// balanced journal documents per BC company, following the Stabyl posting guides.
// Amounts are in the transaction currency; the engine translates to each
// company's LCY (BC daily rate unless the line carries a deal rate in `fx`).

import { BRIDGE_REWARDS_END, CLIENT_MONEY_ACCOUNTS, IC, OTC_RECEIVING, WALLET_BY_ASSET } from "./domain.js";
import { BRIDGE_FEE_SCHEDULE, BRIDGE_RAILS, bridgeFeeFor, bridgeMinimumFor, invoiceLineKey, normaliseInvoice } from "./bridgeFees.js";

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = (v, d = 0) => (v === undefined || v === null || v === "" ? d : Number(v));
const hasRate = (p) => p.rate !== undefined && p.rate !== null && p.rate !== "";
// The desk / LP quote and the rate a fill executed at. Renamed from quoted_rate / actual_rate:
// new events are renamed on arrival (service.js normaliseEvent); journals stored before keep the
// old names, so reads take either.
const pick = (p, k, old) => (p?.[k] !== undefined && p?.[k] !== null && p?.[k] !== "" ? p[k] : p?.[old]);
export const quotedBuy = (p) => pick(p, "quoted_buy_rate", "quoted_rate");
export const actualBuy = (p) => pick(p, "actual_buy_rate", "actual_rate");
// The client's rate (what the client buys USD at), renamed from client_rate the same way
export const clientSell = (p) => pick(p, "client_sell_rate", "client_rate");

// Line helper
const L = (account, side, currency, amount, dims = {}, description = "", opts = {}) => ({
  account,
  side,
  currency,
  amount: r2(amount),
  dims,
  description,
  ...opts,
});

const walletFor = (asset) => {
  const w = WALLET_BY_ASSET[asset];
  if (!w) throw new Error(`No DFNS wallet account for asset ${asset}`);
  return w;
};
// A deposit lands in the DFNS hot wallet; treasury_amount of it is swept on to the treasury wallet
// (WALLET = TREASURY), still client money. At most `max` (what the client's deposit left in the hot
// wallet).
const treasuryShare = (p, asset, max) => {
  const amt = r2(num(p.treasury_amount));
  if (!(amt >= 0)) throw new Error("treasury_amount must be zero or more");
  if (amt > max + 0.005) throw new Error(`treasury_amount ${amt} is more than the ${max} ${asset} the deposit left in the hot wallet`);
  if (!amt) return [];
  const w = walletFor(asset);
  return [
    L(w, "D", asset, amt, { HOLDER: "CLIENT", ASSET: asset, WALLET: "TREASURY" }, "Share swept to the treasury wallet"),
    L(w, "C", asset, amt, { HOLDER: "CLIENT", ASSET: asset, WALLET: "HOT" }, "Out of the hot wallet to treasury"),
  ];
};

// OTC charges set on the console (Accounts → Rates & BC → OTC charges). A value sent in an event's
// payload overrides them for that event. Rules read them through ctx.charges; without one (the
// self-test, a bare buildJournal) they use these defaults.
export const OTC_CHARGE_DEFAULTS = {
  // KongaPay NGN payout fee, by the date it starts: NGN 50, NGN 250 from 1 Jan 2027
  kongapayFeeSchedule: [
    { from: "2026-01-01", amount_ngn: 50 },
    { from: "2027-01-01", amount_ngn: 250 },
  ],
  kongapayFeeMarkupPct: 0, // Settyl's markup when it recharges the fee to Stabyl Payments (A1, B1, P2, C2R)
  costOfFundsMarkupPct: 5, // P7: transfer-pricing markup on facility interest (D10)
  serviceFeeMonthlyNgn: 1250000, // C5: Settyl's monthly settlement service fee
  cancellationFeeNgn: 25000, // C2R CANCELLED: the fee kept when a client cancels, if cancellation_fee_ngn is left out
  facilityRatePct: 27, // P6: KongaPay facility interest, % a year, actual/365
  // Bridge order form, by the date each amendment took effect (bridgeFees.js): orchestration (OUSD
  // credited in full), SWIFT %, a flat fee per rail, virtual-account %, the monthly minimum. Payouts
  // (A4–A5, W2, R1, R2) and VA deposits (D6) accrue it; the Bridge control checks against it.
  bridgeFeeSchedule: BRIDGE_FEE_SCHEDULE,
  // Stabyl Pro and cNGN (Accounts → Rates & BC → Pro and cNGN charges)
  multigate: { GHS: { payinPct: 0.3, payoutFee: 10 }, XOF: { payinPct: 0.25, payoutFee: 1100 } }, // pay-in % of the gross; flat payout fee in the asset
  cngnDepositFeeBps: 2, // CD1–CD2: client cNGN deposit fee
  cngnWithdrawalFeeBps: 0, // CD3: none until open decision C4 confirms one
  vantageRatePct: 9, // V2: Vantage incentive, % a year on the end-of-day cNGN balance, actual/365
  polytopeRebateBps: 2, // PR1: Polytope rebate on qualifying volume
  onrampDeveloperFeeBps: 15, // D6: Stabyl's developer fee kept on a Bridge on-ramp (40260) when the payload sends none
  bridgeFloatMinUsd: 0, // Warn when a payout from Bridge leaves Stabyl's own USD there (10330, HOLDER = OWN) below this
  mercuryPayoutFeeUsd: 0, // B2-Inc payout and an R2 re-send on B-Inc: Mercury's fee per payout, recharged to Stabyl Payments at cost
  creditTermsHours: 48, // Stabyl Pro: a credit-backed order is due this long after it executes; then Stabyl closes it out at spot (T7)
  creditDefaultFeePct: 1, // T7 at spot: the default fee, % of what's unpaid, charged to the defaulting client (40270)
  proTradingFeeBps: 5, // T1: an external client's trading fee on a match, bps of the asset it receives, unless the client has its own rate (Clients)
};
const chargesOf = (ctx) => ({ ...OTC_CHARGE_DEFAULTS, ...(ctx?.charges || {}) });
// KongaPay NGN payout fee on a date: the latest schedule entry starting on or before it
export const kongapayPayoutFee = (date, schedule = OTC_CHARGE_DEFAULTS.kongapayFeeSchedule) => {
  const due = [...schedule].filter((e) => String(e.from) <= String(date)).sort((a, b) => String(b.from).localeCompare(String(a.from)))[0];
  return due ? num(due.amount_ngn) : 0;
};
// Stabyl's developer fee on a Bridge on-ramp: developer_fee as sent, else developer_fee_bps (or the
// console's onrampDeveloperFeeBps) of the USD deposited
const devFeeOf = (p, ctx, usd) => (p.developer_fee !== undefined && p.developer_fee !== null && p.developer_fee !== "" ? r2(num(p.developer_fee)) : r2((usd * num(p.developer_fee_bps, num(chargesOf(ctx).onrampDeveloperFeeBps))) / 10000));
const facilityRateOf = (p, ctx) => num(p.rate_pa, num(chargesOf(ctx).facilityRatePct) / 100);
const bridgeScheduleOf = (ctx) => (Array.isArray(ctx?.charges?.bridgeFeeSchedule) && ctx.charges.bridgeFeeSchedule.length ? ctx.charges.bridgeFeeSchedule : BRIDGE_FEE_SCHEDULE);
const kongapayFeeOn = (ctx) => kongapayPayoutFee(ctx.valueDate, chargesOf(ctx).kongapayFeeSchedule);

// Post an NGN line in Stabyl Payments (USD LCY) on an account that carries an NGN balance
// (21010, 13013, 11010, 10310). When the line reduces the open balance it posts at the rate that
// balance was booked at (its carrying rate: LCY ÷ NGN from the ledger, average cost), not today's
// daily rate: C2 may have been booked on T−1, or at a daily rate that has since been reloaded.
// The account then clears in USD when it clears in NGN; clearing the whole balance takes the
// whole LCY. The difference from the line's value (`rate`: the deal rate, or null for the BC daily
// rate) is realised FX, posted to 79010. A line that adds to the balance just posts at its value.
const SP = "STABYL-PAY";
// opts.fxDims: dimensions for the 79010 line (a document whose common dimensions don't carry CORRIDOR)
// Narration figures: amounts with thousands separators, rates as they are (up to 4 decimals)
const fmtAmt = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
const fmtRate = (n) => String(Math.round(Number(n) * 10000) / 10000);
// The rate a relief or receivable line was carried at: currency ÷ its LCY (2 decimals: LCY is in cents)
const rateOf = (amount, lcy) => (lcy ? String(Math.round((amount / lcy) * 100) / 100) : "?");
// opts.currency: the line's currency (NGN unless given; EUR / GBP for a corridor's payout lines)
const relieve = (ctx, account, side, amountNgn, rate, dims = {}, description = "", { fxDims = {}, currency = "NGN", ...opts } = {}) => {
  const amt = r2(amountNgn);
  const valueRate = rate || ctx.rate(currency) / ctx.rate("USD");
  const valueLcy = r2(amt / valueRate);
  const valueOpts = rate ? { fx: { [currency]: rate } } : {};
  const bal = ctx.book(SP, account, currency);
  const opposing = bal && ((side === "D" && bal.fcy < -0.005) || (side === "C" && bal.fcy > 0.005)) && bal.lcy / bal.fcy > 0;
  if (!opposing) return [L(account, side, currency, amt, dims, description, { ...opts, ...valueOpts })];
  const open = Math.abs(bal.fcy);
  const openLcy = Math.abs(bal.lcy);
  const bookLcy = amt >= open - 0.005 ? r2(openLcy + Math.max(0, amt - open) / valueRate) : r2((amt * openLcy) / open);
  const lines = [L(account, side, currency, amt, dims, description, { ...opts, lcy: bookLcy, rate_source: "book rate" })];
  const diff = r2(valueLcy - bookLcy);
  // NGN amount at today's (deal or daily) rate vs the rate it was booked at
  if (diff) lines.push(L("79010", diff > 0 ? side : side === "D" ? "C" : "D", "USD", Math.abs(diff), fxDims, `Realised FX on ${account}: ${currency} ${fmtAmt(amt)} @ ${fmtRate(valueRate)} (${rate ? "deal" : "daily"}) vs @ ${rateOf(amt, bookLcy)} (book)`));
  return lines;
};

// Split an amount by ROUTE and CORRIDOR for P&L lines (C5, P6). `allocations` is optional:
// [{ route, corridor, amount_ngn }]; without it the whole amount goes to the payload's route/corridor.
const allocate = (p, amountField) => {
  const rows = Array.isArray(p.allocations) && p.allocations.length ? p.allocations : [{ route: p.route, corridor: p.corridor, [amountField]: p[amountField] }];
  return rows.map((a) => ({ route: a.route, corridor: a.corridor, amount: r2(num(a[amountField])) }));
};

// IC recharge from Settyl to Stabyl Payments in NGN (C5 service fee, P6 cost of funds).
// Settyl: Dr 13012 Due To – Stabyl Payments / Cr income. Stabyl Payments: Dr expense at the BC
// daily rate / Cr 13013 Due From – Settyl (relieved at its book rate when it reduces the balance).
const icRecharge = (ctx, rows, incomeAcct, expenseAcct, label) => {
  const total = r2(rows.reduce((s, a) => s + a.amount, 0));
  const dims = (a) => ({ ROUTE: a.route, CORRIDOR: a.corridor });
  return {
    total,
    documents: [
      {
        company: "SETTYL",
        lines: [
          L(IC.DUE_TO[SP], "D", "NGN", total, {}, `IC – ${label}`, { ic_partner: SP }),
          ...rows.map((a) => L(incomeAcct, "C", "NGN", a.amount, { CORRIDOR: a.corridor }, label)),
        ],
      },
      {
        company: SP,
        lines: [
          ...rows.map((a) => L(expenseAcct, "D", "NGN", a.amount, dims(a), label)),
          // 79010 on the relief takes the corridor carrying most of the recharge
          ...relieve(ctx, IC.DUE_FROM.SETTYL, "C", total, null, {}, "IC – Settyl", { ic_partner: "SETTYL", fxDims: { CORRIDOR: mainCorridor(rows) } }),
        ],
      },
    ],
  };
};
// Split an amount across [{ route, corridor, principal_ngn }] in proportion to principal; the
// rounding remainder goes to the largest row, so the rows add up to the amount exactly.
const splitByWeight = (rows, amount) => {
  const weight = rows.reduce((s, a) => s + num(a.principal_ngn), 0);
  if (!(weight > 0)) throw new Error("allocations' principal_ngn must add up to more than zero");
  const out = rows.map((a) => ({ route: a.route, corridor: a.corridor, amount: r2((amount * num(a.principal_ngn)) / weight) }));
  const diff = r2(amount - out.reduce((s, a) => s + a.amount, 0));
  if (diff) out.reduce((m, a) => (a.amount > m.amount ? a : m)).amount = r2(out.reduce((m, a) => (a.amount > m.amount ? a : m)).amount + diff);
  return out;
};
const mainCorridor = (rows) => {
  const by = {};
  for (const a of rows) if (a.corridor) by[a.corridor] = (by[a.corridor] || 0) + a.amount;
  return Object.entries(by).sort((x, y) => y[1] - x[1])[0]?.[0];
};

// Stabyl Payments' side of A1 (desk funded) and B1 (LP paid in naira); P2 reuses both.
const deskFundedSP = (ctx, p) => [
  L("10310", "D", "NGN", num(p.amount_ngn), {}, "Desk NGN on Stabyl Pro", { fx: { NGN: num(p.rate) } }),
  ...relieve(ctx, IC.DUE_FROM.SETTYL, "C", num(p.amount_ngn), num(p.rate), {}, "IC – Settyl", { ic_partner: "SETTYL" }),
];
// USD the LP owes for naira paid at the deal rate: amount_ngn ÷ rate. A usd_due sent by the
// platform must agree to the cent, or the document wouldn't balance at the deal rate.
// C3's trade economics, shared with the steps that settle it (A1 / B1 / C4 take their amounts
// from the linked C3): USD owed (floor at the client rate; a batch sends Σ usd_owed), NGN paid to
// the desk / LP at the actual rate, and the margin left for C4.
export function c3Economics(p) {
  const principal = num(p.principal_ngn);
  const fee = num(p.fee_ngn);
  const usdOwed = p.usd_owed != null && p.usd_owed !== "" ? r2(p.usd_owed) : floorCents(principal / num(clientSell(p)));
  const ngnPaid = r2(usdOwed * num(actualBuy(p)));
  const spread = r2(principal - usdOwed * num(quotedBuy(p)));
  const variance = r2(usdOwed * (num(actualBuy(p)) - num(quotedBuy(p))));
  return { principal, fee, usdOwed, ngnPaid, spread, variance, margin: r2(principal + fee - ngnPaid) };
}
// USD the beneficiary is owed at a rate lock (C1): the same floor as C1's memo and C3
// Round down to the cent; the epsilon keeps an exact quotient (9896549.25 ÷ 1435 = 6896.55) from
// flooring a cent short on floating-point noise
const floorCents = (n) => Math.floor(n * 100 + 1e-6) / 100;
export const lockUsdOwed = (lock) => floorCents(num(lock.principal_ngn) / num(clientSell(lock)));
// C1: the naira principal for a destination amount at the client rate, rounded UP to the kobo so
// the USD owed (principal ÷ rate, rounded down) gives the destination amount back
export const principalFor = (dest, rate) => Math.ceil(num(dest) * num(rate) * 100 - 1e-6) / 100;
// A reversed corridor's source currency (USD-NGN → USD): the client pays it in and is paid naira;
// null when the client pays naira in (NGN-USD)
// A USDT off-ramp (USDT-USD) is neither: the client sends USDT, the beneficiary is paid USD (O1, O2)
export const OFFRAMP_CORRIDOR = "USDT-USD";
export const isOfframp = (corridor) => String(corridor || "") === OFFRAMP_CORRIDOR;
// An off-ramp's terms: the beneficiary's USD, the fee on top (fee_pct of it, to the cent) and the USDT due
export const offrampTerms = (p) => {
  const destination = r2(num(p.destination_amount));
  if (!(destination > 0)) throw new Error("destination_amount (the USD the beneficiary gets) must be more than 0");
  const pct = num(p.fee_pct);
  if (pct < 0 || pct >= 100) throw new Error("fee_pct must be from 0 up to 100 (e.g. 0.24 for 0.24%)");
  const fee = p.fee_usd !== undefined && p.fee_usd !== null && p.fee_usd !== "" ? r2(num(p.fee_usd)) : r2((destination * pct) / 100);
  return { destination, pct, fee, due: r2(destination + fee) };
};
export const srcCurrency = (corridor) => {
  if (isOfframp(corridor)) return null;
  const from = String(corridor || "NGN-USD").split("-")[0];
  return from && from !== "NGN" ? from : null;
};
// C1 on a reversed corridor: the naira the client is paid for its source amount, rounded DOWN to
// the kobo (Stabyl pays it)
export const principalForSource = (src, rate) => Math.floor(num(src) * num(rate) * 100 + 1e-6) / 100;
// The corridor's destination currency (NGN-USD → USD); null when it pays out naira (USD-NGN)
export const destCurrency = (corridor) => {
  const to = String(corridor || "NGN-USD").split("-")[1];
  return to && to !== "NGN" ? to : null;
};
// The currency the beneficiary is paid in (NGN-EUR → EUR; USD when not given)
const payCcy = (p) => destCurrency(p?.corridor) || "USD";
// Where a corridor's payout is owed (C3 → B2) and what the LP owes for it (B1 → B2), by that currency
export const PAYOUT_PAYABLE = { USD: "21020", EUR: "21022", GBP: "21023" };
export const LP_RECEIVABLE = { USD: "11510", EUR: "11511", GBP: "11512" };
const payAcct = (p) => {
  const a = PAYOUT_PAYABLE[payCcy(p)];
  if (!a) throw new Error(`${p.corridor}: no payout payable account for ${payCcy(p)}`);
  return a;
};
const lpAcct = (p) => {
  const a = LP_RECEIVABLE[payCcy(p)];
  if (!a) throw new Error(`${p.corridor}: no LP receivable account for ${payCcy(p)}`);
  return a;
};
// A EUR or GBP corridor is paid out by an LP in that currency: route B-direct only (route A pays
// USD from stablecoins; IFX and Mercury hold USD)
const checkPayRoute = (p) => {
  const ccy = payCcy(p);
  if (ccy !== "USD" && p.route && p.route !== "B-DIRECT") throw new Error(`${p.corridor} pays out ${ccy} through an LP: route must be B-DIRECT, not ${p.route}`);
};
// A deal rate is naira per unit of the payout currency (1685 NGN per EUR). Stabyl Payments' LCY is
// USD, so for EUR / GBP the naira is translated through that day's rate for the currency:
// NGN per USD = NGN per EUR × EUR per USD. USD corridors keep the rate as it is.
const lcyRate = (p, ctx, rate) => {
  const ccy = payCcy(p);
  if (ccy === "USD" || !(num(rate) > 0)) return rate;
  return num(rate) * (ctx.rate(ccy) / ctx.rate("USD"));
};
// A line in the payout currency: USD as it is; EUR / GBP through relieve(), so a line that clears
// the balance (B2) takes the rate it was booked at (C3, B1) and the difference goes to 79010
const payLine = (p, ctx, account, side, amount, dims, description, opts = {}) => {
  const ccy = payCcy(p);
  if (ccy === "USD") return [L(account, side, "USD", amount, dims, description, opts)];
  if (!ctx) throw new Error(`${p.corridor}: a ${ccy} line needs the day's rates`);
  return relieve(ctx, account, side, amount, null, dims, description, { ...opts, currency: ccy });
};
// The payout's 21020 debit, by client like the C3's credit: payout_split (set by the server from
// the trade's C3) is [{ client_id, trade_id, usd }]; without it, one line
// EUR / GBP corridors post to 21022 / 21023 in that currency (ctx needed for the rate).
const payoutDebit = (p, usd, description, ctx = null) =>
  checkPayRoute(p) ??
  (Array.isArray(p.payout_split) && p.payout_split.length
    ? p.payout_split.flatMap((s) => payLine(p, ctx, payAcct(p), "D", r2(num(s.usd)), s.client_id ? { CUSTOMER: s.client_id } : {}, p.payout_split.length > 1 ? `${description} – ${s.trade_id || s.client_id}` : description))
    : payLine(p, ctx, payAcct(p), "D", usd, {}, description));

// Where Settyl received a client's naira (C2, P3): received_into, KONGAPAY (10130) when left out
export const RECEIVED_INTO = Object.keys(OTC_RECEIVING);
export function receivedInto(p) {
  const k = p?.received_into === undefined || p?.received_into === null || p?.received_into === "" ? "KONGAPAY" : String(p.received_into).trim().toUpperCase();
  if (!OTC_RECEIVING[k]) throw new Error(`received_into must be ${RECEIVED_INTO.join(", ")}, not ${p.received_into}`);
  return { key: k, ...OTC_RECEIVING[k] };
}

// OTC exceptions (guide §10)
const REFUND_REASONS = { CANCELLED: "Client cancelled before execution", UNFILLED: "Unfilled rest of a partial fill", EXCESS: "Deposit above the trade" };
// Where a route's USD payout is paid from, and comes back to when it fails: [account, RAIL, fee account]
const PAYOUT_LEG = { A: ["10330", "BRIDGE", "50130"], "A/BANK": ["10450", "AUGUSTUS", "50110"], "A/LP": ["11510", null, "50120"], "B-DIRECT": ["11510", null, "50120"], "B-VIA": ["10350", "IFX", "50110"] };
// Route A settles one of three ways (variant, on the C3; ROUTE stays A in BC):
//   BRIDGE (default): USDT → USDC → OUSD → Bridge off-ramp and payout (A3a, A3b, A3c, A4–A5)
//   BANK: USDC → Augustus FBO (10450), which off-ramps and pays the beneficiary (A3D, A4B)
//   LP: USDT → an external LP, which pays the beneficiary in USD (A3L, then B2-direct)
export const ROUTE_A_VARIANTS = ["BRIDGE", "BANK", "LP"];
export const variantOf = (p) => (String(p?.route || "") === "A" ? String(p?.variant || "BRIDGE").toUpperCase() : null);
const VARIANT_LABEL = { BRIDGE: "Bridge", BANK: "Augustus", LP: "external LP" };
// Checks a C3's variant against its route and rail; returns the variant (null off route A)
export function checkVariant(p) {
  const sent = p.variant === undefined || p.variant === null || p.variant === "" ? null : String(p.variant).toUpperCase();
  if (String(p.route || "") !== "A") {
    if (sent && sent !== "BRIDGE") throw new Error(`variant ${sent} is for route A only; route ${p.route} has none`);
    return null;
  }
  const v = sent || "BRIDGE";
  if (!ROUTE_A_VARIANTS.includes(v)) throw new Error(`variant must be ${ROUTE_A_VARIANTS.join(", ")}`);
  if (v === "LP" && !/^LP\d{2}$/.test(String(p.rail || ""))) throw new Error("Route A variant LP needs rail = the LP's code (LP01…LP99)");
  if (v === "BANK" && p.rail && p.rail !== "AUGUSTUS") throw new Error(`Route A variant BANK pays through Augustus: rail must be AUGUSTUS, not ${p.rail}`);
  // No variant means BRIDGE: an LP's rail there is almost always a missed variant LP
  if (v === "BRIDGE" && /^LP\d{2}$/.test(String(p.rail || ""))) throw new Error(`rail ${p.rail} is an LP: use variant LP, or the Bridge rail`);
  return v;
}
// R1 (dir "returned": 21020 opens again) and R2 (dir "paid": 21020 clears again) for one route.
// B-Inc runs through Stabyl, Inc.'s Mercury account and the intercompany accounts, as B2-Inc does.
const payoutLeg = (p, usd, dir, description, feeUsd = 0, ctx = null) => {
  const back = dir === "returned";
  if (!(usd > 0)) throw new Error("usd_amount must be positive");
  checkPayRoute(p);
  const split = Array.isArray(p.payout_split) && p.payout_split.length ? p.payout_split : null;
  const payable = back
    ? split
      ? split.flatMap((s) => payLine(p, ctx, payAcct(p), "C", r2(num(s.usd)), s.client_id ? { CUSTOMER: s.client_id } : {}, split.length > 1 ? `${description} – ${s.trade_id || s.client_id}` : description))
      : payLine(p, ctx, payAcct(p), "C", usd, p.client_id ? { CUSTOMER: p.client_id } : {}, description)
    : payoutDebit(p, usd, description, ctx);
  if (p.route === "B-INC") {
    // A re-send (R2) pays Mercury's fee again: fee_usd, else mercury_fee_usd, else the console's
    const m = back ? mercuryRecharge(0) : mercuryRecharge(mercuryFeeOf(p, ctx, p.fee_usd !== undefined && p.fee_usd !== null && p.fee_usd !== "" ? p.fee_usd : undefined));
    return {
      rail: "MERCURY",
      documents: [
        {
          company: "STABYL-INC",
          lines: [
            L("10510", back ? "D" : "C", "USD", usd, { HOLDER: "OWN" }, back ? "Returned payout into Mercury" : description),
            L(IC.DUE_TO[SP], back ? "C" : "D", "USD", usd, {}, "IC – Stabyl Payments", { ic_partner: SP }),
            ...m.inc,
          ],
        },
        { company: SP, lines: [L(IC.DUE_FROM["STABYL-INC"], back ? "D" : "C", "USD", usd, {}, "IC – Stabyl, Inc. (Mercury)", { ic_partner: "STABYL-INC" }), ...payable, ...m.sp] },
      ],
      memo: m.memo,
    };
  }
  const v = variantOf(p);
  const leg = PAYOUT_LEG[v && v !== "BRIDGE" ? `A/${v}` : p.route];
  if (!leg) throw new Error("route must be A, B-DIRECT, B-VIA or B-INC");
  const [account, fixedRail, feeAccount] = leg;
  const rail = fixedRail || p.lp_code;
  if (!rail) throw new Error(`${v === "LP" ? "Route A (LP)" : "Route B-direct"} needs lp_code (the LP that made the payout)`);
  const holder = account === "11510" ? {} : { HOLDER: "OWN" };
  const legLines = account === "11510"
    ? payLine(p, ctx, lpAcct(p), back ? "D" : "C", usd, holder, back ? `${rail} owes the returned payout again` : description)
    : [L(account, back ? "D" : "C", "USD", usd, holder, back ? "Returned payout" : description)];
  const lines = [...payable, ...legLines];
  // Bridge bills a return ($50) and a re-sent payout's rail fee monthly: accrued to 20120, like A4–A5.
  // A re-send pays USD already at Bridge, so it has no orchestration. fee_usd overrides it.
  if (rail === "BRIDGE" && ctx) {
    const fee = back
      ? bridgeAccrual({ bridge_fee_usd: p.return_fee_usd }, ctx, { kind: "RETURN" })
      : bridgeAccrual({ bridge_fee_usd: p.fee_usd }, ctx, { kind: "PAYOUT", rail: paymentRailOf(p), usd, orchestrated: false });
    return { rail, documents: [{ company: SP, lines: [...lines, ...bridgeFeeLines(fee, {}, back ? "Bridge wire return fee" : "Bridge fee on the re-sent payout")] }], fee };
  }
  if (feeUsd > 0)
    lines.push(
      L(feeAccount, "D", "USD", feeUsd, {}, `${rail} fee on the re-sent payout`),
      account === "11510" ? L("21510", "C", "USD", feeUsd, {}, "LP fee payable") : L(account, "C", "USD", feeUsd, holder, `${rail} fee`),
    );
  return { rail, documents: [{ company: SP, lines }] };
};

// Top-ups on a trade: 1 → "", 2 → "B", 3 → "C"…
const seqLetter = (n) => (Number(n) > 1 ? String.fromCharCode(64 + Number(n)) : "");

const usdDueOf = (p) => {
  const derived = r2(num(p.amount_ngn) / num(p.rate));
  if (p.usd_due !== undefined && p.usd_due !== null && p.usd_due !== "" && Math.abs(num(p.usd_due) - derived) > 0.01)
    throw new Error(`usd_due ${num(p.usd_due).toFixed(2)} doesn't match amount_ngn ÷ rate = ${derived.toFixed(2)}; leave usd_due out to derive it`);
  return derived;
};
// EUR / GBP: the LP owes that currency (11511 / 11512) at the day's rate; the naira is translated
// to USD through it (lcyRate), so the lines balance
const lpFundedSP = (ctx, p) => {
  checkPayRoute(p);
  return [
    ...payLine(p, ctx, lpAcct(p), "D", usdDueOf(p), {}, `${payCcy(p)} due from ${p.lp_code}`),
    ...relieve(ctx, IC.DUE_FROM.SETTYL, "C", num(p.amount_ngn), lcyRate(p, ctx, num(p.rate)), {}, "IC – Settyl", { ic_partner: "SETTYL" }),
  ];
};
const usdDueMemo = (p) => [`${payCcy(p)} due from LP (amount_ngn ÷ rate)`, usdDueOf(p), payCcy(p)];
// KongaPay's payout fee when Settyl pays out naira for a trade: to the desk or an LP (A1, B1, P2)
// or back to the client (C2R). Settyl pays it from its own money (10131) on Stabyl Payments' behalf
// and recharges it in the same journal, plus the console's markup (kongapayFeeMarkupPct, to 40510):
// Settyl Dr 13011 Due From – Stabyl Payments / Cr 10131 (fee), Cr 40510 (markup); Stabyl Payments
// Dr 50110 (RAIL = KONGAPAY) / Cr 13014 Due To – Settyl, at the daily rate. The recharge is a payable
// of its own, kept off 13013 / 13012: those carry the trade's naira, and C4 remits the margin from
// what is open there. kongapay_fee_ngn and kongapay_fee_markup_pct in the payload override the
// console; a fee of 0 posts nothing.
const kongapayRecharge = (p, ctx) => {
  const kp = r2(num(p.kongapay_fee_ngn, kongapayFeeOn(ctx)));
  if (!(kp > 0)) return { settyl: [], sp: [], memo: [] };
  const pct = num(p.kongapay_fee_markup_pct, chargesOf(ctx).kongapayFeeMarkupPct);
  const markup = r2((kp * pct) / 100);
  const total = r2(kp + markup);
  const label = "KongaPay payout fee recharged";
  return {
    settyl: [
      L(IC.DUE_FROM[SP], "D", "NGN", total, {}, `IC – ${label}`, { ic_partner: SP }),
      L("10131", "C", "NGN", kp, { HOLDER: "OWN" }, "KongaPay payout fee"),
      ...(markup ? [L("40510", "C", "NGN", markup, {}, `Markup on KongaPay payout fee (${pct}%)`)] : []),
    ],
    sp: [
      L("50110", "D", "NGN", total, { RAIL: "KONGAPAY" }, label),
      L(IC.DUE_TO.SETTYL, "C", "NGN", total, {}, "IC – Settyl (KongaPay fee)", { ic_partner: "SETTYL" }),
    ],
    memo: [["KongaPay payout fee", kp, "NGN"], ...(markup ? [[`Markup (${pct}%)`, markup, "NGN"]] : []), ["Recharged to Stabyl Payments", total, "NGN"]],
  };
};

// Mercury's fee on a payout Stabyl, Inc. makes for Stabyl Payments (B2-Inc payout, R2 re-send on
// B-Inc). Stabyl, Inc. pays it from Mercury and recharges it at cost in the same journal: Stabyl,
// Inc. Dr 13011 Due From – Stabyl Payments / Cr 10510; Stabyl Payments Dr 50110 (RAIL = MERCURY) /
// Cr 13016 Due To – Stabyl, Inc. The fee is a payable of its own, kept off 13012 / 13015, which carry
// the trade's USD. The payload's fee (mercury_fee_usd) overrides the console's; 0 posts nothing.
const mercuryRecharge = (fee) => {
  const f = r2(num(fee));
  if (f < 0) throw new Error("mercury_fee_usd must be zero or more");
  if (!f) return { inc: [], sp: [], memo: [] };
  const label = "Mercury payout fee recharged";
  return {
    inc: [
      L(IC.DUE_FROM[SP], "D", "USD", f, {}, `IC – ${label}`, { ic_partner: SP }),
      L("10510", "C", "USD", f, { HOLDER: "OWN" }, "Mercury payout fee"),
    ],
    sp: [
      L("50110", "D", "USD", f, { RAIL: "MERCURY" }, label),
      L(IC.DUE_TO["STABYL-INC"], "C", "USD", f, {}, "IC – Stabyl, Inc. (Mercury fee)", { ic_partner: "STABYL-INC" }),
    ],
    memo: [["Mercury payout fee, recharged to Stabyl Payments at cost", f, "USD"]],
  };
};
// ic.settlement with balance RECHARGE: Stabyl Payments pays the fee recharges it owes (KongaPay's
// payout fee to Settyl in NGN, Mercury's to Stabyl, Inc. in USD). Partner Dr bank / Cr 13011 Due
// From – Stabyl Payments; Stabyl Payments Dr 13014 (book rate, FX to 79010) or 13016 / Cr bank.
const icRechargeSettlement = (p, ctx) => {
  const partner = p.partner;
  if (!["SETTYL", "STABYL-INC"].includes(partner)) throw new Error("partner must be SETTYL or STABYL-INC (the other side is always Stabyl Payments)");
  if (p.payer !== SP) throw new Error(`Only Stabyl Payments owes a recharge: payer must be STABYL-PAY, not ${p.payer}`);
  const ngn = partner === "SETTYL";
  const ccy = ngn ? "NGN" : "USD";
  const amt = r2(num(ngn ? p.amount_ngn : p.amount_usd));
  if (!(amt > 0)) throw new Error(`${ngn ? "amount_ngn" : "amount_usd"} must be positive`);
  const dueFrom = IC.DUE_FROM[SP], dueTo = IC.DUE_TO[partner];
  const bal = ctx.book(partner, dueFrom, ccy); // debit = Stabyl Payments owes the recharge
  const owed = r2(bal ? bal.fcy : 0);
  if (owed < 0.005) throw new Error(`Stabyl Payments owes no recharge to ${partner} (${partner} ${dueFrom} open ${ccy} ${owed.toFixed(2)})`);
  if (amt > owed + 0.005) throw new Error(`${ccy} ${amt.toFixed(2)} exceeds the open recharge of ${ccy} ${owed.toFixed(2)}`);
  const label = `IC recharge settlement ${p.period || ""}`.trim();
  const own = { HOLDER: "OWN" };
  const bank = ngn ? { partner: "10131", sp: "10210" } : { partner: "10510", sp: "10220" };
  return {
    common: { PRODUCT: p.product || "OTC", CORRIDOR: p.corridor || "NGN-USD" },
    documents: [
      { company: partner, lines: [L(bank.partner, "D", ccy, amt, own, label), L(dueFrom, "C", ccy, amt, {}, `${label} – Stabyl Payments`, { ic_partner: SP })] },
      {
        company: SP,
        lines: [
          ...(ngn ? relieve(ctx, dueTo, "D", amt, null, {}, `${label} – Settyl`, { ic_partner: partner }) : [L(dueTo, "D", ccy, amt, {}, `${label} – Stabyl, Inc.`, { ic_partner: partner })]),
          L(bank.sp, "C", ccy, amt, own, label),
        ],
      },
    ],
    headline: { amount: amt, currency: ccy, counterparty: `Stabyl Payments → ${partner} (recharges)` },
  };
};
const mercuryFeeOf = (p, ctx, override) => num(override ?? p.mercury_fee_usd, num(chargesOf(ctx).mercuryPayoutFeeUsd));

const gasLines = (gasUsd, dims, label = "Gas paid on-chain") =>
  num(gasUsd) > 0
    ? [L("50140", "D", "USD", gasUsd, dims, label), L("10340", "C", "USD", gasUsd, { HOLDER: "OWN" }, label)]
    : [];

// cNGN guide §2 "settle at fair value": clear a receivable in Stabyl Payments at its carrying
// value (LCY ÷ FCY from the ledger, as `relieve` does for NGN), in any currency. `valueLcy` is the
// LCY of what was received for it; the difference is realised FX on 79010. With no open balance
// the receivable clears at the BC daily rate.
const settleReceivable = (ctx, account, currency, amount, valueLcy, dims = {}, description = "", fxLabel = `Realised FX on ${account}`) => {
  const amt = r2(amount);
  const bal = ctx.book(SP, account, currency);
  const open = bal && bal.fcy > 0.005 && bal.lcy > 0 ? bal : null;
  const bookLcy = open ? (amt >= open.fcy - 0.005 ? r2(open.lcy + Math.max(0, amt - open.fcy) / ctx.rate(currency)) : r2((amt * open.lcy) / open.fcy)) : null;
  const creditLcy = bookLcy ?? r2(amt / ctx.rate(currency));
  const lines = [L(account, "C", currency, amt, dims, description, bookLcy != null ? { lcy: bookLcy, rate_source: "book rate" } : {})];
  const diff = r2(valueLcy - creditLcy);
  if (diff) lines.push(L("79010", diff > 0 ? "C" : "D", "USD", Math.abs(diff), {}, `${fxLabel}: ${currency} ${fmtAmt(amt)} @ ${rateOf(amt, valueLcy)} vs @ ${rateOf(amt, creditLcy)} (book)`));
  return lines;
};
// Carrying value (LCY) of `amount` of a receivable, from its open balance in the ledger (average
// cost); null when nothing is open, so the caller falls back to the BC daily rate.
const carryingLcy = (ctx, account, currency, amount) => {
  const bal = ctx.book(SP, account, currency);
  if (!(bal && bal.fcy > 0.005 && bal.lcy > 0)) return null;
  return amount >= bal.fcy - 0.005 ? r2(bal.lcy + Math.max(0, amount - bal.fcy) / ctx.rate(currency)) : r2((amount * bal.lcy) / bal.fcy);
};
// The open (debit) balance of a receivable before this event, in its own currency
const openReceivable = (ctx, account, currency) => {
  const bal = ctx.book(SP, account, currency);
  return bal && bal.fcy > 0.005 ? r2(bal.fcy) : 0;
};
// ── Stabyl Pro order book (T1) and credit-backed orders ──
export const PRO_DESK = "DESK"; // the OTC desk, a maker and taker on the exchange
// A match's two sides and, for a credit-backed order, what the credit client owes (11710) and what it
// got (reserved until it pays)
export function orderMatchTerms(p) {
  const id = (v) => String(v || "").trim().toUpperCase() === PRO_DESK ? PRO_DESK : String(v || "").trim();
  const buyer = id(p.buyer_id), seller = id(p.seller_id);
  if (!buyer || !seller) throw new Error("buyer_id and seller_id are required (DESK for the OTC desk)");
  if (buyer === seller) throw new Error(`buyer and seller are both ${buyer}`);
  const base = String(p.base_asset || "").trim().toUpperCase(), quote = String(p.quote_asset || "").trim().toUpperCase();
  if (!base || !quote) throw new Error("base_asset and quote_asset are required");
  if (base === quote) throw new Error(`base and quote are both ${base}`);
  const baseAmt = r2(num(p.base_amount));
  if (!(baseAmt > 0)) throw new Error("base_amount must be more than 0");
  // Entered at a rate (quote per base): the quote amount is base × rate; a platform may send quote_amount instead
  const rate = num(p.quote_rate);
  const sentQuote = p.quote_amount !== undefined && p.quote_amount !== null && p.quote_amount !== "";
  if (!sentQuote && !(rate > 0)) throw new Error("quote_rate (quote per base) is required, or quote_amount");
  const quoteAmt = sentQuote ? r2(num(p.quote_amount)) : r2(baseAmt * rate);
  if (!(quoteAmt > 0)) throw new Error("quote_amount must be more than 0");
  if (sentQuote && rate > 0 && Math.abs(quoteAmt - baseAmt * rate) > 0.01 + baseAmt * rate * 1e-6) throw new Error(`quote_amount ${quoteAmt} isn't base_amount × quote_rate (${r2(baseAmt * rate)}): send one of them`);
  const side = String(p.credit_side || "").trim().toLowerCase();
  if (side && side !== "buyer" && side !== "seller") throw new Error("credit_side is buyer, seller or empty");
  const desk = buyer === PRO_DESK ? "buyer" : seller === PRO_DESK ? "seller" : null;
  if (side && desk) throw new Error("A credit-backed order can't be against the OTC desk: the desk's side is booked by its OTC step (A2, C3R, U1)");
  const credit = side
    ? side === "buyer"
      ? { side, client: buyer, name: p.buyer_name || null, counterparty: seller, owed: { asset: quote, amount: quoteAmt }, reserved: { asset: base, amount: baseAmt } }
      : { side, client: seller, name: p.seller_name || null, counterparty: buyer, owed: { asset: base, amount: baseAmt }, reserved: { asset: quote, amount: quoteAmt } }
    : null;
  return { buyer, seller, base, quote, baseAmt, quoteAmt, price: Math.round((quoteAmt / baseAmt) * 1e8) / 1e8, desk, credit };
}
// Own funds for an asset: the operating banks for NGN and USD, else the same account, HOLDER = OWN
const ownMoneyAccount = (asset) => ({ NGN: "10210", USD: "10220" })[asset] || clientMoneyAccount(asset);
// T7 at spot. The server fills, from the trade: client_id, asset (owed), amount (open), reserved_asset,
// sold_amount (what's still reserved), credit_side, owed_lcy (11710's carrying value of what's open).
function closeoutAtSpot(p, ctx) {
  const owed = p.asset, res = p.reserved_asset;
  const open = r2(num(p.amount));
  if (!(open > 0)) throw new Error(`nothing is open on 11710 for ${p.trade_ref || "this trade"}`);
  const sold = r2(num(p.sold_amount));
  if (!(sold > 0)) throw new Error("sold_amount (the reserved asset taken) must be more than 0");
  const lcyOf = (asset, amt) => r2(amt / ctx.rate(asset));
  const pct = num(p.default_fee_pct, num(chargesOf(ctx).creditDefaultFeePct));
  if (!(pct >= 0 && pct < 100)) throw new Error("default_fee_pct must be from 0 to under 100");
  const fee = r2((open * pct) / 100);
  const spot = num(p.spot_rate);
  const proceeds = spot > 0 ? r2(String(p.credit_side).toLowerCase() === "seller" ? sold / spot : sold * spot) : null;
  const carrying = p.owed_lcy !== undefined && p.owed_lcy !== null && p.owed_lcy !== "" ? r2(num(p.owed_lcy)) : carryingLcy(ctx, "11710", owed, open) ?? lcyOf(owed, open);
  const today = lcyOf(owed, open); // what's owed, at today's rate
  // The reserved asset taken: at what it sold for at spot (the proceeds, at today's rate for the owed
  // asset), else at today's rate for itself
  const taken = proceeds != null ? lcyOf(owed, proceeds) : lcyOf(res, sold);
  const atSpot = proceeds != null ? { lcy: taken, rate_source: "spot" } : {};
  const fx = r2(today - carrying); // > 0: the owed asset gained on Stabyl since execution
  const result = r2(taken - today); // > 0: the reserved asset is worth more than what was owed
  const cmRes = clientMoneyAccount(res), ownRes = ownMoneyAccount(res);
  const cmOwed = clientMoneyAccount(owed), ownOwed = ownMoneyAccount(owed);
  const ref = p.trade_ref || "";
  const lines = [
    L("21110", "D", res, sold, { ASSET: res }, `Reserved ${res} taken at spot ${ref}`.trim(), atSpot),
    L(ownRes, "D", res, sold, moneyDims(ownRes, res, "OWN"), `${res} taken into own funds`, atSpot),
    L(cmRes, "C", res, sold, moneyDims(cmRes, res, "CLIENT"), `${res} out of client money`, atSpot),
    L("11710", "C", owed, open, { ASSET: owed }, `Credit trade closed out at spot ${ref}`.trim(), { lcy: carrying, rate_source: "book rate" }),
    L(cmOwed, "D", owed, open, moneyDims(cmOwed, owed, "CLIENT"), "Owed amount funded into client money"),
    L(ownOwed, "C", owed, open, moneyDims(ownOwed, owed, "OWN"), "Own funds to client money"),
    L("21110", "D", owed, fee, { ASSET: owed }, `Default fee ${pct}%`),
    L("40270", "C", owed, fee, {}, `Credit default fee ${ref}`.trim()),
  ];
  if (fx) lines.push(L("79010", fx > 0 ? "C" : "D", "USD", Math.abs(fx), {}, `Realised FX on 11710: ${owed} ${fmtAmt(open)} today vs at execution (book)`));
  if (result) lines.push(L("79040", result > 0 ? "C" : "D", "USD", Math.abs(result), {}, `Close-out ${result > 0 ? "gain" : "loss"}: ${res} ${fmtAmt(sold)} taken for ${owed} ${fmtAmt(open)} owed`));
  const warnings = [];
  if (proceeds != null && proceeds - open < -0.005) warnings.push(`At spot ${spot}, ${res} ${fmtAmt(sold)} buys ${owed} ${fmtAmt(proceeds)}: ${owed} ${fmtAmt(r2(open - proceeds))} short of the ${fmtAmt(open)} owed (a close-out loss for Stabyl)`);
  return {
    common: { PRODUCT: "PRO", CUSTOMER: p.client_id },
    documents: [{ company: "STABYL-PAY", lines }],
    warnings,
    headline: { amount: open, currency: owed, counterparty: p.client_name || p.client_id },
    memo: {
      title: "Close-out at spot",
      rows: [
        [`Owed (11710)`, open, owed],
        [`Reserved ${res} taken`, sold, res],
        ...(proceeds != null ? [[`Proceeds at spot ${spot}`, proceeds, owed], [`Over (+) / short (−) of what's owed`, r2(proceeds - open), owed]] : []),
        [`Default fee (${pct}%, 40270)`, fee, owed],
        ["Realised FX on 11710 (79010)", fx, "USD"],
        ["Close-out gain / loss (79040)", result, "USD"],
      ],
    },
  };
}
// ── Stabyl Pro rails (Pro guide §4, §6) ──
// Multigate (in development): pay-in fee on the gross collection, flat payout fee (the console's
// Pro and cNGN charges; defaults GHS 0.3% and 10, XOF 0.25% and 1,100)
const multigateFee = (asset, ctx) => ({ ...OTC_CHARGE_DEFAULTS.multigate[asset], ...(ctx?.charges?.multigate?.[asset] || {}) });
// ── Bridge fees ──
// Bridge bills its fees monthly in arrears (never out of the transaction), so a payout or deposit
// accrues them: Dr 50130 (RAIL = BRIDGE) / Cr 20120 Accrued Bridge Fees. The monthly invoice (BI)
// moves the month's accruals to 20110 and trues up the difference. The fee is the order form's on
// the value date (bridgeFees.js): the rail's flat fee, SWIFT's %, and orchestration unless the
// payout is paid from OUSD (credited in full). bridge_fee_usd overrides it.
// payment_rail: WIRE, SWIFT, ACH, FEDNOW or FPS; the older swift: true still means SWIFT.
export const paymentRailOf = (p) => {
  const sent = p?.payment_rail === undefined || p?.payment_rail === null || p?.payment_rail === "" ? null : String(p.payment_rail).toUpperCase();
  if (sent && !BRIDGE_RAILS.includes(sent)) throw new Error(`payment_rail must be ${BRIDGE_RAILS.join(", ")}, not ${p.payment_rail}`);
  const swift = p?.swift === true || String(p?.swift).toLowerCase() === "true";
  if (sent && swift && sent !== "SWIFT") throw new Error(`swift: true contradicts payment_rail ${sent}`);
  return sent || (swift ? "SWIFT" : "WIRE");
};
const bridgeFeeOn = (ctx, opts) => bridgeFeeFor(ctx.valueDate, opts, bridgeScheduleOf(ctx));
// The fee a Bridge transaction accrues: bridge_fee_usd when sent, else the order form's
const bridgeAccrual = (p, ctx, opts) => {
  if (p.bridge_fee_usd !== undefined && p.bridge_fee_usd !== null && p.bridge_fee_usd !== "") return { total: r2(num(p.bridge_fee_usd)), parts: [["Bridge fee (as sent)", r2(num(p.bridge_fee_usd))]], sent: true };
  return bridgeFeeOn(ctx, opts);
};
// The fee's total in one 50130 line; the accrual split on 20120, one line per component named after
// the Bridge invoice line it is billed on (Orchestration Volume Fee %, Virtual Account Volume Fee,
// FedNow fee, …), so each reconciles to its invoice line. A fee sent as bridge_fee_usd has no
// components: one 20120 line.
const BC_TEXT = 100; // BC's Description length (bc.js)
const fit = (s) => (s.length > BC_TEXT ? `${s.slice(0, BC_TEXT - 1)}…` : s);
// A payout from OUSD carries Bridge's orchestration fee and its OUSD credit (bridgeFees.js): the fee
// in the gross 50130 debit and its own 20120 credit, the credit as a 50130 credit and a 20120 debit
// named after the invoice's "Open USD – Discounted Token Orchestration Volume Credit" line.
const bridgeFeeLines = (fee, dims = {}, label = "Bridge fee") => {
  const credit = (fee.items || []).find((i) => i.key === "ORCH_CREDIT" && i.amount < 0);
  const gross = r2(fee.total - (credit?.amount || 0));
  if (!(gross > 0)) return [];
  const items = (fee.items || []).filter((i) => i.amount > 0);
  const parts = fee.parts.filter(([, v]) => v > 0);
  // The narration lists the components; amounts only when the labels don't fit BC's 100 characters
  const full = `${label}: ${parts.map(([k, v]) => `${k} ${v.toFixed(2)}`).join(" + ")}`;
  const short = `${label}: ${parts.map(([, v]) => v.toFixed(2)).join(" + ")}`;
  const creditText = credit && fit(`${credit.invoice_line} (${credit.rate}) – ${label}`);
  return [
    L("50130", "D", "USD", gross, { RAIL: "BRIDGE", ...dims }, fit(full.length <= BC_TEXT || parts.length < 2 ? full : short)),
    ...(credit ? [L("50130", "C", "USD", -credit.amount, { RAIL: "BRIDGE", ...dims }, creditText)] : []),
    ...(items.length
      ? items.map((i) => L("20120", "C", "USD", i.amount, {}, fit(`${i.invoice_line}${i.rate ? ` (${i.rate})` : ""} accrued – ${label}`)))
      : [L("20120", "C", "USD", gross, {}, fit(`${label} accrued (invoiced monthly)`))]),
    ...(credit ? [L("20120", "D", "USD", -credit.amount, {}, creditText)] : []),
  ];
};
const feeMemo = (fee) => fee.parts.map(([k, v]) => [k, v, "USD"]);
const multigateAsset = (asset) => {
  if (!OTC_CHARGE_DEFAULTS.multigate[asset]) throw new Error(`asset must be GHS or XOF (Multigate), not ${asset}`);
  return asset;
};
// The client-money account an asset is held in (Pro guide §3); `override` picks another of the
// asset's client-money accounts, e.g. 10450 Augustus FBO for USD
const clientMoneyAccount = (asset, override) => {
  const accts = CLIENT_MONEY_ACCOUNTS[asset];
  if (!accts) throw new Error(`No client-money account for asset ${asset}`);
  if (override && !accts.includes(String(override))) throw new Error(`${override} is not a client-money account for ${asset} (use ${accts.join(" or ")})`);
  return String(override || accts[0]);
};
// Wallets and pooled multi-currency accounts carry ASSET; single-currency bank accounts don't
const moneyDims = (account, asset, holder) => ({ HOLDER: holder, ...(/^1032|^10411$|^10440$/.test(account) ? { ASSET: asset } : {}) });

// Client cNGN taken off the client's balance as Stabyl's revenue: Dr 21110 / Cr revenue, then the
// same cNGN moves from CLIENT to OWN in the designated wallets (cNGN guide CD2), so 10324 (CLIENT)
// keeps agreeing to 21110.
const cngnClientCharge = (amount, revenueAcct, label) =>
  amount > 0
    ? [
        L("21110", "D", "CNGN", amount, { HOLDER: "CLIENT", ASSET: "CNGN" }, label),
        L(revenueAcct, "C", "CNGN", amount, {}, label),
        L("10324", "D", "CNGN", amount, { HOLDER: "OWN", ASSET: "CNGN" }, `${label} – moved to own`),
        L("10324", "C", "CNGN", amount, { HOLDER: "CLIENT", ASSET: "CNGN" }, `${label} – out of client funds`),
      ]
    : [];

// C1 on a reversed corridor (USD-NGN): the client pays the source amount (USD) in and is paid
// principal_ngn = source_amount × client rate (rounded down to the kobo). quoted_buy_rate is the
// desk's quote for selling the coin on Stabyl Pro: the expected spread is source × quote − principal.
function reverseLock(p, ctx, src) {
  const given = (v) => v !== undefined && v !== null && v !== "";
  const rate = num(clientSell(p));
  if (!given(p.source_amount) && !given(p.principal_ngn)) throw new Error(`source_amount (${src}) or principal_ngn is required`);
  if (!(rate > 0)) throw new Error("client_sell_rate must be positive: the naira the client gets per " + src);
  const source = given(p.source_amount) ? r2(num(p.source_amount)) : floorCents(num(p.principal_ngn) / rate);
  const principal = given(p.source_amount) ? principalForSource(source, rate) : num(p.principal_ngn);
  const settle = p.expected_settlement_date || ctx.valueDate;
  const days = Math.round((Date.parse(settle) - Date.parse(ctx.valueDate)) / 86400000);
  if (!Number.isFinite(days) || days < 0) throw new Error("expected_settlement_date must be on or after value_date");
  const rows = [
    [`Source amount (${src}, deposited at Bridge in C2)`, source, src],
    ["Principal: naira paid to the client", principal, "NGN"],
    ["Settles in (days)", days, ""],
    ["Regular-way (≤ T+2)", days <= 2 ? "Yes" : "No: report at month-end as a possible FX forward (D3)", ""],
  ];
  if (num(p.fee_ngn)) rows.push(["Customer fee (NGN)", num(p.fee_ngn), "NGN"]);
  if (quotedBuy(p)) rows.push([`Desk quote for the coin on Stabyl Pro`, num(quotedBuy(p)), ""], ["Expected spread, NOT booked", r2(source * num(quotedBuy(p)) - principal), "NGN"]);
  return {
    common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, CUSTOMER: p.client_id },
    documents: [],
    documentNo: p.trade_id,
    headline: { amount: source, currency: src, counterparty: p.client_name || p.client_id },
    memo: { title: "Locked quote: memo only, no G/L entry (OTC guide §5, §10)", rows },
  };
}

// C2 on a reversed corridor (USD-NGN): the client's USD paid into its Bridge virtual account and
// on-ramped to a stablecoin in Stabyl's wallet, held for the client until sold on Stabyl Pro
function bridgeOnrampDeposit(p, ctx, src) {
  if (src !== "USD") throw new Error(`${p.corridor}: only USD-NGN is received through Bridge`);
  const usd = r2(num(p.amount_usd));
  if (!(usd > 0)) throw new Error("amount_usd is required on a USD-NGN deposit: the USD the client paid into its Bridge virtual account");
  const asset = String(p.asset || "USDT").toUpperCase();
  if (!["USDC", "USDT"].includes(asset)) throw new Error(`asset must be USDT or USDC, not ${p.asset}`);
  const devFee = r2(num(p.developer_fee)); // no default: only D6 takes the console's on-ramp developer fee
  const credited = r2(num(p.amount_credited, usd - devFee));
  if (devFee < 0 || credited <= 0) throw new Error("amount_credited must be positive and developer_fee zero or more");
  if (Math.abs(r2(credited + devFee) - usd) > 0.01) throw new Error(`amount_credited ${credited.toFixed(2)} + developer_fee ${devFee.toFixed(2)} must equal amount_usd ${usd.toFixed(2)}`);
  const wallet = walletFor(asset);
  const rail = String(p.payment_rail || "FEDNOW").toUpperCase();
  const fee = bridgeAccrual(p, ctx, { kind: "VA_DEPOSIT", rail, usd, sourceAsset: asset, orchestrated: true });
  const seq = Number(p.deposit_seq) || 1;
  const letter = String.fromCharCode(64 + seq);
  const desc = `Client deposit ${p.client_id || ""}${seq > 1 ? ` (top-up ${letter})` : ""} – USD on-ramped to ${asset} at Bridge`.trim();
  return {
    common: { PRODUCT: "OTC", CORRIDOR: p.corridor, CUSTOMER: p.client_id },
    documents: [
      {
        company: "STABYL-PAY",
        lines: [
          L(wallet, "D", asset, credited, { HOLDER: "CLIENT", ASSET: asset }, desc),
          L("21011", "C", asset, credited, { ASSET: asset }, desc),
          L(wallet, "D", asset, devFee, { HOLDER: "OWN", ASSET: asset }, "Developer fee kept on the on-ramp"),
          L("40260", "C", asset, devFee, {}, "On-ramp developer fee"),
          ...bridgeFeeLines(fee, { ROUTE: p.route || "A" }, `Bridge virtual-account deposit fee (${rail})`),
        ],
      },
    ],
    headline: { amount: usd, currency: "USD", counterparty: p.client_name || p.client_id },
    memo: {
      title: seq > 1 ? `Top-up deposit ${letter}: USD on-ramped at Bridge` : "Client USD on-ramped at Bridge (USD-NGN)",
      rows: [["USD paid into the Bridge virtual account", usd, "USD"], [`${asset} held for the client (21011)`, credited, asset], ["Developer fee (40260)", devFee, asset], ...feeMemo(fee), ["Bridge fee accrued (50130)", fee.total, "USD"], ["Next", "Sell the coin on Stabyl Pro for naira; Settyl pays the client", ""]],
    },
  };
}

export const RULES = [
  // ───────────────────────────── OTC ─────────────────────────────
  {
    code: "otc.rate_agreed",
    tradeStep: "C1", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "C1",
    product: "OTC",
    memoOnly: true,
    title: "Rate agreed (Blotter confirmation, memo only)",
    description: "The rate is locked and the Blotter confirmation and invoice are issued. No G/L entry in either company: a locked rate is a commitment. It is recorded so open locked quotes can be reported at month-end (D3); a lock that settles later than T+2 is not regular-way and may be an FX forward. The lock fixes the principal, customer fee and client sell rate (client_sell_rate): what the client deposits (C2). As on the Blotter, the amount is entered in the corridor's destination currency (destination_amount): principal_ngn = destination_amount × client_sell_rate, rounded up to the kobo (a USD-NGN lock, which pays out naira, takes principal_ngn). quoted_buy_rate is the desk / LP quote the lock was priced against: every fill's C3 takes it, and a different one is refused. No route here: a trade can be filled in parts, on different routes, so each fill's C3 carries the route it takes. A refund (C2R) with no route takes the last fill's.",
    entities: [],
    // principal_ngn or destination_amount: the server derives the principal from the destination
    // amount (service.js resolveLock), as the Blotter does
    required: ["client_sell_rate"],
    // Key order is the form's field order: corridor first, then the amount in its currency
    sample: { trade_id: "", client_id: "CL-1101", client_name: "Delta Cocoa Exporters", corridor: "NGN-USD", destination_amount: 10000, source_amount: "", client_sell_rate: 1448, quoted_buy_rate: 1430, principal_ngn: 14480000, fee_ngn: 7500, expected_settlement_date: "2026-12-11" },
    build(p, ctx) {
      const given = (v) => v !== undefined && v !== null && v !== "";
      const src = srcCurrency(p.corridor);
      if (src) return reverseLock(p, ctx, src);
      const dest = destCurrency(p.corridor);
      const hasDest = dest && given(p.destination_amount);
      if (!hasDest && !given(p.principal_ngn)) throw new Error(dest ? "principal_ngn or destination_amount is required" : "principal_ngn is required");
      const principal = hasDest ? principalFor(p.destination_amount, clientSell(p)) : num(p.principal_ngn);
      const usdOwed = lockUsdOwed({ principal_ngn: principal, client_sell_rate: clientSell(p) });
      const settle = p.expected_settlement_date || ctx.valueDate;
      const days = Math.round((Date.parse(settle) - Date.parse(ctx.valueDate)) / 86400000);
      if (!Number.isFinite(days) || days < 0) throw new Error("expected_settlement_date must be on or after value_date");
      const rows = [
        ...(hasDest ? [[`Destination amount (${dest})`, r2(p.destination_amount), dest]] : []),
        ["Principal (NGN)", principal, "NGN"],
        [`${dest || "USD"} owed at the locked rate`, usdOwed, dest || "USD"],
        ["Settles in (days)", days, ""],
        ["Regular-way (≤ T+2)", days <= 2 ? "Yes" : "No: report at month-end as a possible FX forward (D3)", ""],
      ];
      if (quotedBuy(p)) rows.push([`Quoted buy rate (the C3 takes it)`, num(quotedBuy(p)), ""], ["Expected spread, NOT booked", r2(principal - usdOwed * num(quotedBuy(p))), "NGN"]);
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, CUSTOMER: p.client_id },
        documents: [],
        documentNo: p.trade_id,
        headline: { amount: principal + num(p.fee_ngn), currency: "NGN", counterparty: p.client_name || p.client_id },
        memo: { title: "Locked quote: memo only, no G/L entry (OTC guide §5, §10)", rows },
      };
    },
  },
  {
    code: "otc.client_deposit",
    // Document No. stage: STB-<trade stamp>-<fill><code>. Top-ups on a rate-locked trade
    // (deposit_seq, set by the server) are C2B, C2C…
    tradeStep: (p) => `C2${seqLetter(p.deposit_seq)}`,
    step: "C2",
    product: "OTC",
    title: "Client funds received (naira in Settyl; USD-NGN: USD on-ramped at Bridge)",
    description: "USD-NGN (a reversed corridor): the client pays USD into its Bridge virtual account; Bridge on-ramps it to USDT (asset, or USDC) into Stabyl's wallet, to be sold on Stabyl Pro for the naira Settyl pays out. Stabyl Payments only: Dr 10321 / 10322 (CLIENT) / Cr 21011 Customer Funds Payable – USD (amount_usd less any developer_fee); a developer_fee Dr the wallet (OWN) / Cr 40260; Bridge's virtual-account, rail (payment_rail, FedNow by default) and orchestration fees accrued Dr 50130 / Cr 20120 (or bridge_fee_usd). Every other corridor: client pays NGN to Settyl. Settyl holds it as client money; Stabyl Payments (principal) records the customer funds payable. Posted as one MEM intercompany journal. received_into says where the naira landed: KONGAPAY (the settlement account, 10130; the default), WEMA (10140) or PROVIDUS (10141), Settyl's own collection accounts, or KONGAPAY_DIRECT (11110: the client paid KongaPay's own account and KongaPay credits Settyl later). The client's liability (21010) arises on receipt wherever it landed; naira outside 10130 is swept into it (C2S) before it funds the desk or LP.",
    entities: ["SETTYL", "STABYL-PAY"],
    // amount_ngn, or amount_usd on USD-NGN: checked in build, which knows the corridor
    required: [],
    sample: { trade_id: "", client_id: "CL-1042", client_name: "Adeyemi Imports Ltd", amount_ngn: 10005000, corridor: "NGN-USD", received_into: "KONGAPAY" },
    build(p, ctx) {
      const src = srcCurrency(p.corridor);
      if (src) return bridgeOnrampDeposit(p, ctx, src);
      if (p.amount_ngn === undefined || p.amount_ngn === null || p.amount_ngn === "") throw new Error("Missing required field(s): amount_ngn");
      const amt = num(p.amount_ngn);
      const into = receivedInto(p);
      const seq = Number(p.deposit_seq) || 1;
      const letter = String.fromCharCode(64 + seq);
      const desc = `Client deposit ${p.client_id || ""}${seq > 1 ? ` (top-up ${letter})` : ""}${into.key === "KONGAPAY_DIRECT" ? " – paid to KongaPay, in transit" : ""}`.trim();
      const memo = [...(seq > 1 ? [["Deposit on this trade", `${seq} (${letter})`, ""]] : []), ...(into.key !== "KONGAPAY" ? [["Received into", `${into.label} (${into.account})`, ""], ["Sweep to 10130 (C2S)", "Before A1 / B1", ""]] : [])];
      return {
        ...(memo.length ? { memo: { title: seq > 1 ? `Top-up deposit ${letter} for trade ${p.trade_id || ""}`.trim() : "Client deposit", rows: memo } } : {}),
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, CUSTOMER: p.client_id },
        documents: [
          {
            company: "SETTYL",
            lines: [
              L(into.account, "D", "NGN", amt, { HOLDER: "CLIENT" }, desc),
              L(IC.DUE_TO["STABYL-PAY"], "C", "NGN", amt, {}, "IC – Stabyl Payments", { ic_partner: "STABYL-PAY" }),
            ],
          },
          {
            company: "STABYL-PAY",
            lines: [
              L(IC.DUE_FROM.SETTYL, "D", "NGN", amt, {}, "IC – Settyl", { ic_partner: "SETTYL" }),
              L("21010", "C", "NGN", amt, {}, desc),
            ],
          },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: p.client_name || p.client_id },
      };
    },
  },
  {
    code: "otc.client_funds_swept",
    // Document No. stage: STB-<trade stamp>-1C2S; a second sweep on the trade (sweep_seq, set by the
    // server) is C2SB, C2SC…
    tradeStep: (p) => `C2S${seqLetter(p.sweep_seq)}`,
    step: "C2S",
    product: "OTC",
    title: "Client naira swept into the KongaPay settlement account",
    description: "Client naira received outside the settlement account (C2 or P3 with received_into WEMA, PROVIDUS or KONGAPAY_DIRECT) reaches 10130: Settyl moves it from its Wema (10140) or Providus (10141) collection account, or KongaPay credits what the client paid into KongaPay's own account (11110, in transit). Settyl only, client money both sides (HOLDER = CLIENT): Dr 10130 / Cr the receiving account. KongaPay credits Settyl the gross amount the client paid it, so there is no fee line. Links to the C2 or P3 it sweeps (matched by trade_id when left out); from and amount_ngn default to what is still open there, and a sweep larger than that is refused. Desk and LP legs (A1, B1) pay from 10130, so a deposit is swept before they are entered.",
    entities: ["SETTYL"],
    // from and amount_ngn: the server fills both from the linked deposits when left out
    required: ["from", "amount_ngn"],
    sample: { trade_id: "", from: "WEMA", amount_ngn: 10005000, reference: "", corridor: "NGN-USD" },
    build(p) {
      const amt = num(p.amount_ngn);
      if (!(amt > 0)) throw new Error("amount_ngn must be more than 0");
      const from = receivedInto({ received_into: p.from });
      if (from.key === "KONGAPAY") throw new Error("from must be WEMA, PROVIDUS or KONGAPAY_DIRECT: naira already in the KongaPay settlement account (10130) needs no sweep");
      const what = from.key === "KONGAPAY_DIRECT" ? "KongaPay credits client naira paid to its account" : `Client naira swept from ${from.key === "WEMA" ? "Wema" : "Providus"}`;
      const desc = `${what}${p.trade_id ? ` – ${p.trade_id}` : ""}${p.reference ? ` (${p.reference})` : ""}`;
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, CUSTOMER: p.client_id },
        documents: [
          {
            company: "SETTYL",
            lines: [L("10130", "D", "NGN", amt, { HOLDER: "CLIENT" }, desc), L(from.account, "C", "NGN", amt, { HOLDER: "CLIENT" }, desc)],
          },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: from.key === "KONGAPAY_DIRECT" ? "KongaPay" : p.client_name || p.client_id || from.label },
        memo: { title: "Client naira sweep", rows: [["From", `${from.label} (${from.account})`, ""], ["To", "KongaPay settlement account (10130)", ""], ["Amount", amt, "NGN"]] },
      };
    },
  },
  {
    code: "otc.conversion_executed",
    tradeStep: "C3", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "C3",
    product: "OTC",
    title: "Conversion executed (revenue)",
    description: "The trade executes at the LP/Maker fill. Revenue splits into expected spread (client vs quoted rate), customer fee and execution variance (actual vs quoted). Revenue at the deal rate; 21010 is relieved at the rate it was booked at in C2 (its carrying rate), the difference to 79010. The cent of rounding goes to 79030. A trade whose rate lock (C1) settles later than T+2 is an FX forward: the market move between the closing rate on the lock day and on the C3 day (principal / rate today − principal / rate then, in USD) is moved out of the expected spread (40110) to 79050 FX Forward Gain or Loss; month-end revaluation marks the locks still open (11910 / 79050, reversed on the 1st). Pre-funded trade (P2, prefunded = true): the client hasn't paid, so 11010 Client Trade Receivable is debited at the deal rate instead of 21010. A partial fill completed later: send another C3 on the same trade; it converts naira still open on 21010 under the same trade ID as fill 2, 3… (fill_seq, set by the server). Every step of the trade posts under the stamp of its first step; the fill number leads the step code in its Document No. and in those of its later steps (C4, A1–A4A5, B1–B2IP, R1, R2): STB-1765843200-1C3, then STB-1765843200-2C3. client_sell_rate and quoted_buy_rate come from the rate lock (C1) when left out (a later fill keeps fill 1's quote); only a trade with no lock must send them. fee_ngn left out on a locked trade takes the lock's fee pro rata to the principal converted; the fill that completes the lock takes what is left. A batch C3 over several trades (funding_journal_ids) posts one set of lines per client (CUSTOMER): each client converts at its own lock's client rate and quote, and the batch's rates, left out, are their blend. NGN-EUR and NGN-GBP (route B-DIRECT only): the payout is owed on 21022 EUR / 21023 GBP, the deal rate (NGN per EUR / GBP) translated to NGN per USD through the day's rate.",
    entities: ["STABYL-PAY"],
    // client_sell_rate and quoted_buy_rate: on a rate-locked trade both are the lock's (C1), and a later
    // fill keeps fill 1's quote; left out, they are taken, and a different value is refused (service.js)
    required: ["principal_ngn", "client_sell_rate", "quoted_buy_rate", "actual_buy_rate"],
    sample: {
      trade_id: "TRD-20261207-0042",
      funding_journal_ids: [],
      client_id: "CL-1042",
      client_name: "Adeyemi Imports Ltd",
      principal_ngn: 10000000,
      fee_ngn: 5000,
      client_sell_rate: 1450,
      quoted_buy_rate: 1430,
      actual_buy_rate: 1435,
      route: "B-DIRECT",
      variant: "",
      rail: "LP01",
      corridor: "NGN-USD",
    },
    build(p, ctx) {
      // Batch mode: the platform sends Σ USD owed (each client rounded down individually, guide §9)
      const legs = Array.isArray(p.legs) && p.legs.length > 1 ? p.legs : null;
      const fullLegs = legs && legs.every((l) => l.principal_ngn != null && l.principal_ngn !== "");
      // A batch leg converts at its own lock's client rate and quote (the batch's quote when its lock has none)
      const legEcon = (l) => ({ ...c3Economics({ principal_ngn: l.principal_ngn, fee_ngn: l.fee_ngn, client_sell_rate: clientSell(l), usd_owed: l.usd_owed, quoted_buy_rate: quotedBuy(l) || quotedBuy(p), actual_buy_rate: actualBuy(p) }), qr: fmtRate(quotedBuy(l) || quotedBuy(p)) });
      // Locked legs: the batch's spread and variance are the legs' sums, whatever rate the batch shows
      const { principal, fee, usdOwed, ngnPaid, spread, variance, margin } = (() => {
        const e = c3Economics(p);
        if (!fullLegs) return e;
        const es = legs.map(legEcon);
        const spread = r2(es.reduce((t, x) => t + x.spread, 0)), variance = r2(es.reduce((t, x) => t + x.variance, 0));
        return { ...e, spread, variance };
      })();
      const variant = checkVariant(p);
      checkPayRoute(p);
      // Naira per USD (LCY): the deal rate as it is, or through the day's EUR / GBP rate
      const dealLcy = lcyRate(p, ctx, num(actualBuy(p)));
      const fx = { NGN: dealLcy };
      const prefunded = p.prefunded === true || p.prefunded === "true";
      // Revenue and USD owed for one trade (or the whole C3), with its dimensions and narration suffix
      // Each revenue line shows its formula (NGN figures are converted at the deal rate, @ actual)
      const ar = fmtRate(actualBuy(p)), qr = fmtRate(quotedBuy(p));
      const ccy = payCcy(p);
      const revenue = (e, dims = {}, tag = "", q = e.qr || qr) => [
        e.variance >= 0
          ? L("40190", "D", "NGN", e.variance, dims, `Execution variance${tag}: ${ccy} ${fmtAmt(e.usdOwed)} × (${ar} − ${q}) @ ${ar}`, { fx })
          : L("40190", "C", "NGN", -e.variance, dims, `Execution variance (favourable)${tag}: ${ccy} ${fmtAmt(e.usdOwed)} × (${q} − ${ar}) @ ${ar}`, { fx }),
        ...payLine(p, ctx, payAcct(p), "C", e.usdOwed, dims, `${ccy} owed to beneficiary${tag}`),
        L("40120", "C", "NGN", e.fee, dims, `Customer fee${tag}: NGN ${fmtAmt(e.fee)} @ ${ar}`, { fx }),
        // Quoted rate above the client rate: the trade is priced at a loss, so the spread is a debit
        e.spread >= 0
          ? L("40110", "C", "NGN", e.spread, dims, `Expected spread${tag}: NGN ${fmtAmt(e.principal)} − ${ccy} ${fmtAmt(e.usdOwed)} × ${q} @ ${ar}`, { fx })
          : L("40110", "D", "NGN", -e.spread, dims, `Expected spread (negative)${tag}: ${ccy} ${fmtAmt(e.usdOwed)} × ${q} − NGN ${fmtAmt(e.principal)} @ ${ar}`, { fx }),
      ];
      const clientFunds = (amount, c, dims = {}, tag = "") =>
        prefunded
          ? [L("11010", "D", "NGN", amount, dims, `Pre-funded: client receivable${tag}`, { fx })]
          : relieve(c, "21010", "D", amount, dealLcy, dims, `Customer funds converted${tag}`);
      // A batch C3 (legs set by the server): one set of lines per client trade, with its CUSTOMER
      // and trade ID, so client money and revenue reconcile per client. Legs without a rate lock
      // split only the client funds; their revenue stays at batch level.
      // A later fill of a partial fill (parent_trade_id and fill_seq, set by the server)
      const fill = Number(p.fill_seq) > 1 ? { of: p.trade_id, n: Number(p.fill_seq) } : null;
      const fillTag = fill ? ` – fill ${fill.n}` : "";
      const legTag = (l) => ` – ${l.trade_id || l.key}${p.trade_id ? ` (batch ${p.trade_id})` : ""}`;
      const lines = legs
        ? [
            ...legs.flatMap((l) =>
              clientFunds(fullLegs ? r2(num(l.principal_ngn) + num(l.fee_ngn)) : r2(num(l.amount_ngn)), { ...ctx, book: ctx.lotBook(l.key) }, l.client_id ? { CUSTOMER: l.client_id } : {}, legTag(l)),
            ),
            // Revenue tags carry the client's trade only (the batch is the Document No.), to keep the formula within BC's 100 characters
            ...(fullLegs ? legs.flatMap((l) => revenue(legEcon(l), l.client_id ? { CUSTOMER: l.client_id } : {}, ` – ${l.trade_id || l.key}`)) : revenue({ principal, usdOwed, spread, variance, fee })),
          ]
        : [...clientFunds(principal + fee, ctx, {}, fillTag), ...revenue({ principal, usdOwed, spread, variance, fee }, {}, fillTag)];
      // A lock settling later than T+2 is an FX forward (p.forward, set by the server): the market move
      // between the lock day's closing rate and today's comes out of the spread into 79050
      const forwards = (Array.isArray(p.forward) ? p.forward : []).filter((f) => Math.abs(r2(num(f.usd))) >= 0.005);
      for (const f of forwards) {
        const usd = r2(num(f.usd));
        const dims = legs && f.client_id ? { CUSTOMER: f.client_id } : {};
        const tag = legs ? ` – ${f.trade_id}` : fillTag;
        const move = `NGN ${num(f.principal_ngn).toLocaleString("en-US")} @ ${f.lock_rate} on ${f.locked_on} → ${f.rate}`;
        lines.push(
          L("79050", usd < 0 ? "D" : "C", "USD", Math.abs(usd), dims, `FX forward ${usd < 0 ? "loss" : "gain"}: ${move}${tag}`),
          L("40110", usd < 0 ? "C" : "D", "USD", Math.abs(usd), dims, `Spread restated to the lock day's market${tag}: forward move to 79050`),
        );
      }
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: p.rail, CUSTOMER: p.client_id },
        documents: [{ company: "STABYL-PAY", lines }],
        documentNo: p.trade_id,
        headline: { amount: principal + fee, currency: "NGN", counterparty: p.client_name || p.client_id },
        memo: {
          title: "Trade economics (OTC guide §4)",
          rows: [
            ...(variant ? [[`Route A settles via ${VARIANT_LABEL[variant]} (variant ${variant})`, variant, ""]] : []),
            ...(fill ? [[`Partial fill completed later: fill ${fill.n} of trade ${fill.of}`, `fill ${fill.n}`, ""]] : []),
            ...(prefunded ? [["Pre-funded (P2): 11010 instead of 21010", principal + fee, "NGN"]] : []),
            [`${payCcy(p)} owed to beneficiary`, usdOwed, payCcy(p)],
            ["NGN paid to LP/Maker", ngnPaid, "NGN"],
            ["Expected spread (40110)", spread, "NGN"],
            ["Customer fee (40120)", fee, "NGN"],
            ["Execution variance (40190)", -variance, "NGN"],
            ["Margin before rail costs", margin, "NGN"],
            ...(ccy !== "USD" ? [[`${ccy} translated to USD at the day's rate: NGN per USD = ${ar} × ${fmtRate(ctx.rate(ccy) / ctx.rate("USD"))}`, r2(dealLcy), ""]] : []),
            ["Margin before rail costs (USD)", r2(r2(spread / dealLcy) + r2(fee / dealLcy) - r2(variance / dealLcy)), "USD"],
            ...forwards.flatMap((f) => [
              [`Not regular-way: ${f.trade_id} locked ${f.locked_on}, settling ${f.expected_settlement_date} (T+${f.days})`, "FX forward", ""],
              [`FX forward ${num(f.usd) < 0 ? "loss" : "gain"} since the lock (79050, out of 40110): NGN rate ${f.lock_rate} → ${f.rate}`, r2(num(f.usd)), "USD"],
            ]),
            ...(legs
              ? legs.flatMap((l) => {
                  const who = `${l.trade_id || l.key} · ${l.client_name || l.client_id || "?"}`;
                  if (!fullLegs) return [[`${who}: client funds`, r2(num(l.amount_ngn)), "NGN"]];
                  const e = legEcon(l);
                  return [
                    [`${who}: principal + fee`, r2(e.principal + e.fee), "NGN"],
                    [`${who}: USD owed`, e.usdOwed, "USD"],
                    [`${who}: client rate ${fmtRate(clientSell(l))}, quoted ${e.qr}`, "", ""],
                    [`${who}: spread + fee`, r2(e.spread + e.fee), "NGN"],
                  ];
                })
              : []),
          ],
        },
      };
    },
  },
  {
    code: "otc.margin_remitted",
    tradeStep: "C4", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "C4",
    product: "OTC",
    title: "Settyl remits Stabyl's margin",
    description: "Stabyl's margin leaves Settyl's client account for Stabyl Payments' own NGN account (daily, D6). Required for the client-funds test to pass. 10210 posts at the BC daily rate; 13013 is relieved at its book rate, the difference to 79010. On a pre-funded trade (prefunded = true) the margin moved to own funds in P4, so it leaves 10131 (HOLDER = OWN), not the client account. amount_ngn (the C3's margin: principal + fee − NGN paid) and corridor come from the linked C3.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["amount_ngn"],
    sample: { amount_ngn: 108450.75, corridor: "NGN-USD", trade_id: "TRD-20261207-0042", funding_journal_id: "" },
    build(p, ctx) {
      const amt = num(p.amount_ngn);
      const prefunded = p.prefunded === true || p.prefunded === "true";
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor },
        documents: [
          {
            company: "SETTYL",
            lines: [
              L(IC.DUE_TO["STABYL-PAY"], "D", "NGN", amt, {}, "IC – margin remitted", { ic_partner: "STABYL-PAY" }),
              prefunded ? L("10131", "C", "NGN", amt, { HOLDER: "OWN" }, "Margin out of own funds (pre-funded trade)") : L("10130", "C", "NGN", amt, { HOLDER: "CLIENT" }, "Margin out of client funds"),
            ],
          },
          {
            company: "STABYL-PAY",
            lines: [
              L("10210", "D", "NGN", amt, { HOLDER: "OWN" }, "Margin received from Settyl"),
              ...relieve(ctx, IC.DUE_FROM.SETTYL, "C", amt, null, {}, "IC – Settyl", { ic_partner: "SETTYL" }),
            ],
          },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: "Settyl → Stabyl Payments" },
      };
    },
  },
  {
    code: "otc.settlement_service_fee",
    step: "C5",
    product: "OTC",
    title: "Settyl's monthly settlement service fee",
    description: "Settyl charges Stabyl Payments for collection and settlement (transfer pricing D10: cost plus a markup). It also recovers Settyl's KongaPay fees. Posted as one MEM intercompany journal: Settyl Dr 13012 / Cr 40510; Stabyl Payments Dr 50150 (daily rate) / Cr 13013 (book rate). amount_ngn defaults to the monthly fee set on the console. Split by route and corridor with allocations: [{ route, corridor, amount_ngn }] in naira, or [{ route, corridor, principal_ngn }] to split the fee by the principal each route converted in the month.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: [],
    sample: {
      period: "2026-11",
      allocations: [
        { route: "A", corridor: "NGN-USD", principal_ngn: 8000000 },
        { route: "B-DIRECT", corridor: "NGN-USD", principal_ngn: 15000000 },
      ],
    },
    build(p, ctx) {
      const fromConsole = p.amount_ngn === undefined || p.amount_ngn === null || p.amount_ngn === "";
      const amount = r2(fromConsole ? chargesOf(ctx).serviceFeeMonthlyNgn : num(p.amount_ngn));
      if (!(amount > 0)) throw new Error("amount_ngn must be above zero (set the monthly service fee on the console, or send amount_ngn)");
      const weighted = Array.isArray(p.allocations) && p.allocations.length && p.allocations.every((a) => a.principal_ngn !== undefined && a.amount_ngn === undefined);
      const rows = weighted ? splitByWeight(p.allocations, amount) : allocate({ ...p, amount_ngn: amount }, "amount_ngn");
      const { total, documents } = icRecharge(ctx, rows, "40510", "50150", `Settlement service fee ${p.period || ""}`.trim());
      if (Math.abs(total - amount) > 0.005) throw new Error(`allocations total NGN ${total.toFixed(2)}, not amount_ngn ${amount.toFixed(2)}`);
      return {
        common: { PRODUCT: "OTC" },
        documents,
        headline: { amount: total, currency: "NGN", counterparty: "Settyl → Stabyl Payments" },
        memo: {
          title: "Settlement service fee (C5)",
          rows: [
            ["Monthly fee", amount, "NGN"],
            ["Source", fromConsole ? "Console setting" : "Event payload", ""],
            ...(weighted ? rows.map((r) => [`${r.route} ${r.corridor || ""}`.trim(), r.amount, "NGN"]) : []),
          ],
        },
      };
    },
  },
  {
    code: "otc.desk_funded",
    tradeStep: "A1", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A1",
    product: "OTC",
    title: "Route A: Settyl funds the desk wallet",
    description: "Settyl's naira funds the desk's NGN wallet on Stabyl Pro. Intercompany; Stabyl Payments books the desk NGN at the deal rate and relieves 13013 at its book rate, the difference to 79010. KongaPay's payout fee (set on the console; kongapay_fee_ngn overrides) is paid by Settyl from 10131 and recharged with the console's markup: Settyl Dr 13011 / Cr 10131 (and 40510 for any markup); Stabyl Payments Dr 50110 (RAIL = KONGAPAY) / Cr 13014. Route A only. amount_ngn (the C3's NGN paid = USD owed × actual rate), rate, route and corridor come from the linked C3: leave them out, or send the same values.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["amount_ngn", "rate"],
    sample: { amount_ngn: 9896549.25, rate: 1435, corridor: "NGN-USD", route: "A", trade_id: "TRD-20261208-0051", funding_journal_id: "" },
    build(p, ctx) {
      const amt = num(p.amount_ngn);
      const kp = kongapayRecharge(p, ctx);
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route },
        documents: [
          {
            company: "SETTYL",
            lines: [
              L(IC.DUE_TO["STABYL-PAY"], "D", "NGN", amt, {}, "IC – desk funding", { ic_partner: "STABYL-PAY" }),
              L("10130", "C", "NGN", amt, { HOLDER: "CLIENT" }, "Naira to desk wallet"),
              ...kp.settyl,
            ],
          },
          { company: "STABYL-PAY", lines: [...deskFundedSP(ctx, p), ...kp.sp] },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: "Desk wallet" },
        memo: kp.memo.length ? { title: "Desk funding", rows: kp.memo } : null,
      };
    },
  },
  {
    code: "otc.desk_purchase",
    tradeStep: "A2", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A2",
    product: "OTC",
    title: "Route A: desk buys stablecoin on the order book",
    description: "The desk buys USDT/USDC with its NGN on Stabyl Pro; the coin lands in the DFNS hot wallet. 10310 is relieved at the rate the desk NGN was booked at in A1 (normally the same deal rate); any difference goes to 79010. A fee charged to the desk's own side is internal (no entry); a third-party maker's fee is A2b.",
    entities: ["STABYL-PAY"],
    // rate is derived (NGN spent ÷ coin received): the lines use the two amounts only, so a typed
    // rate was a label that could disagree with them. One sent is ignored, with a warning.
    required: ["amount_ngn", "amount_received"],
    sample: { trade_id: "TRD-20261208-0051", amount_ngn: 9896549.25, asset: "USDT", amount_received: 6896.55, corridor: "NGN-USD", route: "A" },
    build(p, ctx) {
      const asset = p.asset || "USDT";
      if (!(num(p.amount_received) > 0)) throw new Error("amount_received must be positive");
      const rate = Math.round((num(p.amount_ngn) / num(p.amount_received)) * 10000) / 10000;
      const warnings = hasRate(p) && Math.abs(num(p.rate) - rate) >= 0.005 ? [`rate ${p.rate} ignored: the fill's rate is NGN spent ÷ ${asset} received = ${rate}`] : [];
      return {
        warnings,
        memo: { title: "Desk fill", rows: [[`Fill rate (NGN per ${asset})`, rate, ""]] },
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L(walletFor(asset), "D", asset, num(p.amount_received), { HOLDER: "OWN", ASSET: asset }, `${asset} bought on order book`),
              // Valued at the fill: NGN spent ÷ USD value of the coin received (= rate when they agree)
              ...relieve(ctx, "10310", "C", num(p.amount_ngn), num(p.amount_ngn) / (num(p.amount_received) / ctx.rate(asset)), {}, "Desk NGN spent"),
            ],
          },
        ],
        headline: { amount: num(p.amount_received), currency: asset, counterparty: "Stabyl Pro makers" },
      };
    },
  },
  {
    code: "otc.desk_arbitrage_sale",
    tradeStep: "A2X", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A2X",
    product: "OTC",
    title: "Route A arbitrage: desk sells the coin back for naira on Stabyl Pro",
    description: "Arbitrage after A2: instead of continuing Route A (A3…), the desk sells the USDT (or USDC) it bought back on the Stabyl Pro order book for naira, and the fill is re-routed through Route B (C3R pays an LP from this naira for the same USD owed). Dr 10310 desk NGN / Cr the hot wallet (HOLDER = OWN) at the coin's USD value: the naira is carried at proceeds ÷ that value (the sale rate), so this entry has no P&L; the gain is captured at C3R (40130). Links to the fill's C3; asset and amount_sold default to the fill's A2. amount_sold can be less than A2 bought: the console's arbitrage form can sell only the coin the LP's naira needs (sale_rate: that naira ÷ the order-book price, rounded up to the cent), and the rest stays on the hot wallet as the desk's own (HOLDER = OWN), so the gain is kept in coin rather than naira.",
    entities: ["STABYL-PAY"],
    required: ["amount_sold", "proceeds_ngn"],
    sample: { trade_id: "TRD-20261208-0051", funding_journal_id: "", asset: "USDT", amount_sold: 6896.55, proceeds_ngn: 10068963, corridor: "NGN-USD", route: "A" },
    build(p, ctx) {
      const asset = String(p.asset || "USDT").toUpperCase();
      if (!["USDT", "USDC"].includes(asset)) throw new Error(`asset must be USDT or USDC (what the desk bought at A2), not ${asset}`);
      const sold = num(p.amount_sold), proceeds = num(p.proceeds_ngn);
      if (!(sold > 0) || !(proceeds > 0)) throw new Error("amount_sold and proceeds_ngn must be positive");
      const usd = r2(sold / ctx.rate(asset));
      const saleRate = proceeds / usd;
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: "A" },
        documents: [
          {
            company: SP,
            lines: [
              L("10310", "D", "NGN", proceeds, {}, `Desk NGN from ${asset} sold on Stabyl Pro (arbitrage)`, { lcy: usd, rate_source: "sale rate" }),
              L(walletFor(asset), "C", asset, sold, { HOLDER: "OWN", ASSET: asset }, `${asset} sold on order book (arbitrage)`),
            ],
          },
        ],
        headline: { amount: sold, currency: asset, counterparty: "Stabyl Pro takers" },
        memo: { title: "Arbitrage sale (Route A → B)", rows: [[`${asset} sold`, sold, asset], ["Naira received", proceeds, "NGN"], [`Sale rate (NGN per ${asset})`, Math.round(saleRate * 10000) / 10000, ""]] },
      };
    },
  },
  {
    code: "otc.conversion_rerouted",
    tradeStep: "C3R", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "C3R",
    product: "OTC",
    title: "Route A arbitrage: fill re-routed to a Route B LP (re-route C3)",
    description: "The re-route C3 after an arbitrage sale (A2X). The fill's original C3 stays as booked (21010, 21020 USD owed and its revenue); this C3 only moves the payout to a Route B LP, paid from the desk's naira (10310). Dr 11510 USD owed (usd_owed: the fill's C3, set by the server; RAIL = lp_code) / Cr 10310 the naira paid (usd_owed × lp_rate) at the A2X's sale rate; the difference, the naira left on 10310 at that rate, is the arbitrage gain: Cr 40130 OTC Arbitrage Gain (ROUTE = the new route). The fill then pays out on its new route without B1: B2D (B-DIRECT), B2VR + B2VP (B-VIA) or B2IR + B2IP (B-INC), then C4 as usual. Links to the A2X; refused when the LP needs more naira than the sale raised. When the A2X sold only what the LP needs, little naira is left: the gain is the coin kept on the hot wallet, still measured here as usd_owed − naira paid ÷ sale rate.",
    entities: ["STABYL-PAY"],
    required: ["usd_owed", "lp_rate", "route", "lp_code", "sale_rate"],
    // usd_owed, sale_rate and proceeds_ngn are set by the server from the fill's C3 and the A2X
    sample: { trade_id: "TRD-20261208-0051", funding_journal_id: "", route: "B-DIRECT", lp_code: "LP01", lp_rate: 1440, usd_owed: 6896.55, sale_rate: 1460, proceeds_ngn: 10068963, corridor: "NGN-USD" },
    build(p) {
      const route = String(p.route || "").toUpperCase();
      if (!["B-DIRECT", "B-VIA", "B-INC"].includes(route)) throw new Error(`route must be B-DIRECT, B-VIA or B-INC (the re-route goes through a Route B LP), not ${p.route || "none"}`);
      if (!/^LP\d{2}$/.test(String(p.lp_code || ""))) throw new Error("lp_code must be the LP's code (LP01…LP99)");
      const usd = r2(num(p.usd_owed)), lpRate = num(p.lp_rate), saleRate = num(p.sale_rate);
      if (!(usd > 0)) throw new Error("usd_owed must be positive (the fill's C3)");
      if (!(lpRate > 0)) throw new Error("lp_rate must be positive (NGN per USD the LP charges)");
      if (!(saleRate > 0)) throw new Error("sale_rate is missing: link the arbitrage sale (A2X)");
      const ngnPaid = r2(usd * lpRate);
      const paidLcy = r2(ngnPaid / saleRate);
      const gain = r2(usd - paidLcy);
      const proceeds = num(p.proceeds_ngn);
      const left = proceeds ? r2(proceeds - ngnPaid) : null;
      const lines = [
        L("11510", "D", "USD", usd, {}, `USD due from ${p.lp_code} (re-routed from A)`),
        L("10310", "C", "NGN", ngnPaid, {}, `Desk NGN to ${p.lp_code}: USD ${fmtAmt(usd)} × ${fmtRate(lpRate)}`, { lcy: paidLcy, rate_source: "sale rate" }),
      ];
      if (gain) lines.push(L("40130", gain > 0 ? "C" : "D", "USD", Math.abs(gain), {}, `Arbitrage ${gain > 0 ? "gain" : "loss"}: NGN sold @ ${fmtRate(saleRate)}, LP @ ${fmtRate(lpRate)}`));
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: route, RAIL: p.lp_code, CUSTOMER: p.client_id },
        documents: [{ company: SP, lines }],
        headline: { amount: usd, currency: "USD", counterparty: p.lp_code },
        warnings: [
          ...(gain < 0 ? [`The arbitrage loses USD ${fmtAmt(-gain)}: the LP's rate (${fmtRate(lpRate)}) is above the sale rate (${fmtRate(saleRate)})`] : []),
          // The sale (A2X) raised less naira than the LP is paid: 10310 pays the rest from the desk's other naira
          ...(left != null && left < -0.005 ? [`The arbitrage sale (A2X) raised NGN ${fmtAmt(proceeds)}; ${p.lp_code} is paid NGN ${fmtAmt(ngnPaid)}: NGN ${fmtAmt(-left)} comes from the desk's other naira on 10310. Sell more of the coin, or fund 10310 first`] : []),
        ],
        memo: {
          title: `Re-routed A → ${route} (arbitrage)`,
          rows: [
            ["USD owed to beneficiary (unchanged)", usd, "USD"],
            ...(proceeds ? [["Naira from the arbitrage sale (A2X)", proceeds, "NGN"]] : []),
            [`Naira paid to ${p.lp_code} @ ${fmtRate(lpRate)}`, ngnPaid, "NGN"],
            ...(left != null ? [["Naira left on 10310 (desk's own)", left, "NGN"]] : []),
            ["Arbitrage gain (40130)", gain, "USD"],
          ],
        },
      };
    },
  },
  {
    code: "otc.desk_maker_fee",
    tradeStep: "A2B", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A2b",
    product: "PRO",
    title: "Route A: exchange fee from a third-party maker",
    description: "A third-party maker (seller) fills the desk's order and Stabyl Pro charges it the exchange fee: Dr 21110 the maker's client balance / Cr 40210, PRODUCT = PRO, not OTC. A fee on the desk's own side, or an order filled by an internal maker, has no entry: don't send it. Leave these fees out of the T2 daily summary so they are not booked twice.",
    entities: ["STABYL-PAY"],
    required: ["asset", "fee_amount", "counterparty"],
    sample: { trade_id: "TRD-20261208-0051", order_ref: "PRO-DESK-FILL-55120", maker_id: "CL-2207", asset: "NGN", fee_amount: 4948.28, counterparty: "EXTERNAL" },
    build(p) {
      if (!["EXTERNAL", "LP"].includes(p.counterparty)) throw new Error(`counterparty must be EXTERNAL or LP (a third-party maker); a ${p.counterparty} fill has no entry (A2b)`);
      return {
        common: { PRODUCT: "PRO", COUNTERPARTY: p.counterparty, CUSTOMER: p.maker_id },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L("21110", "D", p.asset, num(p.fee_amount), { ASSET: p.asset }, "Exchange fee charged to maker"),
              L("40210", "C", p.asset, num(p.fee_amount), {}, `Maker fee on desk order ${p.order_ref || p.trade_id || ""}`.trim()),
            ],
          },
        ],
        headline: { amount: num(p.fee_amount), currency: p.asset, counterparty: p.maker_id || "Third-party maker" },
      };
    },
  },
  {
    code: "otc.offramp_agreed",
    tradeStep: "O1",
    step: "O1",
    product: "OTC",
    memoOnly: true,
    title: "USDT off-ramp agreed (Blotter OFFRAMP, memo only)",
    description:
      "A USDT off-ramp (corridor USDT-USD): the client sends USDT and its beneficiary is paid USD through Bridge. destination_amount is the USD the beneficiary gets; fee_pct (e.g. 0.24) is charged on top, so the client sends destination + fee in USDT. No G/L entry: it starts the trade (its trade_id) and fixes the terms O2 takes. Then O2 (USDT received), A3a USDT → USDC, A3b USDC → OUSD, A3c Bridge off-ramp and A4–A5 the payout.",
    entities: [],
    required: ["destination_amount", "fee_pct"],
    sample: { trade_id: "", client_id: "CL-1101", client_name: "Delta Cocoa Exporters", destination_amount: 49855, fee_pct: 0.24, beneficiary: "LOTUSMONT LIMITED", expected_settlement_date: "2026-12-11" },
    build(p, ctx) {
      const t = offrampTerms(p);
      const settle = p.expected_settlement_date || ctx.valueDate;
      const days = Math.round((Date.parse(settle) - Date.parse(ctx.valueDate)) / 86400000);
      if (!Number.isFinite(days) || days < 0) throw new Error("expected_settlement_date must be on or after value_date");
      return {
        common: { PRODUCT: "OTC", CORRIDOR: OFFRAMP_CORRIDOR, ROUTE: "A", CUSTOMER: p.client_id },
        documents: [],
        documentNo: p.trade_id,
        headline: { amount: t.due, currency: "USDT", counterparty: p.client_name || p.client_id },
        memo: {
          title: "USDT off-ramp agreed: memo only, no G/L entry",
          rows: [
            ["Beneficiary gets (USD)", t.destination, "USD"],
            [`Fee (${t.pct}% on top)`, t.fee, "USD"],
            ["USDT due from the client", t.due, "USDT"],
            ...(p.beneficiary ? [["Beneficiary", p.beneficiary, ""]] : []),
            ["Settles in (days)", days, ""],
          ],
        },
      };
    },
  },
  {
    code: "otc.offramp_received",
    // A top-up (deposit_seq 2…, set by the server) is O2B, O2C…: as C2's are
    tradeStep: (p) => `O2${seqLetter(p.deposit_seq)}`,
    step: "O2",
    product: "OTC",
    title: "USDT off-ramp: client's USDT received",
    description:
      "The client's USDT lands in the DFNS hot wallet and is Stabyl's at once: Dr 10321 (OWN) / Cr 21020 the USD owed to the beneficiary (the O1 destination) / Cr 40120 the fee. The client, destination and fee are the O1's (left out, they are taken). amount_received defaults to what's due (destination + fee). More than due is owed back to the client (Cr 21011, ASSET USDT; refunded by O3); less is receivable from it (Dr 11011): the beneficiary is still paid the full destination. A further O2 on the trade is a top-up (O2B, O2C…), as C2's are: it clears the open shortfall on 11011 (amount_received defaults to it) and any more goes to 21011. Gas to 50140. Next: A3a USDT → USDC.",
    entities: ["STABYL-PAY"],
    required: ["amount_received"],
    // destination_amount and fee_pct come from the O1 (service.js resolveOfframp); the sample carries the Blotter example's
    sample: { trade_id: "", amount_received: 49974.65, tx_hash: "", gas_usd: 0, destination_amount: 49855, fee_pct: 0.24 },
    build(p, ctx) {
      const recv = num(p.amount_received);
      if (!(recv > 0)) throw new Error("amount_received must be more than 0");
      const usdOf = (amt) => amt / ctx.rate("USDT");
      const common = { PRODUCT: "OTC", CORRIDOR: OFFRAMP_CORRIDOR, ROUTE: "A", RAIL: "DFNS", CUSTOMER: p.client_id };
      // A top-up: against the shortfall still open on 11011 (shortfall_open, set by the server)
      if (Number(p.deposit_seq) > 1) {
        const open = r2(num(p.shortfall_open));
        const cleared = r2(Math.min(recv, open));
        const over = r2(recv - cleared);
        const lines = [L("10321", "D", "USDT", recv, { HOLDER: "OWN", ASSET: "USDT" }, "Client's USDT top-up received (off-ramp)")];
        if (cleared > 0) lines.push(L("11011", "C", "USD", cleared, {}, "Shortfall paid by the client"));
        if (over > 0) lines.push(L("21011", "C", "USDT", over, { ASSET: "USDT" }, "USDT received over the shortfall: owed to the client"));
        const residual = r2(usdOf(recv) - (over > 0 ? usdOf(over) : 0) - cleared);
        if (residual < 0) lines.push(L("50135", "D", "USD", -residual, { ASSET: "USDT" }, "USDT valued below face"));
        if (residual > 0) lines.push(L("50135", "C", "USD", residual, { ASSET: "USDT" }, "USDT valued above face"));
        lines.push(...gasLines(p.gas_usd, { ASSET: "USDT" }));
        return { common, documents: [{ company: "STABYL-PAY", lines }], headline: { amount: recv, currency: "USDT", counterparty: p.client_name || p.client_id } };
      }
      const t = offrampTerms(p);
      const diff = r2(recv - t.due);
      const lines = [
        L("10321", "D", "USDT", recv, { HOLDER: "OWN", ASSET: "USDT" }, "Client's USDT received (off-ramp)"),
        L("21020", "C", "USD", t.destination, {}, "USD owed to the beneficiary"),
        L("40120", "C", "USD", t.fee, {}, `Off-ramp fee (${t.pct}%)`),
      ];
      if (diff > 0) lines.push(L("21011", "C", "USDT", diff, { ASSET: "USDT" }, "USDT received over what's due: owed to the client"));
      if (diff < 0) lines.push(L("11011", "D", "USD", -diff, {}, "USDT short of what's due: receivable from the client"));
      // USDT at its rate against USD at face: the residual is conversion spread
      const residual = r2(usdOf(recv) - (diff > 0 ? usdOf(diff) : 0) + (diff < 0 ? -diff : 0) - t.destination - t.fee);
      if (residual < 0) lines.push(L("50135", "D", "USD", -residual, { ASSET: "USDT" }, "USDT valued below face"));
      if (residual > 0) lines.push(L("50135", "C", "USD", residual, { ASSET: "USDT" }, "USDT valued above face"));
      lines.push(...gasLines(p.gas_usd, { ASSET: "USDT" }));
      return {
        common,
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: recv, currency: "USDT", counterparty: p.client_name || p.client_id },
      };
    },
  },
  {
    code: "otc.offramp_refund",
    // A second refund on the trade is O3B, O3C… (refund_seq, set by the server)
    tradeStep: (p) => `O3${seqLetter(p.refund_seq)}`,
    step: "O3",
    product: "OTC",
    title: "USDT off-ramp: excess USDT refunded to the client",
    description:
      "USDT the client sent over what the off-ramp needed (open on 21011 for the trade, from O2 or a top-up) goes back to its wallet from the DFNS hot wallet: Dr 21011 (ASSET USDT) / Cr 10321 (OWN). amount defaults to what's open and can't be more. Gas to 50140.",
    entities: ["STABYL-PAY"],
    required: ["amount"],
    sample: { trade_id: "", amount: 25.35, tx_hash: "", gas_usd: 0 },
    build(p) {
      const amt = r2(num(p.amount));
      if (!(amt > 0)) throw new Error("amount must be more than 0");
      return {
        common: { PRODUCT: "OTC", CORRIDOR: OFFRAMP_CORRIDOR, ROUTE: "A", RAIL: "DFNS", CUSTOMER: p.client_id },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L("21011", "D", "USDT", amt, { ASSET: "USDT" }, "Excess USDT refunded to the client"),
              L("10321", "C", "USDT", amt, { HOLDER: "OWN", ASSET: "USDT" }, "USDT back to the client's wallet"),
              ...gasLines(p.gas_usd, { ASSET: "USDT" }),
            ],
          },
        ],
        headline: { amount: amt, currency: "USDT", counterparty: p.client_name || p.client_id },
      };
    },
  },
  {
    code: "otc.stablecoin_conversion",
    tradeStep: (p) => (p.to_asset === "OUSD" ? "A3B" : "A3A"), // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A3a/A3b",
    product: "OTC",
    title: "Route A: stablecoin swap (USDT→USDC→OUSD)",
    description: "Swap between DFNS wallet assets via Codex or a conversion provider. Value given up above value received is conversion spread (50135); gas to 50140.",
    entities: ["STABYL-PAY"],
    required: ["from_asset", "to_asset", "amount_sent", "amount_received"],
    sample: { trade_id: "TRD-20261208-0051", from_asset: "USDT", to_asset: "USDC", amount_sent: 6896.55, amount_received: 6895.86, gas_usd: 1.2, rail: "CODEX", route: "A", corridor: "NGN-USD" },
    build(p, ctx) {
      const sentUsd = num(p.amount_sent) / ctx.rate(p.from_asset);
      const recvUsd = num(p.amount_received) / ctx.rate(p.to_asset);
      const spread = r2(sentUsd - recvUsd);
      const lines = [
        L(walletFor(p.to_asset), "D", p.to_asset, num(p.amount_received), { HOLDER: "OWN", ASSET: p.to_asset }, `${p.to_asset} received`),
        L(walletFor(p.from_asset), "C", p.from_asset, num(p.amount_sent), { HOLDER: "OWN", ASSET: p.from_asset }, `${p.from_asset} sent`),
      ];
      if (spread > 0) lines.push(L("50135", "D", "USD", spread, { ASSET: p.from_asset }, "Conversion spread"));
      if (spread < 0) lines.push(L("50135", "C", "USD", -spread, { ASSET: p.from_asset }, "Conversion gain"));
      lines.push(...gasLines(p.gas_usd, { ASSET: p.from_asset }));
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: p.rail },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: num(p.amount_sent), currency: p.from_asset, counterparty: p.rail },
      };
    },
  },
  {
    code: "otc.bridge_offramp",
    tradeStep: "A3C", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A3c",
    product: "OTC",
    title: "Route A: OUSD off-ramped to USD at Bridge",
    description: "OUSD sent to Bridge and converted to USD. Any shortfall of USD received against OUSD sent is conversion spread.",
    entities: ["STABYL-PAY"],
    required: ["ousd_sent", "usd_received"],
    sample: { trade_id: "TRD-20261208-0051", ousd_sent: 6895.86, usd_received: 6895.86, gas_usd: 0.85, route: "A", corridor: "NGN-USD" },
    build(p) {
      const shortfall = r2(num(p.ousd_sent) - num(p.usd_received));
      const lines = [
        L("10330", "D", "USD", num(p.usd_received), { HOLDER: "OWN" }, "USD received at Bridge"),
        L("10323", "C", "OUSD", num(p.ousd_sent), { HOLDER: "OWN", ASSET: "OUSD" }, "OUSD sent to Bridge"),
      ];
      if (shortfall > 0) lines.push(L("50135", "D", "USD", shortfall, { ASSET: "OUSD" }, "Off-ramp shortfall"));
      lines.push(...gasLines(p.gas_usd, { ASSET: "OUSD" }));
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: "BRIDGE" },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: num(p.usd_received), currency: "USD", counterparty: "Bridge" },
      };
    },
  },
  {
    code: "otc.bridge_payout",
    tradeStep: "A4A5", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A4–A5",
    product: "OTC",
    title: "Route A: Bridge pays the beneficiary",
    description:
      "Bridge pays the payee from Stabyl's USD at Bridge: Dr 21020 / Cr 10330 (OWN). Bridge bills its fee monthly, so it is accrued: Dr 50130 / Cr 20120. The fee is the order form's on the value date for payment_rail (WIRE $10, SWIFT 0.05% + $20 a payment, ACH or FPS $0.50); a payout from OUSD (source_asset, default OUSD) is credited its orchestration fee in full, any other is charged it (0.05% from 13 Oct 2026). From OUSD both show, as the invoice bills them: the Orchestration Volume Fee % (Dr 50130 / Cr 20120) and the Open USD – Discounted Token Orchestration Volume Credit (Dr 20120 / Cr 50130), netting to nothing. bridge_fee_usd overrides it. Before posting, the console warns when the payout would leave Stabyl's own USD at Bridge (10330, HOLDER = OWN) below the Bridge float minimum set under OTC charges.",
    entities: ["STABYL-PAY"],
    required: ["usd_amount"],
    sample: { trade_id: "TRD-20261208-0051", usd_amount: 6896.55, payment_rail: "WIRE", source_asset: "OUSD", payments: 1, beneficiary: "Shenzhen Parts Co.", route: "A", corridor: "NGN-USD" },
    build(p, ctx) {
      const usd = num(p.usd_amount);
      const rail = paymentRailOf(p);
      const payments = num(p.payments, 1);
      const source = String(p.source_asset || "OUSD").toUpperCase();
      const fee = bridgeAccrual(p, ctx, { kind: "PAYOUT", rail, usd, sourceAsset: source, payments, orchestrated: source !== "USD" });
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: "BRIDGE" },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [...payoutDebit(p, usd, `Payout to ${p.beneficiary || "beneficiary"}`), L("10330", "C", "USD", usd, { HOLDER: "OWN" }, `Bridge payout (${rail})`), ...bridgeFeeLines(fee, {}, `Bridge ${rail} payout fee`)],
          },
        ],
        headline: { amount: usd, currency: "USD", counterparty: p.beneficiary },
        memo: { title: "Bridge fee (accrued to 20120, invoiced monthly)", rows: [["Payment rail", rail, ""], ...feeMemo(fee), ["Fee accrued (50130)", fee.total, "USD"]] },
      };
    },
  },
  {
    code: "otc.bank_offramp",
    tradeStep: "A3D", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A3d",
    product: "OTC",
    title: "Route A (bank): USDC off-ramped to USD at Augustus",
    description: "Route A, variant BANK: the desk's USDC goes to the Augustus FBO account (10450), which credits USD. Dr 10450 (HOLDER = OWN: it passes straight to the beneficiary) / Cr 10322 USDC. Any shortfall of USD received against USDC sent is conversion spread (50135); gas to 50140. The Augustus FBO account opens in Q1 2027: before then this warns.",
    entities: ["STABYL-PAY"],
    required: ["usdc_sent", "usd_received"],
    sample: { trade_id: "TRD-20261215-0101", usdc_sent: 6896.55, usd_received: 6896.55, gas_usd: 0.4, route: "A", variant: "BANK", corridor: "NGN-USD" },
    build(p, ctx) {
      const sent = num(p.usdc_sent), got = num(p.usd_received);
      if (!(sent > 0) || !(got > 0)) throw new Error("usdc_sent and usd_received must be positive");
      if (variantOf(p) !== "BANK") throw new Error("A3d is for route A, variant BANK (USDC through Augustus)");
      const shortfall = r2(sent / ctx.rate("USDC") - got);
      const lines = [
        L("10450", "D", "USD", got, { HOLDER: "OWN" }, "USD received at Augustus (A · Augustus)"),
        L("10322", "C", "USDC", sent, { HOLDER: "OWN", ASSET: "USDC" }, "USDC sent to Augustus"),
      ];
      if (shortfall > 0) lines.push(L("50135", "D", "USD", shortfall, { ASSET: "USDC" }, "Off-ramp shortfall at Augustus"));
      if (shortfall < 0) lines.push(L("50135", "C", "USD", -shortfall, { ASSET: "USDC" }, "Off-ramp gain at Augustus"));
      lines.push(...gasLines(p.gas_usd, { ASSET: "USDC" }));
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: "AUGUSTUS" },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: got, currency: "USD", counterparty: "Augustus" },
        warnings: String(ctx.valueDate) < "2027-01-01" ? ["The Augustus FBO account opens in Q1 2027: check the USD really landed at Augustus"] : [],
      };
    },
  },
  {
    code: "otc.bank_payout",
    tradeStep: "A4B", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A4b",
    product: "OTC",
    title: "Route A (bank): Augustus pays the beneficiary",
    description: "Route A, variant BANK: Augustus pays the beneficiary from 10450. Dr 21020 / Cr 10450. Its fee (fee_usd, from Augustus's advice: no schedule is held here) posts Dr 50110 Payout / Bank Rail Fees (RAIL = AUGUSTUS) / Cr 10450.",
    entities: ["STABYL-PAY"],
    required: ["usd_amount"],
    sample: { trade_id: "TRD-20261215-0101", usd_amount: 6896.55, fee_usd: 15, beneficiary: "Shenzhen Parts Co.", route: "A", variant: "BANK", corridor: "NGN-USD" },
    build(p) {
      const usd = num(p.usd_amount), fee = r2(num(p.fee_usd));
      if (variantOf(p) !== "BANK") throw new Error("A4b is for route A, variant BANK (USDC through Augustus)");
      const lines = [...payoutDebit(p, usd, `Payout to ${p.beneficiary || "beneficiary"} (A · Augustus)`), L("10450", "C", "USD", usd, { HOLDER: "OWN" }, "Augustus payout")];
      if (fee > 0) lines.push(L("50110", "D", "USD", fee, {}, "Augustus payout fee"), L("10450", "C", "USD", fee, { HOLDER: "OWN" }, "Augustus fee"));
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: "AUGUSTUS" },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: usd, currency: "USD", counterparty: p.beneficiary },
        memo: { title: "Augustus fee", rows: [["Fee charged (50110)", fee, "USD"]] },
      };
    },
  },
  {
    code: "otc.lp_stablecoin_sent",
    tradeStep: "A3L", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A3l",
    product: "OTC",
    title: "Route A (LP): USDT sent to an external LP",
    description: "Route A, variant LP: the desk sends the USDT it bought to an external LP, which then pays the beneficiary in USD (confirmed with B2-direct, otc.lp_confirmed). Dr 11510 LP Receivable (RAIL = lp_code) at the USD the LP credits / Cr 10321 USDT. usd_credited defaults to the USDT's USD value; if the LP credits less, the difference is conversion spread (50135). Gas to 50140. lp_code comes from the C3's rail when left out.",
    entities: ["STABYL-PAY"],
    required: ["usdt_sent", "lp_code"],
    sample: { trade_id: "TRD-20261215-0102", usdt_sent: 6896.55, usd_credited: 6896.55, lp_code: "LP01", gas_usd: 1.1, route: "A", variant: "LP", corridor: "NGN-USD" },
    build(p, ctx) {
      const sent = num(p.usdt_sent);
      if (!(sent > 0)) throw new Error("usdt_sent must be positive");
      if (variantOf(p) !== "LP") throw new Error("A3l is for route A, variant LP (USDT to an external LP)");
      if (!/^LP\d{2}$/.test(String(p.lp_code || ""))) throw new Error("lp_code must be the LP's code (LP01…LP99)");
      const value = r2(sent / ctx.rate("USDT"));
      const credited = p.usd_credited === undefined || p.usd_credited === null || p.usd_credited === "" ? value : r2(num(p.usd_credited));
      const spread = r2(value - credited);
      const lines = [
        L("11510", "D", "USD", credited, {}, `USD due from ${p.lp_code} for USDT (A · LP)`),
        L("10321", "C", "USDT", sent, { HOLDER: "OWN", ASSET: "USDT" }, `USDT sent to ${p.lp_code}`),
      ];
      if (spread > 0) lines.push(L("50135", "D", "USD", spread, { ASSET: "USDT" }, `${p.lp_code} conversion spread`));
      if (spread < 0) lines.push(L("50135", "C", "USD", -spread, { ASSET: "USDT" }, `${p.lp_code} conversion gain`));
      lines.push(...gasLines(p.gas_usd, { ASSET: "USDT" }));
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: p.lp_code },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: sent, currency: "USDT", counterparty: p.lp_code },
        memo: { title: "LP receivable", rows: [["USDT sent", sent, "USDT"], ["USD due from LP (11510)", credited, "USD"]] },
      };
    },
  },
  {
    code: "otc.lp_funded",
    tradeStep: "B1", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "B1",
    product: "OTC",
    title: "Route B: Settyl pays the fiat LP in naira",
    description: "Settyl pays the LP's Nigerian account on Stabyl Payments' behalf; Stabyl Payments books the USD the LP now owes (usd_due = amount_ngn ÷ rate, derived) and relieves 13013 at its book rate, the difference to 79010. KongaPay's payout fee is paid by Settyl from 10131 and recharged at cost, as on A1. Route B only. amount_ngn, rate, route, corridor and lp_code (the C3's rail when it is an LP) come from the linked C3: leave them out, or send the same values. On NGN-EUR / NGN-GBP the LP owes EUR / GBP, on 11511 / 11512.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["amount_ngn", "rate", "lp_code"],
    sample: { trade_id: "TRD-20261207-0042", funding_journal_id: "", amount_ngn: 9896549.25, rate: 1435, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" },
    build(p, ctx) {
      const amt = num(p.amount_ngn);
      const kp = kongapayRecharge(p, ctx);
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: p.lp_code },
        documents: [
          {
            company: "SETTYL",
            lines: [
              L(IC.DUE_TO["STABYL-PAY"], "D", "NGN", amt, {}, "IC – LP paid on behalf", { ic_partner: "STABYL-PAY" }),
              L("10130", "C", "NGN", amt, { HOLDER: "CLIENT" }, `Naira to ${p.lp_code}`),
              ...kp.settyl,
            ],
          },
          { company: "STABYL-PAY", lines: [...lpFundedSP(ctx, p), ...kp.sp] },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: p.lp_code },
        memo: { title: "LP receivable", rows: [usdDueMemo(p), ...kp.memo] },
      };
    },
  },
  {
    code: "otc.lp_confirmed",
    tradeStep: "B2D", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "B2-direct",
    product: "OTC",
    title: "Route B: LP confirms USD paid to payee",
    description: "The LP pays USD straight to the payee; clears the LP receivable (11510) against the payout liability (21020). Explicit LP fee to 50120. On NGN-EUR / NGN-GBP the LP pays EUR / GBP: 11511 / 11512 against 21022 / 21023, in that currency.",
    entities: ["STABYL-PAY"],
    required: ["usd_amount", "lp_code"],
    sample: { trade_id: "TRD-20261207-0042", usd_amount: 6896.55, lp_fee_usd: 5, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" },
    build(p, ctx) {
      checkPayRoute(p);
      const lines = [
        ...payoutDebit(p, num(p.usd_amount), "Payout confirmed by LP", ctx),
        ...payLine(p, ctx, lpAcct(p), "C", num(p.usd_amount), {}, "LP receivable cleared"),
      ];
      if (num(p.lp_fee_usd) > 0) {
        lines.push(L("50120", "D", "USD", num(p.lp_fee_usd), {}, "LP payout fee"));
        lines.push(L("21510", "C", "USD", num(p.lp_fee_usd), {}, "LP fee payable"));
      }
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: p.lp_code },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: num(p.usd_amount), currency: payCcy(p), counterparty: p.lp_code },
      };
    },
  },
  {
    code: "otc.ifx_received",
    tradeStep: "B2VR", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "B2-via (receipt)",
    product: "OTC",
    title: "Route B-via: LP pays USD into IFX",
    description: "The LP pays the USD it owes into Stabyl Payments' IFX account; clears the LP receivable. The payout from IFX is a separate event, often on a later day (10350 stays open until then). Confirm which entity owns the IFX account (D13).",
    entities: ["STABYL-PAY"],
    required: ["usd_amount", "lp_code"],
    sample: { usd_amount: 6896.55, lp_code: "LP02", route: "B-VIA", corridor: "NGN-USD", trade_id: "TRD-20261209-0019" },
    build(p) {
      const usd = num(p.usd_amount);
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route || "B-VIA", RAIL: p.lp_code },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [L("10350", "D", "USD", usd, { HOLDER: "OWN" }, `USD from ${p.lp_code} into IFX`), L("11510", "C", "USD", usd, {}, "LP receivable cleared")],
          },
        ],
        headline: { amount: usd, currency: "USD", counterparty: `${p.lp_code} → IFX` },
      };
    },
  },
  {
    code: "otc.ifx_payout",
    tradeStep: "B2VP", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "B2-via (payout)",
    product: "OTC",
    title: "Route B-via: Stabyl Payments pays out from IFX",
    description: "Stabyl Payments pays the beneficiary from IFX: Dr 21020 / Cr 10350. IFX's payout fee: Dr 50110 (RAIL = IFX) / Cr 10350.",
    entities: ["STABYL-PAY"],
    required: ["usd_amount"],
    sample: { usd_amount: 6896.55, ifx_fee_usd: 15, beneficiary: "Shenzhen Parts Co.", route: "B-VIA", corridor: "NGN-USD", trade_id: "TRD-20261209-0019" },
    build(p) {
      const usd = num(p.usd_amount);
      const fee = num(p.ifx_fee_usd);
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route || "B-VIA", RAIL: "IFX" },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              ...payoutDebit(p, usd, `Payout to ${p.beneficiary || "beneficiary"}`),
              L("10350", "C", "USD", usd, { HOLDER: "OWN" }, "IFX payout"),
              L("50110", "D", "USD", fee, {}, "IFX payout fee"),
              L("10350", "C", "USD", fee, { HOLDER: "OWN" }, "IFX payout fee"),
            ],
          },
        ],
        headline: { amount: usd, currency: "USD", counterparty: p.beneficiary },
      };
    },
  },
  {
    code: "otc.mercury_received",
    tradeStep: "B2IR", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "B2-Inc (receipt)",
    product: "OTC",
    title: "Route B-Inc: LP pays USD into Mercury (Stabyl, Inc.)",
    description: "The LP pays into Stabyl, Inc.'s Mercury account. One MEM intercompany journal: Stabyl, Inc. Dr 10510 Mercury / Cr 13012 Due To – Stabyl Payments; Stabyl Payments Dr 13015 Due From – Stabyl, Inc. / Cr 11510. The payout runs back through the same intercompany accounts (B2-Inc payout).",
    entities: ["STABYL-INC", "STABYL-PAY"],
    required: ["usd_amount", "lp_code"],
    sample: { usd_amount: 6896.55, lp_code: "LP03", route: "B-INC", corridor: "NGN-USD", trade_id: "TRD-20261209-0024" },
    build(p) {
      const usd = num(p.usd_amount);
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route || "B-INC", RAIL: p.lp_code },
        documents: [
          {
            company: "STABYL-INC",
            lines: [
              L("10510", "D", "USD", usd, { HOLDER: "OWN" }, `USD from ${p.lp_code} into Mercury`),
              L(IC.DUE_TO[SP], "C", "USD", usd, {}, "IC – Stabyl Payments", { ic_partner: SP }),
            ],
          },
          {
            company: SP,
            lines: [
              L(IC.DUE_FROM["STABYL-INC"], "D", "USD", usd, {}, "IC – Stabyl, Inc. (Mercury)", { ic_partner: "STABYL-INC" }),
              L("11510", "C", "USD", usd, {}, "LP receivable cleared"),
            ],
          },
        ],
        headline: { amount: usd, currency: "USD", counterparty: `${p.lp_code} → Mercury` },
      };
    },
  },
  {
    code: "otc.mercury_payout",
    tradeStep: "B2IP", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "B2-Inc (payout)",
    product: "OTC",
    title: "Route B-Inc: Stabyl, Inc. pays the beneficiary from Mercury",
    description: "Stabyl, Inc. pays the payee from Mercury on Stabyl Payments' behalf, clearing the intercompany balance from the receipt: Stabyl, Inc. Dr 13012 / Cr 10510; Stabyl Payments Dr 21020 / Cr 13015. Mercury's payout fee (mercury_fee_usd, else the console's) is paid by Stabyl, Inc. and recharged to Stabyl Payments at cost in the same journal: Stabyl, Inc. Dr 13011 / Cr 10510; Stabyl Payments Dr 50110 (RAIL = MERCURY) / Cr 13016.",
    entities: ["STABYL-INC", "STABYL-PAY"],
    required: ["usd_amount"],
    sample: { usd_amount: 6896.55, mercury_fee_usd: 5, beneficiary: "Shenzhen Parts Co.", route: "B-INC", corridor: "NGN-USD", trade_id: "TRD-20261209-0024" },
    build(p, ctx) {
      const usd = num(p.usd_amount);
      const m = mercuryRecharge(mercuryFeeOf(p, ctx));
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route || "B-INC", RAIL: "MERCURY" },
        documents: [
          {
            company: "STABYL-INC",
            lines: [
              L(IC.DUE_TO[SP], "D", "USD", usd, {}, "IC – payout for Stabyl Payments", { ic_partner: SP }),
              L("10510", "C", "USD", usd, { HOLDER: "OWN" }, `Mercury payout to ${p.beneficiary || "beneficiary"}`),
              ...m.inc,
            ],
          },
          {
            company: SP,
            lines: [
              ...payoutDebit(p, usd, `Payout to ${p.beneficiary || "beneficiary"} (via Stabyl, Inc.)`),
              L(IC.DUE_FROM["STABYL-INC"], "C", "USD", usd, {}, "IC – Stabyl, Inc.", { ic_partner: "STABYL-INC" }),
              ...m.sp,
            ],
          },
        ],
        memo: m.memo.length ? { title: "Mercury fee", rows: m.memo } : null,
        headline: { amount: usd, currency: "USD", counterparty: p.beneficiary },
      };
    },
  },
  {
    code: "otc.facility_drawdown",
    tradeStep: "P1", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "P1",
    product: "OTC",
    title: "KongaPay facility applied to a trade (pre-funding)",
    description: "Settyl's NGN 2B KongaPay facility (27% p.a.) is already disbursed to it; P1 applies a portion of it to one rate-locked trade, before the client pays. Borrowed money goes to the own-funds account (10131, HOLDER = OWN) and never mixes with client naira. The amount is what P2 then pays the desk or LP: the lock's USD owed × the rate paid (the quoted buy rate to start with). Then P2 pays it out.",
    entities: ["SETTYL"],
    required: ["amount_ngn"],
    sample: { trade_id: "", amount_ngn: 9896549.25, facility_ref: "KPAY/ICL/2026/001" },
    build(p) {
      return {
        common: {},
        documents: [
          {
            company: "SETTYL",
            lines: [
              L("10131", "D", "NGN", num(p.amount_ngn), { HOLDER: "OWN" }, "Facility drawdown"),
              L("25010", "C", "NGN", num(p.amount_ngn), {}, p.facility_ref || "KongaPay facility"),
            ],
          },
        ],
        headline: { amount: num(p.amount_ngn), currency: "NGN", counterparty: "KongaPay (related party)" },
      };
    },
  },
  {
    code: "otc.prefunded_funding",
    tradeStep: "P2", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "P2",
    product: "OTC",
    title: "Pre-funded: Settyl funds A1 or B1 before the client pays",
    description: "The rate is locked and Settyl pays the naira leg from the facility drawdown (10131, HOLDER = OWN), not from client funds. Stabyl Payments posts as A1 (route A: desk NGN wallet) or B1 (route B: LP receivable, usd_due = amount_ngn ÷ rate, derived), at the deal rate: a P2 starts the trade, so nothing is relieved at another trade's rate. The C3 that links to this P2 debits 11010 Client Trade Receivable instead of 21010 (prefunded follows the link). KongaPay's payout fee is paid by Settyl from 10131 and recharged at cost, as on A1. Then P3 (client pays, links to this P2), P4 (to own funds), P5 (facility repaid) and C4.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["amount_ngn", "rate", "route"],
    sample: { amount_ngn: 9896549.25, rate: 1435, route: "B-DIRECT", lp_code: "LP01", corridor: "NGN-USD", trade_id: "", prefunding_days: 1 },
    build(p, ctx) {
      const amt = num(p.amount_ngn);
      const desk = p.route === "A";
      if (!desk && !p.lp_code) throw new Error("Route B pre-funding needs lp_code (as B1)");
      const kp = kongapayRecharge(p, ctx);
      const rows = [...(p.prefunding_days ? [["Pre-funding days (Blotter, D12)", num(p.prefunding_days), ""]] : []), ...(desk ? [] : [usdDueMemo(p)]), ...kp.memo];
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, ...(desk ? {} : { RAIL: p.lp_code }) },
        documents: [
          {
            company: "SETTYL",
            lines: [
              L(IC.DUE_TO[SP], "D", "NGN", amt, {}, `IC – pre-funded ${desk ? "desk funding" : "LP payment"}`, { ic_partner: SP }),
              L("10131", "C", "NGN", amt, { HOLDER: "OWN" }, desk ? "Facility naira to desk wallet" : `Facility naira to ${p.lp_code}`),
              ...kp.settyl,
            ],
          },
          { company: SP, lines: [...(desk ? deskFundedSP(ctx, p) : lpFundedSP(ctx, p)), ...kp.sp] },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: desk ? "Desk wallet (pre-funded)" : `${p.lp_code} (pre-funded)` },
        memo: rows.length ? { title: "Pre-funding", rows } : null,
      };
    },
  },
  {
    code: "otc.prefunded_client_paid",
    // Document No. stage: STB-<trade stamp>-<fill><code>; top-up payments (payment_seq, set
    // by the server) are P3B, P3C…
    tradeStep: (p) => `P3${seqLetter(p.payment_seq)}`,
    step: "P3",
    product: "OTC",
    title: "Pre-funded: client's naira arrives",
    description: "The client pays for a trade already executed. It lands with Settyl as client money: Settyl Dr 10130 (HOLDER = CLIENT; or 10140 / 10141 / 11110 by received_into, as on C2, then swept by C2S) / Cr 13012; Stabyl Payments Dr 13013 / Cr 11010. Both Stabyl Payments lines clear at their book rates; the difference is the genuine FX on the pre-funded exposure (79010). P4 then moves the naira to own funds.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["amount_ngn"],
    sample: { client_id: "CL-1101", client_name: "Delta Cocoa Exporters", amount_ngn: 10005000, corridor: "NGN-USD", trade_id: "TRD-20261210-0063", funding_journal_id: "", received_into: "KONGAPAY" },
    build(p, ctx) {
      const amt = num(p.amount_ngn);
      const ic = relieve(ctx, IC.DUE_FROM.SETTYL, "D", amt, null, {}, "IC – Settyl", { ic_partner: "SETTYL" });
      const recv = relieve(ctx, "11010", "C", amt, null, {}, "Client receivable settled");
      // Each relief carries its own 79010 against the daily rate; net them into one line
      const fx = r2([...ic, ...recv].filter((l) => l.account === "79010").reduce((s, l) => s + (l.side === "D" ? 1 : -1) * l.amount, 0));
      const lines = [...ic, ...recv].filter((l) => l.account !== "79010");
      // Both relieved at the daily rate, so what's left is the gap between their book rates
      if (fx) lines.push(L("79010", fx > 0 ? "D" : "C", "USD", Math.abs(fx), {}, `Realised FX on pre-funded receivable: NGN ${fmtAmt(amt)}, 13013 @ ${rateOf(amt, ic[0].lcy ?? amt / ctx.rate("NGN"))} vs 11010 @ ${rateOf(amt, recv[0].lcy ?? amt / ctx.rate("NGN"))} (book)`));
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, CUSTOMER: p.client_id },
        documents: [
          {
            company: "SETTYL",
            lines: [
              L(receivedInto(p).account, "D", "NGN", amt, { HOLDER: "CLIENT" }, `Client naira for pre-funded trade ${p.trade_id || ""}${seqLetter(p.payment_seq) ? ` (top-up ${seqLetter(p.payment_seq)})` : ""}`.trim()),
              L(IC.DUE_TO[SP], "C", "NGN", amt, {}, "IC – Stabyl Payments", { ic_partner: SP }),
            ],
          },
          { company: SP, lines },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: p.client_name || p.client_id },
        ...(seqLetter(p.payment_seq) ? { memo: { title: `Top-up payment ${seqLetter(p.payment_seq)} for trade ${p.trade_id || ""}`.trim(), rows: [["Client payment on this trade", `${p.payment_seq} (${seqLetter(p.payment_seq)})`, ""]] } } : {}),
      };
    },
  },
  {
    code: "otc.prefunded_released",
    tradeStep: "P4", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "P4",
    product: "OTC",
    title: "Pre-funded: settled naira leaves client money",
    description: "The naira received in P3 settled a receivable, so it is no longer client money. Settyl moves it to own funds: Dr 10131 (HOLDER = OWN) / Cr 10130 (HOLDER = CLIENT). It then repays the facility (P5) and pays the margin (C4 with prefunded = true) from 10131.",
    entities: ["SETTYL"],
    required: ["amount_ngn"],
    sample: { amount_ngn: 10005000, client_id: "CL-1101", trade_id: "TRD-20261210-0063" },
    build(p) {
      const amt = num(p.amount_ngn);
      return {
        common: { PRODUCT: "OTC", CUSTOMER: p.client_id },
        documents: [
          {
            company: "SETTYL",
            lines: [
              L("10131", "D", "NGN", amt, { HOLDER: "OWN" }, `Settled receivable ${p.trade_id || ""}: to own funds`.trim()),
              L("10130", "C", "NGN", amt, { HOLDER: "CLIENT" }, "No longer client money"),
            ],
          },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: "Settyl client → own funds" },
      };
    },
  },
  {
    code: "otc.facility_repaid",
    tradeStep: "P5", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "P5",
    product: "OTC",
    title: "KongaPay facility repaid",
    description: "Settyl repays the drawdown from own funds: Dr 25010 / Cr 10131 (HOLDER = OWN). Interest paid with it, if any, clears 25020.",
    entities: ["SETTYL"],
    required: ["amount_ngn"],
    sample: { trade_id: "", amount_ngn: 9896549.25, interest_ngn: 7320.74, facility_ref: "KPAY/ICL/2026/001" },
    build(p) {
      const amt = num(p.amount_ngn);
      const interest = num(p.interest_ngn);
      return {
        common: {},
        documents: [
          {
            company: "SETTYL",
            lines: [
              L("25010", "D", "NGN", amt, {}, `Facility repaid ${p.facility_ref || ""}`.trim()),
              L("10131", "C", "NGN", amt, { HOLDER: "OWN" }, "Facility repayment"),
              L("25020", "D", "NGN", interest, {}, "Facility interest paid"),
              L("10131", "C", "NGN", interest, { HOLDER: "OWN" }, "Facility interest paid"),
            ],
          },
        ],
        headline: { amount: amt + interest, currency: "NGN", counterparty: "KongaPay (related party)" },
      };
    },
  },
  {
    code: "otc.facility_interest",
    // Document No. stage: STB-<trade stamp>-<fill><code>; one accrual per day, so later ones on the
    // trade (accrual_seq, set by the server) are numbered in base 36: P602, P603 … P6ZZ (1,295 days)
    tradeStep: (p) => `P6${Number(p.accrual_seq) > 1 ? Number(p.accrual_seq).toString(36).toUpperCase().padStart(2, "0") : ""}`,
    step: "P6",
    product: "OTC",
    title: "Daily facility interest accrual",
    description: "Interest on the KongaPay facility at the console's facility rate (OTC charges; rate_pa overrides it, as a fraction: 0.27), actual/365, accrued daily in Settyl. The rate used is saved on each accrual. On a pre-funded trade it is posted automatically: the first accrual as soon as the payout (P2) is posted, then one per day, each on its own value date, until the facility is repaid (P5; its day isn't accrued). The schedule stages, approves and posts them itself (no checker: each is a formula on the posted P2); a day already accrued is refused.",
    entities: ["SETTYL"],
    required: ["principal_ngn"],
    sample: { trade_id: "", principal_ngn: 9896549.25, days: 1, corridor: "NGN-USD" },
    build(p, ctx) {
      const rate = facilityRateOf(p, ctx);
      const interest = r2((num(p.principal_ngn) * rate * num(p.days, 1)) / 365);
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor },
        documents: [
          {
            company: "SETTYL",
            lines: [L("70110", "D", "NGN", interest, {}, "Facility interest"), L("25020", "C", "NGN", interest, {}, "Accrued interest – KongaPay")],
          },
        ],
        headline: { amount: interest, currency: "NGN", counterparty: "KongaPay (related party)" },
        memo: { title: "Facility interest (actual/365)", rows: [["Facility applied", r2(num(p.principal_ngn)), "NGN"], ["Rate a year", `${r2(rate * 100)}%`, ""], ["Days", num(p.days, 1), ""], ["Interest", interest, "NGN"]] },
      };
    },
  },
  {
    code: "otc.cost_of_funds_recharge",
    step: "P7",
    product: "OTC",
    title: "Monthly cost-of-funds recharge",
    description: "Settyl recharges the month's facility interest on pre-funded trades to Stabyl Payments, with the transfer-pricing markup (D10). One MEM intercompany journal: Settyl Dr 13012 / Cr 40520; Stabyl Payments Dr 50160 (daily rate) / Cr 13013 (book rate). The markup is the console's cost-of-funds markup unless markup_pct is sent. Allocate by route and corridor from the Blotter's pre-funding days: allocations [{ route, corridor, interest_ngn }].",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["interest_ngn"],
    sample: {
      period: "2026-12",
      interest_ngn: 21962.22,
      allocations: [
        { route: "A", corridor: "NGN-USD", interest_ngn: 14641.48 },
        { route: "B-DIRECT", corridor: "NGN-USD", interest_ngn: 7320.74 },
      ],
    },
    build(p, ctx) {
      const pct = num(p.markup_pct, chargesOf(ctx).costOfFundsMarkupPct);
      const markup = pct / 100;
      const base = allocate(p, "interest_ngn");
      const baseTotal = r2(base.reduce((s, a) => s + a.amount, 0));
      if (Math.abs(baseTotal - r2(num(p.interest_ngn))) > 0.005) throw new Error(`allocations total NGN ${baseTotal.toFixed(2)}, not interest_ngn ${r2(num(p.interest_ngn)).toFixed(2)}`);
      const rows = base.map((a) => ({ ...a, amount: r2(a.amount * (1 + markup)) }));
      const { total, documents } = icRecharge(ctx, rows, "40520", "50160", `Cost of funds ${p.period || ""}`.trim());
      return {
        common: { PRODUCT: "OTC" },
        documents,
        headline: { amount: total, currency: "NGN", counterparty: "Settyl → Stabyl Payments" },
        memo: { title: "Cost-of-funds recharge (D10)", rows: [["Facility interest", baseTotal, "NGN"], ["Markup", `${pct}%`, ""], ["Recharged", total, "NGN"]] },
      };
    },
  },

  // ─────────────────────── OTC exceptions (guide §10) ───────────────────────
  {
    code: "otc.client_refund",
    // Document No. stage: STB-<trade stamp>-<fill><code>; a further refund on the same
    // deposits (refund_seq, set by the server) is C2RB, C2RC…
    tradeStep: (p) => `C2R${seqLetter(p.refund_seq)}`,
    step: "C2R",
    product: "OTC",
    title: "Client naira refunded (cancelled, unfilled or excess)",
    description:
      "Returns client naira still open on 21010: a trade cancelled before execution (CANCELLED), the unfilled rest of a partial fill (UNFILLED), or a deposit above what the trade needed (EXCESS). Links to the C2 deposit(s), and 21010 is relieved at their book rate. Settyl Dr 13012 / Cr 10130 (HOLDER = CLIENT); Stabyl Payments Dr 21010 / Cr 13013, both at book rate, the difference to 79010. A fee kept in cancellation_fee_ngn: one the client agreed to on cancelling (CANCELLED; left out, the console's cancellation fee under OTC charges, capped at what is open; 0 waives it), or the lock's customer fee that no fill took (UNFILLED, amount_ngn 0 for a fee-only C2R). It posts Dr 21010 / Cr 40120 (ROUTE needed). An excess refund (EXCESS) keeps no fee. Unless remit_fee = false, the fee also leaves Settyl's client account for 10210 in the same journal, as C4 does for margin, so the client-funds test still passes. KongaPay's payout fee on the refund is paid by Settyl from 10131 and recharged to Stabyl Payments, as on A1.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["amount_ngn"],
    sample: { trade_id: "TRD-20261207-0042", funding_journal_ids: [], client_id: "CL-1042", client_name: "Adeyemi Imports Ltd", reason: "CANCELLED", amount_ngn: 9980000, cancellation_fee_ngn: 25000, route: "B-DIRECT", corridor: "NGN-USD" },
    build(p, ctx) {
      const refund = r2(num(p.amount_ngn));
      const fee = r2(num(p.cancellation_fee_ngn));
      const reason = String(p.reason || "CANCELLED").toUpperCase();
      if (!REFUND_REASONS[reason]) throw new Error(`reason must be one of ${Object.keys(REFUND_REASONS).join(", ")}`);
      if (refund < 0 || fee < 0 || !(refund + fee > 0)) throw new Error("amount_ngn and cancellation_fee_ngn can't be negative, and one must be above zero");
      // A fee kept: the client cancelled (CANCELLED), or the lock's customer fee no fill took (UNFILLED)
      if (fee > 0 && reason === "EXCESS") throw new Error("cancellation_fee_ngn applies when the client cancels (CANCELLED) or to the lock's fee no fill took (UNFILLED), not to an excess refund");
      if (fee > 0 && !p.route) throw new Error("route is required with a kept fee: 40120 carries ROUTE");
      const feeLabel = reason === "UNFILLED" ? "Customer fee retained (not taken by the fills)" : "Cancellation fee retained";
      const remit = fee > 0 && !(p.remit_fee === false || p.remit_fee === "false");
      const icAmt = r2(refund + (remit ? fee : 0));
      const seq = seqLetter(p.refund_seq);
      const label = `${reason === "UNFILLED" && refund <= 0 && fee > 0 ? "Lock fee no fill took" : REFUND_REASONS[reason]}${p.client_id ? ` ${p.client_id}` : ""}${seq ? ` (refund ${seq})` : ""}`;
      // Each relief carries its own 79010 against the daily rate; net them into one line (as P3)
      const relieved = [
        ...relieve(ctx, "21010", "D", r2(refund + fee), null, {}, label),
        ...(icAmt ? relieve(ctx, IC.DUE_FROM.SETTYL, "C", icAmt, null, {}, remit ? "IC – Settyl (refund and fee remitted)" : "IC – Settyl", { ic_partner: "SETTYL" }) : []),
      ];
      const fx = r2(relieved.filter((l) => l.account === "79010").reduce((s, l) => s + (l.side === "D" ? 1 : -1) * l.amount, 0));
      const spLines = relieved.filter((l) => l.account !== "79010");
      if (fee) spLines.push(L("40120", "C", "NGN", fee, {}, feeLabel));
      if (remit) spLines.push(L("10210", "D", "NGN", fee, { HOLDER: "OWN" }, `${reason === "UNFILLED" ? "Customer" : "Cancellation"} fee received from Settyl`));
      if (fx) {
        // 21010 and 13013 relieved at the daily rate against their own book rates
        const d = relieved.find((l) => l.account === "21010"), ic = relieved.find((l) => l.account === IC.DUE_FROM.SETTYL);
        const part = (l) => (l ? `${l.account} NGN ${fmtAmt(l.amount)} @ ${rateOf(l.amount, l.lcy ?? l.amount / ctx.rate("NGN"))}` : "");
        spLines.push(L("79010", fx > 0 ? "D" : "C", "USD", Math.abs(fx), {}, `Realised FX: ${[part(d), part(ic)].filter(Boolean).join(", ")} (book) vs @ ${fmtRate(ctx.rate("NGN"))} daily`));
      }
      // KongaPay charges the refund payout; a fee-only C2R (nothing refunded) pays nothing out
      const kp = refund ? kongapayRecharge(p, ctx) : { settyl: [], sp: [], memo: [] };
      if (kp.sp.length && !p.route) throw new Error("route is required for KongaPay's payout fee on the refund (50110 carries ROUTE); send it, link the trade's C1, or send kongapay_fee_ngn: 0");
      spLines.push(...kp.sp);
      const settyl = [
        ...(icAmt ? [L(IC.DUE_TO[SP], "D", "NGN", icAmt, {}, "IC – Stabyl Payments", { ic_partner: SP })] : []),
        ...(refund ? [L("10130", "C", "NGN", refund, { HOLDER: "CLIENT" }, `Refund to ${p.client_name || p.client_id || "client"}`)] : []),
        ...(remit ? [L("10130", "C", "NGN", fee, { HOLDER: "CLIENT" }, "Fee to Stabyl Payments")] : []),
        ...kp.settyl,
      ];
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, CUSTOMER: p.client_id },
        documents: [...(settyl.length ? [{ company: "SETTYL", lines: settyl }] : []), { company: SP, lines: spLines }],
        headline: { amount: refund || fee, currency: "NGN", counterparty: p.client_name || p.client_id },
        memo: {
          title: `Refund: ${REFUND_REASONS[reason].toLowerCase()}`,
          rows: [
            ["Refunded to the client", refund, "NGN"],
            ...(fee ? [[`${reason === "UNFILLED" ? "Customer" : "Cancellation"} fee kept (40120)`, fee, "NGN"], ["Fee remitted to Stabyl Payments", remit ? "Yes" : "No: it stays in Settyl's client account until remitted", ""]] : []),
            ...kp.memo,
          ],
        },
      };
    },
  },
  {
    code: "otc.payout_returned",
    tradeStep: "R1", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "R1",
    product: "OTC",
    title: "Payout failed or returned",
    description:
      "The beneficiary's bank rejects or returns a USD payout (A4–A5, B2). 21020 opens again, against where the money came back to: route A Dr 10330 Bridge (variant BANK: 10450 Augustus; variant LP: 11510, the LP owes it again); B-direct Dr 11510 (the LP owes it again); B-via Dr 10350 IFX; B-Inc through Stabyl, Inc. (Dr 10510 Mercury / Cr 13012; Stabyl Payments Dr 13015). Rail fees already paid stay in cost; Bridge's wire-return fee ($50, or return_fee_usd) is accrued Dr 50130 / Cr 20120. Then R2 pays it out again, to the beneficiary with corrected details or back to the client. route, variant and lp_code come from the trade's C3 when left out. On NGN-EUR / NGN-GBP (B-direct only) the payout account is 21022 / 21023 and the LP's 11511 / 11512, in that currency.",
    entities: ["STABYL-PAY", "STABYL-INC"],
    required: ["usd_amount", "route"],
    sample: { trade_id: "TRD-20261208-0051", usd_amount: 6896.55, route: "A", corridor: "NGN-USD", beneficiary: "Shenzhen Parts Co.", reason: "Beneficiary account closed" },
    build(p, ctx) {
      const usd = r2(num(p.usd_amount));
      const { rail, documents } = payoutLeg(p, usd, "returned", p.reason ? `Payout returned: ${p.reason}` : "Payout returned", 0, ctx);
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: rail },
        documents,
        headline: { amount: usd, currency: "USD", counterparty: p.beneficiary || rail },
      };
    },
  },
  {
    code: "otc.payout_resent",
    tradeStep: "R2", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "R2",
    product: "OTC",
    title: "Returned payout paid out again (beneficiary or client refund)",
    description:
      "Pays out USD that came back in R1: to the beneficiary with corrected details (payee BENEFICIARY), or refunded to the client in USD (payee CLIENT). Dr 21020 / Cr the account it is paid from: route A 10330 (variant BANK 10450, fee 50110; variant LP 11510, fee 50120 against 21510); B-direct 11510 (the LP pays it); B-via 10350; B-Inc Stabyl, Inc.'s Mercury (Dr 13012 / Cr 10510; Stabyl Payments Cr 13015). A rail fee posts as on the first payout: Bridge accrues its payment_rail fee from the order form (Dr 50130 / Cr 20120; fee_usd overrides it), LP 50120 against 21510, IFX 50110 (fee_usd); Mercury's fee is recharged by Stabyl, Inc. at cost (Stabyl, Inc. Dr 13011 / Cr 10510; Stabyl Payments Dr 50110 RAIL = MERCURY / Cr 13016; fee_usd, else mercury_fee_usd, else the console's). To re-convert to naira instead, book a new USD→NGN trade. On NGN-EUR / NGN-GBP (B-direct only) it pays from 21022 / 21023 through the LP's 11511 / 11512, in that currency.",
    entities: ["STABYL-PAY", "STABYL-INC"],
    required: ["usd_amount", "route"],
    sample: { trade_id: "TRD-20261208-0051", usd_amount: 6896.55, route: "A", corridor: "NGN-USD", payee: "BENEFICIARY", beneficiary: "Shenzhen Parts Co.", fee_usd: 3.45 },
    build(p, ctx) {
      const usd = r2(num(p.usd_amount));
      const payee = String(p.payee || "BENEFICIARY").toUpperCase();
      if (!["BENEFICIARY", "CLIENT"].includes(payee)) throw new Error("payee must be BENEFICIARY or CLIENT");
      const to = payee === "CLIENT" ? `USD refund to ${p.client_name || p.client_id || "client"}` : `Payout re-sent to ${p.beneficiary || "beneficiary"}`;
      const { rail, documents, memo } = payoutLeg(p, usd, "paid", to, num(p.fee_usd), ctx);
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: rail },
        documents,
        memo: memo?.length ? { title: "Mercury fee", rows: memo } : null,
        headline: { amount: usd, currency: "USD", counterparty: payee === "CLIENT" ? p.client_name || p.client_id || "Client" : p.beneficiary },
      };
    },
  },

  // ─────────────────────────── BRIDGE FEES ───────────────────────────
  // Bridge bills monthly in arrears. Transactions accrue their fee to 20120 (A4–A5, W2, R1, R2,
  // D6); the invoice (BI) moves the month to 20110 AP and trues up; Bridge debits it from 10330
  // (BP); the monthly minimum's shortfall is accrued at month end (BM) and re-measured by BI.
  // ── USD-NGN (reversed corridor): after the client's USD is on-ramped at Bridge (C2) ──
  {
    code: "otc.reverse_conversion",
    tradeStep: "U1", // Document No. stage: STB-<trade stamp>-1U1
    step: "U1",
    product: "OTC",
    title: "USD-NGN: desk sells the client's coin on Stabyl Pro (revenue)",
    description:
      "USD-NGN after C2: the desk sells the client's USDT (or USDC) on the Stabyl Pro order book for naira, and the trade's revenue is recognised, as C3 does on NGN-USD. Stabyl Payments: Dr 10310 desk NGN (proceeds_ngn, carried at the coin's USD value: the sale rate) / Cr the wallet (CLIENT); Dr 21011 / Cr 21021 Client Payout Payable – NGN for the naira owed (principal_ngn − fee_ngn), with principal_ngn = amount_sold × client_sell_rate rounded down to the kobo. Revenue at the sale rate: Cr 40110 expected spread (amount_sold × quoted_buy_rate − principal), Cr 40120 customer fee, and 40190 execution variance (proceeds − amount_sold × quoted_buy_rate; credit when favourable). The server takes asset, amount_sold (the coin C2 put on 21011 for the trade), the rates and the fee from the trade's C2 and rate lock (C1). The margin stays on the desk's naira.",
    entities: ["STABYL-PAY"],
    required: ["proceeds_ngn"],
    sample: { trade_id: "", client_id: "CL-1101", client_name: "Delta Cocoa Exporters", asset: "USDT", amount_sold: 10000, proceeds_ngn: 14485000, client_sell_rate: 1430, quoted_buy_rate: 1448, fee_ngn: 0, corridor: "USD-NGN", route: "A" },
    build(p, ctx) {
      if (!srcCurrency(p.corridor)) throw new Error(`U1 is for a reversed corridor (USD-NGN), not ${p.corridor || "NGN-USD"}: on NGN-USD the conversion is C3`);
      const asset = String(p.asset || "USDT").toUpperCase();
      if (!["USDT", "USDC"].includes(asset)) throw new Error(`asset must be USDT or USDC, not ${p.asset}`);
      const sold = r2(num(p.amount_sold)), proceeds = r2(num(p.proceeds_ngn));
      if (!(sold > 0) || !(proceeds > 0)) throw new Error("amount_sold and proceeds_ngn must be positive");
      const client = num(clientSell(p)), quoted = num(quotedBuy(p));
      if (!(client > 0)) throw new Error("client_sell_rate is required: the naira the client gets per USD (from the rate lock)");
      const q = quoted > 0 ? quoted : client;
      // The naira the client is owed for the coin sold, at its locked rate
      const principal = principalForSource(sold, client);
      const fee = r2(num(p.fee_ngn));
      if (fee < 0 || fee >= principal) throw new Error("fee_ngn must be zero or more, and less than the principal");
      const payable = r2(principal - fee);
      const spread = r2(sold * q - principal);
      const variance = r2(proceeds - sold * q);
      const usd = r2(sold / ctx.rate(asset));
      const saleRate = proceeds / usd;
      const fx = { NGN: saleRate };
      const sr = fmtRate(Math.round(saleRate * 10000) / 10000), qr = fmtRate(q);
      const lines = [
        L("10310", "D", "NGN", proceeds, {}, `Desk NGN from the client's ${asset} sold on Stabyl Pro`, { lcy: usd, rate_source: "sale rate" }),
        L(walletFor(asset), "C", asset, sold, { HOLDER: "CLIENT", ASSET: asset }, `Client ${asset} sold on order book`),
        L("21011", "D", asset, sold, { ASSET: asset }, `Client ${asset} converted`),
        L("21021", "C", "NGN", payable, {}, `Naira owed to the client: ${asset} ${fmtAmt(sold)} × ${fmtRate(client)}${fee ? ` − fee ${fmtAmt(fee)}` : ""}`, { fx }),
        L("40120", "C", "NGN", fee, {}, `Customer fee: NGN ${fmtAmt(fee)} @ ${sr}`, { fx }),
        spread >= 0
          ? L("40110", "C", "NGN", spread, {}, `Expected spread: ${asset} ${fmtAmt(sold)} × ${qr} − NGN ${fmtAmt(principal)} @ ${sr}`, { fx })
          : L("40110", "D", "NGN", -spread, {}, `Expected spread (negative): NGN ${fmtAmt(principal)} − ${asset} ${fmtAmt(sold)} × ${qr} @ ${sr}`, { fx }),
        variance >= 0
          ? L("40190", "C", "NGN", variance, {}, `Execution variance (favourable): NGN ${fmtAmt(proceeds)} − ${asset} ${fmtAmt(sold)} × ${qr} @ ${sr}`, { fx })
          : L("40190", "D", "NGN", -variance, {}, `Execution variance: ${asset} ${fmtAmt(sold)} × ${qr} − NGN ${fmtAmt(proceeds)} @ ${sr}`, { fx }),
      ];
      const margin = r2(spread + fee + variance);
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route || "A", RAIL: "STABYLPRO", CUSTOMER: p.client_id },
        documents: [{ company: SP, lines }],
        documentNo: p.trade_id,
        headline: { amount: sold, currency: asset, counterparty: p.client_name || p.client_id },
        memo: {
          title: "USD-NGN trade economics",
          rows: [
            [`${asset} sold on Stabyl Pro`, sold, asset],
            ["Naira received (10310)", proceeds, "NGN"],
            [`Sale rate (NGN per USD)`, Math.round(saleRate * 10000) / 10000, ""],
            ["Principal at the client rate", principal, "NGN"],
            ["Naira owed to the client (21021)", payable, "NGN"],
            ["Expected spread (40110)", spread, "NGN"],
            ["Customer fee (40120)", fee, "NGN"],
            ["Execution variance (40190)", variance, "NGN"],
            ["Margin before rail costs (stays on the desk)", margin, "NGN"],
            ["Margin before rail costs (USD)", r2(margin / saleRate), "USD"],
          ],
        },
      };
    },
  },
  {
    code: "otc.reverse_naira_to_settyl",
    tradeStep: "U2",
    step: "U2",
    product: "OTC",
    title: "USD-NGN: the client's naira moves from the desk to Settyl",
    description:
      "USD-NGN after U1: the naira owed to the client leaves the desk's Stabyl Pro balance for Settyl's KongaPay settlement account, where Settyl holds it as client money until it pays the client (U3). Intercompany: Stabyl Payments Dr 13013 Due From – Settyl / Cr 10310 (at its carrying rate, the difference to 79010); Settyl Dr 10130 (CLIENT) / Cr 13012 Due To – Stabyl Payments. amount_ngn defaults to the naira U1 put on 21021, less any earlier U2. The margin stays on the desk.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["amount_ngn"],
    sample: { trade_id: "", amount_ngn: 14300000, corridor: "USD-NGN", route: "A" },
    build(p, ctx) {
      if (!srcCurrency(p.corridor)) throw new Error(`U2 is for a reversed corridor (USD-NGN), not ${p.corridor || "NGN-USD"}`);
      const amt = r2(num(p.amount_ngn));
      if (!(amt > 0)) throw new Error("amount_ngn must be positive");
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, CUSTOMER: p.client_id },
        documents: [
          {
            company: "SETTYL",
            lines: [
              L("10130", "D", "NGN", amt, { HOLDER: "CLIENT" }, `Client naira from the Stabyl Pro desk${p.trade_id ? ` – ${p.trade_id}` : ""}`),
              L(IC.DUE_TO[SP], "C", "NGN", amt, {}, "IC – Stabyl Payments (client naira to pay out)", { ic_partner: SP }),
            ],
          },
          {
            company: SP,
            lines: [L(IC.DUE_FROM.SETTYL, "D", "NGN", amt, {}, "IC – Settyl (client naira to pay out)", { ic_partner: "SETTYL" }), ...relieve(ctx, "10310", "C", amt, null, {}, "Desk NGN to Settyl for the client's payout")],
          },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: "Desk → Settyl" },
      };
    },
  },
  {
    code: "otc.reverse_naira_payout",
    tradeStep: "U3",
    step: "U3",
    product: "OTC",
    title: "USD-NGN: Settyl pays the client's naira",
    description:
      "USD-NGN after U2: Settyl pays the client's naira out of its KongaPay settlement account to the client's bank account. Settyl Dr 13012 Due To – Stabyl Payments / Cr 10130 (CLIENT); Stabyl Payments Dr 21021 / Cr 13013, each at its carrying rate (differences to 79010). KongaPay's payout fee is Settyl's and recharged as on A1 (Dr 50110 RAIL = KONGAPAY in Stabyl Payments; kongapay_fee_ngn overrides the console). amount_ngn defaults to what U2 moved to Settyl, less any earlier U3.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["amount_ngn"],
    sample: { trade_id: "", client_id: "CL-1101", client_name: "Delta Cocoa Exporters", amount_ngn: 14300000, beneficiary_account: "", corridor: "USD-NGN", route: "A" },
    build(p, ctx) {
      if (!srcCurrency(p.corridor)) throw new Error(`U3 is for a reversed corridor (USD-NGN), not ${p.corridor || "NGN-USD"}`);
      const amt = r2(num(p.amount_ngn));
      if (!(amt > 0)) throw new Error("amount_ngn must be positive");
      const kp = kongapayRecharge(p, ctx);
      const to = `${p.client_name || p.client_id || "client"}${p.beneficiary_account ? ` (${p.beneficiary_account})` : ""}`;
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route || "A", CUSTOMER: p.client_id },
        documents: [
          {
            company: "SETTYL",
            lines: [
              L(IC.DUE_TO[SP], "D", "NGN", amt, {}, "IC – Stabyl Payments (client naira paid out)", { ic_partner: SP }),
              L("10130", "C", "NGN", amt, { HOLDER: "CLIENT" }, `Naira paid to ${to}`),
              ...kp.settyl,
            ],
          },
          {
            company: SP,
            lines: [
              ...relieve(ctx, "21021", "D", amt, null, {}, `Naira paid to ${to}`),
              ...relieve(ctx, IC.DUE_FROM.SETTYL, "C", amt, null, {}, "IC – Settyl (client naira paid out)", { ic_partner: "SETTYL" }),
              ...kp.sp,
            ],
          },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: p.client_name || p.client_id },
        memo: kp.memo.length ? { title: "Client naira payout", rows: [["Paid to the client", amt, "NGN"], ...kp.memo] } : null,
      };
    },
  },
  {
    code: "otc.reverse_margin_remitted",
    tradeStep: "U4",
    step: "U4",
    product: "OTC",
    title: "USD-NGN: the desk's margin is remitted to Stabyl's own naira",
    description:
      "USD-NGN after U1: the margin the sale left on the desk's Stabyl Pro naira (proceeds − the naira owed to the client: spread + fee + variance) moves to Stabyl Payments' operating account, as C4 remits the margin on NGN-USD. Stabyl Payments only: Dr 10210 (OWN) / Cr 10310 at its carrying rate, the difference to 79010. amount_ngn defaults to U1's margin less any earlier U4. A KongaPay fee on the withdrawal (kongapay_fee_ngn, none by default) is Stabyl Payments' own: Dr 50110 (RAIL = KONGAPAY) / Cr 10210.",
    entities: ["STABYL-PAY"],
    required: ["amount_ngn"],
    sample: { trade_id: "", amount_ngn: 190000, kongapay_fee_ngn: 0, corridor: "USD-NGN", route: "A" },
    build(p, ctx) {
      if (!srcCurrency(p.corridor)) throw new Error(`U4 is for a reversed corridor (USD-NGN), not ${p.corridor || "NGN-USD"}: on NGN-USD the margin is remitted at C4`);
      const amt = r2(num(p.amount_ngn));
      if (!(amt > 0)) throw new Error("amount_ngn must be positive: the margin left on the desk after U1");
      const kp = r2(num(p.kongapay_fee_ngn));
      if (kp < 0 || kp >= amt) throw new Error("kongapay_fee_ngn must be zero or more, and less than the margin");
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route || "A", CUSTOMER: p.client_id },
        documents: [
          {
            company: SP,
            lines: [
              L("10210", "D", "NGN", amt, { HOLDER: "OWN" }, `Margin from the Stabyl Pro desk${p.trade_id ? ` – ${p.trade_id}` : ""}`),
              ...relieve(ctx, "10310", "C", amt, null, {}, "Desk NGN: margin remitted"),
              ...(kp ? [L("50110", "D", "NGN", kp, { RAIL: "KONGAPAY" }, "KongaPay fee on the margin withdrawal"), L("10210", "C", "NGN", kp, { HOLDER: "OWN" }, "KongaPay fee on the margin withdrawal")] : []),
            ],
          },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: "Desk → Stabyl Payments" },
      };
    },
  },
  {
    code: "otc.bridge_invoice",
    step: "BI",
    product: "OTC",
    title: "Bridge monthly invoice (true-up of the accrued fees)",
    description:
      "Bridge's invoice for a billing month: Dr 20120 the fees accrued for the month (accrued_usd, set by the server from the month's A4–A5, W2, R1, R2 and D6) / Cr 20110 AP the invoice total; the difference is the month's true-up to 50130. The minimum-fee accrual for the month (BM) is re-measured against the invoice: kept as a liability while Bridge hasn't billed or waived it, released when the invoice bills it, or reversed to 50130 with release_minimum: true once Bridge confirms a waiver. Key the invoice's lines as printed: [{ name, qty, rate, amount }]; they must add up to total. The invoice reconciliation (Statements → Bridge invoices) checks each line against the transaction history and the order form.",
    entities: ["STABYL-PAY"],
    required: ["invoice_no", "period", "lines"],
    sample: {
      invoice_no: "INV25757",
      period: "2026-11",
      total: 955.7,
      lines: [
        { name: "Wire Fee", qty: 16, rate: 10, amount: 160 },
        { name: "Wire Returns", qty: 3, rate: 50, amount: 150 },
        { name: "Orchestration Volume Fee %", qty: 75579516.85, rate: 0.075, amount: 56684.64 },
        { name: "Open USD - Discounted Token Orchestration Volume Credit USD", qty: -75435990.85, rate: 0.075, amount: -56576.99 },
        { name: "SWIFT Volume Fee", qty: 894543.55, rate: 0.05, amount: 447.27 },
        { name: "SWIFT Fee", qty: 1, rate: 20, amount: 20 },
        { name: "Virtual Account Volume Fee", qty: 118526, rate: 0.05, amount: 59.26 },
        { name: "Other usage and account fees", qty: 1, rate: 11.52, amount: 11.52 },
      ],
      route: "A",
      corridor: "NGN-USD",
    },
    build(p, ctx) {
      const inv = normaliseInvoice(p);
      const accrued = r2(num(p.accrued_usd));
      const minAccrued = r2(num(p.minimum_accrued_usd));
      const billedMin = r2(inv.lines.filter((l) => l.key === "MINIMUM").reduce((s, l) => s + l.amount, 0));
      const minimum = r2(num(p.minimum_usd, bridgeMinimumFor(inv.period, bridgeScheduleOf(ctx))));
      const release = p.release_minimum === true || String(p.release_minimum).toLowerCase() === "true";
      const dims = { ROUTE: p.route || "A", CORRIDOR: p.corridor || "NGN-USD" };
      const lines = [L("20120", "D", "USD", accrued, {}, `Bridge fees accrued for ${inv.period}`), L("20110", "C", "USD", inv.total, {}, `AP – Bridge ${inv.invoice_no} (${inv.period})`)];
      const warnings = [];
      let trueUp = r2(inv.total - accrued), minimumNote;
      if (billedMin > 0) {
        lines.push(L("20120", "D", "USD", minAccrued, {}, `Minimum fee accrued for ${inv.period}, now billed`));
        trueUp = r2(trueUp - minAccrued);
        minimumNote = `Billed ${billedMin.toFixed(2)}; accrual of ${minAccrued.toFixed(2)} released`;
      } else if (release) {
        lines.push(L("20120", "D", "USD", minAccrued, {}, `Minimum fee for ${inv.period} waived by Bridge`), L("50130", "C", "USD", minAccrued, { RAIL: "BRIDGE", ...dims }, `Minimum fee for ${inv.period} waived – accrual reversed`));
        minimumNote = `Waived: accrual of ${minAccrued.toFixed(2)} reversed`;
      } else {
        // Keep the shortfall the invoice leaves (minimum − invoice) accrued: re-measure the BM accrual
        const target = r2(Math.max(0, minimum - inv.total));
        const adj = r2(target - minAccrued);
        if (adj > 0) lines.push(L("50130", "D", "USD", adj, { RAIL: "BRIDGE", ...dims }, `Minimum fee shortfall for ${inv.period}: ${minimum.toFixed(2)} − invoice ${inv.total.toFixed(2)}`), L("20120", "C", "USD", adj, {}, `Minimum fee shortfall accrued (${inv.period})`));
        if (adj < 0) lines.push(L("20120", "D", "USD", -adj, {}, `Minimum fee shortfall re-measured (${inv.period})`), L("50130", "C", "USD", -adj, { RAIL: "BRIDGE", ...dims }, `Minimum fee shortfall re-measured: ${minimum.toFixed(2)} − invoice ${inv.total.toFixed(2)}`));
        minimumNote = target > 0 ? `Not billed: shortfall ${target.toFixed(2)} kept accrued on 20120` : "Fees above the minimum";
        if (target > 0) warnings.push(`Bridge didn't bill the ${inv.period} minimum (${minimum.toFixed(2)}): the shortfall of ${target.toFixed(2)} stays accrued on 20120 until Bridge bills or waives it (release_minimum: true)`);
      }
      if (trueUp) lines.push(L("50130", trueUp > 0 ? "D" : "C", "USD", Math.abs(trueUp), { RAIL: "BRIDGE", ...dims }, `Bridge ${inv.invoice_no}: invoice ${inv.total.toFixed(2)} vs accrued ${accrued.toFixed(2)}`));
      // One net 50130 line: the minimum's re-measurement and the true-up often offset (no fees accrued,
      // invoice absorbed by the minimum accrual)
      const cost = lines.filter((l) => l.account === "50130");
      if (cost.length > 1) {
        const net = r2(cost.reduce((s, l) => s + (l.side === "D" ? l.amount : -l.amount), 0));
        const desc = `Bridge ${inv.invoice_no}: ${cost.map((l) => l.description).join("; ")}`;
        lines.splice(0, lines.length, ...lines.filter((l) => l.account !== "50130"));
        if (net) lines.push(L("50130", net > 0 ? "D" : "C", "USD", Math.abs(net), { RAIL: "BRIDGE", ...dims }, desc.length > 250 ? `Bridge ${inv.invoice_no}: true-up and minimum re-measured (net)` : desc));
      }
      const charged = r2(lines.filter((l) => l.account === "50130").reduce((s, l) => s + (l.side === "D" ? l.amount : -l.amount), 0));
      if (!accrued && charged > 0) warnings.push(`No Bridge fees were accrued for ${inv.period}: ${charged.toFixed(2)} of the invoice goes to 50130 as a true-up`);
      return {
        common: { PRODUCT: "OTC", RAIL: "BRIDGE" },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: inv.total, currency: "USD", counterparty: "Bridge" },
        warnings,
        memo: {
          title: `Bridge invoice ${inv.invoice_no} (${inv.period})`,
          rows: [["Invoice total (20110)", inv.total, "USD"], ["Fees accrued for the month (20120)", accrued, "USD"], ["True-up to 50130", trueUp, "USD"], ["Monthly minimum", minimum, "USD"], ["Minimum", minimumNote, ""]],
        },
      };
    },
  },
  {
    code: "otc.bridge_invoice_paid",
    step: "BP",
    product: "OTC",
    title: "Bridge invoice debited from the Bridge balance",
    description: "Bridge collects its invoice from Stabyl's own USD at Bridge: Dr 20110 AP / Cr 10330 (OWN). amount_usd defaults to the invoice's total (from its BI). Send the invoice number as external_id so the Bridge statement line matches it.",
    entities: ["STABYL-PAY"],
    required: ["invoice_no", "amount_usd"],
    sample: { invoice_no: "INV25757", amount_usd: 955.7 },
    build(p) {
      const amt = r2(num(p.amount_usd));
      if (!(amt > 0)) throw new Error("amount_usd must be positive");
      return {
        common: { PRODUCT: "OTC", RAIL: "BRIDGE" },
        documents: [{ company: "STABYL-PAY", lines: [L("20110", "D", "USD", amt, {}, `AP – Bridge ${p.invoice_no} paid`), L("10330", "C", "USD", amt, { HOLDER: "OWN" }, `Bridge invoice ${p.invoice_no} debited`)] }],
        headline: { amount: amt, currency: "USD", counterparty: "Bridge" },
      };
    },
  },
  {
    code: "otc.bridge_minimum_accrual",
    step: "BM",
    product: "OTC",
    title: "Bridge monthly minimum: accrue the shortfall",
    description:
      "At month end, the order form's monthly minimum (pro-rated across amendments: $12,500 to 12 Oct 2026, $20,000 from 13 Oct) less the month's Bridge fees is a contractual liability (IAS 37) whether or not Bridge bills it: Dr 50130 / Cr 20120. fees_usd is set by the server: the month's invoice total if its BI is staged, else the fees accrued for the month. Split by route and corridor with allocations: [{ route, corridor, amount_usd }]. The month's BI re-measures it against the invoice.",
    entities: ["STABYL-PAY"],
    required: ["period"],
    sample: { period: "2026-11", fees_usd: 955.7, route: "A", corridor: "NGN-USD" },
    build(p, ctx) {
      if (!/^\d{4}-\d{2}$/.test(String(p.period || ""))) throw new Error("period must be YYYY-MM");
      const minimum = r2(num(p.minimum_usd, bridgeMinimumFor(p.period, bridgeScheduleOf(ctx))));
      const fees = r2(num(p.fees_usd));
      const shortfall = r2(Math.max(0, minimum - fees));
      if (!(shortfall > 0)) throw new Error(`No shortfall for ${p.period}: fees ${fees.toFixed(2)} are at or above the minimum ${minimum.toFixed(2)}`);
      const rows = Array.isArray(p.allocations) && p.allocations.length ? p.allocations.map((a) => ({ route: a.route, corridor: a.corridor, amount: r2(num(a.amount_usd)) })) : [{ route: p.route || "A", corridor: p.corridor || "NGN-USD", amount: shortfall }];
      const total = r2(rows.reduce((s, a) => s + a.amount, 0));
      if (Math.abs(total - shortfall) > 0.005) throw new Error(`allocations total ${total.toFixed(2)}, not the shortfall ${shortfall.toFixed(2)}`);
      const monthEnd = new Date(Date.UTC(Number(p.period.slice(0, 4)), Number(p.period.slice(5, 7)), 0)).toISOString().slice(0, 10);
      return {
        common: { PRODUCT: "OTC", RAIL: "BRIDGE" },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              ...rows.map((a) => L("50130", "D", "USD", a.amount, { ROUTE: a.route, CORRIDOR: a.corridor }, `Bridge minimum fee shortfall ${p.period}${rows.length > 1 ? ` – ${a.route} ${a.corridor}` : ""}`)),
              L("20120", "C", "USD", shortfall, {}, `Bridge minimum fee shortfall accrued (${p.period})`),
            ],
          },
        ],
        warnings: ctx.valueDate !== monthEnd ? [`A minimum-fee accrual for ${p.period} normally posts on ${monthEnd}`] : [],
        headline: { amount: shortfall, currency: "USD", counterparty: "Bridge" },
        memo: { title: `Bridge minimum ${p.period}`, rows: [["Minimum for the month", minimum, "USD"], ["Fees for the month", fees, "USD"], ["Shortfall accrued", shortfall, "USD"]] },
      };
    },
  },

  // ─────────────────────────── STABYL PRO ───────────────────────────
  {
    code: "pro.ngn_deposit",
    step: "D1",
    product: "PRO",
    title: "Client NGN deposit (KongaPay virtual account)",
    description: "Client pays NGN into its own KongaPay virtual account in Stabyl Payments' name. Client money and client liability; TigerBeetle holds the per-client detail.",
    entities: ["STABYL-PAY"],
    required: ["amount_ngn"],
    sample: { client_id: "CL-2201", client_name: "Okafor Ventures", amount_ngn: 25000000 },
    build(p) {
      return {
        common: { PRODUCT: "PRO", CUSTOMER: p.client_id },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L("10410", "D", "NGN", num(p.amount_ngn), { HOLDER: "CLIENT" }, "Client NGN deposit"),
              L("21110", "C", "NGN", num(p.amount_ngn), { ASSET: "NGN" }, "Client balance – NGN"),
            ],
          },
        ],
        headline: { amount: num(p.amount_ngn), currency: "NGN", counterparty: p.client_name || p.client_id },
      };
    },
  },
  {
    code: "pro.usd_deposit",
    step: "D2",
    product: "PRO",
    title: "Client USD deposit (Bridge; Augustus FBO from Q1 2027)",
    description: "Client pays USD in through Bridge (live since Nov 2026): Dr 10330 (CLIENT) / Cr 21110 (ASSET = USD). Paid into a Bridge virtual account (virtual_account: true), Bridge's virtual-account fee (0.10%) and rail fee (payment_rail, FedNow $0.50 by default) are accrued: Dr 50130 / Cr 20120. From Q1 2027 USD deposits go to the Augustus FBO account: send account AUGUSTUS to post Dr 10450 instead.",
    entities: ["STABYL-PAY"],
    required: ["amount_usd"],
    sample: { client_id: "CL-2214", client_name: "Harbor Freight Imports", amount_usd: 50000, account: "BRIDGE" },
    build(p, ctx) {
      const via = String(p.account || "BRIDGE").toUpperCase();
      if (!["BRIDGE", "AUGUSTUS"].includes(via)) throw new Error(`account must be BRIDGE or AUGUSTUS, not ${p.account}`);
      const acct = via === "AUGUSTUS" ? "10450" : "10330";
      const amt = num(p.amount_usd);
      const va = via === "BRIDGE" && (p.virtual_account === true || String(p.virtual_account).toLowerCase() === "true");
      const fee = va ? bridgeAccrual(p, ctx, { kind: "VA_DEPOSIT", rail: String(p.payment_rail || "FEDNOW").toUpperCase(), usd: amt, orchestrated: false }) : null;
      return {
        common: { PRODUCT: "PRO", CUSTOMER: p.client_id },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L(acct, "D", "USD", amt, { HOLDER: "CLIENT" }, `Client USD deposit (${via === "AUGUSTUS" ? "Augustus FBO" : "Bridge"})`),
              L("21110", "C", "USD", amt, { ASSET: "USD" }, "Client balance – USD"),
              ...(fee ? bridgeFeeLines(fee, {}, "Bridge virtual-account deposit fee") : []),
            ],
          },
        ],
        ...(fee ? { memo: { title: "Bridge fee (accrued, invoiced monthly)", rows: [...feeMemo(fee), ["Fee accrued (50130)", fee.total, "USD"]] } } : {}),
        warnings: via === "AUGUSTUS" && String(ctx.valueDate) < "2027-01-01" ? ["The Augustus FBO account opens in Q1 2027; until then USD deposits come in through Bridge (10330)"] : [],
        headline: { amount: amt, currency: "USD", counterparty: p.client_name || p.client_id },
      };
    },
  },
  {
    code: "pro.stablecoin_deposit",
    step: "D3",
    product: "PRO",
    title: "Client stablecoin deposit (DFNS)",
    description: "Client sends USDT/USDC/OUSD to its DFNS deposit address; screened (Chainalysis) and swept to the hot wallet: Dr the wallet (CLIENT, WALLET = HOT) / Cr 21110. treasury_amount of it is swept on to the treasury wallet: Dr the wallet (TREASURY) / Cr (HOT), still client money. Stabyl pays the sweep gas. cNGN is deposited as CD1–CD2 (cNGN), which charges its deposit fee.",
    entities: ["STABYL-PAY"],
    required: ["asset", "amount"],
    sample: { client_id: "CL-2207", client_name: "Lagoon Capital", asset: "USDT", amount: 150000, treasury_amount: 0, sweep_gas_usd: 0.6, tx_hash: "0x9f3c…a71e" },
    build(p) {
      if (String(p.asset).toUpperCase() === "CNGN") throw new Error("cNGN is deposited as CD1–CD2 (cNGN tab: Client cNGN deposit + deposit fee), not D3");
      return {
        common: { PRODUCT: "PRO", CUSTOMER: p.client_id },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L(walletFor(p.asset), "D", p.asset, num(p.amount), { HOLDER: "CLIENT", ASSET: p.asset }, `Client ${p.asset} deposit`),
              L("21110", "C", p.asset, num(p.amount), { ASSET: p.asset }, `Client balance – ${p.asset}`),
              ...treasuryShare(p, p.asset, num(p.amount)),
              ...gasLines(p.sweep_gas_usd, { ASSET: p.asset, RAIL: "DFNS" }, "Sweep gas"),
            ],
          },
        ],
        headline: { amount: num(p.amount), currency: p.asset, counterparty: p.client_name || p.client_id },
      };
    },
  },
  {
    code: "pro.multigate_deposit",
    step: "D5",
    product: "PRO",
    title: "Client GHS / XOF deposit (Multigate, in development)",
    description: "Collection into Stabyl Payments' Multigate virtual account, credited to the client gross: Dr 10440 / Cr 21110. Multigate's pay-in fee (the console's Multigate pay-in %, default GHS 0.3% and XOF 0.25% of the gross, unless payin_fee is sent) is Stabyl's cost: Dr 50170 / Cr 10440, out of Stabyl's own money in the account (HOLDER = OWN). An optional client deposit_fee: Dr 21110 / Cr 40220; it stays in client money until the fee sweep (T3).",
    entities: ["STABYL-PAY"],
    required: ["asset", "amount"],
    sample: { client_id: "CL-2240", client_name: "Accra Cocoa Traders", asset: "GHS", amount: 150000, deposit_fee: 450 },
    build(p, ctx) {
      const asset = multigateAsset(p.asset);
      const gross = num(p.amount);
      const payin = num(p.payin_fee, r2((gross * num(multigateFee(asset, ctx).payinPct)) / 100));
      const depFee = num(p.deposit_fee);
      return {
        common: { PRODUCT: "PRO", CUSTOMER: p.client_id },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L("10440", "D", asset, gross, { HOLDER: "CLIENT", ASSET: asset }, `Client ${asset} deposit (gross)`),
              L("21110", "C", asset, gross, { ASSET: asset }, `Client balance – ${asset}`),
              L("50170", "D", asset, payin, { RAIL: "MULTIGATE" }, "Multigate pay-in fee"),
              L("10440", "C", asset, payin, { HOLDER: "OWN", ASSET: asset }, "Pay-in fee deducted by Multigate"),
              L("21110", "D", asset, depFee, { ASSET: asset }, "Deposit fee charged to client"),
              L("40220", "C", asset, depFee, {}, "Client deposit fee"),
            ],
          },
        ],
        warnings: ["Multigate collections are in development (Pro guide D5): confirm the fee schedule before go-live"],
        headline: { amount: gross, currency: asset, counterparty: p.client_name || p.client_id },
        memo: { title: "Deposit", rows: [["Multigate pay-in fee", payin, asset], ["Client deposit fee", depFee, asset]] },
      };
    },
  },
  {
    code: "pro.bridge_va_onramp",
    step: "D6",
    product: "PRO",
    title: "USD-NGN: Client USD On-ramped (Bridge Virtual Account)",
    description:
      "The in-leg of the USD-NGN corridor: the client pays USD into its Bridge virtual account and Bridge converts it to USDC / USDT / OUSD (asset), keeping Stabyl's developer fee; the client then sells the coin for naira on Stabyl Pro (T2) and withdraws it (W1). The coin credited is client money: Dr 10322 / 10321 / 10323 (CLIENT) / Cr 21110. The developer fee is Stabyl's revenue: Dr the wallet (OWN) / Cr 40260. Bridge's fee is accrued: its total Dr 50130 in one line, Cr 20120 split by Bridge invoice line: the virtual-account fee (Virtual Account Volume Fee, 0.10% of the deposit), the rail fee (payment_rail, FedNow $0.50 by default) and orchestration (Orchestration Volume Fee %: USDC / USDT 0.05% from 13 Oct 2026; OUSD 0.5% capped at $0.01); or bridge_fee_usd in one line. Every line carries CORRIDOR = USD-NGN.",
    entities: ["STABYL-PAY"],
    required: ["usd_deposited"],
    sample: { client_id: "CL-2230", client_name: "Swift Harbour Logistics", usd_deposited: 23526, asset: "USDC", amount_credited: 23490.71, developer_fee: 35.29, payment_rail: "FEDNOW", va_reference: "VA-ONR-1C9D0DC5" },
    build(p, ctx) {
      const usd = r2(num(p.usd_deposited));
      if (!(usd > 0)) throw new Error("usd_deposited must be positive");
      const asset = String(p.asset || "USDC").toUpperCase();
      if (!["USDC", "USDT", "OUSD"].includes(asset)) throw new Error(`asset must be USDC, USDT or OUSD, not ${p.asset}`);
      const devFee = devFeeOf(p, ctx, usd);
      const credited = r2(num(p.amount_credited, usd - devFee));
      if (devFee < 0 || credited <= 0) throw new Error("amount_credited and developer_fee must be positive (the fee may be 0)");
      if (Math.abs(r2(credited + devFee) - usd) > 0.01) throw new Error(`amount_credited ${credited.toFixed(2)} + developer_fee ${devFee.toFixed(2)} must equal usd_deposited ${usd.toFixed(2)}`);
      const wallet = walletFor(asset);
      const rail = String(p.payment_rail || "FEDNOW").toUpperCase();
      const fee = bridgeAccrual(p, ctx, { kind: "VA_DEPOSIT", rail, usd, sourceAsset: asset, orchestrated: true });
      return {
        common: { PRODUCT: "PRO", CORRIDOR: "USD-NGN", CUSTOMER: p.client_id },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L(wallet, "D", asset, credited, { HOLDER: "CLIENT", ASSET: asset }, `Client ${asset} from its Bridge virtual account`),
              L("21110", "C", asset, credited, { ASSET: asset }, `Client balance – ${asset}`),
              L(wallet, "D", asset, devFee, { HOLDER: "OWN", ASSET: asset }, "Developer fee kept on the on-ramp"),
              L("40260", "C", asset, devFee, {}, `On-ramp developer fee (${usd ? ((devFee / usd) * 100).toFixed(2) : 0}%)`),
              ...bridgeFeeLines(fee, {}, `Bridge virtual-account deposit fee (${rail})`),
            ],
          },
        ],
        headline: { amount: usd, currency: "USD", counterparty: p.client_name || p.client_id },
        memo: {
          title: "USD-NGN on-ramp economics",
          rows: [["USD deposited", usd, "USD"], [`${asset} credited to the client`, credited, asset], ["Developer fee (40260)", devFee, asset], ...feeMemo(fee), ["Bridge fee accrued (50130)", fee.total, "USD"], ["Net on the on-ramp", r2(devFee - fee.total), "USD"]],
        },
      };
    },
  },
  {
    code: "pro.order_match",
    step: "T1",
    product: "PRO",
    title: "Order matched on the order book (client to client, Atrium, the OTC desk)",
    description:
      "Orders match and settle at once (trade_date is the day it matched; empty is today); the buyer gets base_amount of base_asset and pays base_amount × quote_rate (quote per base) of quote_asset (a platform may send quote_amount instead). Each match moves the two clients' balances on 21110 (CUSTOMER on each line). Each external side pays its trading fee on the asset it receives: Dr 21110 / Cr 40210 (COUNTERPARTY EXTERNAL, or LP), at the client's own rate (Clients) or the console's default (5 bps); the server fills buyer_fee / seller_fee unless sent. The OTC desk and Atrium (the market maker) pay none. COUNTERPARTY comes from the two sides (DESK, else ATRIUM, else LP, else EXTERNAL). buyer_id or seller_id DESK is the OTC desk (a maker and taker on the exchange): its own side is its OTC step's (A2, C3R, U1; otc_trade_id links it), so only the client opposite it posts, against client money. credit_side (buyer or seller) is a credit-backed order: the credit client needs the privilege (Clients) and headroom in its USD limit; what it owes is Dr 11710 instead of its balance, the asset it gets is reserved (no withdrawal) until it pays (T6) or, after the credit terms (48 hours), Stabyl closes it out at spot (T7).",
    entities: ["STABYL-PAY"],
    required: ["buyer_id", "seller_id", "base_asset", "base_amount", "quote_asset"], // and quote_rate (or quote_amount)
    sample: { trade_ref: "PRO-TB-551201", trade_date: "2026-12-10", buyer_id: "CL-2201", buyer_name: "Okafor Ventures", seller_id: "CL-2207", seller_name: "Lagoon Capital", base_asset: "USDT", base_amount: 5000, quote_asset: "NGN", quote_rate: 1450, credit_side: "" },
    build(p) {
      const t = orderMatchTerms(p);
      const lines = [];
      const bal = (side, who, asset, amt, label) => L("21110", side, asset, amt, { ASSET: asset, CUSTOMER: who }, label);
      // One asset from `from` to `to`
      const leg = (asset, amt, from, to) => {
        const cm = () => clientMoneyAccount(asset);
        if (from === PRO_DESK) lines.push(L(cm(), "D", asset, amt, moneyDims(cm(), asset, "CLIENT"), "From the OTC desk into client money"), bal("C", to, asset, amt, "Bought from the OTC desk"));
        else if (to === PRO_DESK) lines.push(bal("D", from, asset, amt, "Sold to the OTC desk"), L(cm(), "C", asset, amt, moneyDims(cm(), asset, "CLIENT"), "To the OTC desk out of client money"));
        else if (t.credit && from === t.credit.client && asset === t.credit.owed.asset)
          lines.push(L("11710", "D", asset, amt, { ASSET: asset, CUSTOMER: from }, `Credit-backed ${p.trade_ref || ""}: owed by ${from}`.replace("  ", " ")), bal("C", to, asset, amt, "Credited before the credit client funds"));
        else lines.push(bal("D", from, asset, amt, `${asset} out (matched)`), bal("C", to, asset, amt, `${asset} in (matched)`));
      };
      leg(t.base, t.baseAmt, t.seller, t.buyer);
      leg(t.quote, t.quoteAmt, t.buyer, t.seller);
      // Trading fees: each external side pays its rate on the asset it receives (the server fills
      // buyer_fee / seller_fee from the client's rate; the OTC desk and Atrium pay none)
      for (const side of ["buyer", "seller"]) {
        const fee = r2(num(p[`${side}_fee`]));
        if (!(fee > 0)) continue;
        const who = side === "buyer" ? t.buyer : t.seller;
        if (who === PRO_DESK) throw new Error("The OTC desk pays no trading fee: its fees are internal");
        const asset = side === "buyer" ? t.base : t.quote;
        const bps = num(p[`${side}_fee_bps`]);
        lines.push(
          bal("D", who, asset, fee, `Trading fee${bps ? ` ${bps} bps` : ""}`),
          L("40210", "C", asset, fee, { COUNTERPARTY: p[`${side}_fee_counterparty`] || "EXTERNAL", CUSTOMER: who }, `Trading fee, ${p[`${side}_name`] || who}`),
        );
      }
      const c = t.credit;
      return {
        common: { PRODUCT: "PRO", ...(p.counterparty || t.desk ? { COUNTERPARTY: p.counterparty || "DESK" } : {}) },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: t.baseAmt, currency: t.base, counterparty: `${p.seller_name || t.seller} → ${p.buyer_name || t.buyer}` },
        memo: {
          title: c ? "Credit-backed order" : "Match",
          rows: [
            ...(p.trade_date ? [["Trade date", p.trade_date, ""]] : []),
            [`${t.base} to the buyer`, t.baseAmt, t.base],
            [`Rate (${t.quote} per ${t.base})`, t.price, ""],
            [`Quote amount: ${t.quote} to the seller (base × rate)`, t.quoteAmt, t.quote],
            ...[["buyer", t.base], ["seller", t.quote]].filter(([side]) => num(p[`${side}_fee`]) > 0).map(([side, asset]) => [`${side === "buyer" ? "Buyer" : "Seller"}'s trading fee${num(p[`${side}_fee_bps`]) ? ` (${p[`${side}_fee_bps`]} bps)` : ""}`, r2(num(p[`${side}_fee`])), asset]),
            ...(c
              ? [
                  [`Owed by ${c.client} (11710)`, c.owed.amount, c.owed.asset],
                  [`Reserved for ${c.client} until it pays`, c.reserved.amount, c.reserved.asset],
                  ...(p.due_at ? [["Due by (then closed out at spot, T7)", p.due_at, ""]] : []),
                ]
              : []),
          ],
        },
      };
    },
  },
  {
    code: "pro.trading_fee",
    step: "T2",
    product: "PRO",
    title: "Trading fees (daily summary)",
    description: "Trading fees not charged on a match: each match (T1) now books its own fees, at each external client's rate. Send here only what the TigerBeetle revenue account took outside a T1, by asset; the console warns when the day's T1 matches already booked fees in the asset. Desk-side fees are internal and Atrium pays none: neither is sent.",
    entities: ["STABYL-PAY"],
    required: ["asset", "fee_amount", "counterparty"],
    sample: { trade_date: "2026-12-08", asset: "NGN", fee_amount: 9800, counterparty: "EXTERNAL", trades: 214 },
    build(p) {
      return {
        common: { PRODUCT: "PRO", COUNTERPARTY: p.counterparty },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L("21110", "D", p.asset, num(p.fee_amount), { ASSET: p.asset }, "Fees charged to client balances"),
              L("40210", "C", p.asset, num(p.fee_amount), {}, `Trading fees ${p.trade_date || ""}`.trim()),
            ],
          },
        ],
        headline: { amount: num(p.fee_amount), currency: p.asset, counterparty: `${p.trades || "—"} trades` },
      };
    },
  },
  {
    code: "pro.fee_sweep",
    step: "T3",
    product: "PRO",
    title: "Fee sweep out of client money",
    description: "Stabyl's fees are moved out of client money (daily, P6): NGN to 10210, USD to 10220, stablecoins to the DFNS revenue wallet 10411. GHS and XOF have no own account yet, so the fees move from CLIENT to OWN inside 10440. client_account picks another client-money account for the asset (10450 for USD at Augustus). amount is optional: left out, the platform sweeps what's left (the client-funds surplus less the sweeps already staged); sent, it can't be more than that.",
    entities: ["STABYL-PAY"],
    required: ["asset"],
    sample: { asset: "NGN", amount: 9800 },
    build(p) {
      if (p.amount === undefined || p.amount === null || p.amount === "") throw new Error("amount is required (the platform fills it with what's left to sweep when it's left out)");
      const client = clientMoneyAccount(p.asset, p.client_account);
      const own = { NGN: "10210", USD: "10220", GHS: "10440", XOF: "10440" }[p.asset] || "10411";
      return {
        common: { PRODUCT: "PRO" },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L(own, "D", p.asset, num(p.amount), moneyDims(own, p.asset, "OWN"), "Fees swept to own funds"),
              L(client, "C", p.asset, num(p.amount), moneyDims(client, p.asset, "CLIENT"), "Fees out of client money"),
            ],
          },
        ],
        headline: { amount: num(p.amount), currency: p.asset, counterparty: "Own funds" },
      };
    },
  },
  {
    code: "pro.credit_trade",
    step: "T5",
    product: "PRO",
    title: "Credit-backed order executes before funding",
    description: "A credit client (e.g. the Atrium market maker) trades before funding. The counterparty is credited an asset that has not come in yet: Dr 11710 Credit Trade Receivable / Cr 21110, in that asset. Client money is short by this amount until the credit client pays (T6); the client-funds control shows it against the open credit trades. The order book now sends this as a credit-backed T1 (which also books what the credit client got, reserved until it pays); T5 stays for a credit leg keyed by hand. Either way the client needs the credit privilege.",
    entities: ["STABYL-PAY"],
    required: ["asset", "amount"],
    sample: { trade_ref: "PRO-CR-88213", client_id: "CL-2290", client_name: "Atrium Markets", counterparty: "ATRIUM", asset: "NGN", amount: 15000000 },
    build(p) {
      const amt = num(p.amount);
      return {
        common: { PRODUCT: "PRO", CUSTOMER: p.client_id, COUNTERPARTY: p.counterparty },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L("11710", "D", p.asset, amt, { ASSET: p.asset }, `Credit trade ${p.trade_ref || ""} – unfunded`.trim()),
              // The counterparty's balance: its CUSTOMER when sent (counterparty_client_id), else the line has the credit client's
              L("21110", "C", p.asset, amt, { ASSET: p.asset, ...(p.counterparty_client_id ? { CUSTOMER: p.counterparty_client_id } : {}) }, "Counterparty credited before funding"),
            ],
          },
        ],
        headline: { amount: amt, currency: p.asset, counterparty: p.client_name || p.client_id },
      };
    },
  },
  {
    code: "pro.credit_trade_funded",
    step: "T6",
    product: "PRO",
    title: "Credit client pays",
    description: "The credit client funds the trade. funded_from EXTERNAL (new funds come in): Dr the asset's client-money account (HOLDER = CLIENT) / Cr 11710; client_account picks another client-money account for the asset (10450 for USD into Augustus). funded_from BALANCE (from what it already holds on Stabyl Pro): Dr 21110 (the client, in the asset) / Cr 11710; no money moves, the client money it held now backs the counterparty's credit, and the console checks the balance first. 11710 is relieved at its carrying value; a rate move since the trade goes to 79010.",
    entities: ["STABYL-PAY"],
    required: ["asset", "amount"],
    sample: { trade_ref: "PRO-CR-88213", client_id: "CL-2290", client_name: "Atrium Markets", asset: "NGN", amount: 15000000, funded_from: "EXTERNAL" },
    build(p, ctx) {
      const amt = r2(num(p.amount));
      const fromBalance = String(p.funded_from || "EXTERNAL").toUpperCase() === "BALANCE";
      const acct = fromBalance ? "21110" : clientMoneyAccount(p.asset, p.client_account);
      const open = openReceivable(ctx, "11710", p.asset);
      if (fromBalance && p.client_account) throw new Error("client_account is for new funds: funded_from BALANCE takes the client's balance on 21110");
      return {
        common: { PRODUCT: "PRO", CUSTOMER: p.client_id },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              fromBalance
                ? L("21110", "D", p.asset, amt, { ASSET: p.asset }, `Credit client paid from its balance ${p.trade_ref || ""}`.trim())
                : L(acct, "D", p.asset, amt, moneyDims(acct, p.asset, "CLIENT"), `Credit client paid ${p.trade_ref || ""}`.trim()),
              ...settleReceivable(ctx, "11710", p.asset, amt, r2(amt / ctx.rate(p.asset)), { ASSET: p.asset }, "Credit trade funded", "Realised FX on 11710"),
            ],
          },
        ],
        warnings: amt > open + 0.005 ? [fromBalance ? `11710 has ${open} ${p.asset} open before this payment: pay no more than that from the balance` : `11710 has ${open} ${p.asset} open before this payment; the excess ${r2(amt - open)} belongs on the client's balance as a deposit`] : [],
        headline: { amount: amt, currency: p.asset, counterparty: p.client_name || p.client_id },
      };
    },
  },
  {
    code: "pro.credit_trade_closeout",
    step: "T7",
    product: "PRO",
    title: "Unpaid credit trade closed out (Stabyl steps in at spot)",
    description: "A credit-backed T1 past its credit terms (48 hours): Stabyl steps in at spot. The trade's reserved asset (what the client got) comes off its balance and becomes Stabyl's (client money → own); Stabyl funds what's owed into client money (own → client money), so the counterparty's balance is backed; 11710 clears at its carrying value. The rate move since execution is realised on 11710 (79010) and the close-out gain or loss of the reserved asset against what was owed goes to 79040. The default fee (default_fee_pct of what's unpaid, from Rates & BC) is charged to the client's balance (Dr 21110 / Cr 40270). spot_rate (quote per base) values the sale in the memo. The server fills the rest from the trade. A legacy T5: its position is unwound at market. What that recovers comes off its balance: Dr 21110 (recovered) / Cr 11710 at carrying value (amount, default all that is open in the asset). written_off is the part that cannot be recovered from the client: Dr 60110. The rest of the difference (quantity and value) goes to 79040. Whatever is not recovered is still owed to the counterparty in 21110 with no client money behind it, so Stabyl funds it from its own money: NGN 10210 → 10410, USD 10220 → 10330, otherwise OWN → CLIENT in the asset's client-money account. Send fund_shortfall: false if it was funded separately.",
    entities: ["STABYL-PAY"],
    required: ["asset"],
    sample: { trade_ref: "PRO-CR-88240", client_id: "CL-2291", client_name: "Meridian Liquidity", asset: "USDC", amount: 20000, recovered: 19700, written_off: 0 },
    build(p, ctx) {
      // A credit-backed T1 past its terms: Stabyl takes the reserved asset at spot (the server fills reserved_asset)
      if (p.reserved_asset) return closeoutAtSpot(p, ctx);
      if (p.recovered === undefined || p.recovered === null || p.recovered === "") throw new Error("recovered is required (what the unwind recovered, in the asset)");
      const asset = p.asset;
      const open = openReceivable(ctx, "11710", asset);
      const amt = r2(num(p.amount, open));
      if (!(amt > 0)) throw new Error(`no credit trade receivable is open in ${asset} (11710); send amount`);
      const rec = r2(num(p.recovered));
      const wo = r2(num(p.written_off));
      if (rec + wo > amt + 0.005) throw new Error(`recovered + written_off (${r2(rec + wo)}) exceed the receivable closed out (${amt}); a surplus from the unwind stays on the client's balance`);
      const bookLcy = carryingLcy(ctx, "11710", asset, amt) ?? r2(amt / ctx.rate(asset));
      const recLcy = r2(rec / ctx.rate(asset));
      const woLcy = r2((bookLcy * wo) / amt);
      const diff = r2(bookLcy - recLcy - woLcy); // > 0: a loss
      const short = r2(amt - rec);
      const fund = !(p.fund_shortfall === false || String(p.fund_shortfall).toLowerCase() === "false");
      const cm = clientMoneyAccount(asset);
      const own = { NGN: "10210", USD: "10220" }[asset] || cm;
      return {
        common: { PRODUCT: "PRO", CUSTOMER: p.client_id },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L("21110", "D", asset, rec, { ASSET: asset }, "Recovered: position unwound at market"),
              L("60110", "D", asset, wo, {}, "Unrecoverable – credit loss", { lcy: woLcy, rate_source: "book rate" }),
              L("79040", diff > 0 ? "D" : "C", "USD", Math.abs(diff), {}, `Close-out ${diff > 0 ? "loss" : "gain"} ${p.trade_ref || ""}`.trim()),
              L("11710", "C", asset, amt, { ASSET: asset }, "Credit trade closed out", { lcy: bookLcy, rate_source: "book rate" }),
              ...(fund
                ? [
                    L(cm, "D", asset, short, moneyDims(cm, asset, "CLIENT"), "Client money restored from own funds"),
                    L(own, "C", asset, short, moneyDims(own, asset, "OWN"), "Own funds to client money"),
                  ]
                : []),
            ],
          },
        ],
        warnings: amt > open + 0.005 ? [`11710 has only ${open} ${asset} open before this close-out`] : [],
        headline: { amount: amt, currency: asset, counterparty: p.client_name || p.client_id },
        memo: { title: "Close-out", rows: [["Receivable closed (carrying value)", bookLcy, "USD"], ["Recovered at market", recLcy, "USD"], ["Written off (60110)", woLcy, "USD"], ["Close-out difference (79040)", diff, "USD"]] },
      };
    },
  },
  {
    code: "pro.ngn_withdrawal",
    step: "W1",
    product: "PRO",
    title: "Client NGN withdrawal (KongaPay)",
    description: "Paid from KongaPay after name match and maker-checker. KongaPay deducts NGN 50 (NGN 250 from 1 Jan 2027) at source; Stabyl recovers it and keeps its own NGN fee. Gross or net presentation (P1).",
    entities: ["STABYL-PAY"],
    required: ["amount_ngn"],
    sample: { client_id: "CL-2201", client_name: "Okafor Ventures", amount_ngn: 1000000, stabyl_fee_ngn: 100, presentation: "GROSS" },
    build(p, ctx) {
      const amt = num(p.amount_ngn);
      const kp = num(p.kongapay_fee_ngn, kongapayFeeOn(ctx));
      const fee = num(p.stabyl_fee_ngn);
      const gross = String(p.presentation || "GROSS").toUpperCase() !== "NET";
      const lines = gross
        ? [
            L("21110", "D", "NGN", amt + kp + fee, { ASSET: "NGN" }, "Client debited in full"),
            L("50110", "D", "NGN", kp, { RAIL: "KONGAPAY" }, "KongaPay payout fee"),
            L("10410", "C", "NGN", amt + kp, { HOLDER: "CLIENT" }, "Payout + fee deducted at source"),
            L("40250", "C", "NGN", kp, {}, "Payout fee recovered"),
            L("40230", "C", "NGN", fee, {}, "Stabyl NGN withdrawal fee"),
          ]
        : [
            L("21110", "D", "NGN", amt + kp + fee, { ASSET: "NGN" }, "Client debited in full"),
            L("10410", "C", "NGN", amt + kp, { HOLDER: "CLIENT" }, "Payout + fee deducted at source"),
            L("40230", "C", "NGN", fee, {}, "Stabyl NGN withdrawal fee"),
          ];
      return {
        common: { PRODUCT: "PRO", CUSTOMER: p.client_id },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: amt, currency: "NGN", counterparty: p.client_name || p.client_id },
        memo: { title: "Withdrawal", rows: [["KongaPay fee applied", kp, "NGN"], ["Presentation", gross ? "Gross" : "Net", ""]] },
      };
    },
  },
  {
    code: "pro.usd_withdrawal",
    step: "W2",
    product: "PRO",
    title: "Client USD withdrawal (Bridge)",
    description:
      "Paid out through Bridge: Dr 21110 (USD) / Cr 10330 (CLIENT). Bridge bills its fee monthly, so it is accrued: Dr 50130 / Cr 20120, at the order form's fee for payment_rail on the value date (WIRE $10, SWIFT 0.05% + $20, ACH or FPS $0.50; orchestration only when source_asset isn't USD, none on OUSD), or bridge_fee_usd. Whether clients pay it is open (P7): client_charge_usd posts Dr 21110 / Cr 40240 and moves that much of 10330 from CLIENT to OWN, where Bridge's invoice is debited.",
    entities: ["STABYL-PAY"],
    required: ["amount_usd"],
    sample: { withdrawal_ref: "WD-USD-40118", client_id: "CL-2214", client_name: "Harbor Freight Imports", amount_usd: 20000, payment_rail: "WIRE", client_charge_usd: 0 },
    build(p, ctx) {
      const amt = num(p.amount_usd);
      const rail = paymentRailOf(p);
      const source = String(p.source_asset || "USD").toUpperCase();
      const fee = bridgeAccrual(p, ctx, { kind: "PAYOUT", rail, usd: amt, sourceAsset: source, orchestrated: source !== "USD" });
      const charge = r2(num(p.client_charge_usd));
      return {
        common: { PRODUCT: "PRO", CUSTOMER: p.client_id },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L("21110", "D", "USD", amt + charge, { ASSET: "USD" }, charge ? "Client debited: amount + charges" : "Client USD withdrawal"),
              L("10330", "C", "USD", amt, { HOLDER: "CLIENT" }, `Paid out via Bridge (${rail})`),
              ...bridgeFeeLines(fee, {}, `Bridge ${rail} withdrawal fee`),
              L("10330", "C", "USD", charge, { HOLDER: "CLIENT" }, "Charges collected from the client's money"),
              L("10330", "D", "USD", charge, { HOLDER: "OWN" }, "Charges collected – Stabyl's own USD at Bridge"),
              L("40240", "C", "USD", charge, {}, "Bridge charges recovered"),
            ],
          },
        ],
        documentNo: p.withdrawal_ref,
        headline: { amount: amt, currency: "USD", counterparty: p.client_name || p.client_id },
        memo: { title: "Withdrawal", rows: [["Payment rail", rail, ""], ...feeMemo(fee), ["Bridge fee accrued (20120)", fee.total, "USD"], ["Charged to the client (P7)", charge, "USD"]] },
      };
    },
  },
  {
    code: "pro.stablecoin_withdrawal",
    step: "W3",
    product: "PRO",
    title: "Client stablecoin withdrawal",
    description: "Paid from the hot wallet to a whitelisted wallet. Client pays the mark-to-market charge (Rebalancing revenue, 40610) and the network fee (40240). Stabyl pays the gas on-chain.",
    entities: ["STABYL-PAY"],
    required: ["asset", "amount"],
    sample: { withdrawal_ref: "WD-77120", client_id: "CL-2207", client_name: "Lagoon Capital", asset: "USDT", amount: 100000, mtm_charge: 50, network_fee: 1.5, gas_usd: 1.1 },
    build(p) {
      const amt = num(p.amount);
      const mtm = num(p.mtm_charge);
      const nf = num(p.network_fee);
      return {
        common: { PRODUCT: "PRO", CUSTOMER: p.client_id },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L("21110", "D", p.asset, amt + mtm + nf, { ASSET: p.asset }, "Client debited: amount + charges"),
              L(walletFor(p.asset), "C", p.asset, amt, { HOLDER: "CLIENT", ASSET: p.asset }, "Sent from hot wallet"),
              L("40610", "C", p.asset, mtm, { PRODUCT: "REBALANCING" }, "Mark-to-market charge"),
              L("40240", "C", p.asset, nf, {}, "Network fee recovered"),
              ...gasLines(p.gas_usd, { ASSET: p.asset, RAIL: "DFNS" }, "Withdrawal gas"),
            ],
          },
        ],
        documentNo: p.withdrawal_ref,
        headline: { amount: amt, currency: p.asset, counterparty: p.client_name || p.client_id },
      };
    },
  },
  {
    code: "pro.multigate_payout",
    step: "W4",
    product: "PRO",
    title: "Client GHS / XOF payout (Multigate, in development)",
    description: "Paid out from the Multigate virtual account: Dr 21110 / Cr 10440. Multigate's payout fee (the console's, default GHS 10 and XOF 1,100, unless payout_fee is sent) is Stabyl's cost: Dr 50110 / Cr 10440 from Stabyl's own money in the account (HOLDER = OWN).",
    entities: ["STABYL-PAY"],
    required: ["asset", "amount"],
    sample: { withdrawal_ref: "WD-GHS-1002", client_id: "CL-2240", client_name: "Accra Cocoa Traders", asset: "GHS", amount: 60000 },
    build(p, ctx) {
      const asset = multigateAsset(p.asset);
      const amt = num(p.amount);
      const fee = num(p.payout_fee, num(multigateFee(asset, ctx).payoutFee));
      return {
        common: { PRODUCT: "PRO", CUSTOMER: p.client_id },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L("21110", "D", asset, amt, { ASSET: asset }, `Client ${asset} withdrawal`),
              L("10440", "C", asset, amt, { HOLDER: "CLIENT", ASSET: asset }, "Paid out via Multigate"),
              L("50110", "D", asset, fee, { RAIL: "MULTIGATE" }, "Multigate payout fee"),
              L("10440", "C", asset, fee, { HOLDER: "OWN", ASSET: asset }, "Payout fee"),
            ],
          },
        ],
        documentNo: p.withdrawal_ref,
        warnings: ["Multigate payouts are in development (Pro guide W4): confirm the fee schedule before go-live"],
        headline: { amount: amt, currency: asset, counterparty: p.client_name || p.client_id },
      };
    },
  },

  // ─────────────────────────── TREASURY ───────────────────────────
  // Treasury Revenue posting guide. Everything posts in Stabyl Payments (LCY USD) with
  // PRODUCT = TREASURY and RAIL = the partner. OS1 (wallets tagged CLIENT / OWN and registered with
  // Open Standard) and BR2 (the 31 Oct 2026 cut-off) have no entry of their own: OS1 is the
  // wallet-registration control and BR2 is enforced on BR1 and checked by the treasury control.
  {
    code: "treasury.os_fee_accrual",
    step: "OS2",
    product: "TREASURY",
    title: "Open Standard fee – month-end accrual",
    description:
      "Accrue the month's Open Standard marketing fee from the portal / rewards API daily accrual data (T4). amount_usd is the fee net of Open Standard's programme fee (T2: net). With presentation GROSS and programme_fee_usd, 40310 takes the gross fee and the programme fee goes to 50310; 11610 still carries the net amount Open Standard will pay.",
    entities: ["STABYL-PAY"],
    required: ["period", "amount_usd"],
    sample: { period: "2026-11", amount_usd: 34000 },
    build(p) {
      const net = num(p.amount_usd);
      const fee = num(p.programme_fee_usd);
      const gross = String(p.presentation || "NET").toUpperCase() === "GROSS";
      if (gross && !(fee > 0)) throw new Error("presentation GROSS needs programme_fee_usd");
      const what = `Open Standard fee ${p.period}`;
      const lines = gross
        ? [
            L("11610", "D", "USD", r2(net + fee), {}, `${what} (gross)`),
            L("40310", "C", "USD", r2(net + fee), { ASSET: "OUSD" }, `${what} (gross)`),
            L("50310", "D", "USD", fee, {}, `Programme fee ${p.period}`),
            L("11610", "C", "USD", fee, {}, `Programme fee ${p.period}`),
          ]
        : [L("11610", "D", "USD", net, {}, what), L("40310", "C", "USD", net, { ASSET: "OUSD" }, what)];
      return {
        common: { PRODUCT: "TREASURY", RAIL: "OPENSTANDARD" },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: net, currency: "USD", counterparty: "Open Standard" },
      };
    },
  },
  {
    code: "treasury.os_fee_received",
    step: "OS3–OS4",
    docStage: "OS34", // Document No. stage (STB-<stamp>-1OS34)
    product: "TREASURY",
    title: "Open Standard fee received in OUSD",
    description:
      "Fee arrives in the rewards wallet (10326) and settles the receivable at fair value on the receipt date. A quantity difference from accrued_usd is a revenue true-up (40310), a value difference (OUSD ≠ $1) is FX (79010). If the statement was already trued up (OS4), send the trued-up amount as accrued_usd.",
    entities: ["STABYL-PAY"],
    required: ["ousd_received", "accrued_usd"],
    sample: { period: "2026-11", ousd_received: 34120, ousd_price: 1.0, accrued_usd: 34000 },
    build(p) {
      const qty = num(p.ousd_received);
      const price = num(p.ousd_price, 1);
      const accrued = num(p.accrued_usd);
      const trueUp = r2(qty - accrued);
      const valueDiff = r2(qty * price - qty);
      const lines = [
        L("10326", "D", "OUSD", qty, { HOLDER: "OWN", ASSET: "OUSD" }, "OUSD received", { lcy: r2(qty * price) }),
        L("11610", "C", "USD", accrued, {}, "Receivable settled"),
      ];
      if (trueUp) lines.push(L("40310", trueUp > 0 ? "C" : "D", "USD", Math.abs(trueUp), { ASSET: "OUSD" }, "Statement true-up"));
      if (valueDiff) lines.push(L("79010", valueDiff > 0 ? "C" : "D", "USD", Math.abs(valueDiff), {}, "OUSD value difference"));
      return {
        common: { PRODUCT: "TREASURY", RAIL: "OPENSTANDARD" },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: qty, currency: "OUSD", counterparty: "Open Standard" },
      };
    },
  },
  {
    code: "treasury.os_fee_trueup",
    step: "OS4",
    product: "TREASURY",
    title: "Open Standard statement true-up",
    description:
      "The monthly statement differs from the accrual. Posts the quantity difference in the month the statement arrives: Dr or Cr 11610 / 40310. Then post the receipt (OS3) with accrued_usd = statement_usd.",
    entities: ["STABYL-PAY"],
    required: ["period", "statement_usd", "accrued_usd"],
    sample: { period: "2026-11", statement_usd: 34120, accrued_usd: 34000 },
    build(p) {
      const diff = r2(num(p.statement_usd) - num(p.accrued_usd));
      if (!diff) throw new Error("statement_usd equals accrued_usd: nothing to true up");
      const what = `Statement true-up ${p.period}`;
      return {
        common: { PRODUCT: "TREASURY", RAIL: "OPENSTANDARD" },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [L("11610", diff > 0 ? "D" : "C", "USD", Math.abs(diff), {}, what), L("40310", diff > 0 ? "C" : "D", "USD", Math.abs(diff), { ASSET: "OUSD" }, what)],
          },
        ],
        headline: { amount: diff, currency: "USD", counterparty: "Open Standard" },
      };
    },
  },
  {
    code: "treasury.rewards_transfer",
    step: "OS5",
    product: "TREASURY",
    title: "Rewards OUSD moved to treasury",
    description: "OUSD moves out of the rewards wallet (10326) into the DFNS treasury wallets (10323, default) or the Bridge wallets (10325). Gas to 50140. Both wallets are Stabyl's own (HOLDER = OWN).",
    entities: ["STABYL-PAY"],
    required: ["amount_ousd"],
    sample: { amount_ousd: 34120, to_account: "10323", gas_usd: 0.9, tx_hash: "0x7a1e…44c0" },
    build(p) {
      const to = p.to_account || "10323";
      if (!["10323", "10325"].includes(to)) throw new Error("to_account must be 10323 (DFNS treasury) or 10325 (Bridge)");
      const amt = num(p.amount_ousd);
      const own = { HOLDER: "OWN", ASSET: "OUSD" };
      return {
        common: { PRODUCT: "TREASURY", RAIL: p.rail || "BRIDGE" },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L(to, "D", "OUSD", amt, own, "Rewards OUSD into treasury"),
              L("10326", "C", "OUSD", amt, own, "Out of rewards wallet"),
              ...gasLines(p.gas_usd, { ASSET: "OUSD" }),
            ],
          },
        ],
        headline: { amount: amt, currency: "OUSD", counterparty: to === "10323" ? "DFNS treasury" : "Bridge wallets" },
      };
    },
  },
  {
    code: "treasury.ousd_conversion",
    step: "OS6",
    product: "TREASURY",
    title: "USDC or USD converted into OUSD",
    description:
      "Moves treasury balances into OUSD so they earn the Open Standard fee. Dr 10323 OUSD / Cr 10322 USDC (or 10330 USD) at the deal amounts; value given up above value received is spread (50135), gas to 50140. Only for treasury conversions: an OTC trade's conversions are otc.stablecoin_conversion and hot-wallet top-ups are rebalancing.",
    entities: ["STABYL-PAY"],
    required: ["from_asset", "amount_sent", "ousd_received", "rail"],
    sample: { from_asset: "USDC", amount_sent: 100040, ousd_received: 100000, rail: "CODEX", gas_usd: 1.2, holder: "OWN" },
    build(p, ctx) {
      if (!["USDC", "USD"].includes(p.from_asset)) throw new Error("from_asset must be USDC or USD");
      if (!["CODEX", "OPENFX"].includes(p.rail)) throw new Error("rail must be CODEX or OPENFX");
      const holder = p.holder || "OWN";
      const sent = num(p.amount_sent);
      const got = num(p.ousd_received);
      const from = p.from_asset === "USD" ? "10330" : "10322";
      const spread = r2(sent / ctx.rate(p.from_asset) - got / ctx.rate("OUSD"));
      const lines = [
        L("10323", "D", "OUSD", got, { HOLDER: holder, ASSET: "OUSD" }, `${p.from_asset} converted to OUSD`),
        L(from, "C", p.from_asset, sent, { HOLDER: holder, ...(from === "10330" ? {} : { ASSET: p.from_asset }) }, `Sent to ${p.rail}`),
      ];
      if (spread) lines.push(L("50135", spread > 0 ? "D" : "C", "USD", Math.abs(spread), { ASSET: p.from_asset }, spread > 0 ? "Conversion spread" : "Conversion gain"));
      lines.push(...gasLines(p.gas_usd, { ASSET: "OUSD" }));
      return {
        common: { PRODUCT: "TREASURY", RAIL: p.rail },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: got, currency: "OUSD", counterparty: p.rail },
      };
    },
  },
  {
    code: "treasury.bridge_rewards",
    step: "BR1",
    product: "TREASURY",
    title: "Bridge USDB rewards credited (to 31 Oct 2026)",
    description: `Rewards credited on Bridge wallet balances: Dr 10325 (USDB) / Cr 40320 at fair value when credited (usdb_price, default the daily rate). Rewards ended on ${BRIDGE_REWARDS_END} (BR2): a later value date is refused.`,
    entities: ["STABYL-PAY"],
    required: ["usdb_amount"],
    sample: { period: "2026-10", usdb_amount: 18250.4, usdb_price: 1.0 },
    sampleDate: BRIDGE_REWARDS_END, // the sample must fall before the cut-off
    build(p, ctx) {
      if (ctx.valueDate > BRIDGE_REWARDS_END) throw new Error(`Bridge USDB rewards ended on ${BRIDGE_REWARDS_END} (BR2); revenue after that is the Open Standard fee`);
      const qty = num(p.usdb_amount);
      const value = p.usdb_price != null && p.usdb_price !== "" ? r2(qty * num(p.usdb_price)) : r2(qty / ctx.rate("USDB"));
      const what = `Bridge USDB rewards${p.period ? ` ${p.period}` : ""}`;
      return {
        common: { PRODUCT: "TREASURY", RAIL: "BRIDGE" },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L("10325", "D", "USDB", qty, { HOLDER: "OWN", ASSET: "USDB" }, what, { lcy: value }),
              L("40320", "C", "USD", value, { ASSET: "USDB" }, what),
            ],
          },
        ],
        headline: { amount: qty, currency: "USDB", counterparty: "Bridge" },
      };
    },
  },
  {
    code: "treasury.bridge_usdb_to_ousd",
    step: "BR3",
    product: "TREASURY",
    title: "Bridge balances switch from USDB to OUSD",
    description:
      "Bridge converts the USDB in its wallets to OUSD: Dr 10325 (OUSD) / Cr 10325 (USDB). The USDB leaves at its carrying value and the OUSD comes in at fair value; any difference is 79010. Send one event per holder (CLIENT and OWN).",
    entities: ["STABYL-PAY"],
    required: ["usdb_amount", "ousd_amount"],
    sample: { usdb_amount: 600000, ousd_amount: 600000, holder: "OWN" },
    build(p, ctx) {
      const holder = p.holder || "OWN";
      const usdb = num(p.usdb_amount);
      const ousd = num(p.ousd_amount);
      const ousdValue = p.ousd_price != null && p.ousd_price !== "" ? r2(ousd * num(p.ousd_price)) : r2(ousd / ctx.rate("OUSD"));
      // USDB leaves at its carrying value (all holders pooled; the switch converts the whole balance)
      const bal = ctx.book("STABYL-PAY", "10325", "USDB");
      const usdbValue = bal && bal.fcy > 0.005 && bal.lcy > 0 ? (usdb >= bal.fcy - 0.005 ? r2(bal.lcy) : r2((usdb * bal.lcy) / bal.fcy)) : r2(usdb / ctx.rate("USDB"));
      const diff = r2(ousdValue - usdbValue);
      const lines = [
        L("10325", "D", "OUSD", ousd, { HOLDER: holder, ASSET: "OUSD" }, "Bridge balance now OUSD", { lcy: ousdValue }),
        L("10325", "C", "USDB", usdb, { HOLDER: holder, ASSET: "USDB" }, "Bridge USDB converted", { lcy: usdbValue, ...(bal ? { rate_source: "book rate" } : {}) }),
      ];
      if (diff) lines.push(L("79010", diff > 0 ? "C" : "D", "USD", Math.abs(diff), {}, "USDB → OUSD value difference"));
      return {
        common: { PRODUCT: "TREASURY", RAIL: "BRIDGE" },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: ousd, currency: "OUSD", counterparty: "Bridge" },
      };
    },
  },

  // ───────────────────────────── cNGN ─────────────────────────────
  // cNGN posting guide: everything in Stabyl Payments (LCY USD), PRODUCT = CNGN, RAIL = the partner.
  // The CNGN currency code carries the NGN daily rate while the peg holds (C2), so the at-par
  // legs (M1–M4) only produce FX when they post on different days.
  {
    code: "cngn.mint_sent",
    step: "M1",
    product: "CNGN",
    title: "Naira sent to Wrapped CBDC for minting",
    description: "Naira to Wrapped CBDC's collection account through the portal or StRails: Dr 11640 / Cr 10210. KongaPay transfer fee (NGN 50, NGN 250 from 1 Jan 2027) and any StRails charge to 50110 (C6).",
    entities: ["STABYL-PAY"],
    required: ["amount_ngn"],
    sample: { amount_ngn: 100000000, mint_ref: "WCBDC-MINT-3381", route: "PORTAL" },
    build(p, ctx) {
      const kp = num(p.kongapay_fee_ngn, kongapayFeeOn(ctx));
      const strails = num(p.strails_fee_ngn);
      const fee = (amount, label, rail) => (amount > 0 ? [L("50110", "D", "NGN", amount, { RAIL: rail }, label), L("10210", "C", "NGN", amount, { HOLDER: "OWN" }, label)] : []);
      return {
        common: { PRODUCT: "CNGN", RAIL: "WRAPPEDCBDC" },
        documents: [
          {
            company: SP,
            lines: [
              L("11640", "D", "NGN", num(p.amount_ngn), {}, "cNGN mint receivable"),
              L("10210", "C", "NGN", num(p.amount_ngn), { HOLDER: "OWN" }, "Naira to Wrapped CBDC"),
              ...fee(kp, "KongaPay transfer fee", "KONGAPAY"),
              ...fee(strails, "StRails charge", "WRAPPEDCBDC"),
            ],
          },
        ],
        headline: { amount: num(p.amount_ngn), currency: "NGN", counterparty: "Wrapped CBDC" },
      };
    },
  },
  {
    code: "cngn.minted",
    step: "M2",
    product: "CNGN",
    title: "cNGN issued 1:1 to designated wallet",
    description:
      "Minting is an exchange at par: no revenue, no gain. Dr 10324 (OWN) / Cr 11640 at its carrying value; a rate move between M1 and M2 is realised FX (79010). CNGN revalues with the NGN rate while the peg holds (C2).",
    entities: ["STABYL-PAY"],
    required: ["amount_cngn"],
    sample: { amount_cngn: 100000000, mint_ref: "WCBDC-MINT-3381", tx_hash: "0x51be…02cd" },
    build(p, ctx) {
      const amt = num(p.amount_cngn);
      return {
        common: { PRODUCT: "CNGN", RAIL: "WRAPPEDCBDC" },
        documents: [
          {
            company: SP,
            lines: [
              L("10324", "D", "CNGN", amt, { HOLDER: "OWN", ASSET: "CNGN" }, "cNGN minted"),
              ...settleReceivable(ctx, "11640", "NGN", amt, r2(amt / ctx.rate("CNGN")), {}, "Mint receivable cleared", "Realised FX: mint receivable (M1 vs M2 rate)"),
            ],
          },
        ],
        headline: { amount: amt, currency: "CNGN", counterparty: "Wrapped CBDC" },
      };
    },
  },
  {
    code: "cngn.redemption_sent",
    step: "M3",
    product: "CNGN",
    title: "cNGN sent to Wrapped CBDC for redemption",
    description: "Redemption is an exchange at par: Dr 11650 / Cr 10324 (OWN). Over ₦500M in a business day needs one business day's notice. Gas on the transfer: Dr 50140 / Cr 10340 (M5).",
    entities: ["STABYL-PAY"],
    required: ["amount_cngn"],
    sample: { amount_cngn: 40000000, redemption_ref: "WCBDC-RDM-1207", tx_hash: "0x9a40…77e1", gas_usd: 0.04 },
    build(p) {
      const amt = num(p.amount_cngn);
      const warnings = amt > 500000000 ? ["Over ₦500M in a business day: Wrapped CBDC needs one business day's notice (cNGN guide M3)"] : [];
      return {
        common: { PRODUCT: "CNGN", RAIL: "WRAPPEDCBDC" },
        documents: [
          {
            company: SP,
            lines: [
              L("11650", "D", "NGN", amt, {}, "cNGN redemption receivable"),
              L("10324", "C", "CNGN", amt, { HOLDER: "OWN", ASSET: "CNGN" }, "cNGN sent for redemption"),
              ...gasLines(p.gas_usd, { ASSET: "CNGN" }, "Redemption transfer gas (Base)"),
            ],
          },
        ],
        warnings,
        headline: { amount: amt, currency: "CNGN", counterparty: "Wrapped CBDC" },
      };
    },
  },
  {
    code: "cngn.redemption_received",
    step: "M4",
    product: "CNGN",
    title: "Redemption naira received",
    description: "Naira lands in Stabyl Payments' verified NGN account: Dr 10210 / Cr 11650 at its carrying value; a rate move between M3 and M4 is realised FX (79010).",
    entities: ["STABYL-PAY"],
    required: ["amount_ngn"],
    sample: { amount_ngn: 40000000, redemption_ref: "WCBDC-RDM-1207" },
    build(p, ctx) {
      const amt = num(p.amount_ngn);
      return {
        common: { PRODUCT: "CNGN", RAIL: "WRAPPEDCBDC" },
        documents: [
          {
            company: SP,
            lines: [
              L("10210", "D", "NGN", amt, { HOLDER: "OWN" }, "Redemption proceeds"),
              ...settleReceivable(ctx, "11650", "NGN", amt, r2(amt / ctx.rate("NGN")), {}, "Redemption receivable cleared", "Realised FX: redemption receivable (M3 vs M4 rate)"),
            ],
          },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: "Wrapped CBDC" },
      };
    },
  },
  {
    code: "cngn.gas",
    step: "M5",
    product: "CNGN",
    title: "Gas on a cNGN transfer",
    description: "Gas on a cNGN transfer on Base not posted with its transfer (for example an own-funds wallet move): Dr 50140 / Cr 10340 Gas Token Wallets.",
    entities: ["STABYL-PAY"],
    required: ["gas_usd"],
    sample: { gas_usd: 0.03, tx_hash: "0x4c12…a9f0", purpose: "Fee sweep to own-funds wallet" },
    build(p) {
      return {
        common: { PRODUCT: "CNGN", RAIL: "DFNS" },
        documents: [{ company: SP, lines: gasLines(p.gas_usd, { ASSET: "CNGN" }, p.purpose ? `Gas – ${p.purpose}` : "Gas on cNGN transfer (Base)") }],
        headline: { amount: num(p.gas_usd), currency: "USD", counterparty: "Base network" },
      };
    },
  },
  {
    code: "cngn.client_deposit",
    step: "CD1–CD2",
    docStage: "CD12", // Document No. stage (STB-<stamp>-1CD12)
    product: "CNGN",
    title: "Client cNGN deposit + deposit fee",
    description:
      "Client cNGN (Base) lands in the hot wallet against a client liability: Dr 10324 (CLIENT, WALLET = HOT) / Cr 21110. The deposit fee (the console's, default 2 bps; fee_bps overrides it) is Dr 21110 / Cr 40430 and moves from CLIENT to OWN in the wallet. treasury_amount of the client's cNGN is swept on to the treasury wallet: Dr 10324 (TREASURY) / Cr (HOT). Sweep gas: Dr 50140 / Cr 10340.",
    entities: ["STABYL-PAY"],
    required: ["amount_cngn"],
    sample: { client_id: "CL-3104", client_name: "Kano Grains Ltd", amount_cngn: 50000000, treasury_amount: 0, sweep_gas_usd: 0.05 },
    build(p, ctx) {
      const amt = num(p.amount_cngn);
      const fee = r2((amt * num(p.fee_bps, chargesOf(ctx).cngnDepositFeeBps)) / 10000);
      return {
        common: { PRODUCT: "CNGN", CUSTOMER: p.client_id },
        documents: [
          {
            company: SP,
            lines: [
              L("10324", "D", "CNGN", amt, { HOLDER: "CLIENT", ASSET: "CNGN" }, "Client cNGN deposit"),
              L("21110", "C", "CNGN", amt, { HOLDER: "CLIENT", ASSET: "CNGN" }, "Client balance – cNGN"),
              ...cngnClientCharge(fee, "40430", "cNGN deposit fee"),
              ...treasuryShare(p, "CNGN", r2(amt - fee)),
              ...gasLines(p.sweep_gas_usd, { ASSET: "CNGN", RAIL: "DFNS" }, "Sweep gas (Base)"),
            ],
          },
        ],
        headline: { amount: amt, currency: "CNGN", counterparty: p.client_name || p.client_id },
      };
    },
  },
  {
    code: "cngn.client_withdrawal",
    step: "CD3",
    product: "CNGN",
    title: "Client cNGN withdrawal",
    description:
      "Client withdraws cNGN to a whitelisted wallet: Dr 21110 / Cr 10324 (CLIENT). Gas paid: Dr 50140 / Cr 10340. Gas recovered from the client: Dr 21110 / Cr 40240. A withdrawal fee (the console's cNGN withdrawal fee, default 0, or fee_bps; to 40430) only once C4 confirms one. amount_cngn is what reaches the client's wallet; recoveries and fees come off the balance on top.",
    entities: ["STABYL-PAY"],
    required: ["amount_cngn"],
    sample: { client_id: "CL-3104", client_name: "Kano Grains Ltd", amount_cngn: 20000000, gas_usd: 0.04, gas_recovered_cngn: 60 },
    build(p, ctx) {
      const amt = num(p.amount_cngn);
      const recovered = r2(num(p.gas_recovered_cngn));
      const fee = r2((amt * num(p.fee_bps, chargesOf(ctx).cngnWithdrawalFeeBps)) / 10000);
      const warnings = fee > 0 ? ["cNGN withdrawal fee charged: open decision C4 (does the 2 bps fee apply to withdrawals?) must be confirmed"] : [];
      return {
        common: { PRODUCT: "CNGN", CUSTOMER: p.client_id },
        documents: [
          {
            company: SP,
            lines: [
              L("21110", "D", "CNGN", amt, { HOLDER: "CLIENT", ASSET: "CNGN" }, "Client cNGN withdrawal"),
              L("10324", "C", "CNGN", amt, { HOLDER: "CLIENT", ASSET: "CNGN" }, "cNGN to client's whitelisted wallet"),
              ...gasLines(p.gas_usd, { ASSET: "CNGN", RAIL: "DFNS" }, "Withdrawal gas (Base)"),
              ...cngnClientCharge(recovered, "40240", "Gas recovered from client"),
              ...cngnClientCharge(fee, "40430", "cNGN withdrawal fee (C4)"),
            ],
          },
        ],
        warnings,
        headline: { amount: amt, currency: "CNGN", counterparty: p.client_name || p.client_id },
      };
    },
  },
  {
    code: "cngn.vantage_accrual",
    step: "V2",
    product: "CNGN",
    title: "Vantage incentive – daily accrual",
    description:
      "The Vantage rate (the console's, default 9% a year; rate_pa, a fraction, overrides it) on the day's end-of-day cNGN balance in the designated wallets, actual/365: Dr 11620 / Cr 40410. Paid every Friday in cNGN. Pass client_balance_cngn to record the CLIENT / OWN split for C1.",
    entities: ["STABYL-PAY"],
    required: ["eod_balance_cngn"],
    sample: { eod_balance_cngn: 150000000, client_balance_cngn: 50000000, days: 1 },
    build(p, ctx) {
      const bal = num(p.eod_balance_cngn);
      const acc = r2((bal * num(p.rate_pa, num(chargesOf(ctx).vantageRatePct) / 100) * num(p.days, 1)) / 365);
      const split = p.client_balance_cngn != null && p.client_balance_cngn !== "";
      const memo = split
        ? { title: "Designated-wallet balance split for C1 (no G/L effect)", rows: [["CLIENT", r2(num(p.client_balance_cngn)), "CNGN"], ["OWN", r2(bal - num(p.client_balance_cngn)), "CNGN"]] }
        : null;
      return {
        common: { PRODUCT: "CNGN", RAIL: "VANTAGE" },
        documents: [
          {
            company: SP,
            lines: [L("11620", "D", "CNGN", acc, {}, "Vantage incentive receivable"), L("40410", "C", "CNGN", acc, {}, "Vantage incentive")],
          },
        ],
        ...(memo ? { memo } : {}),
        headline: { amount: acc, currency: "CNGN", counterparty: "Vantage Liquidity" },
      };
    },
  },
  {
    code: "cngn.vantage_payment",
    step: "V3",
    product: "CNGN",
    title: "Vantage incentive – Friday payment",
    description:
      "Vantage pays the week's incentive in cNGN with its weekly statement: Dr 10324 (OWN) / Cr 11620 at its carrying value. A difference to the accrued amount is a true-up to 40410; a rate move since accrual is realised FX (79010). accrued_cngn defaults to the open 11620 balance.",
    entities: ["STABYL-PAY"],
    required: ["amount_cngn"],
    sample: { week_ending: "2026-12-11", amount_cngn: 172602.74, accrued_cngn: 172602.74, statement_ref: "VANTAGE-WK-2026-50", tx_hash: "0x7d03…c4b8" },
    build(p, ctx) {
      const amt = num(p.amount_cngn);
      const accrued = p.accrued_cngn != null && p.accrued_cngn !== "" ? r2(num(p.accrued_cngn)) : openReceivable(ctx, "11620", "CNGN");
      const trueUp = r2(amt - accrued);
      const lines = [L("10324", "D", "CNGN", amt, { HOLDER: "OWN", ASSET: "CNGN" }, "Vantage incentive received")];
      if (accrued > 0) lines.push(...settleReceivable(ctx, "11620", "CNGN", accrued, r2(accrued / ctx.rate("CNGN")), {}, "Vantage incentive receivable cleared", "Realised FX: Vantage incentive receivable"));
      if (trueUp) lines.push(L("40410", trueUp > 0 ? "C" : "D", "CNGN", Math.abs(trueUp), {}, "Vantage incentive true-up to statement"));
      return {
        common: { PRODUCT: "CNGN", RAIL: "VANTAGE" },
        documents: [{ company: SP, lines }],
        headline: { amount: amt, currency: "CNGN", counterparty: "Vantage Liquidity" },
      };
    },
  },
  {
    code: "cngn.polytope_accrual",
    step: "PR1",
    product: "CNGN",
    title: "Polytope rebate – daily accrual",
    description: "The Polytope rebate (the console's, default 2 bps; bps overrides it) on qualifying cNGN deposit and withdrawal volume from Polytope's daily report: Dr 11630 / Cr 40420. Paid T+1 to T+5.",
    entities: ["STABYL-PAY"],
    required: ["qualifying_volume_ngn"],
    sample: { report_date: "2026-12-08", qualifying_volume_ngn: 500000000 },
    build(p, ctx) {
      const rebate = r2((num(p.qualifying_volume_ngn) * num(p.bps, chargesOf(ctx).polytopeRebateBps)) / 10000);
      return {
        common: { PRODUCT: "CNGN", RAIL: "POLYTOPE" },
        documents: [
          {
            company: SP,
            lines: [L("11630", "D", "NGN", rebate, {}, "Polytope rebate receivable"), L("40420", "C", "NGN", rebate, {}, "Polytope rebate")],
          },
        ],
        headline: { amount: rebate, currency: "NGN", counterparty: "Polytope Labs" },
      };
    },
  },
  {
    code: "cngn.polytope_payment",
    step: "PR2",
    product: "CNGN",
    title: "Polytope rebate – payment received",
    description:
      "Polytope pays the rebate T+1 to T+5 in USDT, USDC or NGN: Dr 10321, 10322 or 10210 / Cr 11630 at its carrying value. Paid in naira, a quantity difference is a true-up to 40420; any value difference is realised FX (79010). receivable_ngn defaults to the open 11630 balance.",
    entities: ["STABYL-PAY"],
    required: ["asset", "amount"],
    sample: { report_date: "2026-12-08", asset: "USDT", amount: 69.69, receivable_ngn: 100000 },
    build(p, ctx) {
      const asset = String(p.asset || "").toUpperCase();
      if (!["USDT", "USDC", "NGN"].includes(asset)) throw new Error("asset must be USDT, USDC or NGN");
      const amt = num(p.amount);
      const receivable = p.receivable_ngn != null && p.receivable_ngn !== "" ? r2(num(p.receivable_ngn)) : openReceivable(ctx, "11630", "NGN");
      if (!(receivable > 0)) throw new Error("No open Polytope rebate receivable (11630); pass receivable_ngn");
      const lines = [];
      let valueLcy;
      if (asset === "NGN") {
        lines.push(L("10210", "D", "NGN", amt, { HOLDER: "OWN" }, "Polytope rebate received"));
        const trueUp = r2(amt - receivable);
        if (trueUp) lines.push(L("40420", trueUp > 0 ? "C" : "D", "NGN", Math.abs(trueUp), {}, "Polytope rebate true-up to payment"));
        valueLcy = r2(receivable / ctx.rate("NGN"));
      } else {
        lines.push(L(walletFor(asset), "D", asset, amt, { HOLDER: "OWN", ASSET: asset }, `Polytope rebate received in ${asset}`));
        valueLcy = r2(amt / ctx.rate(asset));
      }
      lines.push(...settleReceivable(ctx, "11630", "NGN", receivable, valueLcy, {}, "Polytope rebate receivable cleared", "Realised FX: Polytope rebate receivable"));
      return {
        common: { PRODUCT: "CNGN", RAIL: "POLYTOPE" },
        documents: [{ company: SP, lines }],
        headline: { amount: amt, currency: asset, counterparty: "Polytope Labs" },
      };
    },
  },

  // ─────────────────────────── REBALANCING ───────────────────────────
  {
    code: "rebalancing.release",
    step: "RB2",
    product: "REBALANCING",
    title: "Treasury releases asset to Codex / OpenFX",
    description: "Liquidity alert: the hot wallet is short. Treasury sends USDC, OUSD or USD to the conversion provider (manual, approved step). Gas is Stabyl's cost.",
    entities: ["STABYL-PAY"],
    required: ["asset", "amount", "rail"],
    sample: { withdrawal_ref: "WD-77120", asset: "USDC", amount: 100040, rail: "CODEX", gas_usd: 1.4, trigger: "WITHDRAWAL" },
    build(p) {
      const from = p.asset === "USD" ? "10330" : walletFor(p.asset);
      return {
        common: { PRODUCT: "REBALANCING", RAIL: p.rail, TRIGGER: p.trigger },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              L("11810", "D", p.asset, num(p.amount), { ASSET: p.asset }, `${p.asset} due back from ${p.rail}`),
              L(from, "C", p.asset, num(p.amount), { HOLDER: "OWN", ...(from === "10330" ? {} : { ASSET: p.asset }) }, "Released from treasury"),
              ...gasLines(p.gas_usd, { ASSET: p.asset }),
            ],
          },
        ],
        documentNo: p.withdrawal_ref ? `RB-${p.withdrawal_ref}` : undefined,
        headline: { amount: num(p.amount), currency: p.asset, counterparty: p.rail },
      };
    },
  },
  {
    code: "rebalancing.settle",
    step: "RB3",
    product: "REBALANCING",
    title: "Conversion settles into the hot wallet",
    description: "Converted asset lands in the hot wallet and clears the provider receivable. Value given above value received is conversion spread (50135).",
    entities: ["STABYL-PAY"],
    required: ["sent_asset", "amount_sent", "received_asset", "amount_received", "rail"],
    sample: { withdrawal_ref: "WD-77120", sent_asset: "USDC", amount_sent: 100040, received_asset: "USDT", amount_received: 100000, rail: "CODEX", trigger: "WITHDRAWAL", gas_usd: 1.6 },
    build(p, ctx) {
      const spread = r2(num(p.amount_sent) / ctx.rate(p.sent_asset) - num(p.amount_received) / ctx.rate(p.received_asset));
      const lines = [
        L(walletFor(p.received_asset), "D", p.received_asset, num(p.amount_received), { HOLDER: "OWN", ASSET: p.received_asset }, `${p.received_asset} into hot wallet`),
        L("11810", "C", p.sent_asset, num(p.amount_sent), { ASSET: p.sent_asset }, "Provider receivable cleared"),
      ];
      if (spread > 0) lines.push(L("50135", "D", "USD", spread, { ASSET: p.sent_asset }, "Rebalancing spread"));
      if (spread < 0) lines.push(L("50135", "C", "USD", -spread, { ASSET: p.sent_asset }, "Rebalancing gain"));
      lines.push(...gasLines(p.gas_usd, { ASSET: p.received_asset }));
      return {
        common: { PRODUCT: "REBALANCING", RAIL: p.rail, TRIGGER: p.trigger },
        documents: [{ company: "STABYL-PAY", lines }],
        documentNo: p.withdrawal_ref ? `RB-${p.withdrawal_ref}-S` : undefined,
        headline: { amount: num(p.amount_received), currency: p.received_asset, counterparty: p.rail },
      };
    },
  },

  // ───────────────────────── INTERCOMPANY ─────────────────────────
  {
    code: "ic.settlement",
    step: "ICS",
    product: null,
    title: "Intercompany cash settlement",
    description:
      "Settles an open intercompany balance in cash, at least monthly (guide: Intercompany). Stabyl Payments ⇄ Settyl settles in NGN: KongaPay 10131 (HOLDER = OWN) in Settyl, Operating Bank – NGN 10210 in Stabyl Payments; Stabyl Payments' 13013 clears at its book rate and the difference from the daily rate goes to 79010. Stabyl Payments ⇄ Stabyl, Inc. settles in USD: Mercury 10510 and Operating Bank – USD 10220. payer is the entity that owes the balance; the amount may not exceed what it owes. balance TRADE (the default) settles the trade accounts (the partner's 13012, Stabyl Payments' 13013 / 13015); balance RECHARGE settles the fee recharges kept apart from them (KongaPay's payout fee from Settyl, Mercury's from Stabyl, Inc.): the partner's 13011 against Stabyl Payments' 13014 (at its book rate, the difference to 79010) or 13016. Only Stabyl Payments owes a recharge, so payer is STABYL-PAY. product (default OTC) and corridor (default NGN-USD) tag the FX line.",
    entities: ["STABYL-PAY", "SETTYL", "STABYL-INC"],
    required: ["partner", "payer"],
    sample: { partner: "SETTYL", payer: "STABYL-PAY", amount_ngn: 7686.78, balance: "TRADE", period: "2026-12", bank_ref: "KPAY-IC-202612" },
    build(p, ctx) {
      const partner = p.partner;
      const which = String(p.balance || "TRADE").toUpperCase();
      if (!["TRADE", "RECHARGE"].includes(which)) throw new Error("balance must be TRADE or RECHARGE");
      if (which === "RECHARGE") return icRechargeSettlement(p, ctx);
      if (!["SETTYL", "STABYL-INC"].includes(partner)) throw new Error("partner must be SETTYL or STABYL-INC (the other side is always Stabyl Payments)");
      if (![SP, partner].includes(p.payer)) throw new Error(`payer must be STABYL-PAY or ${partner}`);
      const ngn = partner === "SETTYL";
      const ccy = ngn ? "NGN" : "USD";
      const amt = r2(num(ngn ? p.amount_ngn : p.amount_usd));
      if (!(amt > 0)) throw new Error(`${ngn ? "amount_ngn" : "amount_usd"} must be positive`);
      const spPays = p.payer === SP;
      const label = `IC settlement ${p.period || ""}`.trim();

      // What Stabyl Payments owes the partner, from the partner's Due To (debit = owed by Stabyl Payments)
      const dueTo = IC.DUE_TO[SP], dueFrom = IC.DUE_FROM[partner];
      const bal = ctx.book(partner, dueTo, ccy);
      if (bal) {
        const owedBySP = r2(bal.fcy);
        const owed = spPays ? owedBySP : -owedBySP;
        if (owed < 0.005) throw new Error(`${p.payer} owes nothing on ${partner} ${dueTo} (open ${ccy} ${owedBySP.toFixed(2)}, debit = owed by Stabyl Payments)`);
        if (amt > owed + 0.005) throw new Error(`${ccy} ${amt.toFixed(2)} exceeds the open balance of ${ccy} ${owed.toFixed(2)} that ${p.payer} owes`);
      }

      const bank = ngn ? { partner: "10131", sp: "10210" } : { partner: "10510", sp: "10220" };
      const own = { HOLDER: "OWN" };
      const partnerLines = [
        L(bank.partner, spPays ? "D" : "C", ccy, amt, own, label),
        L(dueTo, spPays ? "C" : "D", ccy, amt, {}, `${label} – Stabyl Payments`, { ic_partner: SP }),
      ];
      const spLines = [
        L(bank.sp, spPays ? "C" : "D", ccy, amt, own, label),
        ...(ngn
          ? relieve(ctx, dueFrom, spPays ? "D" : "C", amt, null, {}, `${label} – Settyl`, { ic_partner: partner })
          : [L(dueFrom, spPays ? "D" : "C", ccy, amt, {}, `${label} – Stabyl, Inc.`, { ic_partner: partner })]),
      ];
      return {
        // The FX line (79010) needs PRODUCT and CORRIDOR: Settyl's IC flows are OTC NGN-USD
        common: { PRODUCT: p.product || "OTC", CORRIDOR: p.corridor || "NGN-USD" },
        documents: [
          { company: partner, lines: partnerLines },
          { company: SP, lines: spLines },
        ],
        headline: { amount: amt, currency: ccy, counterparty: spPays ? `Stabyl Payments → ${partner}` : `${partner} → Stabyl Payments` },
      };
    },
  },

  // ─────────────────────────── MANUAL ───────────────────────────
  {
    code: "fx.revaluation",
    step: "FX1",
    product: null,
    title: "Month-end FX revaluation (unrealised, 79020; FX forwards, 79050)",
    description:
      "Revalues open foreign-currency balances to the closing rate (IAS 21.23): each line moves the account's LCY only, against 79020 Unrealized FX. Rate locks still open that settle later than T+2 (FX forwards) are marked to market too: Dr/Cr 11910 FX Forward Contracts against 79050. Staged from the FX-residual control with an automatic reversal dated the 1st of the next month, so balances return to the rates they were booked at and later settlements realise FX once, in 79010. BC's Exch. Rate Adjustment must stay off for Stabyl accounts (it doesn't reverse, so it would double-count): bc:check fails if Source Currency Revaluation is on or BC has posted EXCHRATADJ entries to them.",
    entities: ["STABYL-PAY", "SETTYL", "STABYL-INC"],
    required: ["as_of", "lines"],
    sample: {
      as_of: "2026-12-31",
      lines: [{ company: "STABYL-PAY", account_no: "13013", currency: "NGN", balance_fcy: 1000000, closing_rate: 1450, amount_lcy: -12.34, dims: { PRODUCT: "OTC", CORRIDOR: "NGN-USD" } }],
    },
    build(p) {
      const reversal = !!p.reversal_of;
      const byCompany = new Map();
      for (const l of p.lines || []) {
        const amt = r2(num(l.amount_lcy));
        if (!amt) continue;
        const lcy = l.lcy || (l.company === "SETTYL" ? "NGN" : "USD");
        const dims = l.dims || {};
        const pl = { PRODUCT: dims.PRODUCT || "OTC", ...(dims.CORRIDOR ? { CORRIDOR: dims.CORRIDOR } : {}) };
        const what = `${reversal ? "Reverse revaluation" : "Revalue"} ${l.currency} ${num(l.balance_fcy).toLocaleString("en-US")}${l.closing_rate ? ` @ ${l.closing_rate}` : ""}`;
        const rows = byCompany.get(l.company) || [];
        if (l.kind === "forward") {
          // An open rate lock settling later than T+2: its mark-to-market since the lock day
          const fwd = `${reversal ? "Reverse " : ""}FX forward MTM ${l.trade_id}: NGN ${num(l.balance_fcy).toLocaleString("en-US")} @ ${l.lock_rate} on ${l.locked_on} → ${l.closing_rate}`;
          rows.push(L("11910", amt > 0 ? "D" : "C", lcy, Math.abs(amt), dims, fwd));
          rows.push(L("79050", amt > 0 ? "C" : "D", lcy, Math.abs(amt), dims, fwd));
          byCompany.set(l.company, rows);
          continue;
        }
        rows.push(L(l.account_no, amt > 0 ? "D" : "C", lcy, Math.abs(amt), dims, what, { lcy_adjustment: true }));
        rows.push(L("79020", amt > 0 ? "C" : "D", lcy, Math.abs(amt), pl, `Unrealised FX on ${l.account_no}`));
        byCompany.set(l.company, rows);
      }
      if (!byCompany.size) throw new Error("no balances to revalue");
      const documents = [...byCompany].map(([company, lines]) => ({ company, lines }));
      const total = r2([...byCompany.values()].flat().filter((l) => l.account === "79020" || l.account === "79050").reduce((s, l) => s + l.amount, 0));
      return {
        common: {},
        documents,
        product: "OTC",
        headline: { amount: total, currency: "USD", counterparty: reversal ? `Reversal of ${p.reversal_of}` : `Closing rates ${p.as_of}` },
      };
    },
  },
  {
    code: "manual.journal",
    step: "MJ",
    product: null,
    title: "Manual journal",
    description: "A finance-keyed journal (accruals, allocations, corrections). Same validation as platform events and always needs a checker's approval. document_no (optional, up to 20 characters) posts it under a chosen Document No., such as a correction filed with its trade (STB-1765843200-FWD); it must not be in use.",
    entities: ["STABYL-PAY", "SETTYL", "STABYL-INC"],
    required: ["company", "lines"],
    sample: {
      company: "STABYL-PAY",
      product: "OTC",
      narration: "Bridge December minimum-fee shortfall accrual (D14)",
      lines: [
        { account_no: "50130", debit: 12500, credit: 0, currency: "USD", description: "Bridge $20k minimum shortfall", dims: { PRODUCT: "OTC", ROUTE: "A", CORRIDOR: "NGN-USD", RAIL: "BRIDGE" } },
        { account_no: "20110", debit: 0, credit: 12500, currency: "USD", description: "AP – Bridge", dims: {} },
      ],
    },
    build(p) {
      const lines = (p.lines || []).map((l) =>
        L(
          l.account_no,
          num(l.debit) > 0 ? "D" : "C",
          l.currency || null,
          num(l.debit) > 0 ? num(l.debit) : num(l.credit),
          l.dims || {},
          l.description || p.narration || "",
          l.lcy != null ? { lcy: num(l.lcy) } : {},
        ),
      );
      return {
        common: p.product ? { PRODUCT: p.product } : {},
        documents: [{ company: p.company, lines }],
        product: p.product || "OTC",
        // Optional: post under a chosen Document No. (e.g. a correction filed with its trade, STB-<stamp>-FWD)
        ...(p.document_no ? { documentNo: String(p.document_no).trim() } : {}),
        headline: {
          amount: lines.filter((l) => l.side === "D").reduce((s, l) => s + l.amount, 0),
          currency: lines[0]?.currency || "USD",
          counterparty: p.narration || "Manual journal",
        },
      };
    },
  },
];

// Per-transaction OTC rules: with a trade_id, every step posts under its trade's stamp + fill + step
// code (e.g. STB-1765843200-1A3A), so every step of a trade can be found in BC with one filter.
for (const r of RULES) {
  if (!r.tradeStep) continue;
  const build = r.build;
  r.build = (p, ctx) => {
    const out = build(p, ctx);
    const step = typeof r.tradeStep === "function" ? r.tradeStep(p) : r.tradeStep;
    // fill_seq (set by the server on a later fill's steps) numbers the fill in the Document No.
    return p.trade_id ? { ...out, trade: { id: String(p.trade_id), step, fill: Number(p.fill_seq) || 1 } } : out;
  };
}

// The values each rule's choice fields take: New entry offers only these, and the engine refuses
// any other. A field left out takes any value the rule itself accepts; null marks a free-text field
// (no list) whose name is a list elsewhere.
const CORRIDORS = ["NGN-USD", "USD-NGN", "NGN-GBP", "NGN-EUR", "USDT-USD"];
const FORWARD = ["NGN-USD", "NGN-GBP", "NGN-EUR"]; // naira in, paid out abroad: C3, its fills, C4
const REVERSED = ["USD-NGN"]; // USD in at Bridge, naira out: U1–U4
const OFFRAMP = ["USDT-USD"]; // USDT in, USD out at Bridge: O1, O2, then A3a–A4–A5
const ROUTES = ["A", "B-DIRECT", "B-VIA", "B-INC"];
const B_ROUTES = ["B-DIRECT", "B-VIA", "B-INC"];
const COINS = ["USDT", "USDC", "OUSD"]; // DFNS hot / treasury wallets
const DESK_COINS = ["USDT", "USDC"]; // bought and sold on Stabyl Pro by the desk
const PRO_ASSETS = ["NGN", "USD", "USDT", "USDC", "OUSD", "GHS", "XOF"]; // Stabyl Pro client balances
const MULTIGATE = ["GHS", "XOF"];
const CONVERTERS = ["CODEX", "OPENFX"]; // conversion providers: A3a/A3b, OS6, RB2/RB3
const RULE_OPTIONS = {
  "otc.rate_agreed": { corridor: CORRIDORS },
  "otc.client_deposit": { corridor: CORRIDORS, received_into: RECEIVED_INTO, asset: DESK_COINS, payment_rail: BRIDGE_RAILS },
  "otc.client_funds_swept": { corridor: FORWARD, from: RECEIVED_INTO.filter((k) => k !== "KONGAPAY") },
  "otc.conversion_executed": { corridor: FORWARD, route: ROUTES, variant: ROUTE_A_VARIANTS },
  "otc.margin_remitted": { corridor: FORWARD },
  "otc.desk_funded": { corridor: FORWARD, route: ["A"] },
  "otc.desk_purchase": { corridor: FORWARD, route: ["A"], asset: DESK_COINS },
  "otc.desk_arbitrage_sale": { corridor: FORWARD, route: ["A"], asset: DESK_COINS },
  "otc.conversion_rerouted": { corridor: FORWARD, route: B_ROUTES },
  "otc.desk_maker_fee": { asset: ["NGN", ...DESK_COINS], counterparty: ["EXTERNAL", "LP"] },
  "otc.stablecoin_conversion": { corridor: [...FORWARD, ...OFFRAMP], route: ["A"], from_asset: COINS, to_asset: COINS, rail: CONVERTERS },
  "otc.bridge_offramp": { corridor: [...FORWARD, ...OFFRAMP], route: ["A"] },
  "otc.bridge_payout": { corridor: [...FORWARD, ...OFFRAMP], route: ["A"], payment_rail: BRIDGE_RAILS, source_asset: COINS },
  "otc.offramp_agreed": { corridor: OFFRAMP, route: ["A"] },
  "otc.offramp_received": { corridor: OFFRAMP, route: ["A"] },
  "otc.offramp_refund": { corridor: OFFRAMP, route: ["A"] },
  "otc.bank_offramp": { corridor: FORWARD, route: ["A"], variant: ["BANK"] },
  "otc.bank_payout": { corridor: FORWARD, route: ["A"], variant: ["BANK"] },
  "otc.lp_stablecoin_sent": { corridor: FORWARD, route: ["A"], variant: ["LP"] },
  "otc.lp_funded": { corridor: FORWARD, route: B_ROUTES },
  "otc.lp_confirmed": { corridor: FORWARD, route: ["A", "B-DIRECT"] },
  "otc.ifx_received": { corridor: FORWARD, route: ["B-VIA"] },
  "otc.ifx_payout": { corridor: FORWARD, route: ["B-VIA"] },
  "otc.mercury_received": { corridor: FORWARD, route: ["B-INC"] },
  "otc.mercury_payout": { corridor: FORWARD, route: ["B-INC"] },
  "otc.prefunded_funding": { corridor: FORWARD, route: ROUTES },
  "otc.prefunded_client_paid": { corridor: FORWARD, received_into: RECEIVED_INTO },
  "otc.facility_interest": { corridor: FORWARD },
  "otc.client_refund": { corridor: CORRIDORS, route: ROUTES, reason: Object.keys(REFUND_REASONS) },
  "otc.payout_returned": { corridor: [...FORWARD, ...OFFRAMP], route: ROUTES, reason: null },
  "otc.payout_resent": { corridor: [...FORWARD, ...OFFRAMP], route: ROUTES, payee: ["BENEFICIARY", "CLIENT"] },
  "otc.reverse_conversion": { corridor: REVERSED, route: ["A"], asset: DESK_COINS },
  "otc.reverse_naira_to_settyl": { corridor: REVERSED, route: ["A"] },
  "otc.reverse_naira_payout": { corridor: REVERSED, route: ["A"] },
  "otc.reverse_margin_remitted": { corridor: REVERSED, route: ["A"] },
  "otc.bridge_invoice": { corridor: CORRIDORS, route: ROUTES },
  "otc.bridge_minimum_accrual": { corridor: CORRIDORS, route: ROUTES },
  "pro.usd_deposit": { account: ["BRIDGE", "AUGUSTUS"], payment_rail: BRIDGE_RAILS },
  "pro.stablecoin_deposit": { asset: COINS },
  "pro.bridge_va_onramp": { asset: COINS, payment_rail: BRIDGE_RAILS },
  "pro.multigate_deposit": { asset: MULTIGATE },
  "pro.trading_fee": { asset: PRO_ASSETS, counterparty: ["EXTERNAL", "LP"] }, // Atrium and the desk pay no trading fee
  "pro.fee_sweep": { asset: PRO_ASSETS },
  "pro.credit_trade": { asset: PRO_ASSETS, counterparty: ["ATRIUM", "EXTERNAL"] },
  "pro.credit_trade_funded": { asset: PRO_ASSETS, funded_from: ["EXTERNAL", "BALANCE"] },
  "pro.order_match": { base_asset: PRO_ASSETS, quote_asset: PRO_ASSETS, counterparty: ["EXTERNAL", "ATRIUM", "DESK", "LP"], credit_side: ["BUYER", "SELLER"] },
  "pro.credit_trade_closeout": { asset: PRO_ASSETS },
  "pro.ngn_withdrawal": { presentation: ["GROSS", "NET"] },
  "pro.usd_withdrawal": { payment_rail: BRIDGE_RAILS },
  "pro.stablecoin_withdrawal": { asset: COINS },
  "pro.multigate_payout": { asset: MULTIGATE },
  "treasury.rewards_transfer": { to_account: ["10323", "10325"] },
  "treasury.ousd_conversion": { from_asset: ["USDC", "USD"], rail: CONVERTERS, holder: ["OWN", "CLIENT"] },
  "treasury.bridge_usdb_to_ousd": { holder: ["OWN", "CLIENT"] },
  "cngn.mint_sent": { route: ["PORTAL", "STRAILS"] },
  "cngn.polytope_payment": { asset: ["USDT", "USDC", "NGN"] },
  "rebalancing.release": { asset: ["USDC", "OUSD", "USD"], rail: CONVERTERS },
  "rebalancing.settle": { sent_asset: ["USDC", "OUSD", "USD"], received_asset: COINS, rail: CONVERTERS },
};
for (const r of RULES) r.options = RULE_OPTIONS[r.code] || {};

export const ruleByCode = (code) => RULES.find((r) => r.code === code);
