// Posting rules: one per platform event. Each rule turns an event payload into
// balanced journal documents per BC company, following the Stabyl posting guides.
// Amounts are in the transaction currency; the engine translates to each
// company's LCY (BC daily rate unless the line carries a deal rate in `fx`).

import { BRIDGE_REWARDS_END, CLIENT_MONEY_ACCOUNTS, IC, isValidDimValue, OTC_RECEIVING, taxCodesFor, WALLET_BY_ASSET, whtCodeFor } from "./domain.js";
import { BRIDGE_FEE_SCHEDULE, BRIDGE_RAILS, bridgeFeeFor, bridgeMinimumFor, bridgeTermsOn, invoiceLineKey, normaliseInvoice } from "./bridgeFees.js";
import { AUGUSTUS_FEE_SCHEDULE, AUGUSTUS_RAILS, augustusFeeFor, augustusTermsOn, depositTierFor, fboAccountFeesFor, monthInterest, platformFeeFor } from "./augustusFees.js";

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

// OTC charges set on the console (Settings → OTC charges). A value sent in an event's
// payload overrides them for that event. Rules read them through ctx.charges; without one (the
// self-test, a bare buildJournal) they use these defaults.
export const OTC_CHARGE_DEFAULTS = {
  // KongaPay NGN payout fee, by the date it starts: NGN 50, NGN 250 from 1 Jan 2027
  kongapayFeeSchedule: [
    { from: "2026-01-01", amount_ngn: 50 },
    { from: "2027-01-01", amount_ngn: 250 },
  ],
  kongapayFeeMarkupPct: 0, // Settyl's markup when it recharges the fee to Stabyl Payments (A1, B1, P2, C2R)
  // P7 before section 14 of the report: a markup on the interest itself. Kept for history only: P7
  // now recharges interest at cost and marks up the handling cost (costOfFundsHandlingMarkupPct).
  costOfFundsMarkupPct: 5,
  serviceFeeMonthlyNgn: 1250000, // C5: Settyl's monthly settlement service fee, until the fee at C4 starts (settlementFeeSchedule)
  cancellationFeeNgn: 25000, // C2R CANCELLED: the fee kept when a client cancels, if cancellation_fee_ngn is left out
  facilityRatePct: 27, // P6 / P6I: KongaPay facility interest, % a year, actual/365
  facilitySizeNgn: 2000000000, // P0: the KongaPay facility disbursed to Settyl, booked once on 25010
  facilityDisbursedOn: "2026-11-01", // P6I: idle interest runs from this day
  // P7: Settyl's own cost of arranging and running the funding is recharged with this markup; the
  // interest itself (applied and idle) at cost (report §14, Step 2)
  costOfFundsHandlingMarkupPct: 5,
  // P7: Canadian Part XIII withholding on interest Stabyl Payments pays Settyl, by the date it starts.
  // Stabyl Payments grosses the interest up (agreed 31 Dec 2026), so Settyl receives it in full.
  caInterestWhtSchedule: [{ from: "2026-11-01", pct: 12.5, note: "Canada–Nigeria treaty rate (NR301 from Settyl)" }],
  // C4: Settyl's settlement fee, a share of each trade's margin, by the date it starts (replaces C5).
  // fee_pct = budget_cost_ngn × (1 + markup_pct / 100) ÷ expected_margin_ngn when not given; the
  // year-end true-up (C5T) brings it to Settyl's actual cost base × (1 + markup_pct / 100).
  settlementFeeSchedule: [{ from: "2027-01-01", fee_pct: 10, markup_pct: 8, budget_cost_ngn: null, expected_margin_ngn: null, note: "Indicative until the tax adviser's benchmark (report §14, Step 4)" }],
  // Each markup's agreed range, % (the fixed-cost control flags one outside it)
  markupRanges: { settlement: [5, 12], handling: [3, 10], shared: [3, 7] },
  // D14: Stabyl, Inc.'s shared-cost pools, each with its key (the share per company) from a month on.
  // OWNER costs stay with the parent. markup_pct null takes incRechargeMarkupPct.
  sharedCostPools: [
    { pool: "PEOPLE", from: "2026-01", key: "time", shares: { "STABYL-PAY": 100 }, markup_pct: null, note: "Time split per team, refreshed quarterly" },
    { pool: "TECH", from: "2026-01", key: "transactions", shares: { "STABYL-PAY": 100 }, markup_pct: null, note: "Platforms by transactions, licences by named users" },
    { pool: "PROVIDER", from: "2026-01", key: "volume", shares: { "STABYL-PAY": 100 }, markup_pct: 0, note: "Shared provider contracts by USD volume through them (at cost)" },
    { pool: "PROFESSIONAL", from: "2026-01", key: "direct", shares: { "STABYL-PAY": 100 }, markup_pct: null, note: "Direct from the engagement letter or invoice; otherwise revenue share" },
    { pool: "PREMISES", from: "2026-01", key: "headcount", shares: { "STABYL-PAY": 100 }, markup_pct: null, note: "Headcount per company" },
    { pool: "OWNER", from: "2026-01", key: "direct", shares: {}, markup_pct: null, note: "Board, fundraising, investor reporting: stays with the parent" },
  ],
  // Imported services into Settyl from a foreign group company (ICR to Settyl): WHT Settyl deducts
  // on non-resident fees and the VAT it self-accounts (NTA 2025)
  importWhtPct: 10,
  importVatPct: 7.5,
  // Input VAT the payer of a pass-through cost can recover, so only the net is recharged, by the date
  // it starts: [{ from, company, cost: KONGAPAY_FEE | MERCURY_FEE | AGENT_COMMISSION | BRIDGE_GBP, pct, note }]
  passThroughVatRecovery: [],
  // Bridge order form, by the date each amendment took effect (bridgeFees.js): orchestration (OUSD
  // credited in full), SWIFT %, a flat fee per rail, virtual-account %, the monthly minimum. Payouts
  // (A4–A5, W2, R1, R2) and VA deposits (D6) accrue it; the Bridge control checks against it.
  bridgeFeeSchedule: BRIDGE_FEE_SCHEDULE,
  // Augustus National Bank (augustusFees.js). augustusLiveFrom: the day its final approval lets banking
  // start (YYYY-MM-DD; null while the pilot is sandbox only: every Augustus posting warns).
  // augustusFeesDueFrom: the month platform fees start (YYYY-MM, the month after production approval,
  // GBTC 5.4). augustusFeeSchedule: Schedule A by the date each version takes effect.
  augustusLiveFrom: null,
  augustusFeesDueFrom: null,
  augustusFeeSchedule: AUGUSTUS_FEE_SCHEDULE,
  // Stabyl Pro and cNGN (Settings → Pro & cNGN)
  multigate: { GHS: { payinPct: 0.3, payoutFee: 10 }, XOF: { payinPct: 0.25, payoutFee: 1100 } }, // pay-in % of the gross; flat payout fee in the asset
  cngnDepositFeeBps: 2, // CD1–CD2: client cNGN deposit fee
  cngnWithdrawalFeeBps: 0, // CD3: none until open decision C4 confirms one
  vantageRatePct: 9, // V2: Vantage incentive, % a year on the end-of-day cNGN balance, actual/365
  polytopeRebateBps: 2, // PR1: Polytope rebate on qualifying volume
  onrampDeveloperFeeBps: 15, // D6: Stabyl's developer fee kept on a Bridge on-ramp (40260) when the payload sends none
  bridgeFloatMinUsd: 0, // Warn when a payout from Bridge leaves Stabyl's own USD there (10330, HOLDER = OWN) below this
  incRechargeMarkupPct: 5, // ICR: Stabyl, Inc.'s markup on its shared costs (a pool with no markup of its own), indicative until the adviser confirms
  mercuryPayoutFeeUsd: 0, // B2-Inc payout and an R2 re-send on B-Inc: Mercury's fee per payout, recharged to Stabyl Payments at cost
  creditTermsHours: 48, // Stabyl Pro: a credit-backed order is due this long after it executes; then Stabyl closes it out at spot (T5)
  agentWhtPct: 5, // AC: withholding tax Settyl deducts from agent commission (20170, NG-WHT5 / NG-WHT10), % of the gross
  creditDefaultFeePct: 1, // T5 at spot: the default fee, % of what's unpaid, charged to the defaulting client (40270)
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
// Augustus's fees carry no GST/HST: a US bank, a non-resident that doesn't charge it, and bank fees
// are exempt financial services (ETA Sch. V Part VII). Tagged exempt, so an account's tax default
// (50110 can be CA-GST5 for other suppliers) doesn't carve GST out of a fee that had none.
const AUGUSTUS_FEE = { tax_code: "CA-EXEMPT" };
const augustusScheduleOf = (ctx) => (Array.isArray(ctx?.charges?.augustusFeeSchedule) && ctx.charges.augustusFeeSchedule.length ? ctx.charges.augustusFeeSchedule : AUGUSTUS_FEE_SCHEDULE);
// Augustus: warns while the bank has no final approval (augustusLiveFrom unset) or before that day
export const augustusLiveOn = (ctx) => {
  const from = chargesOf(ctx).augustusLiveFrom;
  return !!from && String(ctx?.valueDate || "") >= String(from);
};
const augustusWarnings = (ctx, what) => {
  const from = chargesOf(ctx).augustusLiveFrom;
  if (augustusLiveOn(ctx)) return [];
  return [from ? `Augustus banking starts on ${from}: ${what} is dated before it` : `Augustus has no final approval yet (the pilot is sandbox and API testing only): check ${what} really happened at Augustus`];
};
// D6 through Augustus: the client's USD arrives in its FBO virtual account and Augustus converts it
// to USDC, delivered to the DFNS wallet (client money); Augustus's on-ramp and incoming rail fees
// are debited from Stabyl Payments' own deposit account (10450), posted as paid
function augustusOnramp(p, ctx, { usd, asset, wallet, credited, devFee }) {
  if (asset !== "USDC") throw new Error(`Augustus on-ramps USD to USDC only (Schedule A), not ${asset}`);
  const rail = augustusRailOf(p);
  const sched = augustusScheduleOf(ctx);
  const mtd = num(p.mtd_volume_usd, num(ctx.augustusMtdUsd));
  const overridden = p.fee_usd !== undefined && p.fee_usd !== null && p.fee_usd !== "";
  const onramp = overridden ? null : augustusFeeFor(ctx.valueDate, { kind: "ONRAMP", usd, mtdUsd: mtd }, sched);
  const railFee = overridden ? null : augustusFeeFor(ctx.valueDate, { kind: "RAIL_IN", rail }, sched);
  const lines = [
    L(wallet, "D", asset, credited, { HOLDER: "CLIENT", ASSET: asset }, `Client ${asset} on-ramped at Augustus`),
    L("21110", "C", asset, credited, { ASSET: asset }, `Client balance – ${asset}`),
    L(wallet, "D", asset, devFee, { HOLDER: "OWN", ASSET: asset }, "Developer fee kept on the on-ramp"),
    L("40260", "C", asset, devFee, {}, `On-ramp developer fee (${usd ? ((devFee / usd) * 100).toFixed(2) : 0}%)`),
  ];
  const posted = [];
  const fee = (acct, amt, label) => {
    if (!(amt > 0)) return;
    lines.push(L(acct, "D", "USD", amt, { RAIL: "AUGUSTUS" }, label, AUGUSTUS_FEE), L("10450", "C", "USD", amt, { HOLDER: "OWN" }, `${label} (debited by Augustus)`));
    posted.push([`Posted: ${label} (${acct})`, amt, "USD"]);
  };
  if (overridden) fee("50130", r2(num(p.fee_usd)), "Augustus on-ramp and rail fees");
  else {
    fee("50130", onramp.total, "Augustus on-ramp fee");
    fee("50110", railFee.total, `Augustus ${rail} incoming fee`);
  }
  const total = r2(posted.reduce((t, r) => t + r[1], 0));
  return {
    common: { PRODUCT: "PRO", CORRIDOR: "USD-NGN", CUSTOMER: p.client_id },
    documents: [{ company: "STABYL-PAY", lines }],
    headline: { amount: usd, currency: "USD", counterparty: p.client_name || p.client_id },
    memo: {
      title: "USD on-ramp economics (Augustus, fees debited from 10450)",
      rows: [
        ["USD deposited (Augustus FBO virtual account)", usd, "USD"],
        [`${asset} credited to the client`, credited, asset],
        ["Developer fee (40260)", devFee, asset],
        ...(overridden ? [["Fees on Augustus's advice (fee_usd)", r2(num(p.fee_usd)), "USD"]] : [["Month's conversion volume before this", mtd, "USD"], ...onramp.parts.map(([k, v]) => [k, v, "USD"]), ...railFee.parts.map(([k, v]) => [k, v, "USD"])]),
        ...posted,
        ["Net on the on-ramp", r2(devFee - total), "USD"],
      ],
    },
    warnings: augustusWarnings(ctx, "the on-ramp"),
  };
}

// An Augustus fee: fee_usd as sent, else Schedule A (augustusFees.js) on the value date
const augustusFee = (p, ctx, opts, override = p.fee_usd) =>
  override !== undefined && override !== null && override !== ""
    ? { total: r2(num(override)), parts: [["Fee on Augustus's advice (fee_usd)", r2(num(override))]], overridden: true }
    : augustusFeeFor(ctx.valueDate, opts, augustusScheduleOf(ctx));
const augustusRailOf = (p, def = "FEDWIRE") => {
  const sent = String(p.payment_rail || def).toUpperCase();
  const r = sent === "WIRE" ? "FEDWIRE" : sent; // Bridge's name for a domestic wire
  if (!AUGUSTUS_RAILS.includes(r)) throw new Error(`payment_rail must be ${AUGUSTUS_RAILS.join(", ")} at Augustus, not ${p.payment_rail}`);
  return r;
};
const kongapayFeeOn = (ctx) => kongapayPayoutFee(ctx.valueDate, chargesOf(ctx).kongapayFeeSchedule);
// A dated schedule's entry in force on a date (YYYY-MM-DD, or a period YYYY-MM): the latest whose
// `from` is on or before it. Entries may start on a day or a month.
export const entryOn = (schedule, date, match = () => true) =>
  [...(Array.isArray(schedule) ? schedule : [])].filter((e) => match(e) && String(e.from) <= String(date)).sort((a, b) => String(b.from).localeCompare(String(a.from)))[0] || null;
// P7: the Canadian withholding rate (%) on interest paid on a date
export const caInterestWhtPct = (date, charges = OTC_CHARGE_DEFAULTS) => num(entryOn(charges.caInterestWhtSchedule ?? OTC_CHARGE_DEFAULTS.caInterestWhtSchedule, date)?.pct, 0);
// C4: the settlement fee terms in force on a date, with fee_pct worked out from the budget when not given
export const settlementFeeOn = (date, charges = OTC_CHARGE_DEFAULTS) => {
  const e = entryOn(charges.settlementFeeSchedule ?? OTC_CHARGE_DEFAULTS.settlementFeeSchedule, date);
  if (!e) return null;
  const markup = num(e.markup_pct);
  const fee = e.fee_pct !== undefined && e.fee_pct !== null && e.fee_pct !== "" ? num(e.fee_pct) : num(e.expected_margin_ngn) > 0 ? (num(e.budget_cost_ngn) * (1 + markup / 100) * 100) / num(e.expected_margin_ngn) : null;
  return fee == null ? null : { ...e, fee_pct: Math.round(fee * 10000) / 10000, markup_pct: markup };
};
// A pass-through cost's recoverable input VAT (%) for the company that pays it, on a date
const vatRecoveryPct = (ctx, company, cost) => num(entryOn(chargesOf(ctx).passThroughVatRecovery, ctx.valueDate, (e) => e.company === company && e.cost === cost)?.pct, 0);
// The recoverable VAT inside a VAT-inclusive cost, at the input VAT rate the payer pays (7.5% Nigeria, 13% HST)
const recoverableVat = (gross, pct, vatRate) => (pct > 0 ? r2(((gross * vatRate) / (1 + vatRate)) * (pct / 100)) : 0);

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
// A row may be `unattributed` (P7's idle interest: no trade, so no route or corridor) and may carry
// Canadian withholding (`wht`): with whtPct, its amount is what Settyl receives (the net) and the
// recharge is grossed up to amount ÷ (1 − whtPct): Stabyl Payments Dr expense the gross / Cr 13013
// the net / Cr 20180 the tax (USD, at the daily rate); Settyl Dr 13012 the net / Dr 11970 the tax /
// Cr income the gross. A row's `label` overrides the journal's on its own lines.
// A negative amount (C5T true-up down) reverses the sides: Settyl Dr income / Cr 13012.
const grossUp = (net, pct) => (pct > 0 ? r2(net / (1 - pct / 100)) : r2(net));
const icRecharge = (ctx, rows, incomeAcct, expenseAcct, label, { whtPct = 0 } = {}) => {
  const out = rows.map((a) => {
    const gross = a.wht ? grossUp(a.amount, whtPct) : r2(a.amount);
    return { ...a, gross, tax: r2(gross - a.amount) };
  });
  const net = r2(out.reduce((s, a) => s + a.amount, 0));
  const tax = r2(out.reduce((s, a) => s + a.tax, 0));
  const total = r2(out.reduce((s, a) => s + a.gross, 0));
  const down = net < 0;
  const [dr, cr] = down ? ["C", "D"] : ["D", "C"];
  const dims = (a) => (a.unattributed ? {} : { ROUTE: a.route, CORRIDOR: a.corridor });
  const flag = (a) => (a.unattributed ? { unattributed: true } : {});
  // The withholding's codes (CA-NR… in Stabyl Payments, CA-WHT… in Settyl) and the gross it is on
  const whtGross = r2(out.filter((a) => a.tax).reduce((s, a) => s + a.gross, 0));
  const ngnPerUsd = ctx.rate("NGN") / ctx.rate("USD");
  const spCode = tax ? whtCodeFor(SP, whtPct, "CA") : null;
  const stCode = tax ? whtCodeFor("SETTYL", whtPct, "CA") : null;
  const grossUsd = r2(whtGross / ngnPerUsd);
  const taxUsd = tax ? r2((grossUsd * whtPct) / 100) : 0;
  return {
    total,
    net,
    tax,
    rows: out,
    documents: [
      {
        company: "SETTYL",
        lines: [
          L(IC.DUE_TO[SP], dr, "NGN", Math.abs(net), {}, `IC – ${label}`, { ic_partner: SP }),
          ...(tax ? [L("11970", "D", "NGN", tax, {}, `Canadian withholding on ${label} (${whtPct}%)`, stCode ? { tax_code: stCode.code, wht_base: whtGross } : {})] : []),
          ...out.map((a) => L(incomeAcct, cr, "NGN", Math.abs(a.gross), a.unattributed ? {} : { CORRIDOR: a.corridor }, a.label || label, flag(a))),
        ],
      },
      {
        company: SP,
        lines: [
          ...out.map((a) => L(expenseAcct, dr, "NGN", Math.abs(a.gross), dims(a), a.label || label, flag(a))),
          ...(tax ? [L("20180", "C", "USD", taxUsd, {}, `Part XIII withholding on ${label} (${whtPct}%), NGN ${fmtAmt(tax)}`, spCode ? { tax_code: spCode.code, wht_base: grossUsd } : {})] : []),
          // 79010 on the relief takes the corridor carrying most of the recharge
          ...relieve(ctx, IC.DUE_FROM.SETTYL, cr, Math.abs(net), null, {}, "IC – Settyl", { ic_partner: "SETTYL", fxDims: { CORRIDOR: mainCorridor(out.filter((a) => !a.unattributed)) || mainCorridor(rows) || "NGN-USD" } }),
        ],
      },
    ],
  };
};
// Split an amount across [{ route, corridor, principal_ngn }] in proportion to principal; the
// rounding remainder goes to the largest row, so the rows add up to the amount exactly.
// Splits an amount across rows in proportion to their weight: C5 by the naira principal each route
// converted (principal_ngn), BM by the USD volume (usd_volume). The cents left go to the largest row.
const splitByWeight = (rows, amount, key = "principal_ngn") => {
  const weight = rows.reduce((s, a) => s + num(a[key]), 0);
  if (!(weight > 0)) throw new Error(`allocations' ${key} must add up to more than zero`);
  const out = rows.map((a) => ({ route: a.route, corridor: a.corridor, amount: r2((amount * num(a[key])) / weight) }));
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
// A USDT off-ramp (USDT-USD) is neither: the client sends USDT, the beneficiary is paid USD (O1, O2)
export const OFFRAMP_CORRIDOR = "USDT-USD";
export const isOfframp = (corridor) => String(corridor || "") === OFFRAMP_CORRIDOR;
// USDT an off-ramp client sent over what the trade needs: credited to its Stabyl Pro balance
// (client money: 10321 CLIENT / 21110), to trade, withdraw (W3) or off-ramp later
const excessToPro = (p, amt, what) => [
  L("10321", "D", "USDT", amt, { HOLDER: "CLIENT", ASSET: "USDT", PRODUCT: "PRO" }, `${what}: client money`),
  L("21110", "C", "USDT", amt, { ASSET: "USDT", PRODUCT: "PRO" }, `${what}: credited to the client's Stabyl Pro balance`),
];
// An off-ramp's terms: the beneficiary's USD, the fee on top (fee_pct of it, to the cent) and the USDT due
export const offrampTerms = (p) => {
  const destination = r2(num(p.destination_amount));
  if (!(destination > 0)) throw new Error("destination_amount (the USD the beneficiary gets) must be more than 0");
  const pct = num(p.fee_pct);
  if (pct < 0 || pct >= 100) throw new Error("fee_pct must be from 0 up to 100 (e.g. 0.24 for 0.24%)");
  const fee = p.fee_usd !== undefined && p.fee_usd !== null && p.fee_usd !== "" ? r2(num(p.fee_usd)) : r2((destination * pct) / 100);
  return { destination, pct, fee, due: r2(destination + fee) };
};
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
// A EUR or GBP corridor is paid out in that currency. An LP pays either (route B-direct). Bridge
// also pays GBP (OUSD → GBP by Faster Payments, order form of 20 Oct 2026): route A, variant
// BRIDGE. IFX, Mercury, Augustus and route A's LP variant pay USD only.
export const BRIDGE_PAYOUT_CCYS = ["GBP"];
const isBridgeFx = (p) => payCcy(p) !== "USD" && p.route === "A" && variantOf(p) === "BRIDGE";
const checkPayRoute = (p) => {
  const ccy = payCcy(p);
  if (ccy === "USD" || !p.route || p.route === "B-DIRECT") return;
  if (p.route === "A" && variantOf(p) === "BRIDGE" && BRIDGE_PAYOUT_CCYS.includes(ccy)) return;
  const also = BRIDGE_PAYOUT_CCYS.includes(ccy) ? " or A (Bridge)" : "";
  const what = p.route === "A" && variantOf(p) !== "BRIDGE" ? `A (${VARIANT_LABEL[variantOf(p)] || variantOf(p)})` : p.route;
  throw new Error(`${p.corridor} pays out ${ccy}: route must be B-DIRECT${also}, not ${what}`);
};
// Route A in GBP: Bridge spends USD (usd_amount) and delivers GBP (gbp_amount), which clears 21023.
// The gap between the USD and the GBP at the day's mid rate is Bridge's exchange charge (taken in
// the rate, 25 bps over mid from 20 Oct 2026): 50135, RAIL = BRIDGE. 21023 clears at its book rate
// (C3), and the move from it to the day's rate goes to 79010 (relieve).
const bridgeFxOf = (p, ctx) => {
  const ccy = payCcy(p);
  const amt = r2(num(p.gbp_amount));
  const usd = r2(num(p.usd_amount));
  if (!(amt > 0)) throw new Error(`${p.corridor} through Bridge needs gbp_amount: the ${ccy} delivered to the beneficiary`);
  if (!(usd > 0)) throw new Error(`${p.corridor} through Bridge needs usd_amount: the USD Bridge spent on it`);
  if (!ctx) throw new Error(`${p.corridor}: a ${ccy} payout needs the day's rates`);
  const mid = r2(amt / (ctx.rate(ccy) / ctx.rate("USD")));
  const gap = r2(usd - mid);
  const agreed = num(bridgeTermsOn(ctx.valueDate, bridgeScheduleOf(ctx))?.gbpFxBps, 0);
  return { ccy, amt, usd, mid, gap, bps: mid ? r2((gap / mid) * 10000) : null, agreed };
};
// ASSET: what Bridge converted from (OUSD on a payout from OUSD; USD on a return or a USD source)
const bridgeFxLine = (fx, back, label, asset = "USD") =>
  fx.gap ? [L("50135", (fx.gap > 0) !== back ? "D" : "C", "USD", Math.abs(fx.gap), { RAIL: "BRIDGE", ASSET: asset }, `${label}: USD ${fmtAmt(fx.usd)} for ${fx.ccy} ${fmtAmt(fx.amt)} (USD ${fmtAmt(fx.mid)} at mid)`)] : [];
const bridgeFxMemo = (fx) => [
  [`${fx.ccy} delivered`, fx.amt, fx.ccy],
  ["USD spent at Bridge", fx.usd, "USD"],
  [`${fx.ccy} at the day's mid rate`, fx.mid, "USD"],
  [`Exchange charge (50135): ${fx.bps} bps; order form ${fx.agreed} bps`, fx.gap, "USD"],
];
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
//   BANK: USDC → Augustus, off-ramped into Stabyl Payments' deposit account (10450), which pays the beneficiary (A3D, A4B)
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
  // Route A in GBP: the payable moves in GBP (gbp_amount), 10330 in the USD Bridge returned or spent
  if (isBridgeFx(p)) {
    const fx = bridgeFxOf(p, ctx);
    const gbpPayable = back
      ? split
        ? split.flatMap((s) => payLine(p, ctx, payAcct(p), "C", r2(num(s.usd)), s.client_id ? { CUSTOMER: s.client_id } : {}, split.length > 1 ? `${description} – ${s.trade_id || s.client_id}` : description))
        : payLine(p, ctx, payAcct(p), "C", fx.amt, p.client_id ? { CUSTOMER: p.client_id } : {}, description)
      : payoutDebit(p, fx.amt, description, ctx);
    const lines = [...gbpPayable, L("10330", back ? "D" : "C", "USD", fx.usd, holder, back ? "Returned payout" : description), ...bridgeFxLine(fx, back, back ? "Bridge exchange on the return" : "Bridge exchange on the re-sent payout")];
    if (ctx) {
      const fee = back
        ? bridgeAccrual({ bridge_fee_usd: p.return_fee_usd }, ctx, { kind: "RETURN" })
        : bridgeAccrual({ bridge_fee_usd: p.fee_usd }, ctx, { kind: "PAYOUT", rail: bridgeRailOf(p), usd: fx.usd, orchestrated: false });
      lines.push(...bridgeFeeLines(fee, {}, back ? "Bridge wire return fee" : "Bridge fee on the re-sent payout"));
      return { rail, documents: [{ company: SP, lines }], fee, memo: bridgeFxMemo(fx) };
    }
    return { rail, documents: [{ company: SP, lines }], memo: bridgeFxMemo(fx) };
  }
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
  // Augustus debits its fees from the deposit account (Schedule A): an ACH return costs USD 30
  // (return_fee_usd overrides it; other rails' returns are free), a re-send its rail's outgoing fee
  // (payment_rail, FEDWIRE by default; fee_usd overrides it). Posted as paid, against 10450.
  if (rail === "AUGUSTUS" && ctx) {
    const r = augustusRailOf(p);
    const given = (v) => v !== undefined && v !== null && v !== "";
    const fee = back
      ? r === "ACH" || given(p.return_fee_usd)
        ? augustusFee(p, ctx, { kind: "ACH_RETURN" }, p.return_fee_usd)
        : null
      : augustusFee(p, ctx, { kind: "RAIL_OUT", rail: r, usd });
    if (fee?.total > 0) lines.push(L("50110", "D", "USD", fee.total, {}, back ? "Augustus return fee" : `Augustus ${r} fee on the re-sent payout`), L("10450", "C", "USD", fee.total, holder, "Augustus fee (debited)"));
    return { rail, documents: [{ company: SP, lines }], fee, memo: fee ? { title: "Augustus fee (Schedule A, debited from 10450)", rows: fee.parts.map(([k, v]) => [k, v, "USD"]) } : undefined };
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
  // The part of KongaPay's 7.5% VAT Settyl can recover (console's pass-through VAT recovery): Settyl
  // takes it to 11960 and recharges the net cost
  const recoverPct = vatRecoveryPct(ctx, "SETTYL", "KONGAPAY_FEE");
  const vat = recoverableVat(kp, recoverPct, 0.075);
  const base = r2(kp - vat);
  const markup = r2((base * pct) / 100);
  const total = r2(base + markup);
  const label = "KongaPay payout fee recharged";
  return {
    settyl: [
      L(IC.DUE_FROM[SP], "D", "NGN", total, {}, `IC – ${label}`, { ic_partner: SP }),
      ...(vat ? [L("11960", "D", "NGN", vat, {}, `Input VAT recovered on KongaPay payout fee (${recoverPct}% of it)`)] : []),
      L("10131", "C", "NGN", kp, { HOLDER: "OWN" }, "KongaPay payout fee"),
      ...(markup ? [L("40510", "C", "NGN", markup, {}, `Markup on KongaPay payout fee (${pct}%)`)] : []),
    ],
    sp: [
      L("50110", "D", "NGN", total, { RAIL: "KONGAPAY" }, label),
      L(IC.DUE_TO.SETTYL, "C", "NGN", total, {}, "IC – Settyl (KongaPay fee)", { ic_partner: "SETTYL" }),
    ],
    memo: [["KongaPay payout fee", kp, "NGN"], ...(vat ? [["Input VAT Settyl recovers (11960)", vat, "NGN"]] : []), ...(markup ? [[`Markup (${pct}%)`, markup, "NGN"]] : []), ["Recharged to Stabyl Payments", total, "NGN"]],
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
  if (side && desk) throw new Error("A credit-backed order can't be against the OTC desk: the desk's side is booked by its OTC step (A2, C3R)");
  const credit = side
    ? side === "buyer"
      ? { side, client: buyer, name: p.buyer_name || null, counterparty: seller, owed: { asset: quote, amount: quoteAmt }, reserved: { asset: base, amount: baseAmt } }
      : { side, client: seller, name: p.seller_name || null, counterparty: buyer, owed: { asset: base, amount: baseAmt }, reserved: { asset: quote, amount: quoteAmt } }
    : null;
  return { buyer, seller, base, quote, baseAmt, quoteAmt, price: Math.round((quoteAmt / baseAmt) * 1e8) / 1e8, desk, credit };
}
// Own funds for an asset: the operating banks for NGN and USD, else the same account, HOLDER = OWN
const ownMoneyAccount = (asset) => ({ NGN: "10210", USD: "10220" })[asset] || clientMoneyAccount(asset);
// T5 at spot. The server fills, from the trade: client_id, asset (owed), amount (open), reserved_asset,
// sold_amount (what's still reserved), credit_side, owed_lcy (11710's carrying value of what's open).
// A credit trade's later steps (T4, T5) post under the trade's own stamp (the server fills trade_stamp
// from the journal that opened it, and doc_fill), so one BC filter on STB-1798130657-* shows the trade
const stepDocNo = (p, step) => (p.trade_stamp ? `${p.trade_stamp}-${Number(p.doc_fill) || 1}${step}` : undefined);
function closeoutAtSpot(p, ctx) {
  // T5 (closed out) is a replacement trade: what the defaulting client owes is bought from (or sold to) another client on
  // the book at execution_rate, paid for out of the client's reserve. The client's trading fee on the
  // original match is reversed so its reserve is whole; the whole reserve goes to 21120, the
  // replacement trade's cost comes out of it, and what's left there is Stabyl's close-out gain or loss
  const has = (v) => v !== undefined && v !== null && v !== "";
  const owed = p.asset, res = p.reserved_asset;
  const def = p.client_id, cpty = String(p.counterparty_id || "").trim();
  const open = r2(num(p.amount));
  if (!(open > 0)) throw new Error(`nothing is open on 11710 for ${p.trade_ref || "this trade"}`);
  const seller = String(p.credit_side).toLowerCase() === "seller";
  // The trade's pair: quote per base (the seller owes the base and its quote is reserved; the buyer the reverse)
  const pair = seller ? `${res} per ${owed}` : `${owed} per ${res}`;
  const rate = num(has(p.execution_rate) ? p.execution_rate : p.spot_rate);
  if (!(rate > 0)) throw new Error(`execution_rate is required (${pair}): the rate the replacement trade is done at`);
  if (!cpty) throw new Error(`counterparty_id is required: the client (Atrium included) that ${seller ? "sells" : "pays"} ${owed} ${fmtAmt(open)} in the replacement trade`);
  if (cpty.toUpperCase() === "DESK") throw new Error("The replacement trade is with a client (Atrium included), not the OTC desk");
  if (cpty === def) throw new Error(`The counterparty can't be ${def}, the defaulting client`);
  if (!has(p.reserved_left)) throw new Error(`reserved_left (what's reserved on ${p.trade_ref || "the trade"}) is required; the server fills it from the trade`);
  const pct = num(p.default_fee_pct, num(chargesOf(ctx).creditDefaultFeePct));
  if (!(pct >= 0 && pct < 100)) throw new Error("default_fee_pct must be from 0 to under 100");
  const conv = (amt) => r2(seller ? amt * rate : amt / rate); // owed asset → reserved asset at the rate
  const revFee = r2(num(p.reversed_fee)); // the client's own fee on the original match, back to it
  const gross = r2(num(p.reserved_left) + revFee); // its whole reserve
  const cost = conv(open); // what the replacement trade costs, in the reserved asset
  if (has(p.sold_amount) && Math.abs(num(p.sold_amount) - cost) > 0.01) throw new Error(`sold_amount is what ${owed} ${fmtAmt(open)} costs at ${rate} (${pair}): ${res} ${fmtAmt(cost)}, not ${fmtAmt(num(p.sold_amount))}`);
  const cptyFee = r2(num(p.counterparty_fee)); // the counterparty's trading fee, on the reserve asset it receives
  const residual = r2(gross - cost); // > 0: the reserve was worth more than the replacement cost
  const feeOwed = r2((open * pct) / 100);
  const fee = conv(feeOwed); // the default fee, in the reserved asset, off the client's balance
  const lcyOf = (asset, amt) => r2(amt / ctx.rate(asset));
  const carrying = has(p.owed_lcy) ? r2(num(p.owed_lcy)) : carryingLcy(ctx, "11710", owed, open) ?? lcyOf(owed, open);
  const fx = r2(lcyOf(owed, open) - carrying); // > 0: the owed asset gained on Stabyl since execution
  const cmRes = clientMoneyAccount(res), ownRes = ownMoneyAccount(res);
  const ref = p.trade_ref || "";
  const cName = p.counterparty_name || cpty;
  const bal = (side, who, asset, amt, label) => L("21110", side, asset, amt, { ASSET: asset, CUSTOMER: who }, label);
  const lines = [];
  const add = (cond, ...ls) => cond && lines.push(...ls);
  add(revFee > 0.005,
    L("40210", "D", res, revFee, { COUNTERPARTY: p.fee_counterparty || "EXTERNAL", CUSTOMER: def }, `Trading fee reversed ${ref}`.trim()),
    bal("C", def, res, revFee, "Trading fee on the original match reversed"));
  lines.push(
    bal("D", def, res, gross, `Reserve taken to close out ${ref}`.trim()),
    L("21120", "C", res, gross, { ASSET: res }, `Reserve of ${def} for ${ref}`.trim()),
    // The replacement trade: the counterparty gives what's owed and gets the reserve asset at the rate
    bal("D", cpty, owed, open, `${cName} ${seller ? "sells" : "pays"} ${owed} at ${rate} ${ref}`.trim()),
    L("11710", "C", owed, open, { ASSET: owed }, `Credit trade closed out ${ref}`.trim(), { lcy: carrying, rate_source: "book rate" }),
    L("21120", "D", res, cost, { ASSET: res }, `Paid to ${cName} at ${rate}`),
    bal("C", cpty, res, cost, `${cName} ${seller ? "paid" : "buys"} ${res} at ${rate} ${ref}`.trim()),
  );
  add(cptyFee > 0.005,
    bal("D", cpty, res, cptyFee, `Trading fee${p.counterparty_fee_bps ? ` ${p.counterparty_fee_bps} bps` : ""}`),
    L("40210", "C", res, cptyFee, { COUNTERPARTY: p.counterparty_fee_counterparty || "EXTERNAL", CUSTOMER: cpty }, `Trading fee ${ref}`.trim()));
  // 21120 nets to nothing: the residual is the close-out result, and the money moves to (or from) own funds
  add(residual > 0.005,
    L("21120", "D", res, residual, { ASSET: res }, "Close-out gain"),
    L("79040", "C", res, residual, {}, `Close-out gain: the ${res} reserve was worth more than the replacement ${ref}`.trim()),
    L(ownRes, "D", res, residual, moneyDims(ownRes, res, "OWN"), "Close-out gain into own funds"),
    L(cmRes, "C", res, residual, moneyDims(cmRes, res, "CLIENT"), "Close-out gain out of client money"));
  add(residual < -0.005,
    L("79040", "D", res, -residual, {}, `Close-out loss: the replacement cost more than the ${res} reserve ${ref}`.trim()),
    L("21120", "C", res, -residual, { ASSET: res }, "Close-out loss"),
    L(cmRes, "D", res, -residual, moneyDims(cmRes, res, "CLIENT"), "Close-out loss funded into client money"),
    L(ownRes, "C", res, -residual, moneyDims(ownRes, res, "OWN"), "Own funds to client money"));
  add(fee > 0.005,
    bal("D", def, res, fee, `Default fee ${pct}% (${owed} ${fmtAmt(feeOwed)} at ${rate})`),
    L("40270", "C", res, fee, {}, `Credit default fee ${ref}`.trim()));
  if (fx) lines.push(L("79010", fx > 0 ? "C" : "D", "USD", Math.abs(fx), {}, `Realised FX on 11710: ${owed} ${fmtAmt(open)} today vs at execution (book)`));
  return {
    common: { PRODUCT: "PRO", CUSTOMER: def },
    documents: [{ company: "STABYL-PAY", lines }],
    headline: { amount: open, currency: owed, counterparty: `${p.client_name || def} → ${cName}` },
    memo: {
      title: "Close-out: replacement trade",
      rows: [
        [`${owed} owed (11710), ${seller ? "bought from" : "paid by"} ${cName}`, open, owed],
        [`Execution rate (${pair})`, rate, ""],
        ...(revFee > 0.005 ? [[`${p.client_name || def}'s trading fee reversed`, revFee, res]] : []),
        [`Reserve taken to 21120`, gross, res],
        [`Paid to ${cName} (sold_amount)`, cost, res],
        ...(cptyFee > 0.005 ? [[`${cName}'s trading fee${p.counterparty_fee_bps ? ` (${p.counterparty_fee_bps} bps)` : ""}`, cptyFee, res]] : []),
        [`Close-out gain (+) / loss (−), 79040`, residual, res],
        [`Default fee (${pct}% of ${owed} ${fmtAmt(open)} unpaid = ${owed} ${fmtAmt(feeOwed)}, at the rate; 40270)`, fee, res],
        ["Realised FX on 11710 (79010)", fx, "USD"],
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
// A GBP payout through Bridge goes by Faster Payments (FPS) unless sent by SWIFT
export const bridgeRailOf = (p) => {
  if (payCcy(p) !== "GBP") return paymentRailOf(p);
  const sent = p?.payment_rail === undefined || p?.payment_rail === null || p?.payment_rail === "" ? (p?.swift === true || String(p?.swift).toLowerCase() === "true" ? "SWIFT" : "FPS") : paymentRailOf(p);
  if (!["FPS", "SWIFT"].includes(sent)) throw new Error(`A GBP payout through Bridge goes by FPS or SWIFT, not ${sent}`);
  return sent;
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
// asset's client-money accounts, e.g. 10451 Augustus FBO for USD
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

export const RULES = [
  // ───────────────────────────── OTC ─────────────────────────────
  {
    code: "otc.rate_agreed",
    tradeStep: "C1", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "C1",
    product: "OTC",
    memoOnly: true,
    title: "Rate agreed (Blotter confirmation, memo only)",
    description: "The client and the desk lock a rate, and the Blotter sends the confirmation and invoice. Nothing posts in either company, because a locked rate is only a commitment. We record it so open locks can be reported at month-end (D3). A lock that settles later than T+2 isn't regular-way and may be an FX forward. The lock fixes the principal, the customer fee and the client sell rate (client_sell_rate), which together set what the client deposits at C2. Enter the amount as the Blotter does, in the corridor's destination currency (destination_amount). The principal is destination_amount × client_sell_rate, rounded up to the kobo. quoted_buy_rate is the desk or LP quote the lock was priced against. Every fill's C3 takes it, and a C3 with a different quote is refused. There's no route on C1, since a trade can be filled in parts on different routes and each fill's C3 carries its own. A refund (C2R) sent without a route takes the last fill's.",
    entities: [],
    // principal_ngn or destination_amount: the server derives the principal from the destination
    // amount (service.js resolveLock), as the Blotter does
    required: ["client_sell_rate"],
    // Key order is the form's field order: corridor first, then the amount in its currency
    sample: { trade_id: "", client_id: "CL-1101", client_name: "Delta Cocoa Exporters", corridor: "NGN-USD", destination_amount: 10000, client_sell_rate: 1448, quoted_buy_rate: 1430, principal_ngn: 14480000, fee_ngn: 7500, expected_settlement_date: "2026-12-11" },
    build(p, ctx) {
      const given = (v) => v !== undefined && v !== null && v !== "";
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
    title: "Client funds received (Naira in Settyl, Providus or Wema)",
    description: "The client pays naira to Settyl. Settyl holds it as client money, and Stabyl Payments (the principal) records what it owes the client. It posts as one MEM intercompany journal. received_into says where the naira landed: KONGAPAY (the settlement account, 10130, and the default), WEMA (10140) or PROVIDUS (10141), which are Settyl's own collection accounts, or KONGAPAY_DIRECT (11110), when the client paid KongaPay's own account and KongaPay credits Settyl later. The client's liability on 21010 arises as soon as the money arrives, wherever it landed. Naira outside 10130 has to be swept into it (C2S) before it can fund the desk or an LP.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["amount_ngn"],
    sample: { trade_id: "", client_id: "CL-1042", client_name: "Adeyemi Imports Ltd", amount_ngn: 10005000, corridor: "NGN-USD", received_into: "KONGAPAY" },
    build(p, ctx) {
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
    title: "Client naira swept from Providus/Wema into the KongaPay settlement account",
    description: "Moves client naira that landed outside the settlement account into 10130. This covers a C2 or P3 received into WEMA, PROVIDUS or KONGAPAY_DIRECT: Settyl moves it from its Wema (10140) or Providus (10141) collection account, or KongaPay credits what the client paid into KongaPay's own account (11110, in transit). It posts in Settyl only, with client money on both sides (HOLDER = CLIENT): Dr 10130 / Cr the receiving account. KongaPay credits Settyl the full amount the client paid, so there's no fee line. The sweep links to the C2 or P3 it moves (matched by trade_id if you leave the link out). from and amount_ngn default to what's still open there, and a bigger sweep is refused. The desk and LP legs (A1, B1) pay from 10130, so sweep a deposit before you enter them.",
    entities: ["SETTYL"],
    // from and amount_ngn: the server fills both from the linked deposits when left out
    required: ["from", "amount_ngn"],
    sample: { trade_id: "", from: "WEMA", amount_ngn: 10005000, corridor: "NGN-USD" },
    build(p) {
      const amt = num(p.amount_ngn);
      if (!(amt > 0)) throw new Error("amount_ngn must be more than 0");
      const from = receivedInto({ received_into: p.from });
      if (from.key === "KONGAPAY") throw new Error("from must be WEMA, PROVIDUS or KONGAPAY_DIRECT: naira already in the KongaPay settlement account (10130) needs no sweep");
      const what = from.key === "KONGAPAY_DIRECT" ? "KongaPay credits client naira paid to its account" : `Client naira swept from ${from.key === "WEMA" ? "Wema" : "Providus"}`;
      const desc = `${what}${p.trade_id ? ` – ${p.trade_id}` : ""}`;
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
    description: "The trade executes at the LP or maker fill, and this is where its revenue is booked. Revenue splits three ways: the expected spread (client rate against quoted rate), the customer fee, and the execution variance (actual rate against quoted). Revenue posts at the deal rate. 21010 is relieved at the rate C2 booked it at (its carrying rate), with the difference to 79010, and the cent of rounding goes to 79030.\n\nIf the trade's rate lock (C1) settles later than T+2, it's an FX forward. The market move between the lock day's closing rate and the C3 day's (principal / rate today − principal / rate then, in USD) comes out of the expected spread (40110) and goes to 79050 FX Forward Gain or Loss. Month-end revaluation marks the locks still open (11910 / 79050) and reverses on the 1st.\n\nOn a pre-funded trade (P2, prefunded = true) the client hasn't paid yet, so the C3 debits 11010 Client Trade Receivable at the deal rate instead of 21010. It converts what P2 already paid out, so its route, rail (on route B, P2's lp_code) and actual_buy_rate (P2's rate) are P2's. Leave them out and they're taken; a different value is refused.\n\nTo complete a partial fill later, send another C3 on the same trade. It converts the naira still open on 21010 under the same trade ID as fill 2, 3 and so on (fill_seq, set by the server). Every step of a trade posts under the stamp of its first step, and the fill number leads the step code in its Document No. and in those of its later steps (C4, A1–A4A5, B1–B2IP, R1, R2): STB-1765843200-1C3, then STB-1765843200-2C3.\n\nLeave client_sell_rate and quoted_buy_rate out and they come from the rate lock (a later fill keeps fill 1's quote). Only a trade with no lock has to send them. Leave fee_ngn out on a locked trade and it takes the lock's fee pro rata to the principal converted; the fill that completes the lock takes whatever is left.\n\nA batch C3 over several trades (funding_journal_ids) posts one set of lines per client (CUSTOMER). Each client converts at its own lock's client rate and quote, and the batch's rates, if you leave them out, are the blend. On NGN-EUR and NGN-GBP (route B-DIRECT only) the payout is owed on 21022 EUR or 21023 GBP, and the deal rate (NGN per EUR or GBP) is translated to NGN per USD through the day's rate.",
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
      // Agent commission (agent, set by the server from the client's agent): PERCENT of spread + fee,
      // or PER_USD naira per USD of the payout (its USD value on NGN-EUR / NGN-GBP), at the deal rate
      const commission = (e, a, dims = {}, tag = "") => {
        if (!a) return [];
        const rate = num(a.rate);
        const usd = ccy === "USD" ? e.usdOwed : r2(e.ngnPaid / dealLcy);
        const amt = a.basis === "PER_USD" ? r2(usd * rate) : r2((Math.max(0, e.spread + e.fee) * rate) / 100);
        if (!(amt > 0)) return [];
        const how = a.basis === "PER_USD" ? `NGN ${fmtAmt(rate)}/USD × USD ${fmtAmt(usd)}` : `${fmtAmt(rate)}% of NGN ${fmtAmt(r2(e.spread + e.fee))}`;
        return [
          L("50180", "D", "NGN", amt, dims, `Agent commission ${a.agent_id}${tag}: ${how}`, { fx }),
          L("20130", "C", "NGN", amt, { ...dims, AGENT: a.agent_id }, `Owed to ${a.agent_id}${tag}`, { fx }),
        ];
      };
      const commissionOf = (e, a) => (a ? r2(commission(e, a).reduce((t, l) => (l.account === "50180" ? t + l.amount : t), 0)) : 0);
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
            ...(fullLegs ? legs.flatMap((l) => commission(legEcon(l), l.agent, l.client_id ? { CUSTOMER: l.client_id } : {}, ` – ${l.trade_id || l.key}`)) : []),
          ]
        : [...clientFunds(principal + fee, ctx, {}, fillTag), ...revenue({ principal, usdOwed, spread, variance, fee }, {}, fillTag), ...commission({ usdOwed, spread, fee, ngnPaid }, p.agent, {}, fillTag)];
      const agentRows = legs
        ? fullLegs
          ? legs.filter((l) => l.agent).map((l) => [`Agent commission (50180): ${l.agent.agent_name || l.agent.agent_id} for ${l.trade_id || l.key}, ${l.agent.basis === "PER_USD" ? `NGN ${l.agent.rate} per USD` : `${l.agent.rate}% of spread + fee`}`, commissionOf(legEcon(l), l.agent), "NGN"])
          : []
        : p.agent
          ? [[`Agent commission (50180): ${p.agent.agent_name || p.agent.agent_id}, ${p.agent.basis === "PER_USD" ? `NGN ${p.agent.rate} per USD` : `${p.agent.rate}% of spread + fee`}`, commissionOf({ usdOwed, spread, fee, ngnPaid }, p.agent), "NGN"]]
          : [];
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
            ...agentRows,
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
    title: "Settyl remits Stabyl's margin (and keeps its settlement fee)",
    description: "Stabyl's margin leaves Settyl's client account for Stabyl Payments' own NGN account (daily, D6). The client-funds test fails until it does. 10210 posts at the BC daily rate and 13013 is relieved at its book rate, with the difference to 79010. On a pre-funded trade (prefunded = true) the margin already moved to own funds at P4, so it leaves 10131 (HOLDER = OWN) instead of the client account. amount_ngn (the C3's margin: principal + fee − the naira paid), the corridor and the route come from the linked C3.\n\nFrom the date the console's settlement fee schedule starts (OTC charges; it replaces the monthly C5), Settyl keeps its settlement fee out of the margin: the fee % of the margin, before delivery costs (fee_pct overrides it). A margin of zero or less earns no fee, and Stabyl Payments bears the loss. Settyl Dr 13012 the margin / Cr 10130 the margin / Dr 10131 (HOLDER = OWN) the fee / Cr 40510 the fee; Stabyl Payments Dr 10210 the rest / Dr 50150 the fee (ROUTE, CORRIDOR) / Cr 13013 the margin. The year-end true-up (C5T) brings the year's fees to Settyl's cost base plus the markup.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["amount_ngn"],
    sample: { amount_ngn: 108450.75, corridor: "NGN-USD", route: "B-DIRECT", trade_id: "TRD-20261207-0042", funding_journal_id: "" },
    build(p, ctx) {
      const amt = num(p.amount_ngn);
      const prefunded = p.prefunded === true || p.prefunded === "true";
      const terms = settlementFeeOn(ctx.valueDate, chargesOf(ctx));
      const pct = p.fee_pct !== undefined && p.fee_pct !== null && p.fee_pct !== "" ? num(p.fee_pct) : terms ? terms.fee_pct : 0;
      if (!(pct >= 0 && pct <= 100)) throw new Error("fee_pct must be from 0 to 100");
      const fee = amt > 0 && pct > 0 ? r2((amt * pct) / 100) : 0;
      if (fee && !p.route) throw new Error("route is required for Settyl's settlement fee (50150 carries ROUTE): link the C3, or send route");
      const label = `Settlement fee (${pct}% of the margin)`;
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor },
        documents: [
          {
            company: "SETTYL",
            lines: [
              L(IC.DUE_TO["STABYL-PAY"], "D", "NGN", amt, {}, "IC – margin remitted", { ic_partner: "STABYL-PAY" }),
              prefunded ? L("10131", "C", "NGN", amt, { HOLDER: "OWN" }, "Margin out of own funds (pre-funded trade)") : L("10130", "C", "NGN", amt, { HOLDER: "CLIENT" }, "Margin out of client funds"),
              ...(fee ? [L("10131", "D", "NGN", fee, { HOLDER: "OWN" }, `${label} to own funds`), L("40510", "C", "NGN", fee, {}, label)] : []),
            ],
          },
          {
            company: "STABYL-PAY",
            lines: [
              L("10210", "D", "NGN", r2(amt - fee), { HOLDER: "OWN" }, fee ? "Margin received from Settyl, less its settlement fee" : "Margin received from Settyl"),
              ...(fee ? [L("50150", "D", "NGN", fee, { ROUTE: p.route }, label)] : []),
              ...relieve(ctx, IC.DUE_FROM.SETTYL, "C", amt, null, {}, "IC – Settyl", { ic_partner: "SETTYL" }),
            ],
          },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: "Settyl → Stabyl Payments" },
        ...(terms || fee ? { memo: { title: "Margin and settlement fee (C4)", rows: [["Margin", r2(amt), "NGN"], ["Settlement fee", `${pct}%`, ""], ["Kept by Settyl (40510 / 50150)", fee, "NGN"], ["Remitted to 10210", r2(amt - fee), "NGN"]] } } : {}),
      };
    },
  },
  {
    code: "otc.agent_commission_paid",
    // Document No. stage: STB-<trade stamp>-1AC; a further payment on the trade (payment_seq, set by
    // the server) is ACB, ACC…
    tradeStep: (p) => `AC${seqLetter(p.payment_seq)}`,
    step: "AC",
    product: "OTC",
    title: "Agent commission paid by Settyl (net of WHT)",
    description:
      "Pays the agent a client was introduced by what the trade's conversions accrued for it. Each C3 for a client attached to an agent accrues the commission: Dr 50180 Agent Commission / Cr 20130 Agent Commissions Payable (AGENT = the agent), at the deal rate. The agent's terms decide it: PERCENT is that share of the C3's spread + fee (40110 + 40120; execution variance isn't commissionable), PER_USD is naira per USD of the payout (0.5 = 50 kobo per USD). The C3 saves the terms it used.\n\nAC pays it per trade. Settyl, the Nigerian company, pays the agent and deducts the withholding tax: Dr 13011 Due From – Stabyl Payments the gross / Cr 10131 KongaPay Manual Settlement (HOLDER = OWN) the net / Cr 20170 WHT Payable the WHT (tax code NG-WHT5 or NG-WHT10 from wht_pct, the console's agent WHT rate under OTC charges, 5% by default), for remittance to FIRS. Stabyl Payments owes Settyl the gross: Dr 20130 / Cr 13014 Due To – Settyl. 20130 is relieved at the rate it was accrued at, with the difference to 79010. amount_ngn defaults to what the trade owes the agent, and more is refused; less leaves the rest open for another AC (ACB). agent_id defaults to the trade's only agent.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["agent_id", "amount_ngn"],
    sample: { trade_id: "", agent_id: "AG-001", amount_ngn: 25000, wht_pct: 5 },
    build(p, ctx) {
      const gross = r2(num(p.amount_ngn));
      if (!(gross > 0)) throw new Error("amount_ngn must be more than 0");
      if (!/^AG-\d{3,}$/.test(String(p.agent_id || ""))) throw new Error("agent_id must be an agent's ID (AG-nnn)");
      const pct = num(p.wht_pct);
      if (pct < 0 || pct > 100) throw new Error("wht_pct is a percentage from 0 to 100");
      // Settyl's WHT code for the rate (domain.js TAX_CODES); 0 deducts nothing
      const whtCode = pct > 0 ? whtCodeFor("SETTYL", pct) : null;
      if (pct > 0 && !whtCode)
        throw new Error(`wht_pct ${fmtAmt(pct)}% has no Settyl WHT code (${taxCodesFor("SETTYL").filter((t) => t.kind === "wht").map((t) => `${fmtAmt(t.rate * 100)}%`).join(", ")})`);
      const wht = whtCode ? r2(gross * whtCode.rate) : 0;
      const net = r2(gross - wht);
      const who = p.agent_name ? `${p.agent_id} ${p.agent_name}` : p.agent_id;
      // 20130 at the rate the trade accrued it (accrual, set by the server), 13014 at today's
      const daily = ctx.rate("NGN") / ctx.rate("USD");
      const acc = p.accrual && num(p.accrual.ngn) > 0 ? p.accrual : null;
      const bookLcy = acc ? (gross >= num(acc.ngn) - 0.005 ? r2(num(acc.lcy)) : r2((gross * num(acc.lcy)) / num(acc.ngn))) : null;
      const settyl = [
        L(IC.DUE_FROM["STABYL-PAY"], "D", "NGN", gross, {}, `IC – agent commission paid for Stabyl Payments – ${p.agent_id}`, { ic_partner: "STABYL-PAY" }),
        L("10131", "C", "NGN", net, { HOLDER: "OWN" }, `Agent commission to ${who} (net of WHT)`),
        ...(wht > 0 ? [L(whtCode.payable, "C", "NGN", wht, {}, `WHT ${fmtAmt(pct)}% on agent commission – ${p.agent_id}`, { tax_code: whtCode.code, wht_base: gross })] : []),
      ];
      const sp = [
        L("20130", "D", "NGN", gross, { AGENT: p.agent_id }, `Agent commission paid – ${who}`, bookLcy != null ? { lcy: bookLcy, rate_source: "book rate" } : {}),
        L(IC.DUE_TO.SETTYL, "C", "NGN", gross, {}, `IC – Settyl paid agent commission – ${p.agent_id}`, { ic_partner: "SETTYL" }),
      ];
      const diff = bookLcy != null ? r2(gross / daily - bookLcy) : 0;
      if (diff) sp.push(L("79010", diff > 0 ? "D" : "C", "USD", Math.abs(diff), {}, `Realised FX on 20130: NGN ${fmtAmt(gross)} @ ${fmtRate(daily)} (daily) vs @ ${rateOf(gross, bookLcy)} (book)`));
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route },
        documents: [
          { company: "SETTYL", lines: settyl },
          { company: "STABYL-PAY", lines: sp },
        ],
        headline: { amount: gross, currency: "NGN", counterparty: p.agent_name || p.agent_id },
        memo: {
          title: "Agent commission",
          rows: [
            ["Gross commission (20130)", gross, "NGN"],
            [`WHT ${fmtAmt(pct)}%${whtCode ? ` ${whtCode.code}` : ""} (Settyl 20170)`, wht, "NGN"],
            ["Paid to the agent by Settyl (10131)", net, "NGN"],
            ["Owed to Settyl (13014 / 13011)", gross, "NGN"],
          ],
        },
      };
    },
  },
  {
    code: "otc.settlement_service_fee",
    step: "C5",
    product: "OTC",
    title: "Settyl's monthly settlement service fee",
    description: "Settyl's monthly charge to Stabyl Payments for collection and settlement (transfer pricing, D10), until the settlement fee at C4 starts (the console's settlement fee schedule): a period the schedule covers is refused, and the year-end true-up (C5T) takes its place. It doesn't recover Settyl's KongaPay fees, which are recharged trade by trade (A1, B1, P2, C2R). It posts as one MEM intercompany journal: Settyl Dr 13012 / Cr 40510, and Stabyl Payments Dr 50150 (daily rate) / Cr 13013 (book rate). amount_ngn defaults to the monthly fee set on the console. It is split across every route and corridor active in the month by the principal each converted: with allocations (and route) left out, the server sends [{ route, corridor, principal_ngn }] from the month's C3s (the BM shortfall is split the same way, by USD volume). Send [{ route, corridor, amount_ngn }] in naira, or your own principal_ngn weights, to set the split yourself.",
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
      const period = String(p.period || String(ctx.valueDate).slice(0, 7));
      const terms = settlementFeeOn(`${period}-31`, chargesOf(ctx));
      if (terms && String(terms.from).slice(0, 7) <= period)
        throw new Error(`From ${terms.from} Settyl's settlement fee is charged on each trade at C4 (${terms.fee_pct}% of the margin), with a year-end true-up (C5T): there is no monthly C5 for ${period}`);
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
    code: "otc.settlement_fee_true_up",
    step: "C5T",
    product: "OTC",
    title: "Settyl's settlement fee: year-end true-up",
    description: "Brings the year's settlement fees (C4) to what the transfer-pricing policy says Settyl earns: its cost base for the year × (1 + the markup), plus charges from other group companies at cost (61010, not marked up twice). Posted in the year's last month, so neither company's return needs adjusting afterwards. The cost base is every Settyl expense account except the pass-throughs (KongaPay fees on 50110), facility interest (70110, recovered through P7), imported group charges (61010, added at cost) and FX. The server proposes the figures from the ledger (cost_base_ngn, imported_ngn, fees_charged_ngn); a value sent overrides it. A true-up up posts Settyl Dr 13012 / Cr 40510 and Stabyl Payments Dr 50150 / Cr 13013, split across routes by the year's fees at C4 (allocations [{ route, corridor, amount_ngn }] or weights [{ route, corridor, principal_ngn }]); a true-up down the reverse.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["year"],
    sample: {
      year: "2027",
      cost_base_ngn: 12000000,
      imported_ngn: 1500000,
      fees_charged_ngn: 13500000,
      markup_pct: 8,
      allocations: [
        { route: "A", corridor: "NGN-USD", principal_ngn: 40 },
        { route: "B-DIRECT", corridor: "NGN-USD", principal_ngn: 60 },
      ],
    },
    sampleDate: "2027-12-31",
    build(p, ctx) {
      if (!/^\d{4}$/.test(String(p.year || ""))) throw new Error("year must be YYYY");
      const terms = settlementFeeOn(`${p.year}-12-31`, chargesOf(ctx));
      const markup = num(p.markup_pct, terms ? terms.markup_pct : 0);
      const cost = r2(num(p.cost_base_ngn));
      const imported = r2(num(p.imported_ngn));
      const charged = r2(num(p.fees_charged_ngn));
      const due = r2(cost * (1 + markup / 100) + imported);
      const amount = p.amount_ngn !== undefined && p.amount_ngn !== null && p.amount_ngn !== "" ? r2(num(p.amount_ngn)) : r2(due - charged);
      if (Math.abs(amount) < 0.005) throw new Error(`Nothing to true up: the year's fees (NGN ${fmtAmt(charged)}) already equal the cost base plus ${markup}% (NGN ${fmtAmt(due)})`);
      const weighted = Array.isArray(p.allocations) && p.allocations.length && p.allocations.every((a) => a.principal_ngn !== undefined && a.amount_ngn === undefined);
      const rows = weighted ? splitByWeight(p.allocations, Math.abs(amount)).map((r) => ({ ...r, amount: amount < 0 ? -r.amount : r.amount })) : allocate({ ...p, amount_ngn: amount }, "amount_ngn");
      const label = `Settlement fee true-up ${p.year}`;
      const r = icRecharge(ctx, rows, "40510", "50150", label);
      if (Math.abs(r.net - amount) > 0.005) throw new Error(`allocations total NGN ${r.net.toFixed(2)}, not the true-up NGN ${amount.toFixed(2)}`);
      return {
        common: { PRODUCT: "OTC" },
        documents: r.documents,
        headline: { amount: Math.abs(amount), currency: "NGN", counterparty: amount > 0 ? "Settyl → Stabyl Payments" : "Settyl credits Stabyl Payments" },
        memo: {
          title: `Settlement fee true-up ${p.year} (C5T)`,
          rows: [
            ["Settyl's cost base", cost, "NGN"],
            ["Markup", `${markup}%`, ""],
            ["Group charges at cost (61010)", imported, "NGN"],
            ["Due for the year", due, "NGN"],
            ["Charged at C4", charged, "NGN"],
            [amount > 0 ? "True-up (charged)" : "True-up (credited)", Math.abs(amount), "NGN"],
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
    description: "Settyl's naira funds the desk's NGN wallet on Stabyl Pro. It's intercompany: Stabyl Payments books the desk naira at the deal rate and relieves 13013 at its book rate, with the difference to 79010. Settyl pays KongaPay's payout fee from 10131 (the console's fee, or kongapay_fee_ngn) and recharges it with the console's markup: Settyl Dr 13011 / Cr 10131, plus 40510 for any markup, and Stabyl Payments Dr 50110 (RAIL = KONGAPAY) / Cr 13014. Route A only. amount_ngn (the C3's naira paid, which is the USD owed × the actual rate), the rate, route and corridor come from the linked C3. Leave them out, or send the same values.",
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
    description: "The desk buys USDT or USDC with its naira on the Stabyl Pro order book, and the coin lands in the DFNS hot wallet. 10310 is relieved at the rate A1 booked the desk naira at, which is normally the same deal rate; any difference goes to 79010. A fee on the desk's own side is internal and has no entry. A third-party maker's fee is A2b (under Stabyl Pro).",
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
    description: "An arbitrage after A2. Instead of carrying on with route A (A3 onwards), the desk sells the USDT or USDC it bought back on the order book for naira, and the fill is re-routed to route B: C3R pays an LP from this naira for the same USD owed. It posts Dr 10310 desk naira / Cr the hot wallet (HOLDER = OWN) at the coin's USD value. The naira is carried at proceeds ÷ that value (the sale rate), so this entry has no P&L; the gain is booked at C3R (40130). It links to the fill's C3, and asset and amount_sold default to the fill's A2. You can sell less than A2 bought. The console's arbitrage form can sell just the coin the LP's naira needs (sale_rate: that naira ÷ the order-book price, rounded up to the cent). The rest stays on the hot wallet as the desk's own (HOLDER = OWN), so the gain is kept in coin rather than naira.",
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
    description: "The re-route C3 after an arbitrage sale (A2X). The fill's original C3 stays as booked, with 21010, the USD owed on 21020 and its revenue. This entry only moves the payout to a route B LP, paid from the desk's naira (10310): Dr 11510 the USD owed (usd_owed, from the fill's C3 and set by the server; RAIL = lp_code) / Cr 10310 the naira paid (usd_owed × lp_rate) at the A2X sale rate. The naira left on 10310 at that rate is the arbitrage gain: Cr 40130 OTC Arbitrage Gain (ROUTE = the new route). The fill then pays out on its new route without a B1: B2D (B-DIRECT), B2VR + B2VP (B-VIA) or B2IR + B2IP (B-INC), then C4 as usual. It links to the A2X, and it's refused when the LP needs more naira than the sale raised. If the A2X sold only what the LP needs, little naira is left over: the gain is the coin kept on the hot wallet, still measured here as usd_owed − naira paid ÷ sale rate.",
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
    description: "A third-party maker (the seller) fills the desk's order, and Stabyl Pro charges it the exchange fee: Dr 21110 the maker's client balance / Cr 40210, with PRODUCT = PRO rather than OTC. A fee on the desk's own side, or on an order an internal maker filled, has no entry, so don't send one. Keep these fees out of the T2 daily summary, or they'll be booked twice.",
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
      "Agrees a USDT off-ramp (corridor USDT-USD): the client sends USDT and its beneficiary is paid USD through Bridge, Augustus or an external LP (the route A variant, chosen at O2). destination_amount is the USD the beneficiary gets. fee_pct (for example 0.24) is charged on top, so the client sends destination + fee in USDT. Nothing posts. O1 starts the trade (its trade_id) and fixes the terms O2 takes. After it comes O2 (USDT received), then the variant's steps: Bridge A3a USDT → USDC, A3b USDC → OUSD, A3c the Bridge off-ramp and A4–A5 the payout; Augustus A3a USDT → USDC, A3d and A4b; an LP A3l and B2-direct.",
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
      "The client's USDT lands in the DFNS hot wallet and is Stabyl's straight away: Dr 10321 (OWN) / Cr 21020 the USD owed to the beneficiary (the O1's destination) / Cr 40120 the fee. The client, destination and fee come from the O1 if you leave them out. amount_received defaults to what's due (destination + fee).\n\nIf the client sends more than is due, the extra is its money. It's credited to the client's Stabyl Pro balance (Dr 10321 CLIENT / Cr 21110, ASSET USDT, PRODUCT PRO), where the client can trade it, withdraw it or off-ramp it later.\n\nIf it sends less, the beneficiary is paid pro rata (destination × received / due) and the fee is the rest. That happens when destination_amount is left out or sent at the pro-rata figure. Send the O1's full destination instead and the beneficiary is paid in full, with the shortfall booked as a receivable (Dr 11011).\n\nA further O2 on the same trade is a top-up (O2B, O2C and so on), like a C2 top-up. It clears the shortfall open on 11011 (amount_received defaults to it), and anything over goes to the client's Stabyl Pro balance (21110). Gas goes to 50140.\n\nvariant says how the USDT goes out: BRIDGE (the default: A3a, A3b, A3c, A4–A5), BANK (Augustus: A3a USDT → USDC, A3d, A4b) or LP (rail = the LP's code, LP01…: A3l sends it the USDT and B2-direct confirms the payout). Steps from another variant are refused on the trade, and a top-up keeps the first receipt's variant and LP.",
    entities: ["STABYL-PAY"],
    required: ["amount_received"],
    // destination_amount and fee_pct come from the O1 (service.js resolveOfframp); the sample carries the Blotter example's
    sample: { trade_id: "", amount_received: 49974.65, tx_hash: "", gas_usd: 0, destination_amount: 49855, fee_pct: 0.24, variant: "", rail: "" },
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
        const lines = [];
        if (cleared > 0) lines.push(L("10321", "D", "USDT", cleared, { HOLDER: "OWN", ASSET: "USDT" }, "Client's USDT top-up received (off-ramp)"), L("11011", "C", "USD", cleared, {}, "Shortfall paid by the client"));
        if (over > 0) lines.push(...excessToPro(p, over, "USDT received over the shortfall"));
        const residual = r2(usdOf(recv) - (over > 0 ? usdOf(over) : 0) - cleared);
        if (residual < 0) lines.push(L("50135", "D", "USD", -residual, { ASSET: "USDT" }, "USDT valued below face"));
        if (residual > 0) lines.push(L("50135", "C", "USD", residual, { ASSET: "USDT" }, "USDT valued above face"));
        lines.push(...gasLines(p.gas_usd, { ASSET: "USDT" }));
        return { common, documents: [{ company: "STABYL-PAY", lines }], headline: { amount: recv, currency: "USDT", counterparty: p.client_name || p.client_id } };
      }
      const t = offrampTerms(p);
      const diff = r2(recv - t.due);
      const lines = [
        L("10321", "D", "USDT", diff > 0 ? t.due : recv, { HOLDER: "OWN", ASSET: "USDT" }, "Client's USDT received (off-ramp)"),
        L("21020", "C", "USD", t.destination, {}, "USD owed to the beneficiary"),
        L("40120", "C", "USD", t.fee, {}, `Off-ramp fee (${t.pct}%)`),
      ];
      if (diff > 0) lines.push(...excessToPro(p, diff, "USDT received over what's due"));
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
    code: "otc.stablecoin_conversion",
    tradeStep: (p) => (p.to_asset === "OUSD" ? "A3B" : "A3A"), // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A3a/A3b",
    product: "OTC",
    title: "Route A: stablecoin swap (USDT→USDC→OUSD)",
    description: "A swap between DFNS wallet assets, through Codex or another conversion provider. Value given up above value received is conversion spread (50135), and gas goes to 50140.",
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
    description: "OUSD sent to Bridge and converted to USD. If less USD comes back than the OUSD sent, the gap is conversion spread.",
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
      "Bridge pays the payee from Stabyl's USD at Bridge: Dr 21020 / Cr 10330 (OWN). Bridge bills its fee monthly, so the fee is accrued: Dr 50130 / Cr 20120. It's the order form's fee on the value date for the payment_rail: WIRE $10, SWIFT 0.05% + $20 a payment, ACH or FPS $0.50. A payout from OUSD (source_asset, OUSD by default) gets its orchestration fee credited in full; any other source is charged it (0.05% from 13 Oct 2026). From OUSD both lines show, as the invoice bills them: the Orchestration Volume Fee % (Dr 50130 / Cr 20120) and the Open USD – Discounted Token Orchestration Volume Credit (Dr 20120 / Cr 50130), which net to nothing. bridge_fee_usd overrides the fee. Before posting, the console warns if the payout would take Stabyl's own USD at Bridge (10330, HOLDER = OWN) below the Bridge float minimum set under OTC charges. On NGN-GBP, Bridge pays pounds by Faster Payments (FPS by default, or SWIFT). gbp_amount is the GBP delivered, which clears 21023 at its book rate (the move to the day's rate goes to 79010), and usd_amount is the USD Bridge spent. The gap from the GBP at the day's mid rate is Bridge's exchange charge (Dr 50135).",
    entities: ["STABYL-PAY"],
    required: ["usd_amount"],
    sample: { trade_id: "TRD-20261208-0051", usd_amount: 6896.55, payment_rail: "WIRE", source_asset: "OUSD", payments: 1, beneficiary: "Shenzhen Parts Co.", route: "A", corridor: "NGN-USD" },
    build(p, ctx) {
      const usd = num(p.usd_amount);
      const rail = bridgeRailOf(p);
      const payments = num(p.payments, 1);
      const source = String(p.source_asset || "OUSD").toUpperCase();
      const fee = bridgeAccrual(p, ctx, { kind: "PAYOUT", rail, usd, sourceAsset: source, payments, orchestrated: source !== "USD" });
      const feeRows = [["Payment rail", rail, ""], ...feeMemo(fee), ["Fee accrued (50130)", fee.total, "USD"]];
      const to = `Payout to ${p.beneficiary || "beneficiary"}`;
      // GBP: 21023 clears in GBP, 10330 gives the USD Bridge spent, the gap is its exchange charge
      if (payCcy(p) !== "USD") {
        checkPayRoute(p);
        const fx = bridgeFxOf(p, ctx);
        return {
          common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: "BRIDGE" },
          documents: [{ company: "STABYL-PAY", lines: [...payoutDebit(p, fx.amt, to, ctx), L("10330", "C", "USD", fx.usd, { HOLDER: "OWN" }, `Bridge payout (${rail}, ${fx.ccy})`), ...bridgeFxLine(fx, false, "Bridge exchange", source === "USD" ? "USD" : "OUSD"), ...bridgeFeeLines(fee, {}, `Bridge ${rail} payout fee`)] }],
          headline: { amount: fx.amt, currency: fx.ccy, counterparty: p.beneficiary },
          memo: { title: `Bridge ${fx.ccy} payout: exchange and fee (fee accrued to 20120, invoiced monthly)`, rows: [...bridgeFxMemo(fx), ...feeRows] },
        };
      }
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: "BRIDGE" },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [...payoutDebit(p, usd, to), L("10330", "C", "USD", usd, { HOLDER: "OWN" }, `Bridge payout (${rail})`), ...bridgeFeeLines(fee, {}, `Bridge ${rail} payout fee`)],
          },
        ],
        headline: { amount: usd, currency: "USD", counterparty: p.beneficiary },
        memo: { title: "Bridge fee (accrued to 20120, invoiced monthly)", rows: feeRows },
      };
    },
  },
  {
    code: "otc.bank_offramp",
    tradeStep: "A3D", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A3d",
    product: "OTC",
    title: "Route A, variant BANK: USDC off-ramped to USD at Augustus",
    description:
      "Route A, variant BANK. The desk's USDC goes to Stabyl Payments' Stablecoin Wallet at Augustus, which off-ramps it into Stabyl Payments' own deposit account (DDA, 10450): Dr 10450 (HOLDER = OWN) the USD credited / Cr 10322 USDC. Augustus debits its fees from the account, so they post as paid: the off-ramp fee from Schedule A (0.07% up to USD 10M of the month's conversion volume, 0.06% to 25M, 0.04% above, minimum USD 5) to 50130 Off-ramp Fees (RAIL = AUGUSTUS), against 10450. The USDC arrives on-chain only to be converted, so the on-chain incoming rail fee isn't charged on top, unless Schedule A under Settings says it is (on-chain fee on off-ramped USDC): then USD 2 more goes to 50110. fee_usd overrides the fee. The month's volume before this conversion comes from the ledger (mtd_volume_usd overrides it). Only a gap between the USDC sent and the USD credited goes to conversion spread (50135); gas goes to 50140. Until Augustus has its final approval (augustusLiveFrom on the console), this entry warns.",
    entities: ["STABYL-PAY"],
    required: ["usdc_sent", "usd_received"],
    sample: { trade_id: "TRD-20261215-0101", usdc_sent: 6896.55, usd_received: 6896.55, gas_usd: 0.4, route: "A", variant: "BANK", corridor: "NGN-USD" },
    build(p, ctx) {
      const sent = num(p.usdc_sent), got = num(p.usd_received);
      if (!(sent > 0) || !(got > 0)) throw new Error("usdc_sent and usd_received must be positive");
      if (variantOf(p) !== "BANK") throw new Error("A3d is for route A, variant BANK (USDC through Augustus)");
      const shortfall = r2(sent / ctx.rate("USDC") - got);
      const mtd = num(p.mtd_volume_usd, num(ctx.augustusMtdUsd));
      const overridden = p.fee_usd !== undefined && p.fee_usd !== null && p.fee_usd !== "";
      const offramp = overridden ? null : augustusFeeFor(ctx.valueDate, { kind: "OFFRAMP", usd: got, mtdUsd: mtd }, augustusScheduleOf(ctx));
      // The USDC arrives on-chain only to be converted: the off-ramp fee alone, unless Schedule A
      // says the on-chain receipt is charged as well (onchainFeeOnOfframp, set under Settings)
      const onchainToo = !!augustusTermsOn(ctx.valueDate, augustusScheduleOf(ctx)).onchainFeeOnOfframp;
      const onchain = overridden || !onchainToo ? null : augustusFeeFor(ctx.valueDate, { kind: "RAIL_IN", rail: "ONCHAIN_USDC" }, augustusScheduleOf(ctx));
      const lines = [
        L("10450", "D", "USD", got, { HOLDER: "OWN" }, "USD credited at Augustus (A · Augustus)"),
        L("10322", "C", "USDC", sent, { HOLDER: "OWN", ASSET: "USDC" }, "USDC sent to Augustus"),
      ];
      if (shortfall > 0) lines.push(L("50135", "D", "USD", shortfall, { ASSET: "USDC" }, "Off-ramp shortfall at Augustus"));
      if (shortfall < 0) lines.push(L("50135", "C", "USD", -shortfall, { ASSET: "USDC" }, "Off-ramp gain at Augustus"));
      const feeRows = [];
      const fee = (acct, amt, label) => {
        if (!(amt > 0)) return;
        lines.push(L(acct, "D", "USD", amt, {}, label, AUGUSTUS_FEE), L("10450", "C", "USD", amt, { HOLDER: "OWN" }, `${label} (debited by Augustus)`));
        feeRows.push([`${label} (${acct})`, amt, "USD"]);
      };
      if (overridden) fee("50130", r2(num(p.fee_usd)), "Augustus off-ramp fee");
      else {
        fee("50130", offramp.total, "Augustus off-ramp fee");
        if (onchain) fee("50110", onchain.total, "Augustus on-chain USDC receipt fee");
      }
      lines.push(...gasLines(p.gas_usd, { ASSET: "USDC" }));
      const rows = overridden
        ? [["Fee on Augustus's advice (fee_usd)", r2(num(p.fee_usd)), "USD"]]
        : [["Month's conversion volume before this", mtd, "USD"], ...offramp.parts.map(([k, v]) => [k, v, "USD"]), ...(onchain ? onchain.parts.map(([k, v]) => [k, v, "USD"]) : [])];
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: "AUGUSTUS" },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: got, currency: "USD", counterparty: "Augustus" },
        memo: { title: "Augustus fees (Schedule A, debited from 10450)", rows: [...rows, ...feeRows.map(([k, v, c]) => [`Posted: ${k}`, v, c])] },
        warnings: augustusWarnings(ctx, "the USD credited"),
      };
    },
  },
  {
    code: "otc.bank_payout",
    tradeStep: "A4B", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A4b",
    product: "OTC",
    title: "Route A, variant BANK: Augustus pays the beneficiary",
    description:
      "Route A, variant BANK. Augustus pays the beneficiary from Stabyl Payments' deposit account: Dr 21020 / Cr 10450. Its rail fee comes from Schedule A by payment_rail (FEDWIRE by default, USD 15; ACH 0.50, ACH_SAMEDAY 1, RTP or FEDNOW 2, SWIFT 35, BOOK 0). Augustus debits it from the account, so it posts as paid: Dr 50110 Payout / Bank Rail Fees (RAIL = AUGUSTUS) / Cr 10450. fee_usd, from Augustus's advice, overrides it.",
    entities: ["STABYL-PAY"],
    required: ["usd_amount"],
    sample: { trade_id: "TRD-20261215-0101", usd_amount: 6896.55, payment_rail: "FEDWIRE", beneficiary: "Shenzhen Parts Co.", route: "A", variant: "BANK", corridor: "NGN-USD" },
    build(p, ctx) {
      const usd = num(p.usd_amount);
      if (!(usd > 0)) throw new Error("usd_amount must be positive");
      if (variantOf(p) !== "BANK") throw new Error("A4b is for route A, variant BANK (USDC through Augustus)");
      const rail = augustusRailOf(p);
      const fee = augustusFee(p, ctx, { kind: "RAIL_OUT", rail, usd });
      const lines = [...payoutDebit(p, usd, `Payout to ${p.beneficiary || "beneficiary"} (A · Augustus, ${rail})`, ctx), L("10450", "C", "USD", usd, { HOLDER: "OWN" }, `Augustus payout (${rail})`)];
      if (fee.total > 0) lines.push(L("50110", "D", "USD", fee.total, {}, `Augustus ${rail} payout fee`, AUGUSTUS_FEE), L("10450", "C", "USD", fee.total, { HOLDER: "OWN" }, `Augustus ${rail} fee (debited)`));
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: "AUGUSTUS" },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: usd, currency: "USD", counterparty: p.beneficiary },
        memo: { title: "Augustus fee (Schedule A, debited from 10450)", rows: [...fee.parts.map(([k, v]) => [k, v, "USD"]), ["Fee charged (50110)", fee.total, "USD"]] },
        warnings: augustusWarnings(ctx, "the payout"),
      };
    },
  },
  {
    code: "otc.lp_stablecoin_sent",
    tradeStep: "A3L", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "A3l",
    product: "OTC",
    title: "Route A (LP): USDT sent to an external LP",
    description: "Route A, variant LP. The desk sends the USDT it bought to an external LP, which pays the beneficiary in USD; you confirm that with B2-direct (otc.lp_confirmed). It posts Dr 11510 LP Receivable (RAIL = lp_code) at the USD the LP credits / Cr 10321 USDT. usd_credited defaults to the USDT's USD value. If the LP credits less, the difference is conversion spread (50135). Gas goes to 50140. lp_code comes from the C3's rail if you leave it out.",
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
    description: "Settyl pays the LP's Nigerian account on Stabyl Payments' behalf. Stabyl Payments books the USD the LP now owes (usd_due = amount_ngn ÷ rate, worked out for you) and relieves 13013 at its book rate, with the difference to 79010. Settyl pays KongaPay's payout fee from 10131 and recharges it at cost, as on A1. Route B only. amount_ngn, the rate, route, corridor and lp_code (the C3's rail, when that's an LP) come from the linked C3. Leave them out, or send the same values. On NGN-EUR and NGN-GBP the LP owes EUR or GBP, on 11511 or 11512.",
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
    description: "The LP pays the USD straight to the payee. This clears the LP receivable (11510) against the payout owed (21020). An explicit LP fee goes to 50120. On NGN-EUR and NGN-GBP the LP pays EUR or GBP, so it's 11511 or 11512 against 21022 or 21023, in that currency.",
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
    description: "The LP pays the USD it owes into Stabyl Payments' IFX account, which clears the LP receivable. Paying out of IFX is a separate event, often on a later day, and 10350 stays open until then. Which entity owns the IFX account is still to be confirmed (D13).",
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
    description: "Stabyl Payments pays the beneficiary from IFX: Dr 21020 / Cr 10350. IFX's payout fee posts Dr 50110 (RAIL = IFX) / Cr 10350.",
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
    description: "The LP pays into Stabyl, Inc.'s Mercury account. It posts as one MEM intercompany journal: Stabyl, Inc. Dr 10510 Mercury / Cr 13012 Due To – Stabyl Payments, and Stabyl Payments Dr 13015 Due From – Stabyl, Inc. / Cr 11510. The payout runs back through the same intercompany accounts (B2-Inc payout).",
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
    description: "Stabyl, Inc. pays the payee from Mercury on Stabyl Payments' behalf, which clears the intercompany balance the receipt opened: Stabyl, Inc. Dr 13012 / Cr 10510, and Stabyl Payments Dr 21020 / Cr 13015. Stabyl, Inc. pays Mercury's payout fee (mercury_fee_usd, else the console's) and recharges it to Stabyl Payments at cost in the same journal: Stabyl, Inc. Dr 13011 / Cr 10510, and Stabyl Payments Dr 50110 (RAIL = MERCURY) / Cr 13016.",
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
    code: "otc.facility_disbursed",
    step: "P0",
    product: "OTC",
    title: "KongaPay facility disbursed to Settyl (booked once)",
    description: "Books the KongaPay facility on 25010 once, when it is disbursed to Settyl: Dr 10131 KongaPay Manual Settlement (HOLDER = OWN) / Cr 25010 Borrowings – KongaPay. Interest runs on the whole loan from that day: P6 on what trades use, P6I on the rest. amount_ngn defaults to what 25010 is missing of the facility (the console's facility size, less what is already booked there), so drawdowns P1 posted before P1 became an earmark stay as they are.",
    entities: ["SETTYL"],
    required: ["amount_ngn"],
    sample: { amount_ngn: 2000000000, facility_ref: "KPAY/ICL/2026/001", disbursed_on: "2026-11-01" },
    sampleDate: "2026-11-01",
    build(p) {
      const amt = r2(num(p.amount_ngn));
      if (!(amt > 0)) throw new Error("amount_ngn must be above zero: 25010 already holds the whole facility");
      return {
        common: {},
        documents: [
          {
            company: "SETTYL",
            lines: [
              L("10131", "D", "NGN", amt, { HOLDER: "OWN" }, `KongaPay facility disbursed${p.disbursed_on ? ` ${p.disbursed_on}` : ""}`),
              L("25010", "C", "NGN", amt, {}, p.facility_ref || "KongaPay facility"),
            ],
          },
        ],
        headline: { amount: amt, currency: "NGN", counterparty: "KongaPay (related party)" },
        memo: { title: "Facility disbursed (P0)", rows: [["Booked on 25010", amt, "NGN"]] },
      };
    },
  },
  {
    code: "otc.facility_drawdown",
    tradeStep: "P1", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "P1",
    product: "OTC",
    memoOnly: true,
    title: "KongaPay facility applied to a trade (pre-funding, memo only)",
    description: "Settyl's NGN 2B KongaPay facility (27% a year) is already disbursed to it and booked on 25010 (P0). P1 earmarks part of it for one rate-locked trade before the client pays. Nothing posts: the cash is already in Settyl's own funds (10131, HOLDER = OWN), and P2 pays it out from there. The amount is what P2 then pays the desk or LP: the lock's USD owed × the rate paid (to start with, the quoted buy rate). Interest on it accrues per trade (P6) from the payout until P5 releases it; the rest of the loan accrues as idle interest (P6I).",
    entities: [],
    required: ["amount_ngn"],
    sample: { trade_id: "", amount_ngn: 9896549.25, facility_ref: "KPAY/ICL/2026/001" },
    build(p) {
      const amt = r2(num(p.amount_ngn));
      if (!(amt > 0)) throw new Error("amount_ngn must be above zero");
      return {
        common: { PRODUCT: "OTC" },
        documents: [],
        headline: { amount: amt, currency: "NGN", counterparty: "KongaPay facility (earmarked)" },
        memo: { title: "Facility earmarked for the trade (P1)", rows: [["Applied to the trade", amt, "NGN"], ["Posts", "Nothing: the loan is on 25010 since P0", ""]] },
      };
    },
  },
  {
    code: "otc.prefunded_funding",
    tradeStep: "P2", // Document No. stage: STB-<trade stamp>-<fill><code>
    step: "P2",
    product: "OTC",
    title: "Pre-funded: Settyl funds A1 or B1 before the client pays",
    description: "Pays out a rate-locked trade (C1) before the client pays, so trade_id is required and the corridor is the lock's. Settyl pays the naira leg from the facility naira P1 applied to the trade (10131, HOLDER = OWN) instead of from client funds; amount_ngn is what P1 applied and rate starts at the lock's quoted buy rate. Stabyl Payments posts it like an A1 (route A: the desk's NGN wallet) or a B1 (route B: the LP receivable, usd_due = amount_ngn ÷ rate), at the deal rate. No client naira has come in yet, so nothing is relieved at another trade's rate. The C3 that links to this P2 debits 11010 Client Trade Receivable instead of 21010 (prefunded follows the link). Settyl pays KongaPay's payout fee from 10131 and recharges it at cost, as on A1. After this come P3 (the client pays, linked to this P2), P4 (to own funds), P5 (the facility repaid) and C4.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: ["amount_ngn", "rate", "route"],
    sample: { trade_id: "", amount_ngn: 9896549.25, rate: 1435, route: "B-DIRECT", lp_code: "LP01", corridor: "NGN-USD" },
    build(p, ctx) {
      const amt = num(p.amount_ngn);
      const desk = p.route === "A";
      if (!desk && !p.lp_code) throw new Error("Route B pre-funding needs lp_code (as B1)");
      const kp = kongapayRecharge(p, ctx);
      const rows = [...(desk ? [] : [usdDueMemo(p)]), ...kp.memo];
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
    description: "The client pays for a trade that has already executed. The naira lands with Settyl as client money: Settyl Dr 10130 (HOLDER = CLIENT; or 10140, 10141 or 11110 by received_into, as on C2, then swept by C2S) / Cr 13012, and Stabyl Payments Dr 13013 / Cr 11010. Both Stabyl Payments lines clear at their book rates, so the difference is real FX on the pre-funded exposure (79010). P4 then moves the naira to own funds.",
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
    description: "The naira received at P3 settled a receivable, so it's no longer client money. Settyl moves it to own funds: Dr 10131 (HOLDER = OWN) / Cr 10130 (HOLDER = CLIENT). From 10131 it then repays the facility (P5) and pays the margin (C4 with prefunded = true).",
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
    title: "Pre-funded trade's facility released (or repaid to KongaPay)",
    description: "The client's naira is back (P3, P4), so the facility P1 earmarked for the trade is free again and its interest (P6) stops. The loan stays on 25010: P5 posts only the interest paid with it, if any (Dr 25020 / Cr 10131, HOLDER = OWN). With repaid_to_kongapay = true the principal is paid back to KongaPay too: Dr 25010 / Cr 10131. Idle interest (P6I) then runs on the facility still outstanding.",
    entities: ["SETTYL"],
    required: ["amount_ngn"],
    sample: { trade_id: "", amount_ngn: 9896549.25, interest_ngn: 7320.74, facility_ref: "KPAY/ICL/2026/001", repaid_to_kongapay: false },
    build(p) {
      const amt = num(p.amount_ngn);
      const interest = num(p.interest_ngn);
      const repaid = p.repaid_to_kongapay === true || p.repaid_to_kongapay === "true";
      const lines = [
        ...(repaid ? [L("25010", "D", "NGN", amt, {}, `Facility repaid to KongaPay ${p.facility_ref || ""}`.trim()), L("10131", "C", "NGN", amt, { HOLDER: "OWN" }, "Facility repayment")] : []),
        L("25020", "D", "NGN", interest, {}, "Facility interest paid"),
        L("10131", "C", "NGN", interest, { HOLDER: "OWN" }, "Facility interest paid"),
      ];
      if (!repaid && !(interest > 0))
        return {
          common: {},
          documents: [],
          memoOnly: true,
          headline: { amount: amt, currency: "NGN", counterparty: "KongaPay facility (released)" },
          memo: { title: "Facility released (P5)", rows: [["Released from the trade", r2(amt), "NGN"], ["Posts", "Nothing: the loan stays on 25010", ""]] },
        };
      return {
        common: {},
        documents: [{ company: "SETTYL", lines }],
        headline: { amount: r2((repaid ? amt : 0) + interest), currency: "NGN", counterparty: "KongaPay (related party)" },
        memo: { title: repaid ? "Facility repaid to KongaPay (P5)" : "Facility released (P5)", rows: [["Released from the trade", r2(amt), "NGN"], ["Principal repaid to KongaPay", repaid ? r2(amt) : 0, "NGN"], ["Interest paid", r2(interest), "NGN"]] },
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
    description: "Interest on the KongaPay facility, accrued daily in Settyl at the console's facility rate under OTC charges (rate_pa overrides it, as a fraction such as 0.27), actual/365. Each accrual saves the rate it used. On a pre-funded trade these post by themselves: the first as soon as the payout (P2) is posted, then one a day, each on its own value date, until the facility is repaid (P5, whose own day isn't accrued). The schedule stages, approves and posts them with no checker, since each one is a formula on the posted P2. A day that's already accrued is refused.",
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
    code: "otc.facility_idle_interest",
    step: "P6I",
    product: "OTC",
    title: "Daily idle interest on the KongaPay facility",
    description: "Interest on the part of the KongaPay facility no trade is using: the loan outstanding on 25010 less what pre-funded trades are accruing under P6 that day (applied_ngn), at the same rate (the console's facility rate; rate_pa overrides it), actual/365. Settyl Dr 70110 / Cr 25020. own_use_ngn takes out any part Settyl uses for its own business, and interest_earned_ngn any interest Settyl earns on the idle cash. It belongs to no trade, so it carries no route or corridor, and P7 recharges it at cost on its own line. The interest schedule posts one a day from the facility's disbursement date. A catch-up (catch_up = true, days = n) accrues several days in one journal, dated the last of them. A day that's already accrued is refused.",
    entities: ["SETTYL"],
    required: ["outstanding_ngn"],
    sample: { outstanding_ngn: 2000000000, applied_ngn: 600000000, days: 1 },
    build(p, ctx) {
      const rate = facilityRateOf(p, ctx);
      const days = num(p.days, 1);
      if (!(days >= 1)) throw new Error("days must be 1 or more");
      const outstanding = r2(num(p.outstanding_ngn));
      const applied = r2(num(p.applied_ngn));
      const own = r2(num(p.own_use_ngn));
      const idle = r2(Math.max(0, outstanding - applied - own));
      // A catch-up across days whose applied balance changed can send the balance-days itself
      const idleDays = p.idle_ngn_days !== undefined && p.idle_ngn_days !== null && p.idle_ngn_days !== "" ? num(p.idle_ngn_days) : idle * days;
      const gross = r2((idleDays * rate) / 365);
      const earned = r2(num(p.interest_earned_ngn));
      const interest = r2(Math.max(0, gross - earned));
      if (!(interest > 0)) throw new Error("No idle interest: the whole facility is applied to trades (or offset by interest earned)");
      const label = p.catch_up === true || p.catch_up === "true" ? `Facility idle interest, catch-up (${days} days)` : "Facility idle interest";
      return {
        common: { PRODUCT: "OTC" },
        documents: [{ company: "SETTYL", lines: [L("70110", "D", "NGN", interest, {}, label, { unattributed: true }), L("25020", "C", "NGN", interest, {}, "Accrued interest – KongaPay")] }],
        headline: { amount: interest, currency: "NGN", counterparty: "KongaPay (related party)" },
        memo: {
          title: "Idle facility interest (actual/365)",
          rows: [
            ["Outstanding (25010)", outstanding, "NGN"],
            ["Applied to trades (P6)", applied, "NGN"],
            ...(own ? [["Settyl's own use", own, "NGN"]] : []),
            ["Idle", idle, "NGN"],
            ["Rate a year", `${r2(rate * 100)}%`, ""],
            ["Days", days, ""],
            ...(earned ? [["Interest earned on idle cash", earned, "NGN"]] : []),
            ["Interest", interest, "NGN"],
          ],
        },
      };
    },
  },
  {
    code: "otc.cost_of_funds_recharge",
    step: "P7",
    product: "OTC",
    title: "Monthly cost-of-funds recharge",
    description: "Settyl recharges the month's facility costs to Stabyl Payments (report §14, Step 2). It is a back-to-back intercompany loan, so the interest goes at cost, in up to three lines: interest on the funds trades used (P6), by route and corridor (allocations [{ route, corridor, interest_ngn }]); idle interest on the rest of the facility (P6I, idle_interest_ngn), on the line no trade is attributed; and a handling charge for Settyl's own cost of arranging and running the funding (handling_cost_ngn), with the console's handling markup (handling_markup_pct overrides it). Each line posts Settyl Cr 40520 and Stabyl Payments Dr 50160 (daily rate), against Settyl Dr 13012 and Stabyl Payments Cr 13013 (book rate).\n\nStabyl Payments withholds Canadian Part XIII tax on the interest it pays Settyl, and bears it: the interest lines are grossed up to interest ÷ (1 − rate), so Settyl still receives the interest in full. Stabyl Payments Dr 50160 the gross / Cr 13013 the interest / Cr 20180 the tax (USD, due to the CRA by the 15th of the next month); Settyl Dr 13012 the interest / Dr 11970 WHT Receivable the tax / Cr 40520 the gross. The rate is the console's for the value date (wht_pct overrides it). The handling charge isn't grossed up.",
    entities: ["SETTYL", "STABYL-PAY"],
    required: [],
    sample: {
      period: "2026-12",
      allocations: [
        { route: "A", corridor: "NGN-USD", interest_ngn: 14641.48 },
        { route: "B-DIRECT", corridor: "NGN-USD", interest_ngn: 7320.74 },
      ],
      idle_interest_ngn: 45841051.48,
      handling_cost_ngn: 250000,
    },
    build(p, ctx) {
      const c = chargesOf(ctx);
      const warnings = [];
      if (p.markup_pct !== undefined && p.markup_pct !== null && p.markup_pct !== "") warnings.push("markup_pct is no longer used: P7 recharges interest at cost; the markup is on the handling cost (handling_markup_pct)");
      const hasApplied = (Array.isArray(p.allocations) && p.allocations.length) || num(p.interest_ngn) > 0;
      const applied = hasApplied ? allocate(p, "interest_ngn") : [];
      const appliedTotal = r2(applied.reduce((s, a) => s + a.amount, 0));
      if (p.interest_ngn !== undefined && p.interest_ngn !== null && p.interest_ngn !== "" && Array.isArray(p.allocations) && p.allocations.length && Math.abs(appliedTotal - r2(num(p.interest_ngn))) > 0.005)
        throw new Error(`allocations total NGN ${appliedTotal.toFixed(2)}, not interest_ngn ${r2(num(p.interest_ngn)).toFixed(2)}`);
      const idle = r2(num(p.idle_interest_ngn));
      const handlingCost = r2(num(p.handling_cost_ngn));
      const handlingPct = num(p.handling_markup_pct, num(c.costOfFundsHandlingMarkupPct));
      if (!(handlingPct >= 0)) throw new Error("handling_markup_pct must be zero or more");
      const handling = r2(handlingCost * (1 + handlingPct / 100));
      const whtPct = num(p.wht_pct, caInterestWhtPct(ctx.valueDate, c));
      if (!(whtPct >= 0 && whtPct < 100)) throw new Error("wht_pct must be from 0 up to 100");
      const period = `${p.period || ""}`.trim();
      const rows = [
        ...applied.map((a) => ({ ...a, wht: true, label: `Cost of funds ${period}: interest on funds applied`.replace("  ", " ") })),
        ...(idle > 0 ? [{ amount: idle, unattributed: true, wht: true, label: `Cost of funds ${period}: idle interest`.replace("  ", " ") }] : []),
        ...(handling > 0 ? [{ amount: handling, unattributed: true, wht: false, label: `Cost of funds ${period}: handling (cost + ${handlingPct}%)`.replace("  ", " ") }] : []),
      ].filter((r) => r.amount);
      if (!rows.length) throw new Error("Nothing to recharge: send allocations (or interest_ngn), idle_interest_ngn or handling_cost_ngn");
      const r = icRecharge(ctx, rows, "40520", "50160", `Cost of funds ${period}`.trim(), { whtPct });
      const grossOf = (pred) => r2(r.rows.filter(pred).reduce((s, x) => s + x.gross, 0));
      return {
        common: { PRODUCT: "OTC" },
        documents: r.documents,
        warnings,
        headline: { amount: r.total, currency: "NGN", counterparty: "Settyl → Stabyl Payments" },
        memo: {
          title: "Cost-of-funds recharge (P7)",
          rows: [
            ["Interest on funds applied (P6), at cost", appliedTotal, "NGN"],
            ["Idle interest (P6I), at cost", idle, "NGN"],
            ...(handling ? [["Handling cost", handlingCost, "NGN"], ["Handling markup", `${handlingPct}%`, ""], ["Handling charge", handling, "NGN"]] : []),
            ["Canadian withholding", `${whtPct}%`, ""],
            ["Interest grossed up", grossOf((x) => x.wht), "NGN"],
            ["Withholding tax (20180 / 11970)", r.tax, "NGN"],
            ["Settyl receives (13012 / 13013)", r.net, "NGN"],
            ["Recharged (40520 / 50160)", r.total, "NGN"],
          ],
        },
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
      "Gives back client naira still open on 21010. That's a trade cancelled before it executed (CANCELLED), the unfilled rest of a partial fill (UNFILLED), or a deposit above what the trade needed (EXCESS). It links to the C2 deposit or deposits, and 21010 is relieved at their book rate. Settyl posts Dr 13012 / Cr 10130 (HOLDER = CLIENT) and Stabyl Payments Dr 21010 / Cr 13013, both at book rate, with the difference to 79010.\n\nA fee can be kept in cancellation_fee_ngn. On CANCELLED it's the fee the client agreed to when it cancelled; if you leave it out, it's the console's cancellation fee under OTC charges, capped at what's open, and 0 waives it. On UNFILLED it's the lock's customer fee that no fill took (send amount_ngn 0 for a fee-only C2R). The fee posts Dr 21010 / Cr 40120 and needs a ROUTE. An EXCESS refund keeps no fee. Unless remit_fee = false, the fee also leaves Settyl's client account for 10210 in the same journal, as C4 does for the margin, so the client-funds test still passes. Settyl pays KongaPay's payout fee on the refund from 10131 and recharges it to Stabyl Payments, as on A1.",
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
      "The beneficiary's bank rejects or returns a USD payout (A4–A5, B2). 21020 opens again, against wherever the money came back to. On route A that's Dr 10330 Bridge (variant BANK: 10450, Stabyl Payments' deposit account at Augustus; variant LP: 11510, because the LP owes it again). On B-direct it's Dr 11510 (the LP owes it again), on B-via Dr 10350 IFX, and on B-Inc it runs through Stabyl, Inc. (Dr 10510 Mercury / Cr 13012, with Stabyl Payments Dr 13015). Rail fees already paid stay in cost. Bridge's wire-return fee ($50, or return_fee_usd) is accrued Dr 50130 / Cr 20120. Augustus charges USD 30 for a returned ACH payment (payment_rail ACH; return_fee_usd overrides it), debited from the account: Dr 50110 / Cr 10450. R2 then pays the money out again, either to the beneficiary with corrected details or back to the client. route, variant and lp_code come from the trade's C3 if you leave them out. On NGN-EUR and NGN-GBP (B-direct only) the payout account is 21022 or 21023 and the LP's is 11511 or 11512, in that currency.",
    entities: ["STABYL-PAY", "STABYL-INC"],
    required: ["usd_amount", "route"],
    sample: { trade_id: "TRD-20261208-0051", usd_amount: 6896.55, route: "A", corridor: "NGN-USD", beneficiary: "Shenzhen Parts Co.", reason: "Beneficiary account closed" },
    build(p, ctx) {
      const usd = r2(num(p.usd_amount));
      const { rail, documents, memo } = payoutLeg(p, usd, "returned", p.reason ? `Payout returned: ${p.reason}` : "Payout returned", 0, ctx);
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor, ROUTE: p.route, RAIL: rail },
        documents,
        memo: memo?.length ? { title: "Bridge GBP return: exchange", rows: memo } : null,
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
      "Pays out the USD that came back at R1, either to the beneficiary with corrected details (payee BENEFICIARY) or back to the client in USD (payee CLIENT). It posts Dr 21020 / Cr the account it's paid from: on route A that's 10330 (variant BANK 10450 with Schedule A's fee for payment_rail, FEDWIRE by default, to 50110; variant LP 11510 with its fee to 50120 against 21510), on B-direct 11510 (the LP pays it), on B-via 10350, and on B-Inc Stabyl, Inc.'s Mercury (Dr 13012 / Cr 10510, with Stabyl Payments Cr 13015).\n\nA rail fee posts as it did on the first payout. Bridge accrues its payment_rail fee from the order form (Dr 50130 / Cr 20120; fee_usd overrides it). An LP's goes to 50120 against 21510 and IFX's to 50110 (fee_usd). Stabyl, Inc. recharges Mercury's fee at cost (Stabyl, Inc. Dr 13011 / Cr 10510, and Stabyl Payments Dr 50110 RAIL = MERCURY / Cr 13016), using fee_usd, else mercury_fee_usd, else the console's fee. A returned payout can only go out again in USD; it can't be converted back to naira. On NGN-EUR and NGN-GBP (B-direct only) it pays from 21022 or 21023 through the LP's 11511 or 11512, in that currency.",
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
        memo: memo?.length ? { title: isBridgeFx(p) ? "Bridge GBP payout: exchange" : "Mercury fee", rows: memo } : null,
        headline: { amount: usd, currency: "USD", counterparty: payee === "CLIENT" ? p.client_name || p.client_id || "Client" : p.beneficiary },
      };
    },
  },

  // ─────────────────────────── BRIDGE FEES ───────────────────────────
  // Bridge bills monthly in arrears. Transactions accrue their fee to 20120 (A4–A5, W2, R1, R2,
  // D6); the invoice (BI) moves the month to 20110 AP and trues up; Bridge debits it from 10330
  // (BP); the monthly minimum's shortfall is accrued at month end (BM) and re-measured by BI.
  {
    code: "otc.bridge_invoice",
    step: "BI",
    product: "OTC",
    title: "Bridge monthly invoice (true-up of the accrued fees)",
    description:
      "Bridge's invoice for a billing month. It posts Dr 20120 the fees accrued for the month (accrued_usd, which the server works out from the month's A4–A5, W2, R1, R2 and D6) / Cr 20110 AP the invoice total. The difference is the month's true-up to 50130. The month's minimum-fee accrual (BM) is re-measured against the invoice. It stays a liability while Bridge hasn't billed or waived it, it's released when the invoice bills it, and it's reversed to 50130 with release_minimum: true once Bridge confirms a waiver. Key the invoice lines exactly as printed: [{ name, qty, rate, amount }]. They have to add up to the total. The invoice reconciliation (Statements → Bridge invoices) checks each line against the transaction history and the order form.",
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
        lines.push(L("20120", "D", "USD", minAccrued, {}, `Minimum fee for ${inv.period} waived by Bridge`), L("50130", "C", "USD", minAccrued, { RAIL: "BRIDGE", ...dims }, `Minimum fee for ${inv.period} waived – accrual reversed`, { commitment_usd: -minAccrued }));
        minimumNote = `Waived: accrual of ${minAccrued.toFixed(2)} reversed`;
      } else {
        // Keep the shortfall the invoice leaves (minimum − invoice) accrued: re-measure the BM accrual
        const target = r2(Math.max(0, minimum - inv.total));
        const adj = r2(target - minAccrued);
        if (adj > 0) lines.push(L("50130", "D", "USD", adj, { RAIL: "BRIDGE", ...dims }, `Minimum fee shortfall for ${inv.period}: ${minimum.toFixed(2)} − invoice ${inv.total.toFixed(2)}`, { commitment_usd: adj }), L("20120", "C", "USD", adj, {}, `Minimum fee shortfall accrued (${inv.period})`));
        if (adj < 0) lines.push(L("20120", "D", "USD", -adj, {}, `Minimum fee shortfall re-measured (${inv.period})`), L("50130", "C", "USD", -adj, { RAIL: "BRIDGE", ...dims }, `Minimum fee shortfall re-measured: ${minimum.toFixed(2)} − invoice ${inv.total.toFixed(2)}`, { commitment_usd: adj }));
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
        // The minimum's part of the net line (debit positive), so the route-margin control can keep the
        // commitment apart from the invoice's fee true-up
        const commitment = r2(cost.reduce((s, l) => s + num(l.commitment_usd), 0));
        lines.splice(0, lines.length, ...lines.filter((l) => l.account !== "50130"));
        if (net) lines.push(L("50130", net > 0 ? "D" : "C", "USD", Math.abs(net), { RAIL: "BRIDGE", ...dims }, desc.length > 250 ? `Bridge ${inv.invoice_no}: true-up and minimum re-measured (net)` : desc, commitment ? { commitment_usd: commitment } : {}));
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
    description: "Bridge collects its invoice from Stabyl's own USD at Bridge: Dr 20110 AP / Cr 10330 (OWN). amount_usd defaults to the invoice total from its BI. Send the invoice number as external_id so the Bridge statement line matches it.",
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
      "At month end, the order form's monthly minimum less the month's Bridge fees is a contractual liability (IAS 37), whether or not Bridge bills it: Dr 50130 / Cr 20120. The minimum is pro-rated across amendments: $12,500 to 12 Oct 2026 and $20,000 from 13 Oct. The server sets fees_usd: the month's invoice total if its BI is staged, otherwise the fees accrued for the month. The shortfall is split across every route and corridor active in the month by its USD volume (as C5 is split by principal): left out, the server sends allocations: [{ route, corridor, usd_volume }] from the month's C3s. Send [{ route, corridor, amount_usd }] to set the split yourself. With no trade in the month it all goes to route A. The month's BI re-measures it against the invoice.",
    entities: ["STABYL-PAY"],
    required: ["period"],
    sample: { period: "2026-11", fees_usd: 955.7, route: "A", corridor: "NGN-USD" },
    build(p, ctx) {
      if (!/^\d{4}-\d{2}$/.test(String(p.period || ""))) throw new Error("period must be YYYY-MM");
      const minimum = r2(num(p.minimum_usd, bridgeMinimumFor(p.period, bridgeScheduleOf(ctx))));
      const fees = r2(num(p.fees_usd));
      const shortfall = r2(Math.max(0, minimum - fees));
      if (!(shortfall > 0)) throw new Error(`No shortfall for ${p.period}: fees ${fees.toFixed(2)} are at or above the minimum ${minimum.toFixed(2)}`);
      // By the month's USD volume on each route and corridor (usd_volume, which the server works out
      // from the month's C3s when allocations is left out), as C5 is split by principal; or in USD
      const given = Array.isArray(p.allocations) && p.allocations.length ? p.allocations : null;
      const weighted = given && given.every((a) => a.usd_volume !== undefined && a.amount_usd === undefined);
      const rows = weighted ? splitByWeight(given, shortfall, "usd_volume") : given ? given.map((a) => ({ route: a.route, corridor: a.corridor, amount: r2(num(a.amount_usd)) })) : [{ route: p.route || "A", corridor: p.corridor || "NGN-USD", amount: shortfall }];
      const total = r2(rows.reduce((s, a) => s + a.amount, 0));
      if (Math.abs(total - shortfall) > 0.005) throw new Error(`allocations total ${total.toFixed(2)}, not the shortfall ${shortfall.toFixed(2)}`);
      const monthEnd = new Date(Date.UTC(Number(p.period.slice(0, 4)), Number(p.period.slice(5, 7)), 0)).toISOString().slice(0, 10);
      return {
        common: { PRODUCT: "OTC", RAIL: "BRIDGE" },
        documents: [
          {
            company: "STABYL-PAY",
            lines: [
              ...rows.map((a) => L("50130", "D", "USD", a.amount, { ROUTE: a.route, CORRIDOR: a.corridor }, `Bridge minimum fee shortfall ${p.period}${rows.length > 1 ? ` – ${a.route} ${a.corridor}` : ""}`, { commitment_usd: a.amount })),
              L("20120", "C", "USD", shortfall, {}, `Bridge minimum fee shortfall accrued (${p.period})`),
            ],
          },
        ],
        warnings: ctx.valueDate !== monthEnd ? [`A minimum-fee accrual for ${p.period} normally posts on ${monthEnd}`] : [],
        headline: { amount: shortfall, currency: "USD", counterparty: "Bridge" },
        memo: { title: `Bridge minimum ${p.period}`, rows: [["Minimum for the month", minimum, "USD"], ["Fees for the month", fees, "USD"], ["Shortfall accrued", shortfall, "USD"], ...(rows.length > 1 ? rows.map((a) => [`${a.route} ${a.corridor}${weighted ? " (by USD volume)" : ""}`, a.amount, "USD"]) : [])] },
      };
    },
  },

  // ─────────────────────── AUGUSTUS NATIONAL BANK (month end) ───────────────────────
  // Schedule A and the GBTC's deposit terms (augustusFees.js). Augustus debits its fees from, and
  // credits interest to, Stabyl Payments' own deposit account (10450), so each posts as paid.
  {
    code: "augustus.platform_fee",
    step: "AU1",
    product: "TREASURY",
    title: "Augustus platform fee for the month",
    description:
      "Augustus's platform fee (Schedule A: USD 30,000 a month for the platform, the Stablecoin Wallet Account, the dashboard and the API) falls due from the month after production approval (augustusFeesDueFrom on the console, or fees_due_from) and is waived for the first three months. After that the deposit tier for the month (by the previous month's average Aggregate Daily Balance, prior_avg_adb_usd) takes 50% off from USD 5M, unless a minimum-balance notice has removed discounts (discounts_removed). Augustus debits it from the account: Dr 61030 Banking Platform Fees (RAIL = AUGUSTUS) / Cr 10450. fee_usd, from the statement, overrides the figure. A waived or not-yet-due month has nothing to post.",
    entities: ["STABYL-PAY"],
    required: ["period"],
    sample: { period: "2027-07", fees_due_from: "2027-02", prior_avg_adb_usd: 6500000 },
    sampleDate: "2027-07-31",
    build(p, ctx) {
      if (!/^\d{4}-\d{2}$/.test(String(p.period || ""))) throw new Error("period must be YYYY-MM");
      const sched = augustusScheduleOf(ctx);
      const t = augustusTermsOn(`${p.period}-01`, sched);
      const tier = depositTierFor(num(p.prior_avg_adb_usd), t);
      const dueFrom = p.fees_due_from || chargesOf(ctx).augustusFeesDueFrom;
      const f = platformFeeFor(p.period, { dueFrom, tier, discountsRemoved: p.discounts_removed === true || String(p.discounts_removed).toLowerCase() === "true" }, sched);
      const given = p.fee_usd !== undefined && p.fee_usd !== null && p.fee_usd !== "";
      const total = given ? r2(num(p.fee_usd)) : f.total;
      if (!(total > 0)) throw new Error(`No Augustus platform fee to post for ${p.period}: ${f.note}`);
      return {
        common: { PRODUCT: "TREASURY", RAIL: "AUGUSTUS" },
        documents: [{ company: "STABYL-PAY", lines: [L("61030", "D", "USD", total, {}, `Augustus platform fee ${p.period}`, AUGUSTUS_FEE), L("10450", "C", "USD", total, { HOLDER: "OWN" }, `Augustus platform fee ${p.period} (debited)`)] }],
        headline: { amount: total, currency: "USD", counterparty: "Augustus" },
        memo: { title: `Augustus platform fee ${p.period}`, rows: [["Platform fee", f.gross, "USD"], [`Deposit tier from USD ${num(tier.fromUsd)}: discount`, -f.discount, "USD"], ["Fee (Schedule A)", f.total, "USD"], ...(given ? [["Posted from the statement (fee_usd)", total, "USD"]] : [])] },
        warnings: [...augustusWarnings(ctx, "the platform fee"), ...(given && Math.abs(total - f.total) > 0.005 ? [`The statement's fee ${total.toFixed(2)} differs from Schedule A's ${f.total.toFixed(2)} (${f.note})`] : [])],
      };
    },
  },
  {
    code: "augustus.interest",
    step: "AU2",
    product: "TREASURY",
    title: "Augustus interest credited for the month",
    description:
      "Augustus pays interest on the Aggregate Daily Balance (ADB: the collected balances of 10450 and 10451 at the end of each day) at the Client Rate: the lesser of the deposit tier's yield participation × EFFR and EFFR − 0.25%, never below zero (GBTC 2.5). It accrues daily on an actual/360 basis without compounding, a day's amount rounded down to the cent, and is credited monthly in arrears: Dr 10450 / Cr 40330 Treasury Revenue – Deposit Interest (RAIL = AUGUSTUS). The tier comes from the previous month's average ADB (prior_avg_adb_usd). Send effr_pct (or effr_by_day, a rate per date); the server fills adb_by_day from the ledger when it's left out. stop_from, the date of a minimum-balance notice, stops it. interest_usd, from the statement, overrides the figure. The share earned on client balances in 10451 stays in revenue until safeguarding (D16) decides who it belongs to.",
    entities: ["STABYL-PAY"],
    required: ["period"],
    sample: { period: "2027-07", effr_pct: 4.33, prior_avg_adb_usd: 6500000, adb_by_day: { "2027-07-01": 6400000, "2027-07-15": 6600000 } },
    sampleDate: "2027-07-31",
    build(p, ctx) {
      if (!/^\d{4}-\d{2}$/.test(String(p.period || ""))) throw new Error("period must be YYYY-MM");
      const t = augustusTermsOn(`${p.period}-01`, augustusScheduleOf(ctx));
      const tier = depositTierFor(num(p.prior_avg_adb_usd), t);
      if (p.effr_pct === undefined && !p.effr_by_day && p.interest_usd === undefined) throw new Error("Send effr_pct or effr_by_day (EFFR, % a year), or interest_usd from the statement");
      // A balance given only for some days carries forward to the next given day (the ledger's way)
      const given = p.adb_by_day && typeof p.adb_by_day === "object" ? p.adb_by_day : {};
      const filled = {};
      let last = 0;
      const days = new Date(Date.UTC(Number(p.period.slice(0, 4)), Number(p.period.slice(5, 7)), 0)).getUTCDate();
      for (let d = 1; d <= days; d++) {
        const date = `${p.period}-${String(d).padStart(2, "0")}`;
        if (given[date] !== undefined) last = num(given[date]);
        filled[date] = last;
      }
      const m = monthInterest(p.period, { adbByDay: filled, effrByDay: p.effr_by_day || {}, effrPct: p.effr_pct === undefined ? undefined : num(p.effr_pct), tier, spreadPct: num(t.clientRateSpreadPct, 0.25), stopFrom: p.stop_from || null });
      const stated = p.interest_usd !== undefined && p.interest_usd !== null && p.interest_usd !== "";
      const total = stated ? r2(num(p.interest_usd)) : m.total;
      if (!(total > 0)) throw new Error(`No Augustus interest for ${p.period}: the Client Rate is zero at tier ${num(tier.yieldParticipationPct)}% of EFFR, or the balance is nil`);
      const rates = [...new Set(m.days.map((x) => x.rate))];
      return {
        common: { PRODUCT: "TREASURY", RAIL: "AUGUSTUS" },
        documents: [{ company: "STABYL-PAY", lines: [L("10450", "D", "USD", total, { HOLDER: "OWN" }, `Augustus interest ${p.period}`), L("40330", "C", "USD", total, {}, `Augustus interest ${p.period}`)] }],
        headline: { amount: total, currency: "USD", counterparty: "Augustus" },
        memo: {
          title: `Augustus interest ${p.period} (actual/360)`,
          rows: [["Average ADB", m.average_adb, "USD"], [`Yield participation (tier from USD ${num(tier.fromUsd)})`, num(tier.yieldParticipationPct), "%"], [`Client Rate${rates.length > 1 ? " (varies by day)" : ""}`, rates[rates.length - 1] ?? 0, "%"], ["Interest (GBTC 2.5)", m.total, "USD"], ...(stated ? [["Posted from the statement (interest_usd)", total, "USD"]] : [])],
        },
        warnings: [...augustusWarnings(ctx, "the interest"), ...(stated && Math.abs(total - m.total) > 0.01 ? [`The statement's interest ${total.toFixed(2)} differs from the Client Rate's ${m.total.toFixed(2)}`] : [])],
      };
    },
  },
  {
    code: "augustus.txn_fee_discount",
    step: "AU3",
    product: "TREASURY",
    title: "Augustus month-end transaction-fee discount",
    description:
      "At month end Augustus takes the deposit tier's discount (5% from an average ADB of USD 5M, 10% from 25M, 15% from 50M, by the previous month: prior_avg_adb_usd) off the month's rail and conversion fees, ACH returns included, and credits it back: Dr 10450 / Cr 50110 (the rail-fee share) and Cr 50130 (the conversion share), RAIL = AUGUSTUS. The server fills rail_fees_usd and conversion_fees_usd from the month's Augustus fee lines when they're left out. discount_usd, from the statement, overrides the figure; discounts_removed (a minimum-balance notice) means none.",
    entities: ["STABYL-PAY"],
    required: ["period"],
    sample: { period: "2027-07", prior_avg_adb_usd: 6500000, rail_fees_usd: 480, conversion_fees_usd: 2100 },
    sampleDate: "2027-07-31",
    build(p, ctx) {
      if (!/^\d{4}-\d{2}$/.test(String(p.period || ""))) throw new Error("period must be YYYY-MM");
      if (p.discounts_removed === true || String(p.discounts_removed).toLowerCase() === "true") throw new Error("Discounts are removed by a minimum-balance notice (GBTC 5.5): nothing to credit");
      const t = augustusTermsOn(`${p.period}-01`, augustusScheduleOf(ctx));
      const tier = depositTierFor(num(p.prior_avg_adb_usd), t);
      const railFees = r2(num(p.rail_fees_usd)), convFees = r2(num(p.conversion_fees_usd));
      const pctOff = num(tier.txnDiscountPct);
      const calc = r2(((railFees + convFees) * pctOff) / 100);
      const stated = p.discount_usd !== undefined && p.discount_usd !== null && p.discount_usd !== "";
      const total = stated ? r2(num(p.discount_usd)) : calc;
      if (!(total > 0)) throw new Error(`No Augustus transaction-fee discount for ${p.period}: ${pctOff ? "no fees in the month" : "the deposit tier has no discount"}`);
      const base = railFees + convFees;
      const railPart = base > 0 ? r2((total * railFees) / base) : total;
      const convPart = r2(total - railPart);
      const lines = [L("10450", "D", "USD", total, { HOLDER: "OWN" }, `Augustus fee discount ${p.period}`)];
      if (railPart > 0) lines.push(L("50110", "C", "USD", railPart, {}, `Augustus rail-fee discount ${p.period} (${pctOff}%)`, AUGUSTUS_FEE));
      if (convPart > 0) lines.push(L("50130", "C", "USD", convPart, {}, `Augustus conversion-fee discount ${p.period} (${pctOff}%)`, AUGUSTUS_FEE));
      return {
        common: { PRODUCT: "TREASURY", RAIL: "AUGUSTUS" },
        documents: [{ company: "STABYL-PAY", lines }],
        headline: { amount: total, currency: "USD", counterparty: "Augustus" },
        memo: { title: `Augustus fee discount ${p.period}`, rows: [["Rail fees in the month", railFees, "USD"], ["Conversion fees in the month", convFees, "USD"], [`Deposit tier discount (from USD ${num(tier.fromUsd)})`, pctOff, "%"], ["Discount (Schedule A)", calc, "USD"], ...(stated ? [["Posted from the statement (discount_usd)", total, "USD"]] : [])] },
        warnings: augustusWarnings(ctx, "the discount"),
      };
    },
  },
  {
    code: "augustus.fbo_account_fees",
    step: "AU4",
    product: "TREASURY",
    title: "Augustus FBO programme account fees for the month",
    description:
      "Augustus's FBO programme charges USD 2 for each client virtual account opened (accounts_opened) and USD 1 a month for each open at month end (accounts_open), debited from Stabyl Payments' own deposit account: Dr 50110 (RAIL = AUGUSTUS) / Cr 10450. The USD 10,000 implementation fee is waived (both parties signed before 31 Oct 2026). fee_usd, from the statement, overrides the figure.",
    entities: ["STABYL-PAY"],
    required: ["period"],
    sample: { period: "2027-07", accounts_opened: 12, accounts_open: 140 },
    sampleDate: "2027-07-31",
    build(p, ctx) {
      if (!/^\d{4}-\d{2}$/.test(String(p.period || ""))) throw new Error("period must be YYYY-MM");
      const f = fboAccountFeesFor(p.period, { opened: num(p.accounts_opened), openAtMonthEnd: num(p.accounts_open) }, augustusScheduleOf(ctx));
      const stated = p.fee_usd !== undefined && p.fee_usd !== null && p.fee_usd !== "";
      const total = stated ? r2(num(p.fee_usd)) : f.total;
      if (!(total > 0)) throw new Error(`No Augustus FBO account fees for ${p.period}: no accounts opened or open`);
      return {
        common: { PRODUCT: "TREASURY", RAIL: "AUGUSTUS" },
        documents: [{ company: "STABYL-PAY", lines: [L("50110", "D", "USD", total, {}, `Augustus FBO account fees ${p.period}`, AUGUSTUS_FEE), L("10450", "C", "USD", total, { HOLDER: "OWN" }, `Augustus FBO account fees ${p.period} (debited)`)] }],
        headline: { amount: total, currency: "USD", counterparty: "Augustus" },
        memo: { title: `Augustus FBO account fees ${p.period}`, rows: [["Issuance", f.issuance, "USD"], ["Maintenance", f.maintenance, "USD"], ...(stated ? [["Posted from the statement (fee_usd)", total, "USD"]] : [])] },
        warnings: augustusWarnings(ctx, "the account fees"),
      };
    },
  },

  // ─────────────────────────── STABYL PRO ───────────────────────────
  {
    code: "pro.ngn_deposit",
    step: "D1",
    product: "PRO",
    title: "Client NGN deposit (KongaPay virtual account)",
    description: "The client pays naira into its own KongaPay virtual account, held in Stabyl Payments' name. The money is client money and the balance is a client liability. TigerBeetle keeps the detail per client.",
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
    title: "Client USD deposit (Bridge, or the Augustus FBO programme)",
    description: "The client pays USD in through Bridge (live since Nov 2026): Dr 10330 (CLIENT) / Cr 21110 (ASSET = USD). If it came through a Bridge virtual account (virtual_account: true), Bridge's virtual-account fee (0.10%) and rail fee (payment_rail, FedNow $0.50 by default) are accrued: Dr 50130 / Cr 20120. With account AUGUSTUS the client pays into its virtual account in Augustus's For-Benefit-Of programme (Schedule B): Dr 10451 (CLIENT) / Cr 21110. Augustus's incoming rail fee (Schedule A by payment_rail, FEDWIRE USD 15 by default; fee_usd overrides it) is Stabyl's cost, debited from Stabyl Payments' own deposit account: Dr 50110 (RAIL = AUGUSTUS) / Cr 10450. Client money must never go to 10450 (GBTC 1.5). Until Augustus has its final approval, AUGUSTUS warns.",
    entities: ["STABYL-PAY"],
    required: ["amount_usd"],
    sample: { client_id: "CL-2214", client_name: "Harbor Freight Imports", amount_usd: 50000, account: "BRIDGE" },
    build(p, ctx) {
      const via = String(p.account || "BRIDGE").toUpperCase();
      if (!["BRIDGE", "AUGUSTUS"].includes(via)) throw new Error(`account must be BRIDGE or AUGUSTUS, not ${p.account}`);
      const acct = via === "AUGUSTUS" ? "10451" : "10330";
      const amt = num(p.amount_usd);
      if (via === "BRIDGE" && p.payment_rail && !BRIDGE_RAILS.includes(String(p.payment_rail).toUpperCase())) throw new Error(`payment_rail must be ${BRIDGE_RAILS.join(", ")} through Bridge, not ${p.payment_rail}`);
      const aug = via === "AUGUSTUS" ? augustusFee(p, ctx, { kind: "RAIL_IN", rail: augustusRailOf(p), usd: amt }) : null;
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
              ...(aug?.total > 0 ? [L("50110", "D", "USD", aug.total, { RAIL: "AUGUSTUS" }, "Augustus incoming rail fee", AUGUSTUS_FEE), L("10450", "C", "USD", aug.total, { HOLDER: "OWN" }, "Augustus fee (debited from Stabyl's own account)")] : []),
            ],
          },
        ],
        ...(fee ? { memo: { title: "Bridge fee (accrued, invoiced monthly)", rows: [...feeMemo(fee), ["Fee accrued (50130)", fee.total, "USD"]] } } : {}),
        ...(aug ? { memo: { title: "Augustus fee (Schedule A, debited from 10450)", rows: [...aug.parts.map(([k, v]) => [k, v, "USD"]), ["Fee charged (50110)", aug.total, "USD"]] } } : {}),
        warnings: via === "AUGUSTUS" ? augustusWarnings(ctx, "the deposit") : [],
        headline: { amount: amt, currency: "USD", counterparty: p.client_name || p.client_id },
      };
    },
  },
  {
    code: "pro.stablecoin_deposit",
    step: "D3",
    product: "PRO",
    title: "Client stablecoin deposit (DFNS)",
    description: "The client sends USDT, USDC or OUSD to its DFNS deposit address. Chainalysis screens it, then it's swept to the hot wallet: Dr the wallet (CLIENT, WALLET = HOT) / Cr 21110. treasury_amount of it goes on to the treasury wallet (Dr the wallet, TREASURY / Cr the wallet, HOT), and it's still client money there. Stabyl pays the sweep gas. cNGN comes in as CD1–CD2 instead, which charges its deposit fee.",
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
    description: "A collection into Stabyl Payments' Multigate virtual account, credited to the client in full: Dr 10440 / Cr 21110. Multigate's pay-in fee is Stabyl's cost: Dr 50170 / Cr 10440, paid from Stabyl's own money in the account (HOLDER = OWN). The fee is the console's Multigate pay-in rate (by default GHS 0.3% and XOF 0.25% of the gross) unless you send payin_fee. An optional client deposit_fee posts Dr 21110 / Cr 40220, and it stays in client money until the fee sweep (T3).",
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
    title: "Client USD on-ramped (Bridge, or an Augustus FBO virtual account)",
    description:
      "This is how a Stabyl Pro client's USD comes in; the OTC desk has no USD-NGN corridor. The client pays USD into its Bridge virtual account, and Bridge converts it to USDC, USDT or OUSD (asset), keeping Stabyl's developer fee. The client can then sell the coin for naira on the order book (T1) and withdraw the naira (W1).\n\nThe coin credited is client money: Dr 10322, 10321 or 10323 (CLIENT) / Cr 21110. The developer fee is Stabyl's revenue: Dr the wallet (OWN) / Cr 40260. Bridge's fee is accrued, with its total Dr 50130 in one line and Cr 20120 split by the Bridge invoice line: the virtual-account fee (Virtual Account Volume Fee, 0.10% of the deposit), the rail fee (FedNow $0.50: Bridge's virtual accounts take FEDNOW only, and any other payment_rail is refused) and orchestration (Orchestration Volume Fee %: 0.05% on USDC or USDT from 13 Oct 2026, and 0.5% on OUSD capped at $0.01). Send bridge_fee_usd to post it in one line instead. Every line carries CORRIDOR = USD-NGN.\n\nWith provider AUGUSTUS the client pays USD into its virtual account in Augustus's For-Benefit-Of programme and Augustus on-ramps it to USDC (the only coin it converts), delivered to the DFNS wallet: Dr 10322 (CLIENT) / Cr 21110, and the developer fee Dr 10322 (OWN) / Cr 40260, as through Bridge. Augustus debits its fees from Stabyl Payments' own deposit account, so they post as paid, RAIL = AUGUSTUS: the on-ramp fee from Schedule A (the same tiers as the off-ramp on the month's conversion volume, minimum USD 5) Dr 50130 / Cr 10450, and the incoming rail fee for payment_rail (FEDWIRE by default) Dr 50110 / Cr 10450. fee_usd overrides the two together; mtd_volume_usd the month's volume. Until Augustus has its final approval, AUGUSTUS warns.",
    entities: ["STABYL-PAY"],
    required: ["usd_deposited"],
    sample: { client_id: "CL-2230", client_name: "Swift Harbour Logistics", provider: "BRIDGE", usd_deposited: 23526, asset: "USDC", amount_credited: 23490.71, developer_fee: 35.29, payment_rail: "FEDNOW", va_reference: "VA-ONR-1C9D0DC5" },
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
      const provider = String(p.provider || "BRIDGE").toUpperCase();
      if (!["BRIDGE", "AUGUSTUS"].includes(provider)) throw new Error(`provider must be BRIDGE or AUGUSTUS, not ${p.provider}`);
      if (provider === "AUGUSTUS") return augustusOnramp(p, ctx, { usd, asset, wallet, credited, devFee });
      // Bridge's virtual accounts take the client's USD by FedNow only
      const rail = String(p.payment_rail || "FEDNOW").toUpperCase();
      if (rail !== "FEDNOW") throw new Error(`Through Bridge, D6 takes the deposit by FEDNOW only (payment_rail ${p.payment_rail}); send provider AUGUSTUS for another rail`);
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
          title: "USD on-ramp economics",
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
      "Orders match and settle at once. trade_date is the day they matched (leave it empty for today). The buyer gets base_amount of base_asset and pays base_amount × quote_rate (quote per base) of quote_asset; a platform can send quote_amount instead. Each match moves the two clients' balances on 21110, with CUSTOMER on each line.\n\nEach external side pays a trading fee on the asset it receives: Dr 21110 / Cr 40210 (COUNTERPARTY EXTERNAL, or LP). The rate is the client's own (set under Clients) or the console's default of 5 bps, and the server fills buyer_fee and seller_fee unless you send them. The OTC desk and Atrium, the market maker, pay none. COUNTERPARTY comes from the two sides: DESK, else ATRIUM, else LP, else EXTERNAL.\n\nA buyer_id or seller_id of DESK is the OTC desk, which trades on the exchange as maker and taker. Its own side is booked by its OTC step (A2 or C3R, linked by otc_trade_id), so only the client opposite it posts here, against client money.\n\ncredit_side (buyer or seller) makes it a credit-backed order. The credit client needs the privilege (under Clients) and room in its USD limit. What it owes goes to Dr 11710 instead of its balance, and the asset it gets is reserved, so it can't be withdrawn, until the client pays (T4). If it doesn't pay within the credit terms (48 hours), Stabyl closes it out at spot (T5).",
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
                  ...(p.due_at ? [["Due by (then closed out at spot, T5)", p.due_at, ""]] : []),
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
    description: "Trading fees that weren't charged on a match. Each match (T1) now books its own fees at each external client's rate, so send here only what the TigerBeetle revenue account took outside a T1, by asset. The console warns if the day's T1 matches already booked fees in that asset. Fees on the desk's side are internal and Atrium pays none, so don't send either.",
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
    description: "Moves Stabyl's fees out of client money (daily, P6): naira to 10210, USD to 10220 and stablecoins to the DFNS revenue wallet 10411. GHS and XOF don't have an own account yet, so their fees move from CLIENT to OWN inside 10440. client_account picks a different client-money account for the asset (10451 for client USD in the Augustus FBO programme). amount is optional. Leave it out and the platform sweeps what's left (the client-funds surplus less the sweeps already staged); if you send it, it can't be more than that.",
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
    code: "pro.credit_trade_funded",
    step: "T4",
    product: "PRO",
    title: "Credit client pays",
    description: "The credit client pays for its trade. With funded_from EXTERNAL, new money comes in: Dr the asset's client-money account (HOLDER = CLIENT) / Cr 11710. client_account picks a different client-money account for the asset (10451 for client USD into the Augustus FBO programme). With funded_from BALANCE, the client pays from what it already holds on Stabyl Pro: Dr 21110 (the client, in the asset) / Cr 11710. No money moves; the client money it held now backs the counterparty's credit, and the console checks the balance first. 11710 is relieved at its carrying value, and any rate move since the trade goes to 79010.",
    entities: ["STABYL-PAY"],
    required: ["trade_ref", "asset", "amount"],
    sample: { trade_ref: "PRO-CR-88301", client_id: "CL-2290", client_name: "Atrium Markets", asset: "NGN", amount: 14500000, funded_from: "EXTERNAL" },
    build(p, ctx) {
      const amt = r2(num(p.amount));
      const fromBalance = String(p.funded_from || "EXTERNAL").toUpperCase() === "BALANCE";
      const acct = fromBalance ? "21110" : clientMoneyAccount(p.asset, p.client_account);
      const open = openReceivable(ctx, "11710", p.asset);
      if (fromBalance && p.client_account) throw new Error("client_account is for new funds: funded_from BALANCE takes the client's balance on 21110");
      return {
        documentNo: stepDocNo(p, "T4"),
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
    step: "T5",
    product: "PRO",
    title: "Unpaid credit trade closed out (Stabyl steps in at spot)",
    description: "A credit-backed T1 that's past its credit terms (48 hours). Stabyl closes it out with a replacement trade: what the client owes (the asset and amount, taken from the trade) is traded at execution_rate (quote per base) with another client, which can be Atrium (counterparty_id). That client pays its usual trading fee.\n\nThe defaulting client's trading fee on the original match is reversed (Dr 40210 / Cr 21110), so its reserve is whole. The whole reserve goes from its balance to 21120 Credit Close-out Clearing, the replacement trade's cost (sold_amount) is paid to the counterparty out of 21120, and 11710 clears at its carrying value (the rate move to 79010). Whatever is left on 21120 is the close-out gain or loss (79040), moved between client money and own funds.\n\nThe default fee (default_fee_pct of what's unpaid, set under Settings) is converted at execution_rate into the reserved asset and comes off the client's balance: Dr 21110 / Cr 40270. The server fills in the rest from the trade.",
    entities: ["STABYL-PAY"],
    required: ["trade_ref"],
    sample: { trade_ref: "PRO-TB-5512017", counterparty_id: "CL-2201", client_id: "CL-2291", client_name: "Meridian Liquidity", asset: "USDT", amount: 5000, execution_rate: 1450, reserved_asset: "NGN", credit_side: "seller", reserved_left: 7246375, reversed_fee: 3625 },
    build(p, ctx) {
      return { ...closeoutAtSpot(p, ctx), documentNo: stepDocNo(p, "T5") };
    },
  },
  {
    code: "pro.ngn_withdrawal",
    step: "W1",
    product: "PRO",
    title: "Client NGN withdrawal (KongaPay)",
    description: "Paid out from KongaPay after the name match and the maker-checker approval. KongaPay takes NGN 50 at source (NGN 250 from 1 Jan 2027); Stabyl recovers it and keeps its own NGN fee. Gross or net presentation is still open (P1).",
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
      "Paid out through Bridge: Dr 21110 (USD) / Cr 10330 (CLIENT). Bridge bills its fee monthly, so it's accrued: Dr 50130 / Cr 20120, at the order form's fee for the payment_rail on the value date (WIRE $10, SWIFT 0.05% + $20, ACH or FPS $0.50). Orchestration applies only when source_asset isn't USD, and there's none on OUSD. bridge_fee_usd overrides the fee. Whether clients pay it is still open (P7). If they do, client_charge_usd posts Dr 21110 / Cr 40240 and moves that much of 10330 from CLIENT to OWN, which is where Bridge's invoice is debited from.",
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
    description: "Paid from the hot wallet to a whitelisted wallet. The client pays the mark-to-market charge (Rebalancing revenue, 40610) and the network fee (40240). Stabyl pays the gas on-chain.",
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
    description: "Paid out from the Multigate virtual account: Dr 21110 / Cr 10440. Multigate's payout fee is Stabyl's cost: Dr 50110 / Cr 10440, from Stabyl's own money in the account (HOLDER = OWN). It's the console's fee (by default GHS 10 and XOF 1,100) unless you send payout_fee.",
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
      "Accrues the month's Open Standard marketing fee from the daily accrual data in the portal or the rewards API (T4). amount_usd is the fee net of Open Standard's programme fee (T2: net). With presentation GROSS and programme_fee_usd, 40310 takes the gross fee and the programme fee goes to 50310. Either way, 11610 carries the net amount Open Standard will pay.",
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
      "The fee arrives in the rewards wallet (10326) and settles the receivable at fair value on the receipt date. A difference in quantity from accrued_usd is a revenue true-up (40310). A difference in value, when OUSD isn't worth $1, is FX (79010). If the statement was already trued up (OS4), send the trued-up amount as accrued_usd.",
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
      "The monthly statement doesn't match the accrual. This posts the difference in quantity in the month the statement arrives: Dr or Cr 11610 / 40310. Then post the receipt (OS3) with accrued_usd = statement_usd.",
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
    description: "Moves OUSD out of the rewards wallet (10326) into the DFNS treasury wallets (10323, the default) or the Bridge wallets (10325). Gas goes to 50140. Both wallets are Stabyl's own (HOLDER = OWN).",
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
      "Moves treasury balances into OUSD so they earn the Open Standard fee: Dr 10323 OUSD / Cr 10322 USDC (or 10330 USD) at the deal amounts. Value given up above value received is spread (50135), and gas goes to 50140. Use it only for treasury conversions. An OTC trade's conversions are otc.stablecoin_conversion, and hot-wallet top-ups are rebalancing.",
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
    description: `Bridge credits rewards on the balances in its wallets: Dr 10325 (USDB) / Cr 40320 at fair value on the day they're credited (usdb_price, the daily rate by default). Rewards ended on ${BRIDGE_REWARDS_END} (BR2), so a later value date is refused.`,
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
      "Bridge converts the USDB in its wallets to OUSD: Dr 10325 (OUSD) / Cr 10325 (USDB). The USDB leaves at its carrying value and the OUSD comes in at fair value; any difference goes to 79010. Send one event per holder (CLIENT and OWN).",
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
    description: "Naira goes to Wrapped CBDC's collection account through the portal or StRails: Dr 11640 / Cr 10210. KongaPay's transfer fee (NGN 50, or NGN 250 from 1 Jan 2027) and any StRails charge go to 50110 (C6).",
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
      "Minting is an exchange at par, so there's no revenue and no gain. Dr 10324 (OWN) / Cr 11640 at its carrying value; a rate move between M1 and M2 is realised FX (79010). cNGN revalues with the naira rate while the peg holds (C2).",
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
    description: "Redemption is an exchange at par: Dr 11650 / Cr 10324 (OWN). Redeeming over ₦500M in a business day needs one business day's notice. Gas on the transfer posts Dr 50140 / Cr 10340 (M5).",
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
    description: "The naira lands in Stabyl Payments' verified NGN account: Dr 10210 / Cr 11650 at its carrying value. A rate move between M3 and M4 is realised FX (79010).",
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
    description: "Gas on a cNGN transfer on Base that wasn't posted with the transfer itself, for example a move between own-funds wallets: Dr 50140 / Cr 10340 Gas Token Wallets.",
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
      "The client's cNGN (on Base) lands in the hot wallet against a client liability: Dr 10324 (CLIENT, WALLET = HOT) / Cr 21110. The deposit fee is the console's (2 bps by default; fee_bps overrides it). It posts Dr 21110 / Cr 40430 and moves from CLIENT to OWN inside the wallet. treasury_amount of the client's cNGN goes on to the treasury wallet: Dr 10324 (TREASURY) / Cr 10324 (HOT). Sweep gas posts Dr 50140 / Cr 10340.",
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
      "The client withdraws cNGN to a whitelisted wallet: Dr 21110 / Cr 10324 (CLIENT). Gas paid posts Dr 50140 / Cr 10340, and gas recovered from the client Dr 21110 / Cr 40240. A withdrawal fee (the console's cNGN withdrawal fee, 0 by default, or fee_bps; to 40430) applies only once C4 confirms there is one. amount_cngn is what reaches the client's wallet; recoveries and fees come off its balance on top.",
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
      "The Vantage incentive on the day's end-of-day cNGN balance in the designated wallets, at the console's rate (9% a year by default; rate_pa, a fraction, overrides it), actual/365: Dr 11620 / Cr 40410. It's paid every Friday in cNGN. Send client_balance_cngn to record the CLIENT / OWN split for C1.",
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
      "Vantage pays the week's incentive in cNGN with its weekly statement: Dr 10324 (OWN) / Cr 11620 at its carrying value. A difference from the accrued amount is a true-up to 40410, and a rate move since the accrual is realised FX (79010). accrued_cngn defaults to the balance open on 11620.",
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
    description: "The Polytope rebate on qualifying cNGN deposit and withdrawal volume, from Polytope's daily report: Dr 11630 / Cr 40420. The rate is the console's (2 bps by default; bps overrides it). It's paid between T+1 and T+5.",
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
      "Polytope pays the rebate between T+1 and T+5 in USDT, USDC or naira: Dr 10321, 10322 or 10210 / Cr 11630 at its carrying value. When it's paid in naira, a difference in quantity is a true-up to 40420. Any difference in value is realised FX (79010). receivable_ngn defaults to the balance open on 11630.",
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
    description: "A liquidity alert says the hot wallet is short, so treasury sends USDC, OUSD or USD to the conversion provider. It's a manual step and needs approval. The gas is Stabyl's cost.",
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
    description: "The converted asset lands in the hot wallet and clears the provider receivable. Value given above value received is conversion spread (50135).",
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
    code: "ic.shared_cost_recharge",
    step: "ICR",
    product: null,
    title: "Stabyl, Inc. recharges its shared costs (by pool and key)",
    description: "Stabyl, Inc. pays its own shared costs from Mercury (US banking, compliance, staff, technology) and recharges each company its share every month (D14). Stabyl, Inc. books the cost and the recharge income, so its own accounts show both: Dr 61020 Shared Operating Costs / Cr 10510 (OWN) for the cost, and Cr 40530 Intercompany Service Income for the recharge, at cost plus the pool's markup (the console's shared-services markup unless the pool has its own; markup_pct overrides both).\n\nThe cost belongs to a pool (PEOPLE, TECH, PROVIDER, PROFESSIONAL, PREMISES), and the pool's key for the period (the console's shared-cost pools: a share per company, dated by month) splits it; recipients { STABYL-PAY: n, SETTYL: n } sets the split directly, from the invoice or engagement letter. OWNER costs (board, fundraising, investor reporting) stay with the parent and are refused.\n\nStabyl Payments: Dr 61010 / Cr 13016, Stabyl, Inc. Dr 13011. Settyl, an imported service under the Nigeria Tax Act: Dr 61010 the gross / Cr 13016 the net / Cr 20170 the 10% WHT on non-resident fees (NG-WHT10, Stabyl, Inc.'s final Nigerian tax), and the 7.5% VAT it self-accounts, Dr 11960 / Cr 20165 (NG-IMPVAT); Stabyl, Inc. Dr 13013 the net / Dr 11975 the WHT. In the group 40530 and 61010 eliminate (49900) and 61020 is the cost. It's a fee recharge, so ic.settlement with balance RECHARGE pays it. product is TREASURY unless sent (OTC needs a corridor).",
    entities: ["STABYL-INC", "STABYL-PAY", "SETTYL"],
    required: ["period", "amount_usd"],
    sample: { period: "2026-12", pool: "PEOPLE", amount_usd: 2500, description: "Mercury account, US compliance and payroll" },
    build(p, ctx) {
      if (!/^\d{4}-\d{2}$/.test(String(p.period || ""))) throw new Error("period must be YYYY-MM");
      const cost = r2(num(p.amount_usd));
      if (!(cost > 0)) throw new Error("amount_usd must be above zero");
      const c = chargesOf(ctx);
      const pool = String(p.pool || "PEOPLE").toUpperCase();
      if (pool === "OWNER") throw new Error("OWNER costs (board, fundraising, investor reporting, group structuring) stay with Stabyl, Inc.: they aren't recharged");
      const entry = entryOn(c.sharedCostPools, p.period, (e) => e.pool === pool);
      const direct = p.recipients && typeof p.recipients === "object" && Object.keys(p.recipients).length ? p.recipients : null;
      if (!entry && !direct) throw new Error(`No key for pool ${pool} in ${p.period}: set it under the console's shared-cost pools, or send recipients`);
      const shares = Object.entries(direct || entry.shares || {}).map(([company, w]) => ({ company, w: num(w) })).filter((x) => x.w > 0);
      for (const x of shares) if (![SP, "SETTYL"].includes(x.company)) throw new Error(`${x.company} can't receive a shared-cost recharge (STABYL-PAY or SETTYL)`);
      if (!shares.length) throw new Error(`Pool ${pool}'s key for ${p.period} gives no company a share`);
      const poolPct = entry && entry.markup_pct !== null && entry.markup_pct !== undefined && entry.markup_pct !== "" ? num(entry.markup_pct) : num(c.incRechargeMarkupPct);
      const pct = num(p.markup_pct, poolPct);
      if (!(pct >= 0)) throw new Error("markup_pct must be zero or more");
      const total = r2(cost * (1 + pct / 100));
      const split = splitByWeight(shares.map((x) => ({ route: x.company, w: x.w })), total, "w").map((x) => ({ company: x.route, amount: x.amount }));
      const what = p.description ? `: ${p.description}` : "";
      const priced = pct ? ` (cost + ${pct}%)` : " at cost";
      const ngnPerUsd = ctx.rate("NGN") / ctx.rate("USD");
      const whtPct = num(c.importWhtPct);
      const vatPct = num(c.importVatPct);
      const wht = whtCodeFor("SETTYL", whtPct, "NG");
      const inc = [L("61020", "D", "USD", cost, {}, `Shared costs ${p.period} (${pool})${what}`), L("10510", "C", "USD", cost, { HOLDER: "OWN" }, `Shared costs ${p.period} paid`)];
      const docs = [];
      const memo = [["Pool", pool, ""], ["Key", direct ? "recipients (direct)" : `${entry.key} from ${entry.from}`, ""], ["Cost (61020)", cost, "USD"], ["Markup", `${pct}%`, ""], ["Recharged (40530)", total, "USD"]];
      for (const x of split) {
        if (x.company === SP) {
          inc.push(L(IC.DUE_FROM[SP], "D", "USD", x.amount, {}, `IC – shared costs ${p.period} recharged`, { ic_partner: SP }), L("40530", "C", "USD", x.amount, {}, `Shared costs ${p.period} recharged to Stabyl Payments${priced}`));
          docs.push({ company: SP, lines: [L("61010", "D", "USD", x.amount, {}, `Shared services from Stabyl, Inc. ${p.period} (${pool})${what}`), L(IC.DUE_TO["STABYL-INC"], "C", "USD", x.amount, {}, `IC – Stabyl, Inc. shared costs ${p.period}`, { ic_partner: "STABYL-INC" })] });
          memo.push(["To Stabyl Payments", x.amount, "USD"]);
        } else {
          const whtUsd = r2((x.amount * whtPct) / 100);
          const net = r2(x.amount - whtUsd);
          // The WHT in NGN is what's left between the two USD lines' LCY, so the document balances
          // to the kobo; it is the 10% of the gross within the USD cents' rounding
          const grossNgn = r2(x.amount * ngnPerUsd);
          const whtNgn = r2(grossNgn - r2(net * ngnPerUsd));
          const whtExact = Math.abs(whtNgn - r2((grossNgn * whtPct) / 100)) <= 0.01;
          const vatNgn = r2((grossNgn * vatPct) / 100);
          inc.push(
            L(IC.DUE_FROM.SETTYL, "D", "USD", net, {}, `IC – shared costs ${p.period} recharged, net of Nigerian WHT`, { ic_partner: "SETTYL" }),
            ...(whtUsd ? [L("11975", "D", "USD", whtUsd, {}, `Nigerian WHT ${whtPct}% deducted by Settyl`)] : []),
            L("40530", "C", "USD", x.amount, {}, `Shared costs ${p.period} recharged to Settyl${priced}`),
          );
          // Settyl's lines: 61010 and 13016 in USD; the WHT and VAT in NGN at the daily rate. The NGN
          // lines' LCY equals the USD lines' at that rate, so the document balances (cents to 79030).
          docs.push({
            company: "SETTYL",
            lines: [
              L("61010", "D", "USD", x.amount, {}, `Shared services from Stabyl, Inc. ${p.period} (${pool})${what}`),
              L(IC.DUE_TO["STABYL-INC"], "C", "USD", net, {}, `IC – Stabyl, Inc. shared costs ${p.period}, net of WHT`, { ic_partner: "STABYL-INC" }),
              ...(whtNgn ? [L("20170", "C", "NGN", whtNgn, {}, `WHT ${whtPct}% on Stabyl, Inc.'s fee (non-resident)`, wht ? { tax_code: wht.code, ...(whtExact ? { wht_base: grossNgn } : {}) } : {})] : []),
              ...(vatNgn ? [L("11960", "D", "NGN", vatNgn, {}, `VAT ${vatPct}% self-accounted on an imported service (input)`, { tax_code: "NG-IMPVAT", self_accounted: "input", tax_base: grossNgn }), L("20165", "C", "NGN", vatNgn, {}, `VAT ${vatPct}% self-accounted on an imported service (output)`, { tax_code: "NG-IMPVAT", self_accounted: "output", tax_base: grossNgn })] : []),
            ],
          });
          memo.push(["To Settyl (gross)", x.amount, "USD"], [`Settyl's WHT ${whtPct}% (20170 / 11975)`, whtUsd, "USD"], [`Settyl's self-accounted VAT ${vatPct}%`, vatNgn, "NGN"]);
        }
      }
      return {
        common: { PRODUCT: p.product || "TREASURY", ...(p.corridor ? { CORRIDOR: p.corridor } : {}) },
        documents: [{ company: "STABYL-INC", lines: inc }, ...docs],
        headline: { amount: total, currency: "USD", counterparty: `Stabyl, Inc. → ${split.map((x) => (x.company === SP ? "Stabyl Payments" : "Settyl")).join(" and ")}` },
        memo: { title: `Stabyl, Inc. shared costs ${p.period} (${pool})`, rows: memo },
      };
    },
  },
  {
    code: "ic.bridge_cost_recharge",
    step: "ICB",
    product: null,
    title: "Stabyl Payments recharges Bridge's cost on Stabyl, Inc.'s GBP payouts (D23)",
    description: "Bridge's contract is Stabyl Payments', so Bridge's fees on payouts Stabyl, Inc. makes through it (GBP, D23) land in Stabyl Payments' 50130. Stabyl Payments recharges them at cost, with no markup (a pass-through): Stabyl Payments Dr 13015 Due From – Stabyl, Inc. / Cr 50130 (RAIL = BRIDGE), and Stabyl, Inc. Dr 50130 (RAIL = BRIDGE) / Cr 13012 Due To – Stabyl Payments. Send the fees (fee_usd) and, for the monthly minimum's shortfall, Stabyl, Inc.'s share of it (minimum_share_usd: the shortfall × Stabyl, Inc.'s share of the USD volume through Bridge, the PROVIDER pool's key).",
    entities: ["STABYL-PAY", "STABYL-INC"],
    required: ["period"],
    sample: { period: "2026-12", fee_usd: 120, minimum_share_usd: 0, corridor: "NGN-GBP", route: "B-INC" },
    build(p) {
      if (!/^\d{4}-\d{2}$/.test(String(p.period || ""))) throw new Error("period must be YYYY-MM");
      const fee = r2(num(p.fee_usd));
      const min = r2(num(p.minimum_share_usd));
      if (fee < 0 || min < 0) throw new Error("fee_usd and minimum_share_usd must be zero or more");
      const total = r2(fee + min);
      if (!(total > 0)) throw new Error("Nothing to recharge: send fee_usd or minimum_share_usd");
      const dims = { RAIL: "BRIDGE", ROUTE: p.route || "B-INC" };
      const label = `Bridge cost on Stabyl, Inc.'s GBP payouts ${p.period}`;
      return {
        common: { PRODUCT: "OTC", CORRIDOR: p.corridor || "NGN-GBP" },
        documents: [
          { company: SP, lines: [L(IC.DUE_FROM["STABYL-INC"], "D", "USD", total, {}, `IC – ${label}`, { ic_partner: "STABYL-INC" }), L("50130", "C", "USD", total, dims, `${label}, recharged at cost`)] },
          { company: "STABYL-INC", lines: [L("50130", "D", "USD", total, dims, label), L(IC.DUE_TO[SP], "C", "USD", total, {}, `IC – Stabyl Payments (${label})`, { ic_partner: SP })] },
        ],
        headline: { amount: total, currency: "USD", counterparty: "Stabyl Payments → Stabyl, Inc." },
        memo: { title: "Bridge cost recharged at cost (D23)", rows: [["Bridge fees", fee, "USD"], ["Share of the monthly minimum", min, "USD"], ["Recharged", total, "USD"]] },
      };
    },
  },
  {
    code: "ic.settlement",
    step: "ICS",
    product: null,
    title: "Intercompany cash settlement",
    description:
      "Settles an open intercompany balance in cash, at least monthly (see the guide's Intercompany section).\n\nStabyl Payments and Settyl settle in naira, through KongaPay 10131 (HOLDER = OWN) in Settyl and Operating Bank – NGN 10210 in Stabyl Payments. Stabyl Payments' 13013 clears at its book rate, and the difference from the daily rate goes to 79010. Stabyl Payments and Stabyl, Inc. settle in USD, through Mercury 10510 and Operating Bank – USD 10220.\n\npayer is the entity that owes the balance, and the amount can't be more than it owes. balance TRADE (the default) settles the trade accounts: the partner's 13012 and Stabyl Payments' 13013 or 13015. balance RECHARGE settles the fee recharges kept apart from those (KongaPay's payout fee from Settyl, Mercury's from Stabyl, Inc.): the partner's 13011 against Stabyl Payments' 13014 (at its book rate, with the difference to 79010) or 13016. Only Stabyl Payments owes recharges, so payer is STABYL-PAY. product (OTC by default) and corridor (NGN-USD by default) tag the FX line.",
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
      "Revalues open foreign-currency balances to the closing rate (IAS 21.23). Each line moves only the account's LCY, against 79020 Unrealized FX. Rate locks still open that settle later than T+2 (FX forwards) are marked to market too: Dr or Cr 11910 FX Forward Contracts against 79050. You stage it from the FX-residual control, with an automatic reversal dated the 1st of the next month. That way balances go back to the rates they were booked at, and later settlements realise FX once, in 79010. Keep BC's Exch. Rate Adjustment off for Stabyl accounts. It doesn't reverse, so it would count the move twice, and bc:check fails if Source Currency Revaluation is on or BC has posted EXCHRATADJ entries to them.",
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
        // 79020 is OTC P&L, which needs a CORRIDOR: a balance held without one (an intercompany
        // 13013 in NGN) takes the corridor of its currency into the company's LCY (NGN-USD)
        const product = dims.PRODUCT || "OTC";
        const implied = `${l.currency}-${lcy}`;
        const corridor = dims.CORRIDOR || (product === "OTC" && isValidDimValue("CORRIDOR", implied) ? implied : null);
        const pl = { PRODUCT: product, ...(corridor ? { CORRIDOR: corridor } : {}) };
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
    code: "opening.balances",
    step: "OB",
    product: null,
    title: "Opening balances (banks and wallets)",
    description:
      "Carries the console's opening balances of the operating accounts (each company's banks and wallets) into BC as at the opening date, one document per company, against 30010 Share Capital & Opening Balance Equity. The console stages it from the opening balances on Overview: each line's LCY is the opening balance as entered, and its amount in the account's currency is translated at the opening date's rate. Once it posts, the console moves those amounts out of its own openings and into the ledger, so nothing is counted twice. HOLDER is OWN, except Augustus FBO (10451), which only holds client USD.",
    entities: ["STABYL-PAY", "SETTYL", "STABYL-INC"],
    required: ["as_of", "lines"],
    sample: {
      as_of: "2026-11-01",
      lines: [
        { company: "STABYL-PAY", account_no: "10220", currency: "USD", amount: 120000, amount_lcy: 120000, holder: "OWN" },
        { company: "STABYL-PAY", account_no: "10210", currency: "NGN", amount: 50000000, amount_lcy: 34843.21, holder: "OWN" },
      ],
    },
    build(p) {
      const byCompany = new Map();
      for (const l of p.lines || []) {
        const lcyAmt = r2(num(l.amount_lcy));
        if (!lcyAmt) continue;
        const lcy = l.company === "SETTYL" ? "NGN" : "USD";
        const ccy = l.currency || lcy;
        const fcy = ccy === lcy ? Math.abs(lcyAmt) : Math.abs(r2(num(l.amount)));
        const dims = { HOLDER: l.holder || "OWN", ...(ccy !== lcy || ["10321", "10322", "10323", "10324"].includes(l.account_no) ? { ASSET: ccy } : {}) };
        const side = lcyAmt > 0 ? "D" : "C";
        const rows = byCompany.get(l.company) || [];
        rows.push(L(l.account_no, side, ccy, fcy, dims, `Opening balance ${p.as_of}`, ccy === lcy ? {} : { lcy: Math.abs(lcyAmt), rate_source: "opening balance" }));
        rows.push(L("30010", side === "D" ? "C" : "D", lcy, Math.abs(lcyAmt), {}, `Opening balance ${l.account_no}`));
        byCompany.set(l.company, rows);
      }
      if (!byCompany.size) throw new Error("no opening balances to post");
      const documents = [...byCompany].map(([company, lines]) => ({ company, lines }));
      return {
        common: {},
        documents,
        product: "TREASURY",
        headline: { amount: r2((p.lines || []).filter((l) => l.company !== "SETTYL" && num(l.amount_lcy) > 0).reduce((s, l) => s + num(l.amount_lcy), 0)), currency: "USD", counterparty: `Opening balances ${p.as_of}` },
      };
    },
  },
  {
    code: "manual.journal",
    step: "MJ",
    product: null,
    title: "Manual journal",
    description: "A journal keyed by finance, for accruals, allocations and corrections. It goes through the same checks as platform events and always needs a checker's approval. document_no (optional, up to 20 characters) posts it under a Document No. you choose, such as a correction filed with its trade (STB-1765843200-FWD). That number can't already be in use.\n\nTax: a line can carry tax_code, one of the company's tax codes. A GST/HST or VAT code treats the line's amount as tax-inclusive and carves the tax out to the tax account; null leaves the account's default code off (revenue accounts default to the company's exempt code). A line on a WHT account carries the WHT code and wht_base, the gross it was deducted from.",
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
          {
            ...(l.lcy != null ? { lcy: num(l.lcy) } : {}),
            // A line's tax code (domain.js TAX_CODES): a GST/HST or VAT code carves the tax out of
            // the line; null leaves the account's default off; a WHT code needs wht_base, the gross
            ...(l.tax_code !== undefined ? { tax_code: l.tax_code || null } : {}),
            ...(l.wht_base != null ? { wht_base: num(l.wht_base) } : {}),
          },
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
const OFFRAMP = ["USDT-USD"]; // USDT in, USD out at Bridge: O1, O2, then A3a–A4–A5
const ROUTES = ["A", "B-DIRECT", "B-VIA", "B-INC"];
const B_ROUTES = ["B-DIRECT", "B-VIA", "B-INC"];
const COINS = ["USDT", "USDC", "OUSD"]; // DFNS hot / treasury wallets
const DESK_COINS = ["USDT", "USDC"]; // bought and sold on Stabyl Pro by the desk
const PRO_ASSETS = ["NGN", "USD", "USDT", "USDC", "OUSD", "GHS", "XOF"]; // Stabyl Pro client balances
const MULTIGATE = ["GHS", "XOF"];
const CONVERTERS = ["CODEX", "OPENFX"]; // conversion providers: A3a/A3b, OS6, RB2/RB3
const RULE_OPTIONS = {
  "otc.rate_agreed": { corridor: FORWARD }, // naira in: USD in is an on-ramp (Pro D6), USDT-USD the off-ramp (O1)
  "otc.client_deposit": { corridor: FORWARD, received_into: RECEIVED_INTO },
  "otc.client_funds_swept": { corridor: FORWARD, from: RECEIVED_INTO.filter((k) => k !== "KONGAPAY") },
  "otc.conversion_executed": { corridor: FORWARD, route: ROUTES, variant: ROUTE_A_VARIANTS },
  "otc.margin_remitted": { corridor: FORWARD, route: ROUTES },
  "otc.settlement_fee_true_up": { corridor: FORWARD },
  "otc.agent_commission_paid": { corridor: FORWARD, route: ROUTES },
  "otc.desk_funded": { corridor: FORWARD, route: ["A"] },
  "ic.shared_cost_recharge": { product: ["TREASURY", "OTC", "PRO", "CNGN"], corridor: FORWARD, pool: ["PEOPLE", "TECH", "PROVIDER", "PROFESSIONAL", "PREMISES", "OWNER"] },
  "ic.bridge_cost_recharge": { corridor: ["NGN-GBP", "NGN-USD", "NGN-EUR"], route: ROUTES },
  "otc.desk_purchase": { corridor: FORWARD, route: ["A"], asset: DESK_COINS },
  "otc.desk_arbitrage_sale": { corridor: FORWARD, route: ["A"], asset: DESK_COINS },
  "otc.conversion_rerouted": { corridor: FORWARD, route: B_ROUTES },
  "otc.desk_maker_fee": { asset: ["NGN", ...DESK_COINS], counterparty: ["EXTERNAL", "LP"] },
  "otc.stablecoin_conversion": { corridor: [...FORWARD, ...OFFRAMP], route: ["A"], from_asset: COINS, to_asset: COINS, rail: CONVERTERS },
  "otc.bridge_offramp": { corridor: [...FORWARD, ...OFFRAMP], route: ["A"] },
  "otc.bridge_payout": { corridor: [...FORWARD, ...OFFRAMP], route: ["A"], payment_rail: BRIDGE_RAILS, source_asset: COINS },
  "otc.offramp_agreed": { corridor: OFFRAMP, route: ["A"] },
  "otc.offramp_received": { corridor: OFFRAMP, route: ["A"], variant: ROUTE_A_VARIANTS },
  "otc.bank_offramp": { corridor: [...FORWARD, ...OFFRAMP], route: ["A"], variant: ["BANK"] },
  "otc.bank_payout": { corridor: [...FORWARD, ...OFFRAMP], route: ["A"], variant: ["BANK"], payment_rail: [...AUGUSTUS_RAILS, "WIRE"] },
  "otc.lp_stablecoin_sent": { corridor: [...FORWARD, ...OFFRAMP], route: ["A"], variant: ["LP"] },
  "otc.lp_funded": { corridor: FORWARD, route: B_ROUTES },
  "otc.lp_confirmed": { corridor: [...FORWARD, ...OFFRAMP], route: ["A", "B-DIRECT"] },
  "otc.ifx_received": { corridor: FORWARD, route: ["B-VIA"] },
  "otc.ifx_payout": { corridor: FORWARD, route: ["B-VIA"] },
  "otc.mercury_received": { corridor: FORWARD, route: ["B-INC"] },
  "otc.mercury_payout": { corridor: FORWARD, route: ["B-INC"] },
  "otc.prefunded_funding": { corridor: FORWARD, route: ROUTES },
  "otc.prefunded_client_paid": { corridor: FORWARD, received_into: RECEIVED_INTO },
  "otc.facility_interest": { corridor: FORWARD },
  "otc.client_refund": { corridor: FORWARD, route: ROUTES, reason: Object.keys(REFUND_REASONS) },
  "otc.payout_returned": { corridor: [...FORWARD, ...OFFRAMP], route: ROUTES, reason: null },
  "otc.payout_resent": { corridor: [...FORWARD, ...OFFRAMP], route: ROUTES, payee: ["BENEFICIARY", "CLIENT"] },
  "otc.bridge_invoice": { corridor: CORRIDORS, route: ROUTES },
  "otc.bridge_minimum_accrual": { corridor: CORRIDORS, route: ROUTES },
  "pro.usd_deposit": { account: ["BRIDGE", "AUGUSTUS"], payment_rail: [...new Set([...BRIDGE_RAILS, ...AUGUSTUS_RAILS])] },
  "pro.stablecoin_deposit": { asset: COINS },
  "pro.bridge_va_onramp": { provider: ["BRIDGE", "AUGUSTUS"], asset: COINS, payment_rail: [...new Set([...BRIDGE_RAILS, ...AUGUSTUS_RAILS])] },
  "pro.multigate_deposit": { asset: MULTIGATE },
  "pro.trading_fee": { asset: PRO_ASSETS, counterparty: ["EXTERNAL", "LP"] }, // Atrium and the desk pay no trading fee
  "pro.fee_sweep": { asset: PRO_ASSETS },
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
