// OTC daily controls and reconciliations (OTC guide §13). One function per control; each takes a
// context from lib.context() and returns result(): { id, status, pass, rows, … }.
// The outside side of a reconciliation comes from statements keyed in for the same date.
import { accountByNo, DFNS_WALLETS, IC, OTC_CLIENT_NAIRA_ACCOUNTS, OTC_RECEIVING } from "../domain.js";
import { bridgeRailOf, c3Economics, entryOn, LP_RECEIVABLE, OTC_CHARGE_DEFAULTS, PAYOUT_PAYABLE, paymentRailOf, settlementFeeOn } from "../rules.js";
import { bridgeFeeFor } from "../bridgeFees.js";
import { augustusTermsOn, minimumBalanceRuns } from "../augustusFees.js";
import { BRIDGE_EVENTS, bridgeLedger } from "./bridgeInvoice.js";
import { addBusinessDays, balance, linesOf, matchItems, missing, monthEnd, monthOf, near, num, openItems, previousMonth, r2, result, row, signed, statementFor } from "./lib.js";
import { reconcile } from "./recon.js";

const SP = "STABYL-PAY";
const ST = "SETTYL";
const isOtc = (l) => l.dims?.PRODUCT === "OTC";
// The console's OTC charges (rules.js OTC_CHARGE_DEFAULTS under the settings)
const chargesOf = (cx) => ({ ...OTC_CHARGE_DEFAULTS, ...(cx.state.settings?.otcCharges || {}) });
// Settyl's facility interest (70110) a set of journals posted
const interestOf = (js) => r2(js.flatMap((j) => j.documents.filter((d) => d.company === ST).flatMap((d) => d.lines)).filter((l) => l.account_no === "70110").reduce((t, l) => t + l.debit - l.credit, 0));
const C3 = "otc.conversion_executed";

// One outside-source reconciliation: statement ± reconciling items = ledger. Fails on anything
// unexplained (or no statement for the date); alerts when an item is overdue or stale.
function recRow(cx, { rec, label, currency, ledger, statement, found, missingLabel, tol, ok = "Agreed", diff = "find the missing posting or raise a reconciling item", tickets, ...extra }) {
  const rc = reconcile(cx, rec, { ledger, statement, tol });
  // Ticket-level differences (payouts, LPs) count as explained when an open item has their reference
  const refs = new Set(rc.items.map((i) => i.reference).filter(Boolean));
  const loose = tickets ? [...tickets.different.map((t) => ({ ...t, kind: "different" })), ...tickets.ledger_only.map((t) => ({ ...t, kind: "ledger_only" })), ...tickets.statement_only.map((t) => ({ ...t, kind: "statement_only" }))].filter((t) => !refs.has(t.ref)) : [];
  const suggested = loose.map((t) =>
    t.kind === "ledger_only"
      ? { rec, category: "TIMING", side: "ledger", amount: t.amount, reference: t.ref, reason: `${t.ref} in the ledger, not on the statement` }
      : t.kind === "statement_only"
        ? { rec, category: "NOT_POSTED", side: "statement", amount: t.amount, reference: t.ref, reason: `${t.ref} on the statement, not in the ledger` }
        : { rec, category: "UNDER_INVESTIGATION", side: "ledger", amount: t.difference, reference: t.ref, reason: `${t.ref}: ledger ${t.ledger} vs statement ${t.statement}` },
  );
  const pass = rc.pass && !loose.length;
  const explain =
    statement == null
      ? missing(missingLabel, found)
      : !rc.pass
        ? `Unexplained ${rc.unexplained}: ${diff}`
        : loose.length
          ? `Totals agree, but ${loose.length} ticket(s) differ: raise a reconciling item for each or correct them`
          : rc.items.length
            ? `Agreed after ${rc.items.length} reconciling item(s)${rc.late ? `; ${rc.late} overdue or open too long` : ""}`
            : ok;
  return row({ label, rec, currency, ledger: rc.ledger, external: statement, statement_id: found?.statement?.id || null, recon: rc, match: tickets || undefined, suggested_items: suggested, pass, status: pass && rc.alert ? "alert" : undefined, explain, ...extra });
}

// Executed trades (C3) by trade ID, for route, rail and client
const tradesOf = (cx) => new Map(cx.posted.filter((j) => j.event_type === C3).map((j) => [j.payload?.trade_id || j.id, j]));
// Who pays a route's USD out, and so whose pending-payout list it is on
// Route A by variant: Bridge (default), Augustus (BANK) or the LP (LP, its code is the rail)
const payoutSource = (route, rail, variant) => (route === "A" ? (variant === "BANK" ? "AUGUSTUS" : variant === "LP" ? rail || "LP" : "BRIDGE") : route === "B-VIA" ? "IFX" : route === "B-INC" ? "MERCURY" : route === "B-DIRECT" ? rail || "LP" : "UNKNOWN");

// 21020 open by trade: C3 credits it, payouts (A4–A5, B2, R2) debit it, R1 credits it again
// A route A trade re-routed to a Route B LP after an arbitrage sale (C3R): its LP pays the USD out
const reroutesOf = (cx) => new Map(cx.posted.filter((j) => j.event_type === "otc.conversion_rerouted").map((j) => [j.payload?.trade_id || j.id, j]));
// EUR / GBP corridors owe on 21022 / 21023 in that currency: each payable is its own set of items.
// GBP is paid by an LP (B-direct) or by Bridge (route A), so 21023 has a row per payer
const PAYABLES = Object.entries(PAYOUT_PAYABLE).map(([currency, account]) => ({ currency, account }));
function openPayouts(cx, account = "21020") {
  const trades = tradesOf(cx);
  const reroutes = reroutesOf(cx);
  const currency = PAYABLES.find((p) => p.account === account)?.currency || "USD";
  return openItems(linesOf(cx, SP, (l) => l.account_no === account), {
    opens: "credit",
    keyOf: (l) => l.payload?.trade_id || l.journal_id,
    extra: (l) => {
      const c3 = trades.get(l.payload?.trade_id)?.payload || l.payload || {};
      const rr = reroutes.get(l.payload?.trade_id)?.payload;
      const t = rr ? { ...c3, route: rr.route, rail: rr.lp_code, variant: null } : c3;
      return { customer: l.dims?.CUSTOMER || t.client_id || null, client_name: t.client_name || null, route: t.route || l.dims?.ROUTE || null, rail: t.rail || l.dims?.RAIL || null, variant: t.route === "A" ? t.variant || "BRIDGE" : null };
    },
  }).map((i) => ({ ...i, account, currency, source: payoutSource(i.route, i.rail, i.variant ? String(i.variant).toUpperCase() : null) }));
}
// The payables in use: 21020 always, 21022 / 21023 once a EUR / GBP trade has posted
const payablesInUse = (cx) => PAYABLES.filter((p) => p.currency === "USD" || linesOf(cx, SP, (l) => l.account_no === p.account).length);

// ── 1. Client funds ──────────────────────────────────────────────────────────────────────────
// Settyl's client naira in each place it is held (HOLDER = CLIENT): the settlement account 10130,
// the Wema and Providus collection accounts and naira in transit at KongaPay (C2 received_into)
export const clientNaira = (cx) => Object.fromEntries(OTC_CLIENT_NAIRA_ACCOUNTS.map((a) => [a, balance(cx, ST, a, (l) => l.dims?.HOLDER === "CLIENT")]));
// Settyl's own collection banks, each reconciled to its bank statement (statement type BANK)
export const BANK_ACCOUNTS = { "10140": "WEMA", "10141": "PROVIDUS" };

// Client naira outside 10130 must reach it by the next business day: Wema and Providus receipts
// are swept daily, one C2S per trade; KongaPay credits a direct payment to 10130 (also a C2S).
// Each receipt left open past its due day fails the row.
const UNSWEPT = [
  { key: "WEMA", label: "Client naira at Wema not swept to 10130", late: "Wema receipt(s) not swept to 10130 by the next business day: post the sweep (C2S)", waiting: "Wema receipt(s) to sweep to 10130 (C2S)" },
  { key: "PROVIDUS", label: "Client naira at Providus not swept to 10130", late: "Providus receipt(s) not swept to 10130 by the next business day: post the sweep (C2S)", waiting: "Providus receipt(s) to sweep to 10130 (C2S)" },
  { key: "KONGAPAY_DIRECT", label: "Client naira in transit at KongaPay", late: "payment(s) to KongaPay not credited to 10130 by the next business day: chase KongaPay, then post the credit (C2S)", waiting: "payment(s) awaiting KongaPay's credit to 10130 (C2S)" },
];
function unsweptRow(cx, by, { key, label, late, waiting }) {
  const account = OTC_RECEIVING[key].account;
  const open = openItems(linesOf(cx, ST, (l) => l.account_no === account), { opens: "debit" }).map((i) => ({ ...i, due_by: addBusinessDays(i.value_date, 1) }));
  if (!open.length) return [];
  const overdue = open.filter((i) => i.due_by < cx.asOf);
  return [row({ label: `${label} (${account})`, currency: "NGN", ledger: by[account], pass: !overdue.length, explain: overdue.length ? `${overdue.length} ${late}` : `${open.length} ${waiting}`, items: open })];
}

export function clientFunds(cx, def) {
  const tol = cx.settings.ngn_tolerance;
  const by = clientNaira(cx);
  const held = r2(Object.values(by).reduce((s, n) => s + n, 0));
  const owed = -balance(cx, SP, "21010");
  const found = statementFor(cx, "PLATFORM_UNCONVERTED", "PLATFORM");
  const kp = statementFor(cx, "KONGAPAY", "KONGAPAY", "10130");
  const banks = Object.entries(BANK_ACCOUNTS)
    // A bank with nothing ever posted and no statement keyed isn't in use yet: no row
    .filter(([a, src]) => linesOf(cx, ST, (l) => l.account_no === a).length || statementFor(cx, "BANK", src, a).latest)
    .map(([a, src]) => {
      const st = statementFor(cx, "BANK", src, a);
      return recRow(cx, { rec: `BANK:${a}`, label: `Settyl ${a} vs ${accountByNo(a)?.name || src} statement`, account: a, currency: "NGN", ledger: balance(cx, ST, a, () => true, { opening: true }), statement: st.statement ? r2(num(st.statement.balance)) : null, found: st, missingLabel: `${src} ${a}`, tol, external_label: src === "WEMA" ? "Wema" : "Providus", diff: "a client deposit or a sweep to 10130 not posted, or not on the statement" });
    });
  const rows = [
    recRow(cx, { rec: "KONGAPAY:10130", label: "Settyl 10130 vs KongaPay settlement account statement", account: "10130", currency: "NGN", ledger: balance(cx, ST, "10130", () => true, { opening: true }), statement: kp.statement ? r2(num(kp.statement.balance)) : null, found: kp, missingLabel: "KongaPay 10130", tol, external_label: "KongaPay", diff: "a deposit, payout or margin transfer not posted, or not on the statement" }),
    ...banks,
    ...UNSWEPT.flatMap((u) => unsweptRow(cx, by, u)),
    row({
      label: "Settyl client naira (10130 + 10140 + 10141 + 11110, HOLDER = CLIENT) vs Stabyl Payments 21010",
      currency: "NGN",
      ledger: held,
      external: owed,
      external_label: "21010",
      pass: near(held, owed, tol),
      explain: near(held, owed, tol) ? "Equal" : held > owed ? "Stabyl margin or unsettled LP/desk legs still in Settyl's client account: post C4 / A1 / B1" : "Shortfall: client liability exceeds client naira held. Escalate the same day",
    }),
    recRow(cx, { rec: "PLATFORM_UNCONVERTED", label: "21010 vs platform unconverted deposits", currency: "NGN", ledger: owed, statement: found.statement ? r2(num(found.statement.balance)) : null, found, missingLabel: "platform unconverted deposits", tol, external_label: "Platform", ok: "Equal", diff: "a C2 or C3 posted on one side only" }),
  ];
  return result(def, cx, rows, { breakdown: Object.entries(by).map(([account, ngn]) => ({ account, name: accountByNo(account)?.name || account, ngn })), figures: { settyl_client_naira: held, settyl_10130_client: by["10130"], stabyl_21010: owed, platform_unconverted: found.statement ? r2(num(found.statement.balance)) : null } });
}

// ── 2. Settyl own money ──────────────────────────────────────────────────────────────────────
// 10131 explained by what may move it: facility drawdowns and repayments, pre-funded trades
// (out in P2, back in P4), margin paid from own funds (C4 pre-funded) and the opening balance.
const OWN_MONEY_SOURCES = {
  "otc.facility_disbursed": "Facility disbursed (P0)",
  // P1 earmarks the facility and posts nothing; drawdowns it posted before P0 existed stay here
  "otc.facility_drawdown": "Facility drawdowns (P1, before P0)",
  "otc.facility_repaid": "Facility repaid, with interest (P5)",
  "otc.prefunded_funding": "Pre-funded trades paid out (P2)",
  "otc.prefunded_released": "Settled pre-funded receivables in (P4)",
  "otc.margin_remitted": "Margin remitted from own funds (C4, pre-funded), and Settyl's settlement fee kept at C4",
  // AC pays the agent the net from own funds (recharged to Stabyl Payments on 13011)
  "otc.agent_commission_paid": "Agent commissions paid (AC)",
  // KongaPay's payout fee is paid from own funds and recharged to Stabyl Payments on 13011
  "otc.desk_funded": "KongaPay payout fees, desk payouts (A1)",
  "otc.lp_funded": "KongaPay payout fees, LP payouts (B1)",
  "otc.client_refund": "KongaPay payout fees, client refunds (C2R)",
};
export function settylOwnMoney(cx, def) {
  const tol = cx.settings.ngn_tolerance;
  const ls = linesOf(cx, ST, (l) => l.account_no === "10131");
  const opening = r2(cx.state.openings?.[ST]?.["10131"] || 0);
  const by = new Map(Object.keys(OWN_MONEY_SOURCES).map((k) => [k, 0]));
  const other = [];
  for (const l of ls) {
    if (by.has(l.event_type)) by.set(l.event_type, by.get(l.event_type) + signed(l));
    else other.push({ journal_id: l.journal_id, event_type: l.event_type, value_date: l.value_date, amount: r2(signed(l)) });
  }
  const total = balance(cx, ST, "10131", () => true, { opening: true });
  const unexplained = r2(other.reduce((s, o) => s + o.amount, 0));
  const clientTagged = ls.filter((l) => l.dims?.HOLDER !== "OWN");
  // Borrowed money must never reach client funds: no journal may touch 25010/25020 and 10130 together
  const borrowedInClient = cx.posted.filter((j) => {
    const accts = new Set(j.documents.filter((d) => d.company === ST).flatMap((d) => d.lines.map((l) => l.account_no)));
    return (accts.has("25010") || accts.has("25020")) && accts.has("10130");
  });
  const facility = -balance(cx, ST, "25010");
  const breakdown = [{ label: "Opening balance", amount: opening }, ...[...by].map(([k, v]) => ({ label: OWN_MONEY_SOURCES[k], amount: r2(v) })), ...(other.length ? [{ label: "Other postings (unexplained)", amount: unexplained }] : [])];
  const kp = statementFor(cx, "KONGAPAY", "KONGAPAY", "10131");
  const rows = [
    recRow(cx, { rec: "KONGAPAY:10131", label: "Settyl 10131 vs KongaPay manual settlement account statement", account: "10131", currency: "NGN", ledger: total, statement: kp.statement ? r2(num(kp.statement.balance)) : null, found: kp, missingLabel: "KongaPay 10131", tol, external_label: "KongaPay", diff: "a drawdown, repayment or pre-funding not posted, or not on the statement" }),
    row({ label: "10131 explained by facility, pre-funded trades and own margin", currency: "NGN", ledger: total, external: r2(total - unexplained), external_label: "Explained", pass: Math.abs(unexplained) < tol, explain: Math.abs(unexplained) < tol ? "Explained in full" : `${other.length} posting(s) on 10131 from other events: explain or reverse them`, items: other }),
    row({ label: "No borrowed money in 10130", currency: "NGN", pass: !borrowedInClient.length && !clientTagged.length, explain: borrowedInClient.length ? `Facility money posted straight to client funds in ${borrowedInClient.map((j) => j.id).join(", ")}: move it to 10131` : clientTagged.length ? `${clientTagged.length} line(s) on 10131 not tagged HOLDER = OWN` : "None", items: borrowedInClient.map((j) => ({ journal_id: j.id, event_type: j.event_type, value_date: j.value_date })) }),
    row({ label: "10131 not overdrawn", currency: "NGN", ledger: total, pass: total > -tol, explain: total > -tol ? `Facility outstanding NGN ${r2(facility).toLocaleString("en-US", { minimumFractionDigits: 2 })}` : "Own funds overdrawn: client money paid for Settyl's own costs. Top up from own funds" }),
  ];
  return result(def, cx, rows, { breakdown, figures: { balance_10131: total, facility_outstanding: facility } });
}

// ── 3. Intercompany ──────────────────────────────────────────────────────────────────────────
export function intercompany(cx, def, { partialAlertMinutes = 15, now = Date.now() } = {}) {
  const tol = cx.settings.ngn_tolerance;
  const ngn = (l) => l.currency === "NGN";
  // Settyl's position against Stabyl Payments (13011 Due From + 13012 Due To), and the mirror
  const settyl = r2(balance(cx, ST, IC.DUE_FROM[SP], ngn) + balance(cx, ST, IC.DUE_TO[SP], ngn));
  const spay = r2(balance(cx, SP, IC.DUE_FROM[ST], ngn) + balance(cx, SP, IC.DUE_TO[ST], ngn));
  const partial = cx.state.journals
    .filter((j) => j.status === "failed" && j.failure_stage === "bc_partial" && (!j.value_date || j.value_date <= cx.asOf))
    .map((j) => {
      const failedAt = [...(j.history || [])].reverse().find((h) => h.action === "bc_rejected")?.at || j.submitted_at;
      const age = Math.round((now - new Date(failedAt).getTime()) / 60000);
      return { journal_id: j.id, event_type: j.event_type, value_date: j.value_date, posted: (j.bc_partial_entries || []).filter((e) => e.gl_entry_from != null).map((e) => e.company), age_minutes: age, overdue: age >= partialAlertMinutes };
    });
  const rows = [
    row({ label: "Settyl 13011/13012 vs Stabyl Payments 13013/13014 (MEM IC reconciliation)", currency: "NGN", ledger: settyl, external: -spay, external_label: "Stabyl Payments (sign reversed)", pass: near(settyl, -spay, tol), explain: near(settyl, -spay, tol) ? "Equal" : "The two sides disagree: find the intercompany journal posted on one side, or at a different amount" }),
    row({ label: "Intercompany documents posted on one side only", pass: !partial.some((p) => p.overdue), status: partial.length && !partial.some((p) => p.overdue) ? "alert" : undefined, explain: partial.length ? "Fix the cause in BC, then post again: only the missing side is sent" : "None", items: partial }),
  ];
  return result(def, cx, rows, { figures: { settyl_position: settyl, stabyl_payments_position: spay } });
}

// ── 4. Payout liability ──────────────────────────────────────────────────────────────────────
// One block per payable: 21020 (USD), and 21022 / 21023 for EUR / GBP trades. A EUR or GBP
// pending-payout list is keyed in under source "<LP>:EUR" / "<LP>:GBP" (Bridge's GBP list: "BRIDGE:GBP").
export function payoutLiability(cx, def) {
  const tol = cx.settings.usd_tolerance;
  const rows = [];
  const figures = {};
  for (const { account, currency } of payablesInUse(cx)) {
    const open = openPayouts(cx, account);
    const total = -balance(cx, SP, account);
    const src = (source) => (currency === "USD" ? source : `${source}:${currency}`);
    const listed = cx.statements.filter((s) => s.type === "PENDING_PAYOUTS" && s.as_of === cx.asOf).map((s) => String(s.source));
    const sources = [...new Set([...open.map((i) => src(i.source)), ...listed.filter((s) => (currency === "USD" ? !s.includes(":") : s.endsWith(`:${currency}`)))])].sort();
    const block = sources.map((key) => {
      const mine = open.filter((i) => src(i.source) === key);
      const ledger = r2(mine.reduce((s, i) => s + i.open, 0));
      const found = statementFor(cx, "PENDING_PAYOUTS", key);
      const tickets = found.statement?.items?.length || (found.statement && mine.length) ? matchItems(mine.map((i) => ({ ref: i.key, amount: i.open })), found.statement.items || [], tol) : null;
      const name = currency === "USD" ? key : key.replace(`:${currency}`, ` (${currency})`);
      return recRow(cx, { rec: `PENDING_PAYOUTS:${key}`, label: `${name} pending payouts`, currency, ledger, statement: found.statement ? r2(num(found.statement.balance)) : null, found, missingLabel: `${name} pending-payout`, tol, external_label: name, ok: "Equal, ticket by ticket", diff: "a payout paid by the rail but not posted, or posted but not on its list", tickets, items: mine });
    });
    const sumOpen = r2(open.reduce((s, i) => s + i.open, 0));
    rows.push(row({ label: `${account} total vs open items`, currency, ledger: total, external: sumOpen, external_label: "Open items", pass: near(total, sumOpen, tol), explain: `${account} equals the sum of its open payouts` }), ...block);
    figures[`balance_${account}`] = total;
  }
  return result(def, cx, rows, { figures });
}

// ── 5. LP ────────────────────────────────────────────────────────────────────────────────────
// 11510 LP Receivable, 11520 (when set up) and 21510 LP Payable, by LP (RAIL), against each LP's
// confirmation or statement. A positive balance is what the LP owes Stabyl Payments.
// 11511 / 11512: what an LP owes in EUR / GBP on those corridors, reconciled as its own row per
// currency against a statement keyed in under source "<LP>:EUR" / "<LP>:GBP".
export const LP_ACCOUNTS = ["11510", "11511", "11512", "11520", "21510"];
const lpCurrency = (acct) => Object.entries(LP_RECEIVABLE).find(([, a]) => a === acct)?.[0] || "USD";
export function lp(cx, def) {
  const tol = cx.settings.usd_tolerance;
  const accts = LP_ACCOUNTS.filter((a) => accountByNo(a));
  const ls = linesOf(cx, SP, (l) => accts.includes(l.account_no));
  const keyOf = (l) => `${l.dims?.RAIL || "—"}${lpCurrency(l.account_no) === "USD" ? "" : `:${lpCurrency(l.account_no)}`}`;
  const lps = [...new Set([...ls.map(keyOf), ...cx.statements.filter((s) => s.type === "LP_STATEMENT" && s.as_of === cx.asOf).map((s) => s.source)])].sort();
  const rows = lps.map((code) => {
    const currency = code.includes(":") ? code.split(":")[1] : "USD";
    const label = currency === "USD" ? code : code.replace(`:${currency}`, ` (${currency})`);
    const receivable = LP_RECEIVABLE[currency] || "11510";
    const mine = ls.filter((l) => keyOf(l) === code);
    const ledger = r2(mine.reduce((s, l) => s + signed(l), 0));
    const byAccount = Object.fromEntries(accts.filter((a) => (currency === "USD" ? lpCurrency(a) === "USD" : a === receivable)).map((a) => [a, r2(mine.filter((l) => l.account_no === a).reduce((s, l) => s + signed(l), 0))]));
    const tickets = openItems(mine.filter((l) => l.account_no === receivable), { opens: "debit" }).map((i) => ({ ref: i.key, amount: i.open }));
    const found = statementFor(cx, "LP_STATEMENT", code);
    if (!found.statement && Math.abs(ledger) < tol && !tickets.length && !(cx.state.reconItems || []).some((i) => i.rec === `LP_STATEMENT:${code}` && !i.cleared_on))
      return row({ label, currency, ledger, external: null, by_account: byAccount, items: tickets, status: "info", explain: "Nothing open with this LP" });
    const match = found.statement && (found.statement.items?.length || tickets.length) ? matchItems(tickets, found.statement.items || [], tol) : null;
    return recRow(cx, { rec: `LP_STATEMENT:${code}`, label, currency, ledger, statement: found.statement ? r2(num(found.statement.balance)) : null, found, missingLabel: `${label} confirmation`, tol, external_label: `${label} statement`, ok: "Matched by ticket", diff: "a funding (B1), confirmation (B2) or fee not posted, or not on the LP's statement", tickets: match, by_account: byAccount, items: tickets });
  });
  return result(def, cx, rows, { accounts: accts, note: accountByNo("11520") ? null : "11520 LP Prefunding is not in the chart of accounts and no entry posts to it yet: 11510–11512 and 21510 are reconciled" });
}

// ── 6. Desk and wallets ──────────────────────────────────────────────────────────────────────
export const WALLET_ACCOUNTS = [
  { account: "10321", asset: "USDT" },
  { account: "10322", asset: "USDC" },
  { account: "10323", asset: "OUSD" },
  { account: "10340", asset: "USD", name: "Gas token wallets (USD value)" },
];
export function deskAndWallets(cx, def) {
  const rows = [];
  const found = statementFor(cx, "DESK_LEDGER", "STABYLPRO");
  rows.push(recRow(cx, { rec: "DESK_LEDGER", label: "10310 desk NGN vs Stabyl Pro desk ledger", account: "10310", currency: "NGN", ledger: balance(cx, SP, "10310", () => true, { opening: true }), statement: found.statement ? r2(num(found.statement.balance)) : null, found, missingLabel: "Stabyl Pro desk ledger", tol: cx.settings.ngn_tolerance, external_label: "Desk ledger", ok: "Equal", diff: "a desk funding (A1) or purchase (A2) not posted" }));
  for (const w of WALLET_ACCOUNTS) {
    const ledger = balance(cx, SP, w.account, (l) => l.currency === w.asset || w.asset === "USD", { opening: true });
    const client = balance(cx, SP, w.account, (l) => l.dims?.HOLDER === "CLIENT");
    // DFNS wallets: hot and treasury (WALLET; a line posted before the tag is in the hot wallet)
    const treasury = DFNS_WALLETS.includes(w.account) ? balance(cx, SP, w.account, (l) => l.dims?.WALLET === "TREASURY") : null;
    const stmts = cx.statements.filter((s) => s.type === "WALLET" && s.account === w.account && s.as_of === cx.asOf);
    const older = cx.statements.filter((s) => s.type === "WALLET" && s.account === w.account && s.as_of < cx.asOf).sort((a, b) => b.as_of.localeCompare(a.as_of))[0];
    rows.push(
      recRow(cx, {
        rec: `WALLET:${w.account}`,
        label: `${w.account} ${w.name || `DFNS hot / treasury wallets – ${w.asset}`}`,
        account: w.account,
        currency: w.asset,
        ledger,
        statement: stmts.length ? r2(stmts.reduce((s, x) => s + num(x.balance), 0)) : null,
        found: { statement: stmts[0] || null, latest: older },
        missingLabel: `${w.account} on-chain`,
        tol: w.asset === "USD" ? cx.settings.usd_tolerance : cx.settings.asset_tolerance,
        external_label: "On-chain",
        ok: "Equal by asset",
        diff: "a transfer, swap or gas payment not posted",
        by_holder: { CLIENT: client, OWN: r2(ledger - client) },
        ...(treasury != null ? { by_wallet: { HOT: r2(ledger - treasury), TREASURY: treasury } } : {}),
        wallets: stmts.map((s) => ({ source: s.source, balance: num(s.balance), statement_id: s.id })),
      }),
    );
  }
  return result(def, cx, rows);
}

// ── 7. Bridge ────────────────────────────────────────────────────────────────────────────────
// The fee a Bridge journal should have accrued under the order form on its value date, or null
// for the monthly entries (BI true-up, BM minimum) checked by the Bridge invoice control.
const sent = (v) => v !== undefined && v !== null && v !== "";
export function expectedBridgeFee(j, schedule) {
  const p = j.payload || {};
  const on = (opts) => bridgeFeeFor(j.value_date, opts, schedule).total;
  switch (j.event_type) {
    case "otc.bridge_payout": {
      if (sent(p.bridge_fee_usd)) return { expected: r2(num(p.bridge_fee_usd)), note: "bridge_fee_usd sent: check it against the invoice" };
      const src = String(p.source_asset || "OUSD").toUpperCase();
      // The rail as the rule chose it: a GBP payout goes by FPS unless sent by SWIFT
      return { expected: on({ kind: "PAYOUT", rail: bridgeRailOf(p), usd: num(p.usd_amount), sourceAsset: src, payments: num(p.payments, 1), orchestrated: src !== "USD" }) };
    }
    case "pro.usd_withdrawal": {
      if (sent(p.bridge_fee_usd)) return { expected: r2(num(p.bridge_fee_usd)), note: "bridge_fee_usd sent: check it against the invoice" };
      const src = String(p.source_asset || "USD").toUpperCase();
      return { expected: on({ kind: "PAYOUT", rail: paymentRailOf(p), usd: num(p.amount_usd), sourceAsset: src, orchestrated: src !== "USD" }) };
    }
    case "otc.payout_returned":
      return { expected: sent(p.return_fee_usd) ? r2(num(p.return_fee_usd)) : on({ kind: "RETURN" }) };
    case "otc.payout_resent":
      return { expected: sent(p.fee_usd) ? r2(num(p.fee_usd)) : on({ kind: "PAYOUT", rail: bridgeRailOf(p), usd: num(p.usd_amount), orchestrated: false }) };
    case "pro.bridge_va_onramp":
      return sent(p.bridge_fee_usd) ? { expected: r2(num(p.bridge_fee_usd)), note: "bridge_fee_usd sent" } : { expected: on({ kind: "VA_DEPOSIT", rail: p.payment_rail || "FEDNOW", usd: num(p.usd_deposited), sourceAsset: String(p.asset || "USDC").toUpperCase(), orchestrated: true }) };
    case "pro.usd_deposit":
      return sent(p.bridge_fee_usd) ? { expected: r2(num(p.bridge_fee_usd)), note: "bridge_fee_usd sent" } : { expected: on({ kind: "VA_DEPOSIT", rail: p.payment_rail || "FEDNOW", usd: num(p.amount_usd), orchestrated: false }) };
    case BRIDGE_EVENTS.BI:
      return { expected: null, note: "Invoice true-up and minimum re-measure: see the Bridge invoice control" };
    case BRIDGE_EVENTS.BM:
      return { expected: null, note: "Monthly minimum shortfall: see the Bridge invoice control" };
    default:
      return { expected: null, note: "Not a Bridge transaction: check against the Bridge order form by hand" };
  }
}
export function bridge(cx, def) {
  const tol = cx.settings.usd_tolerance;
  const schedule = cx.settings.bridge_fee_schedule;
  const ledger = balance(cx, SP, "10330", () => true, { opening: true });
  const found = statementFor(cx, "BRIDGE_BALANCE", "BRIDGE");
  const ext = found.statement ? r2(num(found.statement.balance)) : null;
  const fees = [];
  for (const j of cx.posted) {
    const ls = j.documents.filter((d) => d.company === SP).flatMap((d) => d.lines).filter((l) => l.account_no === "50130" && (l.dims?.RAIL === "BRIDGE" || isOtc(l)));
    if (!ls.length) continue;
    const charged = r2(ls.reduce((s, l) => s + signed(l), 0));
    let e;
    try {
      e = expectedBridgeFee(j, schedule);
    } catch (err) {
      e = { expected: null, note: err.message };
    }
    fees.push({ journal_id: j.id, value_date: j.value_date, trade_id: j.payload?.trade_id || null, event_type: j.event_type, step: j.step, charged, expected: e.expected, pass: e.expected == null ? null : near(charged, e.expected, tol), ...(e.note ? { note: e.note } : {}) });
  }
  const off = fees.filter((f) => f.pass === false);
  const checked = fees.filter((f) => f.expected != null);
  // 20120 by month: a closed month's fees stay open until its invoice (BI) is posted
  const months = [...new Set(cx.posted.filter((j) => j.documents.some((d) => d.company === SP && d.lines.some((l) => l.account_no === "20120"))).map((j) => ([BRIDGE_EVENTS.BI, BRIDGE_EVENTS.BM].includes(j.event_type) ? j.payload?.period : monthOf(j.value_date))))].filter(Boolean).sort();
  const byMonth = months.map((p) => {
    const l = bridgeLedger(cx.posted, p);
    const invoiced = l.invoice_journals.some((x) => x.status === "posted");
    const overdue = !invoiced && cx.asOf > addDaysIso(monthEnd(p), 10);
    return { period: p, fees_accrued: l.fees_accrued, minimum_accrued: l.minimum_accrued, open: l.open_20120, invoiced, overdue };
  });
  const overdue = byMonth.filter((m) => m.overdue);
  const rows = [
    recRow(cx, { rec: "BRIDGE_BALANCE", label: "10330 Bridge balance vs Bridge statement", account: "10330", currency: "USD", ledger, statement: ext, found, missingLabel: "Bridge", tol, external_label: "Bridge", ok: "Equal", diff: "an off-ramp, payout, deposit or invoice debit not posted" }),
    row({ label: "50130 Bridge fees accrued vs the order form", account: "50130", currency: "USD", ledger: r2(checked.reduce((s, f) => s + f.charged, 0)), external: r2(checked.reduce((s, f) => s + f.expected, 0)), external_label: "Order form", pass: !off.length, explain: off.length ? `${off.length} transaction(s) accrued off the order form: correct them or check the order form under Settings → Bridge & Augustus` : checked.length ? "On the order form" : "No Bridge fees accrued", items: fees }),
    row({ label: "20120 Accrued Bridge fees by month", account: "20120", currency: "USD", ledger: r2(byMonth.reduce((s, m) => s + m.open, 0)), pass: true, status: overdue.length ? "alert" : undefined, explain: overdue.length ? `${overdue.map((m) => m.period).join(", ")}: no invoice posted (BI) 10 days after month end: key Bridge's invoice` : byMonth.length ? "Every closed month invoiced, or still within 10 days" : "Nothing accrued", items: byMonth }),
  ];
  return result(def, cx, rows);
}
// ── 7b. Augustus National Bank ───────────────────────────────────────────────────────────────
// Stabyl Payments' deposit account (DDA, 10450) and the FBO programme (10451) against Augustus's
// statements; the FBO statement's virtual accounts (items) add up to it (Schedule B 2.3(d)); the
// Minimum Deposit Balance over the last days (GBTC 5.5); and a statement difference must be reported
// within 30 days of the statement or the statement counts as accepted (GBTC 4.2).
export const AUGUSTUS_STATEMENT_ACCOUNTS = { 10450: "Augustus DDA", 10451: "Augustus FBO" };
const AUGUSTUS_REPORT_DAYS = 30;
export function augustus(cx, def) {
  const tol = cx.settings.usd_tolerance;
  const c = chargesOf(cx);
  const live = !!c.augustusLiveFrom && cx.asOf >= c.augustusLiveFrom;
  const ledgerOn = (acct, date) => balance(cx, SP, acct, (l) => String(l.value_date) <= date, { opening: true });
  const rows = Object.entries(AUGUSTUS_STATEMENT_ACCOUNTS).map(([acct, label]) => {
    const found = statementFor(cx, "AUGUSTUS", "AUGUSTUS", acct);
    const ext = found.statement ? r2(num(found.statement.balance)) : null;
    const r = recRow(cx, { rec: `AUGUSTUS:${acct}`, label: `${acct} vs ${label} statement`, account: acct, currency: "USD", ledger: balance(cx, SP, acct, () => true, { opening: true }), statement: ext, found, missingLabel: `${label} ${acct}`, tol, external_label: "Augustus", diff: acct === "10451" ? "a client deposit or withdrawal not posted, or the deposit ledger out of step" : "an off-ramp, payout, fee or interest credit not posted" });
    // Not live yet (or nothing there and no statement): informs rather than fails
    if (!live && ext == null && Math.abs(r.ledger) < tol) return { ...r, pass: true, status: "info", explain: c.augustusLiveFrom ? `Augustus banking starts on ${c.augustusLiveFrom}` : "Augustus has no final approval yet: nothing to reconcile" };
    if (acct === "10451" && found.statement?.items?.length) {
      const sum = r2(found.statement.items.reduce((x, i) => x + num(i.amount), 0));
      r.explain += `; ${found.statement.items.length} virtual account(s) total ${sum}`;
    }
    return r;
  });
  // The oldest statement still different from the ledger at its date, with nothing reconciling it
  const stale = cx.statements
    .filter((st) => st.type === "AUGUSTUS" && st.as_of <= cx.asOf)
    .map((st) => ({ account: st.account, as_of: st.as_of, statement: r2(num(st.balance)), ledger: ledgerOn(st.account, st.as_of) }))
    .map((x) => ({ ...x, difference: r2(x.ledger - x.statement), deadline: addDaysIso(x.as_of, AUGUSTUS_REPORT_DAYS) }))
    .filter((x) => Math.abs(x.difference) >= tol && !cx.statements.some((st) => st.type === "AUGUSTUS" && st.account === x.account && st.as_of > x.as_of && st.as_of <= cx.asOf && Math.abs(r2(num(st.balance)) - ledgerOn(st.account, st.as_of)) < tol));
  const past = stale.filter((x) => cx.asOf > x.deadline);
  const soon = stale.filter((x) => cx.asOf <= x.deadline && cx.asOf >= addDaysIso(x.deadline, -10));
  rows.push(row({ label: `Statement differences reported within ${AUGUSTUS_REPORT_DAYS} days (GBTC 4.2)`, currency: "USD", ledger: r2(stale.reduce((x, y) => x + y.difference, 0)), pass: !past.length, status: !past.length && soon.length ? "alert" : undefined, explain: past.length ? `${past.length} difference(s) past the ${AUGUSTUS_REPORT_DAYS}-day deadline: the statement counts as accepted unless Augustus agrees otherwise` : soon.length ? `${soon.length} difference(s) due to be reported to Augustus by ${soon.map((x) => x.deadline).join(", ")}` : "No open statement differences", items: stale }));
  // Minimum Deposit Balance: each day's 10450 + 10451 over the last 31 days
  const t = augustusTermsOn(cx.asOf, c.augustusFeeSchedule);
  const from = addDaysIso(cx.asOf, -30);
  const startFrom = live && c.augustusLiveFrom > from ? c.augustusLiveFrom : from;
  const adb = {};
  for (let d = startFrom; d <= cx.asOf; d = addDaysIso(d, 1)) adb[d] = r2(ledgerOn("10450", d) + ledgerOn("10451", d));
  const m = minimumBalanceRuns(adb, t, { from: startFrom, to: cx.asOf });
  const warnAt = Math.max(1, num(t.minimumBreachDays, 10) - 3);
  rows.push(
    row({
      label: `Aggregate Daily Balance vs the USD ${num(t.minimumDepositUsd).toLocaleString("en-US")} minimum (GBTC 5.5)`,
      currency: "USD",
      ledger: adb[cx.asOf],
      external: num(t.minimumDepositUsd),
      external_label: "Minimum",
      pass: !live || !m.breach_on,
      status: !live ? "info" : !m.breach_on && m.longest_run >= warnAt ? "alert" : undefined,
      explain: !live ? "Augustus isn't live: no minimum applies yet" : m.breach_on ? `Below the minimum ${num(t.minimumBreachDays)} days in a row (from ${m.breach_on}): Augustus may stop interest and remove discounts; top up 10450` : m.longest_run ? `${m.days_below} day(s) below in the last 31, at most ${m.longest_run} in a row` : "At or above the minimum every day",
      items: Object.entries(adb).map(([date, v]) => ({ date, adb: v, below: v < num(t.minimumDepositUsd) })),
    }),
  );
  return result(def, cx, rows);
}
const addDaysIso = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// ── 8. Margin remittance ─────────────────────────────────────────────────────────────────────
// By trade and fill: a partly filled trade has a C3 and a C4 per fill (fill_seq, 1 when left out)
const fillKey = (j) => `${j.payload?.trade_id || j.id}#${num(j.payload?.fill_seq, 1) || 1}`;
export function marginRemittance(cx, def) {
  const tol = cx.settings.ngn_tolerance;
  const remitted = new Map();
  for (const j of cx.posted.filter((x) => x.event_type === "otc.margin_remitted")) {
    const k = fillKey(j);
    remitted.set(k, r2((remitted.get(k) || 0) + num(j.payload?.amount_ngn)));
  }
  const fills = new Map(cx.posted.filter((j) => j.event_type === C3).map((j) => [fillKey(j), j]));
  const trades = [...fills].map(([key, j]) => {
    const margin = c3Economics(j.payload || {}).margin;
    const paid = remitted.get(key) || 0;
    const fill = num(j.payload?.fill_seq, 1) || 1;
    return { trade_id: j.payload?.trade_id || j.id, ...(fill > 1 ? { fill_seq: fill } : {}), journal_id: j.id, value_date: j.value_date, route: j.payload?.route || null, client: j.payload?.client_name || j.payload?.client_id || null, prefunded: j.payload?.prefunded === true || j.payload?.prefunded === "true", margin, remitted: paid, outstanding: r2(margin - paid) };
  });
  const open = trades.filter((t) => Math.abs(t.outstanding) >= tol);
  const day = trades.filter((t) => t.value_date === cx.asOf);
  const dayMargin = r2(day.reduce((s, t) => s + t.margin, 0));
  const dayRemitted = r2(cx.posted.filter((j) => j.event_type === "otc.margin_remitted" && j.value_date === cx.asOf).reduce((s, j) => s + num(j.payload?.amount_ngn), 0));
  // What is left in Settyl's client account above what clients are owed
  const surplus = r2(Object.values(clientNaira(cx)).reduce((s, n) => s + n, 0) + balance(cx, SP, "21010"));
  const rows = [
    row({ label: `C4 remitted vs C3 margin on ${cx.asOf}`, currency: "NGN", ledger: dayRemitted, external: dayMargin, external_label: "C3 margin", pass: near(dayRemitted, dayMargin, tol), explain: near(dayRemitted, dayMargin, tol) ? (day.length ? "Equal" : "No trades executed on this date") : "Remit the day's margin (C4)" }),
    row({ label: "Trades with margin not yet remitted", currency: "NGN", ledger: r2(open.reduce((s, t) => s + t.outstanding, 0)), pass: !open.length, explain: open.length ? `${open.length} trade(s): post C4 for each` : "None of Stabyl's margin left in Settyl", items: open }),
  ];
  return result(def, cx, rows, { trades, figures: { client_account_surplus: surplus } });
}

// ── 9. Facility ──────────────────────────────────────────────────────────────────────────────
export function facility(cx, def) {
  const tol = cx.settings.ngn_tolerance;
  const principal = -balance(cx, ST, "25010", () => true, { opening: true });
  const interest = -balance(cx, ST, "25020", () => true, { opening: true });
  const found = statementFor(cx, "FACILITY", "KONGAPAY");
  const s = found.statement;
  const prefunded = new Set(cx.posted.filter((j) => j.event_type === "otc.prefunded_funding").map((j) => j.payload?.trade_id).filter(Boolean));
  const receivable = openItems(linesOf(cx, SP, (l) => l.account_no === "11010"), { opens: "debit" }).map((i) => ({ ...i, prefunded: prefunded.has(i.key) }));
  const stray = receivable.filter((i) => !i.prefunded);
  const balance11010 = balance(cx, SP, "11010");
  const rows = [
    recRow(cx, { rec: "FACILITY:principal", label: "25010 principal vs KongaPay facility statement", account: "25010", currency: "NGN", ledger: principal, statement: s ? r2(num(s.balance)) : null, found, missingLabel: "KongaPay facility", tol, external_label: "KongaPay", ok: "Equal", diff: "a drawdown (P1) or repayment (P5) not posted" }),
    recRow(cx, { rec: "FACILITY:interest", label: "25020 accrued interest vs KongaPay facility statement", account: "25020", currency: "NGN", ledger: interest, statement: s ? r2(num(s.interest)) : null, found, missingLabel: "KongaPay facility", tol, external_label: "KongaPay", ok: "Equal", diff: "daily interest (P6) or interest paid (P5) differs" }),
    // The loan is booked once (P0) and falls only when KongaPay is repaid (P5 repaid_to_kongapay)
    (() => {
      const size = num(chargesOf(cx).facilitySizeNgn);
      const repaid = r2(cx.posted.filter((j) => j.event_type === "otc.facility_repaid" && (j.payload?.repaid_to_kongapay === true || j.payload?.repaid_to_kongapay === "true")).reduce((t, j) => t + num(j.payload?.amount_ngn), 0));
      const want = r2(size - repaid);
      return row({ label: "25010 holds the facility disbursed (P0), less what KongaPay was repaid", account: "25010", currency: "NGN", ledger: principal, external: want, external_label: "Facility − repaid", pass: near(principal, want, tol), explain: near(principal, want, tol) ? "Equal" : principal < want ? "Short: book the disbursement (P0, Dr 10131 / Cr 25010) for what 25010 is missing" : "Above the facility: a P1 still crediting 25010, or a repayment not posted" });
    })(),
    // P6 (trades) + P6I (idle) for the month to date = KongaPay's interest charge for it, when keyed
    (() => {
      const m = monthOf(cx.asOf);
      const accrued = interestOf(cx.posted.filter((j) => ["otc.facility_interest", "otc.facility_idle_interest"].includes(j.event_type) && monthOf(j.value_date) === m));
      const charged = s && s.interest_charged !== undefined && s.interest_charged !== null && s.interest_charged !== "" ? r2(num(s.interest_charged)) : null;
      if (charged == null) return row({ label: `Interest accrued in ${m} (P6 + P6I) vs KongaPay's charge`, account: "70110", currency: "NGN", ledger: accrued, status: "info", pass: true, explain: "Key interest_charged (the month's interest to date) on the KongaPay facility statement to check it" });
      return row({ label: `Interest accrued in ${m} (P6 + P6I) vs KongaPay's charge`, account: "70110", currency: "NGN", ledger: accrued, external: charged, external_label: "KongaPay", pass: near(accrued, charged, tol), explain: near(accrued, charged, tol) ? "Equal" : accrued < charged ? "Short: a day's idle interest (P6I) or a trade's P6 not posted" : "Above KongaPay's charge: check the rate and the days accrued" });
    })(),
    row({ label: "Pre-funded trades vs 11010 client trade receivable", account: "11010", currency: "NGN", ledger: balance11010, external: r2(receivable.filter((i) => i.prefunded).reduce((t, i) => t + i.open, 0)), external_label: "Open pre-funded trades", pass: !stray.length && near(balance11010, receivable.reduce((t, i) => t + i.open, 0), tol), explain: stray.length ? `${stray.length} item(s) on 11010 with no pre-funding (P2)` : receivable.length ? `${receivable.length} pre-funded trade(s) awaiting the client's naira (P3)` : "Nothing open", items: receivable }),
  ];
  return result(def, cx, rows);
}

// ── 10. Execution variance ───────────────────────────────────────────────────────────────────
// USD volume per trade from C3's payable credit (21020; 21022 / 21023 at their USD value, l.credit);
// variance is Stabyl Payments' LCY (USD) on 40190
const PAYABLE_ACCOUNTS = Object.values(PAYOUT_PAYABLE);
function c3Volume(cx, pred = () => true) {
  return linesOf(cx, SP, (l) => PAYABLE_ACCOUNTS.includes(l.account_no) && pred(l)).filter((l) => l.event_type === C3 && signed(l) < 0);
}
export function executionVariance(cx, def) {
  const alertBps = cx.settings.execution_variance_alert_bps;
  const groups = new Map();
  const key = (l) => `${l.value_date}|${l.dims?.ROUTE || "—"}|${l.dims?.RAIL || "—"}`;
  const g = (k) => groups.get(k) || groups.set(k, { variance_usd: 0, volume_usd: 0, trades: new Set() }).get(k);
  for (const l of linesOf(cx, SP, (x) => x.account_no === "40190" && isOtc(x))) {
    const x = g(key(l));
    x.variance_usd += l.debit - l.credit; // unfavourable is a debit
    x.trades.add(l.payload?.trade_id || l.journal_id);
  }
  for (const l of c3Volume(cx, isOtc)) g(key(l)).volume_usd += l.credit;
  const rows = [...groups]
    .map(([k, x]) => {
      const [date, route, rail] = k.split("|");
      const bps = x.volume_usd ? r2((x.variance_usd / x.volume_usd) * 10000) : null;
      const alert = bps != null && bps > alertBps;
      return row({ label: `${date} · ${route} · ${rail}`, date, route, rail, currency: "USD", ledger: r2(x.variance_usd), volume_usd: r2(x.volume_usd), bps, trades: x.trades.size, status: alert ? "alert" : "info", explain: alert ? `${bps} bps unfavourable, above the ${alertBps} bps threshold: review the fill with the ${rail === "STABYLPRO" ? "desk" : "LP"}` : bps == null ? "No volume" : `${bps} bps${bps < 0 ? " (favourable)" : ""}` });
    })
    .sort((a, b) => b.date.localeCompare(a.date) || a.label.localeCompare(b.label));
  return result(def, cx, rows, { threshold_bps: alertBps });
}

// ── 11. Route margin ─────────────────────────────────────────────────────────────────────────
// (40110 + 40120 + 40130 − 40190 − 50110 to 50160 − 50180) ÷ USD volume, month to date, by ROUTE
// (rail costs by RAIL). 40130 is the arbitrage gain on a route A fill re-routed to B: it lands on the
// new route. 50180 is the commission accrued at each C3 for the agent a client was introduced by: a
// cost of that trade, on its route, kept apart from the rail costs.
// The Bridge minimum's shortfall (BM, Dr 50130) is a fixed monthly commitment, not a cost of any
// trade: it is reported on its own, with the margin after it, and kept out of the bps judged against
// the pricing model's per-trade target. So is the invoice's (BI) re-measurement or waiver of it; the
// invoice's fee true-up stays a rail cost. A line carries its commitment part as commitment_usd;
// lines posted before that field existed: a BM line is all commitment, a BI line headed "Minimum fee" too.
const COST_ACCOUNTS = ["50110", "50120", "50125", "50130", "50135", "50140", "50150", "50160"];
const AGENT_COMMISSION = "50180";
function commitmentOf(l) {
  if (l.account_no !== "50130") return 0;
  if (l.commitment_usd != null) return num(l.commitment_usd);
  if (l.event_type === BRIDGE_EVENTS.BM || (l.event_type === BRIDGE_EVENTS.BI && /^Minimum fee/.test(l.description || ""))) return l.debit - l.credit;
  return 0;
}
export function routeMargin(cx, def) {
  const from = `${monthOf(cx.asOf)}-01`;
  const inPeriod = (l) => isOtc(l) && l.value_date >= from;
  const routes = new Map();
  const r = (route) => routes.get(route) || routes.set(route, { spread: 0, fee: 0, arbitrage: 0, variance: 0, costs: 0, agent: 0, commitments: 0, volume: 0, by_rail: {} }).get(route);
  for (const l of linesOf(cx, SP, (x) => inPeriod(x) && ["40110", "40120", "40130", "40190", ...COST_ACCOUNTS, AGENT_COMMISSION].includes(x.account_no))) {
    const x = r(l.dims?.ROUTE || "—");
    const lcy = l.debit - l.credit;
    if (l.account_no === "40110") x.spread -= lcy;
    else if (l.account_no === "40120") x.fee -= lcy;
    else if (l.account_no === "40130") x.arbitrage -= lcy;
    else if (l.account_no === "40190") x.variance += lcy;
    else if (l.account_no === AGENT_COMMISSION) x.agent += lcy;
    else {
      const commitment = commitmentOf(l);
      x.commitments += commitment;
      const cost = lcy - commitment;
      if (!cost) continue;
      x.costs += cost;
      const rail = l.dims?.RAIL || "—";
      x.by_rail[rail] = r2((x.by_rail[rail] || 0) + cost);
    }
  }
  for (const l of c3Volume(cx, inPeriod)) r(l.dims?.ROUTE || "—").volume += l.credit;
  const targets = cx.settings.route_margin_target_bps || {};
  const rows = [...routes]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([route, x]) => {
      const margin = r2(x.spread + x.fee + x.arbitrage - x.variance - x.costs - x.agent);
      const commitments = r2(x.commitments);
      const after = r2(margin - commitments);
      const bps = x.volume ? r2((margin / x.volume) * 10000) : null;
      const afterBps = x.volume ? r2((after / x.volume) * 10000) : null;
      const target = targets[route] ?? null;
      const below = target != null && bps != null && bps < target;
      const minimum = commitments ? `; Bridge minimum shortfall $${commitments.toFixed(2)} kept apart (${afterBps ?? "—"} bps after it)` : "";
      return row({
        label: `Route ${route}`,
        route,
        currency: "USD",
        ledger: margin,
        volume_usd: r2(x.volume),
        bps,
        target_bps: target,
        bridge_minimum_shortfall: commitments,
        margin_after_commitments: after,
        bps_after_commitments: afterBps,
        components: { spread_40110: r2(x.spread), fee_40120: r2(x.fee), arbitrage_40130: r2(x.arbitrage), variance_40190: r2(x.variance), costs_50110_50160: r2(x.costs), agent_commission_50180: r2(x.agent), bridge_minimum_shortfall_50130: commitments, costs_by_rail: x.by_rail },
        status: below ? "alert" : "info",
        explain: (bps == null ? (commitments && !x.costs && !x.spread && !x.fee ? "No volume this month; only the Bridge minimum's shortfall" : "Costs with no volume this month") : target == null ? `${bps} bps month to date; no pricing-model target set for this route` : below ? `${bps} bps, below the ${target} bps target` : `${bps} bps, at or above the ${target} bps target`) + minimum,
      });
    });
  return result(def, cx, rows, { period_from: from, period_to: cx.asOf });
}

// ── 12. Fixed-cost allocation and transfer pricing (monthly) ─────────────────────────────────
// For a month: Settyl's settlement fee (the monthly C5, or from the fee schedule's start the fee at
// C4 on every trade with a margin), its cost of funds (P7) recharging the month's P6 and P6I with every
// trade-caused line split by ROUTE and CORRIDOR, Stabyl, Inc.'s recharge posted (Cr 13016), each
// markup inside its agreed range, and in December the settlement fee's true-up (C5T) before the close.
export function fixedCostAllocation(cx, def, { period } = {}) {
  // Mid-month, the month to check is the last closed one
  const p = period || (cx.asOf === monthEnd(monthOf(cx.asOf)) ? monthOf(cx.asOf) : previousMonth(monthOf(cx.asOf)));
  const close = monthEnd(p);
  const charges = chargesOf(cx);
  const all = cx.state.journals.filter((j) => (j.payload?.period || String(j.value_date).slice(0, 7)) === p);
  const inMonth = cx.state.journals.filter((j) => String(j.value_date).slice(0, 7) === p && j.status !== "rejected");
  const terms = settlementFeeOn(close, charges);
  const feeAtC4 = terms && String(terms.from).slice(0, 7) <= p;
  const rows = [];
  const steps = [...(feeAtC4 ? [] : [["otc.settlement_service_fee", "C5", "50150"]]), ["otc.cost_of_funds_recharge", "P7", "50160"]];
  for (const [code, step, acct] of steps) {
    const js = all.filter((j) => j.event_type === code && j.status !== "rejected");
    const posted = js.filter((j) => j.status === "posted");
    // P7's idle interest and handling lines belong to no trade (unattributed): no route needed
    const unallocated = posted.flatMap((j) => j.documents.filter((d) => d.company === SP).flatMap((d) => d.lines)).filter((l) => l.account_no === acct && !l.unattributed && (!l.dims?.ROUTE || !l.dims?.CORRIDOR));
    const pending = js.filter((j) => j.status !== "posted");
    rows.push(
      row({
        label: `${step} ${code === "otc.settlement_service_fee" ? "settlement service fee" : "cost-of-funds recharge"} for ${p}`,
        account: acct,
        currency: "NGN",
        ledger: r2(posted.reduce((s, j) => s + num(j.payload?.amount_ngn ?? j.amount), 0)),
        pass: !pending.length && !unallocated.length && (posted.length > 0 || step === "P7"),
        explain: pending.length ? `${pending.map((j) => `${j.id} (${j.status})`).join(", ")}: post before the close` : unallocated.length ? `${unallocated.length} ${acct} line(s) without ROUTE and CORRIDOR` : posted.length ? "Posted and split by route and corridor" : step === "P7" ? "None: no pre-funding interest this month" : "Not posted: Settyl's fee for the month is missing",
        items: js.map((j) => ({ journal_id: j.id, status: j.status, value_date: j.value_date })),
      }),
    );
  }
  if (feeAtC4) {
    // Every trade with a margin carries Settyl's fee (40510 on its C4)
    const c4s = inMonth.filter((j) => j.event_type === "otc.margin_remitted" && num(j.payload?.amount_ngn) > 0);
    const noFee = c4s.filter((j) => !j.documents.some((d) => d.company === ST && d.lines.some((l) => l.account_no === "40510")));
    const fees = r2(c4s.flatMap((j) => j.documents.filter((d) => d.company === ST).flatMap((d) => d.lines)).filter((l) => l.account_no === "40510").reduce((t, l) => t + l.credit - l.debit, 0));
    rows.push(row({ label: `Settlement fee at C4 for ${p} (${terms.fee_pct}% of the margin from ${terms.from})`, account: "40510", currency: "NGN", ledger: fees, pass: !noFee.length, explain: noFee.length ? `${noFee.length} C4(s) with a margin and no settlement fee: they were staged before the fee started, or sent fee_pct 0` : c4s.length ? `${c4s.length} C4(s), each with its fee` : "No margin remitted this month", items: noFee.map((j) => ({ journal_id: j.id, status: j.status, value_date: j.value_date })) }));
  }
  // P7 recharges what Settyl accrued: the month's P6 and P6I interest at cost (before the gross-up)
  const accrued = r2(
    inMonth
      .filter((j) => j.status === "posted" && ["otc.facility_interest", "otc.facility_idle_interest"].includes(j.event_type))
      .flatMap((j) => j.documents.filter((d) => d.company === ST).flatMap((d) => d.lines))
      .filter((l) => l.account_no === "70110")
      .reduce((t, l) => t + l.debit - l.credit, 0),
  );
  const p7s = all.filter((j) => j.event_type === "otc.cost_of_funds_recharge" && j.status === "posted");
  const recharged = r2(p7s.reduce((t, j) => t + num(j.payload?.interest_ngn ?? (j.payload?.allocations || []).reduce((s, a) => s + num(a.interest_ngn), 0)) + num(j.payload?.idle_interest_ngn), 0));
  if (accrued || recharged)
    rows.push(row({ label: `P7 recharges the month's interest (P6 + P6I) for ${p}`, account: "50160", currency: "NGN", ledger: recharged, external: accrued, external_label: "Accrued (70110)", pass: near(recharged, accrued, num(cx.settings.ngn_tolerance) || 1), explain: near(recharged, accrued, num(cx.settings.ngn_tolerance) || 1) ? "Recharged in full, at cost" : recharged < accrued ? "Not all of the month's interest is recharged: stage P7 (the form takes P6 and P6I from the ledger)" : "P7 recharges more interest than Settyl accrued" }));
  // Markups inside their agreed ranges (the console's markupRanges)
  const ranges = charges.markupRanges || {};
  const inRange = (k, v) => !ranges[k] || (v >= ranges[k][0] - 1e-9 && v <= ranges[k][1] + 1e-9);
  const marks = [
    ...(terms ? [["settlement", "Settlement fee markup", terms.markup_pct]] : []),
    ["handling", "P7 handling markup", num(charges.costOfFundsHandlingMarkupPct)],
    ["shared", "Shared-services markup", num(charges.incRechargeMarkupPct)],
    ...(charges.sharedCostPools || []).filter((e) => e.pool !== "OWNER" && e.markup_pct !== null && e.markup_pct !== undefined && entryOn(charges.sharedCostPools, p, (x) => x.pool === e.pool) === e && num(e.markup_pct) > 0).map((e) => ["shared", `Shared-cost pool ${e.pool} markup`, num(e.markup_pct)]),
  ];
  const out = marks.filter(([k, , v]) => !inRange(k, v));
  rows.push(row({ label: `Markups inside their agreed ranges (${p})`, pass: !out.length, explain: out.length ? out.map(([k, n, v]) => `${n} ${v}% is outside ${ranges[k][0]}–${ranges[k][1]}%`).join("; ") : marks.map(([, n, v]) => `${n} ${v}%`).join(", "), items: marks.map(([k, n, v]) => ({ name: n, markup_pct: v, range: ranges[k] || null })) }));
  // December: the year's settlement fee trued up (C5T) before the close
  if (p.endsWith("-12") && feeAtC4) {
    const year = p.slice(0, 4);
    const tu = cx.state.journals.filter((j) => j.event_type === "otc.settlement_fee_true_up" && String(j.payload?.year) === year && j.status !== "rejected");
    const ok = tu.some((j) => j.status === "posted" && j.value_date <= close);
    rows.push(row({ label: `Settlement fee true-up (C5T) for ${year}`, account: "40510", pass: ok, explain: ok ? "Posted before the close" : tu.length ? `${tu.map((j) => `${j.id} (${j.status})`).join(", ")}: post it before the close` : `Not posted: true up the year's fees to Settyl's cost base + ${terms.markup_pct}% before the close`, items: tu.map((j) => ({ journal_id: j.id, status: j.status, value_date: j.value_date })) }));
  }
  const recharge = all.filter((j) => j.status === "posted" && !String(j.event_type).startsWith("otc.mercury") && j.documents.some((d) => d.company === SP && d.lines.some((l) => l.account_no === IC.DUE_TO["STABYL-INC"] && l.credit > 0)));
  rows.push(row({ label: `Stabyl, Inc. recharge to Stabyl Payments for ${p}`, account: IC.DUE_TO["STABYL-INC"], pass: recharge.length > 0 && recharge.every((j) => j.value_date <= close), explain: recharge.length ? `Posted (${[...new Set(recharge.map((j) => j.payload?.pool || "PEOPLE"))].join(", ")})` : "Not posted: recharge Stabyl, Inc.'s shared costs (ic.shared_cost_recharge, by pool and key: Stabyl Payments Dr 61010 / Cr 13016) before the close; Mercury payout fees are recharged on each B2-Inc payout", items: recharge.map((j) => ({ journal_id: j.id, value_date: j.value_date })) }));
  return result(def, cx, rows, { period: p, close_date: close, settlement_fee: feeAtC4 ? terms : null });
}

// ── 13. FX sanity ────────────────────────────────────────────────────────────────────────────
export function fxSanity(cx, def) {
  const tol = cx.settings.fx_sanity_tolerance_usd;
  const rows = [];
  for (const company of [SP, ST]) {
    const ls = linesOf(cx, company, (l) => l.account_no === "79010" && isOtc(l));
    const lcy = company === ST ? "NGN" : "USD";
    const net = r2(ls.reduce((s, l) => s + l.debit - l.credit, 0));
    const usd = lcy === "USD" ? net : r2(net / (cx.rates.NGN || 1));
    const byCorridor = {};
    for (const l of ls) byCorridor[l.dims?.CORRIDOR || "—"] = r2((byCorridor[l.dims?.CORRIDOR || "—"] || 0) + l.debit - l.credit);
    rows.push(row({ label: `79010 (PRODUCT = OTC) · ${company}`, currency: lcy, ledger: net, usd, lines: ls.length, by_corridor: byCorridor, pass: Math.abs(usd) <= tol, explain: Math.abs(usd) <= tol ? `Close to zero (${net >= 0 ? "loss" : "gain"} ${Math.abs(net)} ${lcy})` : `Above USD ${tol}: check the deal and book rates on the largest lines` }));
  }
  return result(def, cx, rows, { tolerance_usd: tol });
}

// ── 15. Payout coverage ──────────────────────────────────────────────────────────────────────
// If every open payout fell due today, is there enough behind it? From C3 on, the client's claim is
// the payout owed (21020 – 21023); what backs it moves with the trade's steps. Each account's
// balance is the trade's own lines (by trade ID), HOLDER = CLIENT (Stabyl Pro clients' money) left out.
const BACKING = {
  10310: "desk", 10321: "stablecoin", 10322: "stablecoin", 10323: "stablecoin", 10325: "stablecoin",
  10330: "cash", 10350: "cash", 10450: "cash",
  13015: "cash", // Stabyl, Inc. holds the trade's USD at Mercury (10510) and owes it to Stabyl Payments
  11510: "lp", 11511: "lp", 11512: "lp",
};
const BACKING_LABEL = { naira: "Client naira at Settyl, committed to the LP or desk", desk: "Desk naira (10310)", stablecoin: "Stablecoin (10321 – 10325)", cash: "USD at the rails (10330, 10350, 10450, Mercury)", lp: "Owed by LPs (11510 – 11512), unsecured" };
// Stabyl's own USD that can make up a shortfall
const SPARE_ACCOUNTS = ["10220", "10330", "10350", "10450"];
const own = (l) => l.dims?.HOLDER !== "CLIENT";

export function payoutCoverage(cx, def) {
  const limit = num(cx.settings.payout_coverage_alert_bps);
  const usd = (amount, ccy) => (amount / (cx.rates[ccy] || 1)) * (cx.rates.USD || 1);
  // Per trade: naira its C3s committed (USD owed × the executed rate) that A1 / B1 hasn't paid out
  // yet, and the executed rate. The margin in the same account is Stabyl's own: not counted.
  const naira = new Map(), rates = new Map();
  for (const j of cx.posted) {
    const p = j.payload || {}, id = p.trade_id || j.id;
    if (j.event_type === C3) {
      rates.set(id, num(p.actual_buy_rate));
      // Pre-funded (P2): the LP or desk was paid from the facility before the C3
      if (!(p.prefunded === true || p.prefunded === "true")) naira.set(id, r2((naira.get(id) || 0) + c3Economics(p).ngnPaid));
    } else if (j.event_type === "otc.desk_funded" || j.event_type === "otc.lp_funded") naira.set(id, r2((naira.get(id) || 0) - num(p.amount_ngn)));
  }
  const held = new Map(); // trade → its backing lines
  for (const l of linesOf(cx, SP, (x) => BACKING[x.account_no] && own(x))) {
    const id = l.payload.trade_id || l.journal_id;
    if (!held.has(id)) held.set(id, []);
    held.get(id).push(l);
  }

  const rows = [], trades = [], byKind = {}, byLp = {}, used = {};
  for (const { account, currency } of payablesInUse(cx)) {
    const open = new Map();
    for (const i of openPayouts(cx, account)) {
      const t = open.get(i.key) || { ...i, open: 0 };
      open.set(i.key, { ...t, open: r2(t.open + i.open) });
    }
    for (const t of open.values()) {
      if (t.open < 0.005) continue; // paid out with nothing owed: payout ageing reports it
      const rate = rates.get(t.key);
      // Naira at the trade's executed rate (NGN per destination unit), anything else at the day's rate
      const inCcy = (amt, ccy) => (ccy === currency ? amt : ccy === "NGN" && rate ? amt / rate : (amt / (cx.rates[ccy] || 1)) * (cx.rates[currency] || 1));
      const parts = {};
      const put = (kind, ccy, amt) => { if (amt > 0.005) parts[kind] = (parts[kind] || 0) + inCcy(amt, ccy); };
      const committed = Math.max(0, naira.get(t.key) || 0);
      put("naira", "NGN", committed);
      const balances = {};
      for (const l of held.get(t.key) || []) {
        const k = `${l.account_no}|${l.currency}|${BACKING[l.account_no] === "lp" ? l.dims?.RAIL || "—" : ""}`;
        balances[k] = (balances[k] || 0) + signed(l);
      }
      for (const [k, amt] of Object.entries(balances)) {
        const [acct, ccy, lp] = k.split("|");
        // Below zero: a fee on a fill already paid, met from own money
        if (amt <= 0.005) continue;
        put(BACKING[acct], ccy, amt);
        if (SPARE_ACCOUNTS.includes(acct)) used[acct] = (used[acct] || 0) + usd(amt, ccy);
        if (lp) byLp[lp] = (byLp[lp] || 0) + usd(amt, ccy);
      }
      for (const [k, v] of Object.entries(parts)) byKind[k] = (byKind[k] || 0) + usd(v, currency);
      const backing = r2(Object.values(parts).reduce((s, v) => s + v, 0));
      const short = r2(Math.max(0, t.open - backing));
      trades.push({ ...t, trade_id: t.key, backing, short, short_bps: Math.round((short / t.open) * 100000) / 10, short_usd: usd(short, currency), committed_ngn: committed, parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, r2(v)])) });
    }
    const mine = trades.filter((t) => t.account === account);
    if (currency !== "USD" && !mine.length) continue;
    const over = mine.filter((t) => t.short > cx.settings.usd_tolerance && t.short_bps > limit);
    const owed = r2(mine.reduce((s, t) => s + t.open, 0));
    const short = r2(mine.reduce((s, t) => s + t.short, 0));
    rows.push(
      row({
        label: `${account} open payouts vs what backs them, by trade`,
        currency,
        ledger: owed,
        external: r2(owed - short), // a trade's surplus doesn't cover another's shortfall
        external_label: "backed",
        pass: true,
        status: over.length ? "alert" : undefined,
        explain: !mine.length ? "Nothing open" : over.length ? `${over.length} trade(s) short by more than ${limit} bps (${over.slice(0, 5).map((t) => t.key).join(", ")}${over.length > 5 ? ", …" : ""}): find the missing step or the loss` : short ? `Short by ${currency} ${short} in all, each trade within ${limit} bps (conversion spreads and rail fees)` : "Every open payout is backed in full",
        coverage: mine.map(({ key, customer, client_name, source, currency, open, backing, short, short_bps, parts }) => ({ trade_id: key, client: client_name || customer, source, currency, open, backing, short, short_bps, over_limit: short_bps > limit, parts })),
      }),
    );
  }

  const shortUsd = r2(trades.reduce((s, t) => s + t.short_usd, 0));
  const spare = r2(SPARE_ACCOUNTS.reduce((s, a) => s + balance(cx, SP, a, own, { opening: true }) - (used[a] || 0), 0));
  const covered = shortUsd <= cx.settings.usd_tolerance || spare >= shortUsd;
  rows.push(row({ label: "Shortfalls vs Stabyl's own spare USD (10220, 10330, 10350, 10450)", currency: "USD", ledger: shortUsd, external: spare, external_label: "own spare USD", pass: covered, difference: null, explain: shortUsd <= cx.settings.usd_tolerance ? "No shortfall to cover" : covered ? "Own money covers every shortfall" : `USD ${r2(shortUsd - Math.max(0, spare)).toFixed(2)} of open payouts has nothing behind it. Escalate the same day` }));

  // The committed naira has to be there: client naira at Settyl beyond what is still owed on 21010
  const committed = r2(trades.reduce((s, t) => s + t.committed_ngn, 0));
  if (committed > 0) {
    const free = r2(Object.values(clientNaira(cx)).reduce((s, n) => s + n, 0) + balance(cx, SP, "21010"));
    const there = free >= committed - cx.settings.ngn_tolerance;
    rows.push(row({ label: "Naira committed to LPs and the desk vs client naira at Settyl beyond 21010", currency: "NGN", ledger: committed, external: free, external_label: "at Settyl", pass: there, difference: null, explain: there ? "Still at Settyl; anything above it is margin to remit (C4)" : "Settyl doesn't hold the naira these trades' LPs or desk are due: post A1 / B1 if it was paid, or escalate" }));
  }
  const kinds = Object.entries(BACKING_LABEL).filter(([k]) => byKind[k] > 0.005);
  for (const [k, label] of kinds) rows.push(row({ label, currency: "USD", ledger: r2(byKind[k]), status: "info", ...(k === "lp" ? { explain: Object.entries(byLp).sort((a, b) => b[1] - a[1]).map(([c, v]) => `${c} USD ${r2(v).toFixed(2)}`).join(" · ") } : {}) }));
  return result(def, cx, rows, { figures: { shortfall_usd: shortUsd, own_spare_usd: spare, backing_usd: Object.fromEntries(kinds.map(([k]) => [k, r2(byKind[k])])), lp_exposure_usd: Object.fromEntries(Object.entries(byLp).map(([k, v]) => [k, r2(v)])) } });
}

// ── 14. Payout ageing ────────────────────────────────────────────────────────────────────────
export function payoutAgeing(cx, def) {
  const days = cx.settings.payout_ageing_business_days;
  const rows = [];
  for (const { account, currency } of payablesInUse(cx)) {
    const all = openPayouts(cx, account).map((i) => ({ ...i, due_by: addBusinessDays(i.value_date, days) }));
    const items = all.filter((i) => i.open > 0);
    const overpaid = all.filter((i) => i.open < 0);
    const late = items.filter((i) => cx.asOf > i.due_by);
    if (currency !== "USD" && !all.length) continue;
    rows.push(row({ label: `${account} items older than T+${days}`, currency, ledger: r2(late.reduce((s, i) => s + i.open, 0)), pass: !late.length, explain: late.length ? `${late.length} payout(s) late: chase the rail, or post the payout or return (R1)` : items.length ? `${items.length} payout(s) open, all within T+${days}` : "Nothing open", items: late.length ? late : items }));
    if (overpaid.length)
      rows.push(row({ label: `${account} paid out with no open liability`, currency, ledger: r2(overpaid.reduce((s, i) => s + i.open, 0)), pass: false, explain: `${overpaid.length} payout(s) posted before, or above, the C3 that owes them: post the C3 or check the trade ID`, items: overpaid }));
  }
  return result(def, cx, rows);
}
