// Checks the engine against the worked figures in the posting guides.
// Run: npm run test:engine
import assert from "node:assert/strict";
import { ACCOUNTS, BUSINESS_UNITS, COMPANIES, companyById, consolidationAccountOf, DEFAULT_RATES, GROUP_STATEMENT_LINES, groupChart, IC_ELIMINATIONS, IC_RECHARGE_ELIMINATION, STATEMENT_LINES, TAX_DEFAULTS, taxCodeOf, taxCodesFor, translationMethodOf } from "./domain.js";
import { consolidationRates, eliminationRows, monthDays, ratesMonthOf } from "./consolidation.js";
import { buildGroupStatements, periodOf, statementCsv } from "./groupStatements.js";
import { buildJournal, ledgerFrom, lotFrom, stageCode, stbDocumentNo } from "./engine.js";
import { makeDocNoFactory, nextStamp } from "./docno.js";
import { buildBcRequest, sameDocument, simulatePost } from "./bc.js";
import { bcConfig } from "./bcConfig.js";
import { setTaxDefaults, taxDefaultsOf, taxDefaultsView, taxReport } from "./tax.js";
import { RULES, c3Economics, lockUsdOwed, principalFor } from "./rules.js";
import * as ctl from "./controls/index.js";
import { matchItems, openItems } from "./controls/lib.js";
import { augustusDailyBalances, augustusMonthFees, c3Margin, fitsFill, monthPrincipalByRoute, monthVolumeByRoute, p2Terms, reconcileFxAccounts } from "./service.js";
import { AUGUSTUS_FEE_SCHEDULE, augustusFeeFor, augustusTermsOn, clientRatePct, conversionFee, dailyInterest, depositTierFor, fboAccountFeesFor, minimumBalanceRuns, monthInterest, platformFeeFor } from "./augustusFees.js";
import * as tp from "./transferPricing.js";
import { bridgeFloatCheck, withdrawalChecks } from "./balanceChecks.js";
import { ratesToAdd, ratesToReplace } from "./bcRates.js";
import { cbnNgnOn } from "./cbn.js";
import { datesToFetch } from "./rateHistory.js";
import { managementAccounts } from "./managementAccounts.js";
import { clientProfitability } from "./clientProfitability.js";
import { bridgeFeeFor, bridgeMinimumFor, normaliseBridgeRow, reconcileBridgeInvoice } from "./bridgeFees.js";
import { BRIDGE_ACTIVITY_2026_10_11, BRIDGE_INVOICE_NOV_2026, BRIDGE_INVOICE_OCT_2026 } from "./fixtures/bridge-2026-10-11.js";

const SP_ID = "STABYL-PAY";
// A trade step takes the trade's stamp (fixed here); anything else a placeholder
const STAMP = "1765843200";
const DOCNO = ({ tradeId, stage, fill }) => (tradeId ? stbDocumentNo(STAMP, stage, fill) : "TEST");
const ctx = { rates: DEFAULT_RATES, docNoFactory: DOCNO };
const build = (event_type, payload, value_date = "2026-12-09") => buildJournal({ event_type, external_id: "T", value_date, payload }, ctx);
const line = (doc, acct) => doc.lines.find((l) => l.account_no === acct);
// An account's lines in a document added up (a Bridge fee posts one line per component)
const sumOf = (doc, acct) => Math.round(doc.lines.filter((l) => l.account_no === acct).reduce((t, l) => t + l.amount_fcy, 0) * 100) / 100;
// Build events in order, each seeing the ledger of the ones before it (as the service does).
// Each step is [event_type, payload, BC daily NGN rate on that day].
const chain = (steps) => {
  const done = [];
  for (const [event_type, payload, ngn = DEFAULT_RATES.NGN] of steps) {
    const rates = { ...DEFAULT_RATES, NGN: ngn, CNGN: ngn };
    done.push(buildJournal({ event_type, external_id: "T", value_date: "2026-12-09", payload }, { rates, docNoFactory: DOCNO, book: ledgerFrom(done) }));
  }
  return done;
};
// Net [currency, LCY] of an account in one company across journals
const netOf = (journals, company, acct) => {
  let fcy = 0, lcy = 0;
  for (const j of journals) {
    assert.deepEqual(j.errors, [], j.rule?.code);
    for (const d of j.documents) {
      if (d.company !== company) continue;
      assert.equal(d.totals.debit, d.totals.credit, `${j.rule.code} ${company} unbalanced`);
      for (const l of d.lines.filter((x) => x.account_no === acct)) {
        fcy += (l.debit > 0 ? 1 : -1) * l.amount_fcy;
        lcy += l.debit - l.credit;
      }
    }
  }
  return [Math.round(fcy * 100) / 100 + 0, Math.round(lcy * 100) / 100 + 0];
};
let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
};

console.log("Posting engine self-test");

check("every posting account is on exactly one financial statement line, on the right side", () => {
  const seen = new Map();
  for (const l of STATEMENT_LINES)
    for (const no of l.accounts) {
      assert.ok(!seen.has(no), `${no} is on both ${seen.get(no)} and ${l.name}`);
      seen.set(no, l.name);
      const a = ACCOUNTS.find((x) => x.no === no);
      assert.ok(a && a.type === "Posting", `${no} on ${l.name} is not a Stabyl posting account`);
      const incomeLine = ["Income", "Cost of Goods Sold", "Expense"].includes(l.parent[0]);
      assert.equal(incomeLine, Number(no[0]) >= 4, `${no} (${a.name}) is on the wrong statement for ${l.name}`);
    }
  for (const a of ACCOUNTS.filter((x) => x.type === "Posting")) assert.ok(seen.has(a.no), `${a.no} ${a.name} is on no statement line`);
});

check("consolidation: every posting account has a consolidation account in the group chart; 13011–13016 go to their pair's elimination account", () => {
  const chart = new Map(groupChart().map((a) => [a.no, a]));
  for (const c of COMPANIES)
    for (const a of ACCOUNTS.filter((x) => x.type === "Posting" && x.companies.includes(c.id))) {
      const to = consolidationAccountOf(c.id, a.no);
      assert.ok(to, `${c.id} ${a.no} has no consolidation account`);
      assert.equal(chart.get(to)?.type, "Posting", `${c.id} ${a.no} consolidates into ${to}, not a posting account of the group`);
      assert.equal(Number(to[0]) >= 4, Number(a.no[0]) >= 4, `${a.no} → ${to} changes statement`);
    }
  // each pair's account takes exactly the Due From and Due To of both companies of the pair
  for (const e of IC_ELIMINATIONS) {
    const into = COMPANIES.flatMap((c) => ACCOUNTS.filter((a) => a.intercompany && a.type === "Posting" && a.companies.includes(c.id) && consolidationAccountOf(c.id, a.no) === e.account).map((a) => `${c.id}:${a.no}`));
    assert.equal(into.length, 4, `${e.account}: ${into.join(", ")}`);
    for (const id of e.pair) assert.equal(into.filter((x) => x.startsWith(id)).length, 2, `${e.account} from ${id}`);
  }
  for (const no of ["13010", "13011", "13016", "40510", "50150"]) assert.ok(!chart.has(no), `${no} is eliminated, not in the group chart`);
  assert.equal(consolidationAccountOf("SETTYL", "13012"), "13091");
  assert.equal(consolidationAccountOf("STABYL-PAY", "13013"), "13091");
  assert.equal(consolidationAccountOf("STABYL-INC", "13011"), "13092");
  assert.equal(consolidationAccountOf("STABYL-PAY", "50160"), IC_RECHARGE_ELIMINATION);
  assert.deepEqual(["40110", "50110", "79010", "10220", "13013", "21010", "30010"].map(translationMethodOf), ["averageRate", "averageRate", "averageRate", "closingRate", "closingRate", "closingRate", "historicalRate"]);
  assert.deepEqual(BUSINESS_UNITS.map((b) => [b.code, b.currency]), [["STABYL-PAY", ""], ["SETTYL", "NGN"], ["STABYL-INC", ""]]);
});

check("consolidation: every group posting account is on exactly one of the group's statement lines, on the right side", () => {
  const posting = groupChart().filter((a) => a.type === "Posting");
  for (const a of posting) {
    const lines = GROUP_STATEMENT_LINES.filter((l) => l.accounts.includes(a.no));
    assert.equal(lines.length, 1, `${a.no} ${a.name} is on ${lines.length} group statement lines`);
    assert.equal(["Income", "Cost of Goods Sold", "Expense"].includes(lines[0].parent[0]), Number(a.no[0]) >= 4, `${a.no} on ${lines[0].name}`);
  }
});

check("consolidation: every rule's sample, consolidated at one closing rate, eliminates on 13091–13093", () => {
  const rate = DEFAULT_RATES.NGN;
  const net = {};
  // fx.revaluation's sample is a lone LCY adjustment to Stabyl Payments' 13013 with no balance behind
  // it; in a ledger it moves 13013 to the closing rate, which is what lets it meet Settyl's side
  for (const r of RULES.filter((x) => x.code !== "fx.revaluation"))
    for (const d of build(r.code, r.sample, r.sampleDate).documents)
      for (const l of d.lines) {
        const to = consolidationAccountOf(d.company, l.account_no);
        const usd = (l.debit - l.credit) / (companyById(d.company).lcy === "NGN" ? rate : 1);
        net[to] = (net[to] || 0) + usd;
      }
  const total = Object.values(net).reduce((s, v) => s + v, 0);
  assert.ok(Math.abs(total) < 0.5, `the group balances (${total})`);
  for (const e of IC_ELIMINATIONS) assert.ok(Math.abs(net[e.account] || 0) < 0.5, `${e.account} (${e.pair.join("/")}) left ${net[e.account]}`);
});

check("consolidation rates: average over the month's closed days, closing on its last day; USD business units untranslated", () => {
  const days = monthDays("2026-11");
  assert.equal(days.length, 30);
  const state = { rateHistory: {}, rateHistoryMeta: {} };
  days.forEach((d, i) => {
    state.rateHistory[d] = { NGN: 1400 + i, GBP: 0.8 };
    state.rateHistoryMeta[d] = { source: "historical" };
  });
  const r = consolidationRates(state, "2026-11");
  const st = r.business_units.find((u) => u.code === "SETTYL");
  assert.equal(st.average_rate, 1414.5);
  assert.equal(st.closing_rate, 1429);
  assert.equal(st.days_averaged, 30);
  assert.ok(r.complete);
  assert.deepEqual(r.business_units.find((u) => u.code === "STABYL-PAY"), { code: "STABYL-PAY", company: "STABYL-PAY", company_name: "Stabyl Payments Ltd", currency: "USD", translated: false, average_rate: 1, closing_rate: 1, days_averaged: 0 });
  // the last day still on intraday rates: no closing rate, the month isn't complete
  state.rateHistoryMeta["2026-11-30"] = { source: "latest" };
  const open = consolidationRates(state, "2026-11");
  assert.equal(open.business_units.find((u) => u.code === "SETTYL").closing_rate, null);
  assert.deepEqual(open.missing_days, ["2026-11-30"]);
  assert.equal(open.provisional, false);
  // provisional (a trial before month-end): the last closed day's rate stands in, and says so
  state.rateHistoryMeta["2026-11-29"] = { source: "latest" };
  const trial = consolidationRates(state, "2026-11", { provisional: true });
  const ts = trial.business_units.find((u) => u.code === "SETTYL");
  assert.ok(trial.provisional && !trial.complete);
  assert.equal(ts.closing_rate, 1427, "28 Nov's rate");
  assert.equal(ts.closing_date, "2026-11-28");
  assert.equal(ts.days_averaged, 28);
  assert.equal(ts.average_rate, 1413.5);
  // once the month's last day is closed, provisional changes nothing
  state.rateHistoryMeta["2026-11-29"] = state.rateHistoryMeta["2026-11-30"] = { source: "historical" };
  const done = consolidationRates(state, "2026-11", { provisional: true });
  assert.equal(done.provisional, false);
  assert.equal(done.business_units.find((u) => u.code === "SETTYL").closing_rate, 1429);
  assert.throws(() => consolidationRates(state, "2026-13"), /YYYY-MM/);
});

check("consolidation rates in BC: a business unit's rates are matched to the month they belong to; BC's placeholder matches none", () => {
  const rate = (startingDate, ngn) => ({ startingDate, exchangeRateAmount: ngn, relationalExchangeRateAmount: 1 });
  const rows = [rate("2026-01-01", 1435), ...monthDays("2026-11").map((d, i) => rate(d, 1400 + i)), ...monthDays("2026-12").slice(0, 27).map((d, i) => rate(d, 1450 + i))];
  // the same figures the console works out from the same history
  const state = { rateHistory: {}, rateHistoryMeta: {} };
  for (const r of rows) {
    state.rateHistory[r.startingDate] = { NGN: r.exchangeRateAmount };
    state.rateHistoryMeta[r.startingDate] = { source: "historical" };
  }
  const nov = consolidationRates(state, "2026-11").business_units.find((u) => u.code === "SETTYL");
  assert.deepEqual(ratesMonthOf(rows, nov.average_rate, nov.closing_rate), { month: "2026-11", average: 1414.5, closing: 1429 });
  assert.equal(ratesMonthOf(rows, 1435, 1435), null, "the starting rate BC fills in is no month's");
  assert.equal(ratesMonthOf(rows, 1414.5, 1430), null, "both rates must match");
  assert.equal(ratesMonthOf(rows, 1463, 1476), null, "December has no closing rate until its last day is loaded");
});

check("consolidation eliminations: equal and opposite sides pass; a mismatch names the pair", () => {
  const e = (bu, amt) => ({ businessUnitCode: bu, debitAmount: amt > 0 ? amt : 0, creditAmount: amt < 0 ? -amt : 0 });
  const { rows, recharges } = eliminationRows({ 13091: [e("STABYL-PAY", 6972.13), e("SETTYL", -6972.4)], 13092: [e("STABYL-PAY", 500), e("STABYL-INC", -480)], 49900: [e("SETTYL", -100), e("STABYL-PAY", 101.2)] });
  const by = Object.fromEntries(rows.map((r) => [r.account_no, r]));
  assert.ok(by["13091"].pass, "0.27 is translation rounding");
  assert.ok(!by["13092"].pass && by["13092"].balance === 20 && /STABYL-PAY and STABYL-INC/.test(by["13092"].explain));
  assert.ok(by["13093"].pass && by["13093"].entries === 0);
  assert.equal(recharges.balance, 1.2);
});

check("group statements: from Stabyl Group's entries, by business unit, opening balances carried, and they tie", () => {
  const acct = (number, name, accountCategory, accountSubcategory) => ({ number, name, accountCategory, accountSubcategory });
  const accounts = [acct("10130", "Bank", "Assets", "Cash"), acct("13091", "IC Elimination", "Assets", "Intercompany Eliminations"), acct("21110", "Client Balances", "Liabilities", "Client Funds Payable"), acct("40110", "OTC FX Spread Revenue", "Income", "OTC Revenue"), acct("50110", "Rail Fees", "Cost_x0020_of_x0020_Goods_x0020_Sold", "Payment Rail and Liquidity Costs"), acct("30050", "CTA", "Equity", "Cumulative Translation Adjustment")];
  const e = (postingDate, documentNumber, accountNumber, businessUnitCode, amt) => ({ postingDate, documentNumber, accountNumber, businessUnitCode, debitAmount: amt > 0 ? amt : 0, creditAmount: amt < 0 ? -amt : 0 });
  const entries = [
    // November: SETTYL earns 100 in cash; STABYL-PAY takes 500 of client money; the IC pair eliminates
    e("2026-11-30", "CONS-2611", "10130", "SETTYL", 100), e("2026-11-30", "CONS-2611", "40110", "SETTYL", -100),
    e("2026-11-30", "CONS-2611", "10130", "STABYL-PAY", 500), e("2026-11-30", "CONS-2611", "21110", "STABYL-PAY", -500),
    e("2026-11-30", "CONS-2611", "13091", "SETTYL", -40), e("2026-11-30", "CONS-2611", "13091", "STABYL-PAY", 40),
    // December: STABYL-PAY pays a 30 rail fee; SETTYL's translation moves cash by 2 (CTA)
    e("2026-12-31", "CONS-2612", "50110", "STABYL-PAY", 30), e("2026-12-31", "CONS-2612", "10130", "STABYL-PAY", -30),
    e("2026-12-31", "CONS-2612", "10130", "SETTYL", 2), e("2026-12-31", "CONS-2612", "30050", "SETTYL", -2),
    e("2027-01-05", "CONS-2701", "10130", "SETTYL", 999), e("2027-01-05", "CONS-2701", "40110", "SETTYL", -999), // after the period: left out
  ];
  const r = buildGroupStatements({ entries, accounts, units: ["STABYL-PAY", "SETTYL", "STABYL-INC"], ...periodOf({ month: "2026-12" }) });
  assert.deepEqual([r.from, r.to, r.business_units, r.documents, r.entries], ["2026-12-01", "2026-12-31", ["SETTYL", "STABYL-INC", "STABYL-PAY"], ["CONS-2612"], 10]);
  assert.deepEqual(r.problems, []);
  assert.equal(r.summary.net_income, -30, "December only: the rail fee");
  assert.equal(r.summary.cost_of_sales, 30, "Cost_x0020_of_x0020_Goods_x0020_Sold is decoded");
  assert.deepEqual([r.summary.total_assets, r.summary.total_liabilities, r.summary.total_equity], [572, 500, 72], "equity: November's 100 and December's −30 retained, plus CTA 2");
  assert.deepEqual([r.summary.cash_start, r.summary.cash_end], [600, 572]);
  const cf = r.statements.find((s) => s.key === "cash-flow");
  assert.deepEqual(cf.rows.find((x) => x.cells[0] === "Total effect of exchange rates").cells, ["Total effect of exchange rates", 2], "CTA is translation, not financing");
  const re = r.statements.find((s) => s.key === "retained-earnings");
  assert.deepEqual(re.rows.map((x) => x.cells[1]), [100, -30, 0, 70]);
  const is = r.statements.find((s) => s.key === "income-statement");
  assert.deepEqual(is.rows.find((x) => x.cells[0] === "NET INCOME").cells, ["NET INCOME", "", 0, 0, -30, -30], "a column per business unit, then the group");
  assert.deepEqual(r.statements.map((s) => s.key), ["trial-balance", "income-statement", "balance-sheet", "cash-flow", "retained-earnings"]);
  assert.match(statementCsv(r, is), /^Stabyl Group – Income statement\r\n2026-12-01 to 2026-12-31\r\n.*\r\n\r\nLine,Account,SETTYL,STABYL-INC,STABYL-PAY,Group\r\n/);
  // A one-sided entry (no balancing line) doesn't tie, and says so
  const broken = buildGroupStatements({ entries: [...entries, e("2026-12-31", "CONS-2612", "10130", "STABYL-PAY", 5)], accounts, units: ["STABYL-PAY", "SETTYL"], from: "2026-12-01", to: "2026-12-31" });
  assert.ok(!broken.ties && broken.problems.some((p) => /trial balance is out by 5/.test(p)), JSON.stringify(broken.problems));
  assert.throws(() => periodOf({ month: "2026-13x" }), /YYYY-MM/);
  assert.throws(() => periodOf({ from: "2026-12-31", to: "2026-12-01" }), /after/);
});

check("client profitability: every rule's sample, posted, splits net profit into clients and the rest", () => {
  const journals = RULES.map((r, i) => ({ ...build(r.code, r.sample, "2026-12-09"), id: `J${i}`, status: "posted", value_date: "2026-12-09", payload: r.sample, event_type: r.code }));
  const s = { journals, openings: {}, rates: DEFAULT_RATES, clients: [{ id: "CL-1042", name: "Adeyemi Imports Ltd" }] };
  for (const company of ["STABYL-PAY", "SETTYL", "STABYL-INC", "GROUP"]) {
    const q = { company, from: "2026-12-01", to: "2026-12-31" };
    const cp = clientProfitability(s, q);
    assert.equal(cp.totals.net_income, managementAccounts(s, q).income_statement.net_profit, `${company}: clients + not attributed = net profit`);
  }
  const pay = clientProfitability(s, { company: "STABYL-PAY", from: "2026-12-01", to: "2026-12-31" });
  assert.ok(pay.clients.length > 0, "sample journals carry clients");
  const named = pay.clients.find((c) => c.client_id === "CL-1042");
  if (named) assert.equal(named.client_name, "Adeyemi Imports Ltd");
  const none = clientProfitability(s, { company: "STABYL-PAY", from: "2027-01-01", to: "2027-01-31" });
  assert.equal(none.clients.length, 0);
  assert.throws(() => clientProfitability(s, { company: "STABYL-PAY", from: "2026-12-31", to: "2026-12-01" }), /after/);
});

check("every rule's sample payload builds a valid, balanced journal", () => {
  for (const r of RULES) {
    const j = build(r.code, r.sample, r.sampleDate);
    assert.deepEqual(j.errors, [], `${r.code}: ${j.errors.join("; ")}`);
    for (const d of j.documents) assert.equal(d.totals.debit, d.totals.credit, `${r.code} ${d.company} unbalanced`);
  }
});

check("C3 matches OTC guide §5 (per transaction)", () => {
  const j = build("otc.conversion_executed", RULES.find((r) => r.code === "otc.conversion_executed").sample);
  const d = j.documents[0];
  assert.equal(line(d, "21010").debit, 6972.13);
  assert.equal(line(d, "40190").debit, 24.03);
  assert.equal(line(d, "21020").credit, 6896.55);
  assert.equal(line(d, "40120").credit, 3.48);
  assert.equal(line(d, "40110").credit, 96.12);
  assert.equal(line(d, "79030").credit, 0.01);
});

check("C3 matches OTC guide §9 (daily batch)", () => {
  const j = build("otc.conversion_executed", { principal_ngn: 50000000, fee_ngn: 25000, usd_owed: 34482.76, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01", corridor: "NGN-USD" });
  const d = j.documents[0];
  assert.equal(line(d, "21010").debit, 34860.63);
  assert.equal(line(d, "40190").debit, 120.15);
  assert.equal(line(d, "21020").credit, 34482.76);
  assert.equal(line(d, "40120").credit, 17.42);
  assert.equal(line(d, "40110").credit, 480.59);
});

check("C2 posts in both companies as intercompany", () => {
  const j = build("otc.client_deposit", { amount_ngn: 10005000, corridor: "NGN-USD" });
  assert.equal(j.documents.length, 2);
  assert.equal(line(j.documents[0], "10130").debit, 10005000);
  assert.equal(line(j.documents[1], "21010").credit, 6972.13);
});

check("intercompany legs post to Due To / Due From per counterparty, never to the 13010 total", () => {
  const j = build("otc.client_deposit", { amount_ngn: 10005000, corridor: "NGN-USD" });
  assert.equal(line(j.documents[0], "13012").credit, 10005000); // Settyl: Due To – Stabyl Payments
  assert.equal(line(j.documents[1], "13013").debit, 6972.13); // Stabyl Payments: Due From – Settyl
  for (const r of RULES) for (const d of build(r.code, r.sample, r.sampleDate).documents) assert.ok(!d.lines.some((l) => l.account_no === "13010"), r.code);
  const manual = buildJournal({ event_type: "manual.journal", external_id: "T", value_date: "2026-12-09", payload: { company: "SETTYL", lines: [{ account_no: "13010", debit: 100 }, { account_no: "10131", credit: 100 }] } }, ctx);
  assert.ok(manual.errors.some((e) => e.includes("is a Total account")), JSON.stringify(manual.errors));
});

// The demo's daily rate (1435) equals every sample deal rate, which hides FX residuals. Here the
// BC daily rate is 1450 and trades execute at 1435: once NGN 21010 and 13013 clear in currency,
// they must clear in Stabyl Payments' USD too, with the difference in 79010.
check("21010 and 13013 clear in USD as well as NGN when the deal rate ≠ the daily rate", () => {
  const run = (steps) => chain(steps.map(([t, p]) => [t, p, 1450]));
  const net = (journals, acct) => {
    let fcy = 0, lcy = 0;
    for (const j of journals) {
      assert.deepEqual(j.errors, []);
      for (const d of j.documents) {
        if (d.company !== "STABYL-PAY") continue;
        assert.equal(d.totals.debit, d.totals.credit);
        for (const l of d.lines.filter((x) => x.account_no === acct)) {
          fcy += (l.debit > 0 ? 1 : -1) * l.amount_fcy;
          lcy += l.debit - l.credit;
        }
      }
    }
    return [Math.round(fcy * 100) / 100 + 0, Math.round(lcy * 100) / 100 + 0];
  };
  const deposit = ["otc.client_deposit", { amount_ngn: 10005000, corridor: "NGN-USD" }];
  const trade = ["otc.conversion_executed", { principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "A", rail: "STABYLPRO", corridor: "NGN-USD" }];
  const margin = ["otc.margin_remitted", { amount_ngn: 108450.75, corridor: "NGN-USD" }];
  const routeA = run([deposit, trade, ["otc.desk_funded", { amount_ngn: 9896549.25, rate: 1435, corridor: "NGN-USD", route: "A" }], margin]);
  assert.deepEqual(net(routeA, "21010"), [0, 0], "21010 (NGN, USD) after C2 + C3");
  assert.deepEqual(net(routeA, "13013"), [0, 0], "13013 (NGN, USD) after C2 + A1 + C4");
  const routeB = run([deposit, ["otc.lp_funded", { amount_ngn: 9896549.25, usd_due: 6896.55, rate: 1435, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD", kongapay_fee_ngn: 0 }], margin]);
  assert.deepEqual(net(routeB, "13013"), [0, 0], "13013 (NGN, USD) after C2 + B1 + C4");
  const fx = routeA[1].documents[0].lines.find((l) => l.account_no === "79010");
  assert.ok(fx && fx.dims.PRODUCT === "OTC", "C3 posts the realised difference to 79010");
});

// KongaPay's payout fee on A1, B1 and P2: Settyl pays it from own funds (10131) on Stabyl Payments'
// behalf and recharges it at cost in the same journal, so Settyl's P&L carries none of it.
check("A1, B1 and P2 recharge KongaPay's payout fee to Stabyl Payments", () => {
  const steps = [
    ["otc.desk_funded", { amount_ngn: 1435000, rate: 1435, corridor: "NGN-USD", route: "A" }],
    ["otc.lp_funded", { amount_ngn: 1435000, rate: 1435, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" }],
    ["otc.prefunded_funding", { amount_ngn: 1435000, rate: 1435, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" }],
  ];
  for (const [type, p] of steps) {
    const [j] = chain([[type, p, 1450]]);
    assert.deepEqual(j.errors, [], type);
    const doc = (c) => j.documents.find((d) => d.company === c);
    const st = doc("SETTYL").lines, sp = doc("STABYL-PAY").lines;
    assert.ok(st.some((l) => l.account_no === "10131" && l.credit && l.amount_fcy === 50 && l.description === "KongaPay payout fee"), `${type}: Settyl pays NGN 50 from 10131`);
    assert.ok(!st.some((l) => l.account_no === "50110"), `${type}: no fee in Settyl's P&L`);
    const fee = sp.find((l) => l.account_no === "50110");
    assert.ok(fee && fee.debit > 0 && fee.amount_fcy === 50 && fee.dims.RAIL === "KONGAPAY" && fee.dims.ROUTE === p.route, `${type}: Stabyl Payments Dr 50110 RAIL = KONGAPAY`);
    // The recharge is its own payable (13014 / 13011), so the trade's 13013 lot is left for C4
    assert.ok(sp.some((l) => l.account_no === "13014" && l.credit && l.amount_fcy === 50), `${type}: Stabyl Payments Cr 13014`);
    assert.ok(st.some((l) => l.account_no === "13011" && l.debit && l.amount_fcy === 50), `${type}: Settyl Dr 13011`);
    assert.ok(!sp.some((l) => l.account_no === "13013" && l.amount_fcy === 50), `${type}: nothing on 13013`);
  }
  // C2R: the refund's payout fee, recharged the same way; no route → refused
  const [c2r] = chain([["otc.client_refund", { reason: "EXCESS", amount_ngn: 500000, route: "A", corridor: "NGN-USD" }, 1450]]);
  assert.deepEqual(c2r.errors, []);
  assert.ok(c2r.documents.find((d) => d.company === "STABYL-PAY").lines.some((l) => l.account_no === "50110" && l.amount_fcy === 50 && l.dims.RAIL === "KONGAPAY"), "C2R recharges the KongaPay fee");
  const [noRoute] = chain([["otc.client_refund", { reason: "EXCESS", amount_ngn: 500000, corridor: "NGN-USD" }, 1450]]);
  assert.ok(noRoute.errors.some((e) => e.includes("route is required for KongaPay")));
  const [none] = chain([["otc.desk_funded", { amount_ngn: 1435000, rate: 1435, corridor: "NGN-USD", route: "A", kongapay_fee_ngn: 0 }, 1450]]);
  assert.ok(!none.documents.some((d) => d.lines.some((l) => l.account_no === "50110")), "kongapay_fee_ngn: 0 posts no fee");
});

// Console charges reach the rules through ctx.charges; a payload value still wins
check("OTC charges from the console: KongaPay fee schedule and markup, P7 markup, C5 monthly fee, P6 facility rate, Bridge fee, Pro and cNGN fees", () => {
  const charges = { kongapayFeeSchedule: [{ from: "2026-01-01", amount_ngn: 75 }, { from: "2026-12-10", amount_ngn: 100 }], kongapayFeeMarkupPct: 10, costOfFundsMarkupPct: 8, serviceFeeMonthlyNgn: 2000000 };
  const opts = { rates: DEFAULT_RATES, docNoFactory: DOCNO, charges };
  const run = (event_type, payload, value_date = "2026-12-09") => buildJournal({ event_type, external_id: "T", value_date, payload }, opts);
  const lines = (j, c) => j.documents.find((d) => d.company === c).lines;
  const a1 = run("otc.desk_funded", { amount_ngn: 1435000, rate: 1435, corridor: "NGN-USD", route: "A" });
  assert.deepEqual(a1.errors, []);
  assert.equal(lines(a1, "SETTYL").find((l) => l.account_no === "10131").amount_fcy, 75, "fee on 9 Dec from the schedule");
  assert.equal(lines(a1, "SETTYL").find((l) => l.account_no === "40510").amount_fcy, 7.5, "10% markup to 40510");
  assert.equal(lines(a1, "STABYL-PAY").find((l) => l.account_no === "50110").amount_fcy, 82.5, "Stabyl Payments bears fee + markup");
  const later = run("otc.desk_funded", { amount_ngn: 1435000, rate: 1435, corridor: "NGN-USD", route: "A" }, "2026-12-12");
  assert.equal(lines(later, "SETTYL").find((l) => l.account_no === "10131").amount_fcy, 100, "schedule's next entry from 10 Dec");
  const override = run("otc.desk_funded", { amount_ngn: 1435000, rate: 1435, corridor: "NGN-USD", route: "A", kongapay_fee_ngn: 60, kongapay_fee_markup_pct: 0 });
  assert.equal(lines(override, "STABYL-PAY").find((l) => l.account_no === "50110").amount_fcy, 60, "payload overrides the console");
  // P7: interest at cost (no markup on it), grossed up for the console's Canadian withholding; the
  // console's handling markup on the handling cost
  const p7 = buildJournal({ event_type: "otc.cost_of_funds_recharge", external_id: "T", value_date: "2026-12-09", payload: { interest_ngn: 8750, handling_cost_ngn: 1000, route: "B-DIRECT", corridor: "NGN-USD" } }, { ...opts, charges: { ...charges, costOfFundsHandlingMarkupPct: 8, caInterestWhtSchedule: [{ from: "2026-01-01", pct: 12.5 }] } });
  assert.deepEqual(p7.errors, []);
  assert.deepEqual(lines(p7, "STABYL-PAY").filter((l) => l.account_no === "50160").map((l) => l.amount_fcy), [10000, 1080], "interest 8,750 grossed up to 10,000; handling 1,000 + 8%");
  assert.equal(lines(p7, "SETTYL").find((l) => l.account_no === "11970").amount_fcy, 1250, "Settyl's WHT receivable");
  const c5 = run("otc.settlement_service_fee", { allocations: [{ route: "A", corridor: "NGN-USD", principal_ngn: 1 }, { route: "B-VIA", corridor: "NGN-USD", principal_ngn: 2 }] });
  assert.deepEqual(c5.errors, []);
  assert.deepEqual(lines(c5, "STABYL-PAY").filter((l) => l.account_no === "50150").map((l) => l.amount_fcy), [666666.67, 1333333.33], "C5 uses the console's monthly fee, split by principal");
  // P6: the console's facility rate; rate_pa on the accrual wins
  const withRate = { ...opts, charges: { ...charges, facilityRatePct: 36.5, bridgeFeeSchedule: [{ from: "2026-01-01", orchestrationBps: 10, ousdCredit: true, swiftBps: 20, swiftFlatUsd: 30, railFlatUsd: { WIRE: 7 } }] } };
  const p6 = (payload) => buildJournal({ event_type: "otc.facility_interest", external_id: "T", value_date: "2026-12-09", payload: { principal_ngn: 1000000, days: 1, corridor: "NGN-USD", ...payload } }, withRate);
  assert.equal(lines(p6({}), "SETTYL").find((l) => l.account_no === "70110").amount_fcy, 1000, "36.5% a year on NGN 1m is NGN 1,000 a day");
  assert.equal(lines(p6({ rate_pa: 0.073 }), "SETTYL").find((l) => l.account_no === "70110").amount_fcy, 200, "rate_pa overrides the console");
  assert.equal(lines(run("otc.facility_interest", { principal_ngn: 365000, corridor: "NGN-USD" }), "SETTYL").find((l) => l.account_no === "70110").amount_fcy, 270, "default 27%");
  // Bridge: the console's order form on A4–A5 (wire USD 7 a payment; SWIFT 20 bps + USD 30 a payment;
  // orchestration 10 bps unless paid from OUSD), accrued to 20120
  const a45 = (extra) => buildJournal({ event_type: "otc.bridge_payout", external_id: "T", value_date: "2026-12-09", payload: { usd_amount: 10000, payments: 2, route: "A", corridor: "NGN-USD", ...extra } }, withRate);
  // Net, signed: from OUSD the orchestration fee and its credit both post (Dr / Cr 50130)
  const netOn = (j, acct) => Math.round(lines(j, "STABYL-PAY").filter((l) => l.account_no === acct).reduce((t, l) => t + (l.debit ? l.amount_fcy : -l.amount_fcy), 0) * 100) / 100;
  const bridge = (j) => netOn(j, "50130");
  assert.equal(bridge(a45({ swift: false })), 14, "wire from OUSD: 2 × USD 7, orchestration credited");
  assert.equal(bridge(a45({ swift: true })), 80, "SWIFT: 20 bps + 2 × USD 30");
  assert.equal(bridge(a45({ source_asset: "USDC" })), 24, "wire from USDC: 2 × USD 7 + 10 bps orchestration");
  assert.equal(-netOn(a45({}), "20120"), 14, "accrued to 20120, not out of 10330");
  // Pro and cNGN: Multigate fees, cNGN deposit fee, Vantage rate, Polytope rebate from the console
  const pro = { ...opts, charges: { ...charges, multigate: { GHS: { payinPct: 1, payoutFee: 25 } }, cngnDepositFeeBps: 5, vantageRatePct: 36.5, polytopeRebateBps: 3 } };
  const one = (event_type, payload, acct) => {
    const j = buildJournal({ event_type, external_id: "T", value_date: "2026-12-09", payload }, pro);
    assert.deepEqual(j.errors, [], event_type);
    return j.documents.flatMap((d) => d.lines).filter((l) => l.account_no === acct).reduce((t, l) => t + l.amount_fcy, 0);
  };
  assert.equal(one("pro.multigate_deposit", { client_id: "CL-1", asset: "GHS", amount: 10000 }, "50170"), 100, "1% pay-in");
  assert.equal(one("pro.multigate_payout", { client_id: "CL-1", asset: "GHS", amount: 1000 }, "50110"), 25, "GHS 25 payout");
  assert.equal(one("cngn.client_deposit", { client_id: "CL-1", amount_cngn: 1000000 }, "40430"), 500, "5 bps");
  assert.equal(one("cngn.vantage_accrual", { eod_balance_cngn: 1000000, days: 1 }, "40410"), 1000, "36.5% a year");
  assert.equal(one("cngn.polytope_accrual", { qualifying_volume_ngn: 1000000 }, "40420"), 300, "3 bps");
});

// The daily rate moves between steps (guide §9: C2 on T−1 settles on T; or rates reloaded in the
// day). Reliefs must use the rate each balance was booked at, not today's daily rate.
check("21010, 13013 and 10310 clear in USD when the daily rate moves between C2, C3, A1, A2 and C4", () => {
  const SP = "STABYL-PAY";
  const js = chain([
    ["otc.client_deposit", { amount_ngn: 10005000, corridor: "NGN-USD" }, 1450], // T−1
    ["otc.client_deposit", { amount_ngn: 20010000, corridor: "NGN-USD" }, 1441], // today's new inflow, stays open
    ["otc.conversion_executed", { principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "A", rail: "STABYLPRO", corridor: "NGN-USD" }, 1440],
    ["otc.desk_funded", { kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, corridor: "NGN-USD", route: "A" }, 1440],
    ["otc.desk_purchase", { amount_ngn: 9896549.25, asset: "USDT", amount_received: 6891.75, rate: 1436, corridor: "NGN-USD", route: "A" }, 1440],
    ["otc.margin_remitted", { amount_ngn: 108450.75, corridor: "NGN-USD" }, 1442],
  ]);
  // Today's deposit is still open. 21010 is pooled at average cost: C3 relieved NGN 10,005,000 at
  // the average booking rate of both deposits, so what's left mirrors 13013 exactly.
  const open21010 = netOf(js, SP, "21010");
  assert.equal(open21010[0], -20010000);
  assert.deepEqual(netOf(js, SP, "13013"), [20010000, -open21010[1]], "13013 mirrors 21010 in NGN and USD");
  assert.deepEqual(netOf(js, SP, "10310"), [0, 0], "10310 clears although A2's fill (1436) differs from A1's rate (1435)");
  const c3 = js[2].documents[0];
  assert.equal(line(c3, "21010").rate_source, "book rate");
  assert.ok(line(c3, "79010"), "C3 posts deal vs book to 79010");
  // Converting today's deposit on a later day, at yet another daily rate, clears 21010 in USD too
  const later = chain([
    ...[
      ["otc.client_deposit", { amount_ngn: 10005000, corridor: "NGN-USD" }, 1450],
      ["otc.client_deposit", { amount_ngn: 20010000, corridor: "NGN-USD" }, 1441],
    ],
    ["otc.conversion_executed", { principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "A", rail: "STABYLPRO", corridor: "NGN-USD" }, 1440],
    ["otc.conversion_executed", { principal_ngn: 20000000, fee_ngn: 10000, client_sell_rate: 1452, quoted_buy_rate: 1433, actual_buy_rate: 1436, route: "B-DIRECT", rail: "LP02", corridor: "NGN-USD" }, 1447],
  ]);
  assert.deepEqual(netOf(later, SP, "21010"), [0, 0], "21010 clears in NGN and USD");
});

check("pre-funded trade (P0, P1, P2, C3 prefunded, P3, P4, C4, P5, P6, P7): 11010 clears; client naira passes through to own funds", () => {
  const SP = "STABYL-PAY";
  const js = chain([
    ["otc.facility_disbursed", { amount_ngn: 9896549.25 }, 1450],
    ["otc.facility_drawdown", { amount_ngn: 9896549.25 }, 1450],
    ["otc.prefunded_funding", { kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, route: "B-DIRECT", lp_code: "LP01", usd_due: 6896.55, corridor: "NGN-USD" }, 1450],
    ["otc.conversion_executed", { principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01", corridor: "NGN-USD", prefunded: true }, 1450],
    ["otc.lp_confirmed", { usd_amount: 6896.55, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" }, 1450],
    ["otc.prefunded_client_paid", { amount_ngn: 10005000, corridor: "NGN-USD" }, 1462], // client pays days later
    ["otc.prefunded_released", { amount_ngn: 10005000 }, 1462],
    ["otc.margin_remitted", { amount_ngn: 108450.75, corridor: "NGN-USD", prefunded: true }, 1462],
    ["otc.facility_interest", { principal_ngn: 9896549.25, days: 3, corridor: "NGN-USD" }, 1462],
    ["otc.facility_repaid", { amount_ngn: 9896549.25, interest_ngn: 21962.21, repaid_to_kongapay: true }, 1462],
    ["otc.cost_of_funds_recharge", { interest_ngn: 21962.21, route: "B-DIRECT", corridor: "NGN-USD" }, 1465],
  ]);
  assert.equal(js[1].memoOnly, true, "P1 earmarks the facility: nothing posts");
  assert.equal(js[1].documents.length, 0);
  assert.deepEqual(netOf(js, SP, "11010"), [0, 0], "11010");
  assert.deepEqual(netOf(js, SP, "21010"), [0, 0], "21010 never used");
  assert.deepEqual(netOf(js, SP, "11510"), [0, 0], "11510");
  // Settyl: the client's naira arrives as client money (P3) and leaves it in full (P4); the facility,
  // its interest and the margin are paid from own funds (10131), which ends down by the interest paid
  const settylLines = js.flatMap((j) => j.documents.filter((d) => d.company === "SETTYL").flatMap((d) => d.lines));
  const net = (f) => Math.round(settylLines.filter(f).reduce((s, l) => s + l.debit - l.credit, 0) * 100) / 100 + 0;
  assert.equal(net((l) => l.account_no === "10130" && l.dims.HOLDER === "CLIENT"), 0, "10130 CLIENT nets to zero");
  assert.equal(net((l) => l.account_no === "10130" && l.dims.HOLDER !== "CLIENT"), 0, "no OWN money in 10130");
  assert.equal(net((l) => l.account_no === "10131"), -21962.21, "10131 down by the interest paid");
  assert.ok(settylLines.filter((l) => l.account_no === "10131").every((l) => l.dims.HOLDER === "OWN"));
  assert.deepEqual(netOf(js, "SETTYL", "25010"), [0, 0]);
  assert.deepEqual(netOf(js, "SETTYL", "25020"), [0, 0]);
  // Intercompany: what's left is the P7 recharge, NGN-for-NGN in both companies: the interest at cost
  // (Settyl receives it in full), grossed up for 12.5% Canadian withholding (25,099.67 = 21,962.21 ÷ 0.875)
  assert.deepEqual(netOf(js, "SETTYL", "13012"), [21962.21, 21962.21]);
  assert.equal(netOf(js, SP, "13013")[0], -21962.21);
  const p3 = js[5].documents.find((d) => d.company === SP);
  assert.ok(line(p3, "79010"), "P3 realises FX on the pre-funded receivable");
  const p7 = js[10].documents.find((d) => d.company === SP);
  assert.equal(line(p7, "50160").amount_fcy, 25099.67);
  assert.equal(line(p7, "50160").dims.ROUTE, "B-DIRECT");
  assert.equal(line(p7, "20180").tax_code, "CA-NR12.5");
  assert.equal(line(js[10].documents.find((d) => d.company === "SETTYL"), "11970").amount_fcy, 3137.46, "Settyl's WHT receivable: 25,099.67 − 21,962.21");
});

check("IC settlement clears the Due To / Due From pair in both companies, either direction; over-settling is refused", () => {
  const SP = "STABYL-PAY";
  // Stabyl Payments pays Settyl the P7 recharge at a later daily rate: 13013 clears at book, the rest is 79010
  const recharge = ["otc.cost_of_funds_recharge", { interest_ngn: 7686.78, wht_pct: 0, route: "B-DIRECT", corridor: "NGN-USD" }, 1435];
  const spPays = chain([recharge, ["ic.settlement", { partner: "SETTYL", payer: SP, amount_ngn: 7686.78 }, 1368]]);
  assert.deepEqual(netOf(spPays, "SETTYL", "13012"), [0, 0]);
  assert.deepEqual(netOf(spPays, SP, "13013"), [0, 0], "13013 clears in NGN and USD");
  assert.deepEqual(netOf(spPays, "SETTYL", "10131"), [7686.78, 7686.78]);
  const s = spPays[1].documents.find((d) => d.company === SP);
  assert.equal(line(s, "13013").rate_source, "book rate");
  assert.equal(line(s, "10210").credit, 5.62, "naira paid at the daily rate (7,686.78 / 1,368)");
  assert.equal(line(s, "79010").debit, 0.26, "realised FX loss");
  assert.deepEqual([line(s, "79010").dims.PRODUCT, line(s, "79010").dims.CORRIDOR], ["OTC", "NGN-USD"]);

  // Settyl pays Stabyl Payments (Settyl owes after C2, e.g. unremitted margin); part payment leaves the rest open
  const deposit = ["otc.client_deposit", { amount_ngn: 10005000, route: "B-DIRECT", corridor: "NGN-USD" }, 1450];
  const settylPays = chain([deposit, ["ic.settlement", { partner: "SETTYL", payer: "SETTYL", amount_ngn: 5000 }, 1450]]);
  assert.deepEqual(netOf(settylPays, "SETTYL", "13012"), [-10000000, -10000000]);
  assert.deepEqual(netOf(settylPays, "SETTYL", "10131"), [-5000, -5000]);
  assert.equal(netOf(settylPays, SP, "10210")[0], 5000);

  // Stabyl, Inc. ⇄ Stabyl Payments settles in USD through Mercury and Operating Bank – USD
  const inc = chain([
    ["otc.mercury_received", { usd_amount: 6896.55, lp_code: "LP03", route: "B-INC", corridor: "NGN-USD" }],
    ["ic.settlement", { partner: "STABYL-INC", payer: "STABYL-INC", amount_usd: 6896.55 }],
  ]);
  assert.deepEqual(netOf(inc, "STABYL-INC", "13012"), [0, 0]);
  assert.deepEqual(netOf(inc, SP, "13015"), [0, 0]);
  assert.deepEqual(netOf(inc, SP, "10220"), [6896.55, 6896.55]);

  // Guards: more than is owed, the wrong payer, an unknown partner
  const errs = (steps) => chain(steps).at(-1).errors.join(" ");
  assert.match(errs([recharge, ["ic.settlement", { partner: "SETTYL", payer: SP, amount_ngn: 9000 }]]), /exceeds the open balance/);
  assert.match(errs([recharge, ["ic.settlement", { partner: "SETTYL", payer: "SETTYL", amount_ngn: 100 }]]), /owes nothing/);
  assert.match(errs([["ic.settlement", { partner: "LIGHTHOUSE", payer: SP, amount_ngn: 1 }]]), /partner must be/);
});

check("IC settlement with balance RECHARGE pays the KongaPay and Mercury fee recharges; trade balances are left alone", () => {
  const SP = "STABYL-PAY";
  // KongaPay's fee recharged by Settyl on A1 (NGN 10,000 at 1435), paid later at 1368: 13014 clears at book, the rest is 79010
  const a1 = ["otc.desk_funded", { amount_ngn: 1435000, rate: 1435, corridor: "NGN-USD", route: "A", kongapay_fee_ngn: 10000, kongapay_fee_markup_pct: 0 }, 1435];
  const kp = chain([a1, ["ic.settlement", { partner: "SETTYL", payer: SP, balance: "RECHARGE", amount_ngn: 10000 }, 1368]]);
  assert.deepEqual(netOf(kp, "SETTYL", "13011"), [0, 0]);
  assert.deepEqual(netOf(kp, SP, "13014"), [0, 0], "13014 clears in NGN and USD");
  assert.deepEqual(netOf(kp, "SETTYL", "13012"), netOf(kp.slice(0, 1), "SETTYL", "13012"), "the trade's 13012 is untouched");
  const s = kp[1].documents.find((d) => d.company === SP);
  assert.equal(line(s, "13014").rate_source, "book rate");
  assert.ok(line(s, "79010"), "realised FX on the naira recharge");
  // Mercury's fee recharged by Stabyl, Inc. on B2-Inc, settled in USD
  const inc = chain([
    ["otc.mercury_received", { usd_amount: 1000, lp_code: "LP03", route: "B-INC", corridor: "NGN-USD" }],
    ["otc.mercury_payout", { usd_amount: 1000, mercury_fee_usd: 5, corridor: "NGN-USD" }],
    ["ic.settlement", { partner: "STABYL-INC", payer: SP, balance: "RECHARGE", amount_usd: 5 }],
  ]);
  assert.deepEqual(netOf(inc, "STABYL-INC", "13011"), [0, 0]);
  assert.deepEqual(netOf(inc, SP, "13016"), [0, 0]);
  assert.deepEqual(netOf(inc, "STABYL-INC", "10510"), [0, 0], "the fee comes back into Mercury");
  assert.deepEqual(netOf(inc, SP, "10220"), [-5, -5]);
  // Guards: nothing owed, over-settling, the partner as payer, an unknown balance
  const errs = (steps) => chain(steps).at(-1).errors.join(" ");
  assert.match(errs([["ic.settlement", { partner: "STABYL-INC", payer: SP, balance: "RECHARGE", amount_usd: 1 }]]), /owes no recharge/);
  assert.match(errs([a1, ["ic.settlement", { partner: "SETTYL", payer: SP, balance: "RECHARGE", amount_ngn: 10001 }]]), /exceeds the open recharge/);
  assert.match(errs([a1, ["ic.settlement", { partner: "SETTYL", payer: "SETTYL", balance: "RECHARGE", amount_ngn: 10000 }]]), /payer must be STABYL-PAY/);
  assert.match(errs([["ic.settlement", { partner: "SETTYL", payer: SP, balance: "FEES", amount_ngn: 1 }]]), /TRADE or RECHARGE/);
});

check("C5 and P7 split by route and corridor; allocations must add up", () => {
  const c5 = build("otc.settlement_service_fee", RULES.find((r) => r.code === "otc.settlement_service_fee").sample);
  const sp = c5.documents.find((d) => d.company === "STABYL-PAY");
  // The sample sends no amount (the console's monthly fee, NGN 1,250,000) and splits it by principal
  assert.deepEqual(sp.lines.filter((l) => l.account_no === "50150").map((l) => [l.dims.ROUTE, l.amount_fcy]), [["A", 434782.61], ["B-DIRECT", 815217.39]]);
  assert.equal(line(c5.documents.find((d) => d.company === "SETTYL"), "13012").debit, 1250000);
  const fixed = build("otc.settlement_service_fee", { amount_ngn: 1250000, allocations: [{ route: "A", corridor: "NGN-USD", amount_ngn: 750000 }, { route: "B-DIRECT", corridor: "NGN-USD", amount_ngn: 500000 }] });
  assert.deepEqual(fixed.documents.find((d) => d.company === "STABYL-PAY").lines.filter((l) => l.account_no === "50150").map((l) => l.amount_fcy), [750000, 500000]);
  const bad = build("otc.settlement_service_fee", { amount_ngn: 1000, allocations: [{ route: "A", corridor: "NGN-USD", amount_ngn: 900 }] });
  assert.ok(bad.errors.some((e) => e.includes("allocations total")));
});

check("C2R UNFILLED keeps the lock's fee no fill took: Dr 21010 / Cr 40120, remitted to 10210, no payout fee; EXCESS keeps none", () => {
  const js = chain([
    ["otc.client_deposit", { amount_ngn: 7253500, corridor: "NGN-USD" }],
    ["otc.conversion_executed", { principal_ngn: 7250000, fee_ngn: 0, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-VIA", rail: "LP02", corridor: "NGN-USD" }],
    ["otc.client_refund", { reason: "UNFILLED", amount_ngn: 0, cancellation_fee_ngn: 3500, route: "B-VIA", corridor: "NGN-USD" }],
  ]);
  const sp = js[2].documents.find((d) => d.company === "STABYL-PAY");
  const st = js[2].documents.find((d) => d.company === "SETTYL");
  assert.equal(line(sp, "40120").amount_fcy, 3500);
  assert.match(line(sp, "40120").description, /Customer fee retained/);
  assert.equal(line(sp, "10210").amount_fcy, 3500);
  assert.ok(!line(sp, "50110"), "no KongaPay payout fee: nothing is paid out");
  assert.deepEqual(st.lines.filter((l) => l.account_no === "10130").map((l) => [l.amount_fcy, l.dims.HOLDER]), [[3500, "CLIENT"]]);
  assert.deepEqual(netOf(js, "STABYL-PAY", "21010"), [0, 0], "21010 clears");
  const excess = build("otc.client_refund", { reason: "EXCESS", amount_ngn: 100, cancellation_fee_ngn: 50, route: "B-VIA", corridor: "NGN-USD" });
  assert.ok(excess.errors.some((e) => /not to an excess refund/.test(e)), excess.errors.join("; "));
});

check("NGN-EUR and NGN-GBP: owed in that currency on 21022 / 21023 and 11511 / 11512; naira translated through the day's rate; each clears", () => {
  for (const [corridor, ccy, payable, recv, dealRate, perUsd, later] of [["NGN-EUR", "EUR", "21022", "11511", 1685, 0.952, 0.94], ["NGN-GBP", "GBP", "21023", "11512", 1950, 0.787, 0.8]]) {
    const done = [];
    const step = (event_type, payload, eurPerUsd, ngnPerUsd = 1435) => {
      const rates = { ...DEFAULT_RATES, NGN: ngnPerUsd, CNGN: ngnPerUsd, [ccy]: eurPerUsd };
      const j = buildJournal({ event_type, external_id: "T", value_date: "2026-12-09", payload }, { rates, docNoFactory: DOCNO, book: ledgerFrom(done) });
      assert.deepEqual(j.errors, [], `${corridor} ${event_type}: ${j.errors?.join("; ")}`);
      done.push(j);
      return j.documents.find((d) => d.company === "STABYL-PAY");
    };
    step("otc.client_deposit", { amount_ngn: 8505000, corridor }, perUsd, 1400);
    const c3 = step("otc.conversion_executed", { principal_ngn: 8500000, fee_ngn: 5000, client_sell_rate: dealRate + 15, quoted_buy_rate: dealRate - 5, actual_buy_rate: dealRate, route: "B-DIRECT", rail: "LP01", corridor }, perUsd);
    const owed = line(c3, payable);
    assert.equal(owed.currency, ccy, `${payable} is in ${ccy}`);
    assert.ok(!line(c3, "21020"), "nothing on the USD payable");
    // NGN per USD = the deal rate × the currency per USD; the fee line is NGN 5,000 at that rate
    assert.equal(line(c3, "40120").credit, Math.round((5000 / (dealRate * perUsd)) * 100) / 100);
    assert.equal(owed.credit, Math.round((owed.amount_fcy / perUsd) * 100) / 100, `${payable} at the day's ${ccy} rate`);
    assert.ok(line(c3, "40110").description.includes(`${ccy} `), line(c3, "40110").description);
    const b1 = step("otc.lp_funded", { amount_ngn: Math.round(owed.amount_fcy * dealRate * 100) / 100, rate: dealRate, lp_code: "LP01", route: "B-DIRECT", corridor }, perUsd);
    assert.equal(line(b1, recv).currency, ccy);
    assert.equal(line(b1, recv).amount_fcy, owed.amount_fcy);
    // B2 a day later at a different EUR / GBP rate: both clear at their book rate, nothing to 79010 (same book rate)
    step("otc.lp_confirmed", { usd_amount: owed.amount_fcy, lp_code: "LP01", route: "B-DIRECT", corridor }, later);
    for (const acct of [payable, recv, "21010"]) assert.deepEqual(netOf(done, "STABYL-PAY", acct), [0, 0], `${corridor} ${acct}`);
    // B-via, and route A's Augustus and LP variants, can't pay EUR / GBP; route A's Bridge pays GBP only
    const tryC3 = (route, variant, rail) => buildJournal({ event_type: "otc.conversion_executed", external_id: "T", value_date: "2026-12-09", payload: { principal_ngn: 8500000, fee_ngn: 0, client_sell_rate: dealRate, quoted_buy_rate: dealRate, actual_buy_rate: dealRate, route, variant, rail, corridor } }, ctx);
    for (const [route, variant, rail] of [["B-VIA", undefined, "IFX"], ["A", "BANK", "AUGUSTUS"], ["A", "LP", "LP01"]]) {
      const bad = tryC3(route, variant, rail);
      assert.ok(bad.errors.some((e) => /route must be B-DIRECT/.test(e)), `${corridor} ${route} ${variant || ""}: ${bad.errors}`);
    }
    const viaBridge = tryC3("A", undefined, "BRIDGE");
    if (ccy === "GBP") assert.deepEqual(viaBridge.errors, [], `GBP on route A Bridge: ${viaBridge.errors}`);
    else assert.ok(viaBridge.errors.some((e) => /route must be B-DIRECT, not A/.test(e)), `EUR on route A: ${viaBridge.errors}`);
  }
});

check("NGN-GBP on route A: Bridge pays GBP; 21023 clears at book, the rate move to 79010, Bridge's exchange charge to 50135", () => {
  const done = [];
  const step = (event_type, payload, gbpPerUsd, ngnPerUsd = 1435) => {
    const rates = { ...DEFAULT_RATES, NGN: ngnPerUsd, CNGN: ngnPerUsd, GBP: gbpPerUsd };
    const j = buildJournal({ event_type, external_id: "T", value_date: "2026-12-09", payload }, { rates, docNoFactory: DOCNO, book: ledgerFrom(done) });
    assert.deepEqual(j.errors, [], `${event_type}: ${j.errors?.join("; ")}`);
    done.push(j);
    return j.documents.find((d) => d.company === "STABYL-PAY");
  };
  const corridor = "NGN-GBP";
  step("otc.client_deposit", { amount_ngn: 9755000, corridor }, 0.787, 1400);
  const c3 = step("otc.conversion_executed", { principal_ngn: 9750000, fee_ngn: 5000, client_sell_rate: 1950, quoted_buy_rate: 1935, actual_buy_rate: 1935, route: "A", rail: "BRIDGE", corridor }, 0.787);
  const owed = line(c3, "21023");
  assert.equal(owed.currency, "GBP");
  assert.equal(owed.amount_fcy, 5000);
  // A4–A5 a day later, GBP at 0.8 per USD: GBP 5,000 = USD 6,250 at mid; Bridge spends 25 bps more
  const mid = 6250, usd = Math.round(mid * 1.0025 * 100) / 100;
  const a4 = step("otc.bridge_payout", { gbp_amount: 5000, usd_amount: usd, route: "A", corridor, beneficiary: "Leeds Tools Ltd" }, 0.8);
  assert.equal(line(a4, "10330").credit, usd, "10330 gives the USD Bridge spent");
  assert.equal(line(a4, "50135").debit, Math.round((usd - mid) * 100) / 100, "exchange charge to 50135");
  assert.equal(line(a4, "50135").dims.RAIL, "BRIDGE");
  assert.equal(line(a4, "79010").credit, Math.round((owed.credit - mid) * 100) / 100, "the GBP rate move from C3 to 79010 (a gain: GBP got cheaper)");
  assert.ok(line(a4, "50130"), "Faster Payments fee accrued");
  assert.ok(/FPS/.test(line(a4, "50130").description), line(a4, "50130").description);
  assert.deepEqual(netOf(done, "STABYL-PAY", "21023"), [0, 0], "21023 clears");
  // Wire isn't a GBP rail; EUR can't go through Bridge
  const bad = buildJournal({ event_type: "otc.bridge_payout", external_id: "T", value_date: "2026-12-09", payload: { gbp_amount: 5000, usd_amount: usd, payment_rail: "WIRE", route: "A", corridor } }, { rates: { ...DEFAULT_RATES, GBP: 0.8 }, docNoFactory: DOCNO, book: ledgerFrom([]) });
  assert.ok(bad.errors.some((e) => /FPS or SWIFT/.test(e)), bad.errors);
  const noGbp = buildJournal({ event_type: "otc.bridge_payout", external_id: "T", value_date: "2026-12-09", payload: { usd_amount: usd, route: "A", corridor } }, { rates: { ...DEFAULT_RATES, GBP: 0.8 }, docNoFactory: DOCNO, book: ledgerFrom([]) });
  assert.ok(noGbp.errors.some((e) => /gbp_amount/.test(e)), noGbp.errors);
  // R1: the payout comes back as USD into 10330; 21023 opens again in GBP
  const r1 = step("otc.payout_returned", { gbp_amount: 5000, usd_amount: mid, route: "A", corridor, reason: "Account closed" }, 0.8);
  assert.equal(line(r1, "21023").credit != null && line(r1, "21023").amount_fcy, 5000);
  assert.equal(line(r1, "10330").debit, mid);
  assert.ok(!line(r1, "50135"), "returned at mid: no exchange gap");
});

check("B2-via and B2-Inc clear 11510, 10350, 10510 and the Stabyl Payments ⇄ Stabyl, Inc. accounts", () => {
  const b1 = (route, lp) => ["otc.lp_funded", { kongapay_fee_ngn: 0, amount_ngn: 9896549.25, usd_due: 6896.55, rate: 1435, lp_code: lp, route, corridor: "NGN-USD" }];
  const via = chain([b1("B-VIA", "LP02"), ["otc.ifx_received", { usd_amount: 6896.55, lp_code: "LP02", corridor: "NGN-USD" }], ["otc.ifx_payout", { usd_amount: 6896.55, ifx_fee_usd: 15, corridor: "NGN-USD" }]]);
  assert.deepEqual(netOf(via, "STABYL-PAY", "11510"), [0, 0]);
  assert.deepEqual(netOf(via, "STABYL-PAY", "10350"), [-15, -15], "only the IFX fee leaves 10350");
  assert.equal(line(via[2].documents[0], "50110").dims.RAIL, "IFX");
  const inc = chain([b1("B-INC", "LP03"), ["otc.mercury_received", { usd_amount: 6896.55, lp_code: "LP03", corridor: "NGN-USD" }], ["otc.mercury_payout", { usd_amount: 6896.55, corridor: "NGN-USD" }]]);
  assert.deepEqual(netOf(inc, "STABYL-PAY", "11510"), [0, 0]);
  assert.deepEqual(netOf(inc, "STABYL-PAY", "13015"), [0, 0]);
  assert.deepEqual(netOf(inc, "STABYL-INC", "13012"), [0, 0]);
  assert.deepEqual(netOf(inc, "STABYL-INC", "10510"), [0, 0]);
  assert.equal(inc[1].documents.find((d) => d.company === "STABYL-INC").lines[1].ic_partner, "STABYL-PAY");
});

check("B2-Inc payout and an R2 re-send on B-Inc recharge Mercury's fee to Stabyl Payments at cost", () => {
  const pay = build("otc.mercury_payout", { usd_amount: 1000, mercury_fee_usd: 5, corridor: "NGN-USD" });
  const inc = pay.documents.find((d) => d.company === "STABYL-INC"), sp = pay.documents.find((d) => d.company === "STABYL-PAY");
  assert.equal(line(inc, "13011").debit, 5);
  assert.equal(inc.lines.filter((l) => l.account_no === "10510").reduce((s, l) => s + l.credit, 0), 1005, "the payout and the fee leave Mercury");
  assert.equal(line(sp, "50110").debit, 5);
  assert.equal(line(sp, "50110").dims.RAIL, "MERCURY");
  assert.equal(line(sp, "50110").dims.ROUTE, "B-INC");
  assert.equal(line(sp, "13016").credit, 5);
  assert.equal(line(sp, "13016").ic_partner, "STABYL-INC");
  assert.equal(line(sp, "13015").credit, 1000, "the trade's intercompany balance clears as before");
  // The console's fee when the payload sends none; 0 posts nothing
  const consoleFee = buildJournal({ event_type: "otc.mercury_payout", external_id: "T", value_date: "2026-12-09", payload: { usd_amount: 1000, corridor: "NGN-USD" } }, { ...ctx, charges: { mercuryPayoutFeeUsd: 7.5 } });
  assert.equal(line(consoleFee.documents.find((d) => d.company === "STABYL-PAY"), "50110").debit, 7.5);
  assert.equal(build("otc.mercury_payout", { usd_amount: 1000, corridor: "NGN-USD" }).documents.some((d) => d.lines.some((l) => l.account_no === "50110")), false);
  // R2 on B-Inc: fee_usd, else mercury_fee_usd; R1 posts no fee
  const r2 = build("otc.payout_resent", { usd_amount: 1000, route: "B-INC", corridor: "NGN-USD", fee_usd: 4 });
  assert.equal(line(r2.documents.find((d) => d.company === "STABYL-PAY"), "13016").credit, 4);
  assert.equal(line(r2.documents.find((d) => d.company === "STABYL-INC"), "13011").debit, 4);
  const r1 = build("otc.payout_returned", { usd_amount: 1000, route: "B-INC", corridor: "NGN-USD", mercury_fee_usd: 4 });
  assert.equal(r1.documents.some((d) => d.lines.some((l) => l.account_no === "13016")), false);
});

check("A2b books a third-party maker's fee to 40210 (PRODUCT = PRO); a desk-side fee is refused", () => {
  const d = build("otc.desk_maker_fee", RULES.find((r) => r.code === "otc.desk_maker_fee").sample).documents[0];
  assert.equal(line(d, "40210").dims.PRODUCT, "PRO");
  assert.equal(line(d, "40210").dims.COUNTERPARTY, "EXTERNAL");
  const desk = build("otc.desk_maker_fee", { asset: "NGN", fee_amount: 100, counterparty: "DESK" });
  assert.ok(desk.errors.some((e) => e.includes("no entry")));
});

check("C1 records the locked quote with no G/L entry", () => {
  const j = build("otc.rate_agreed", RULES.find((r) => r.code === "otc.rate_agreed").sample, "2026-12-10");
  assert.deepEqual(j.errors, []);
  assert.equal(j.documents.length, 0);
  assert.equal(j.memoOnly, true);
  const late = build("otc.rate_agreed", { trade_id: "TRD-1", principal_ngn: 1e6, client_sell_rate: 1450, expected_settlement_date: "2026-12-20" }, "2026-12-10");
  assert.ok(late.memo.rows.some(([k, v]) => k.startsWith("Regular-way") && String(v).startsWith("No")));
});

check("C1 from a destination amount: principal = destination × client rate, rounded up to the kobo, and the amount owed gives it back", () => {
  const row = (j, k) => j.memo.rows.find(([name]) => name.startsWith(k))?.[1];
  const j = build("otc.rate_agreed", { corridor: "NGN-USD", destination_amount: 10000, client_sell_rate: 1448 }, "2026-12-10");
  assert.deepEqual(j.errors, []);
  assert.equal(row(j, "Principal"), 14480000);
  assert.equal(row(j, "Destination amount (USD)"), 10000);
  assert.equal(row(j, "USD owed"), 10000);
  // Rounded up: 100.01 × 1448.37 = 144,851.4837 → 144,851.49 (rounding to nearest would owe 100.00)
  assert.equal(principalFor(100.01, 1448.37), 144851.49);
  // Round trips, including quotients that sit on a floating-point edge
  for (const [d, r] of [[6896.55, 1435], [100.01, 1448.37], [10359.11, 1448], [0.01, 1500.5], [947668.65, 1515], [152718.39, 1631.47]])
    assert.equal(lockUsdOwed({ principal_ngn: principalFor(d, r), client_sell_rate: r }), d, `${d} @ ${r}`);
  // GBP corridor labels the currency
  const gbp = build("otc.rate_agreed", { corridor: "NGN-GBP", destination_amount: 145000, client_sell_rate: 1940 }, "2026-12-10");
  assert.equal(row(gbp, "GBP owed"), 145000);
  // C1 and C2 take the naira-in corridors only: USD in is an on-ramp (Pro D6), USDT-USD the off-ramp (O1)
  for (const code of ["otc.rate_agreed", "otc.client_deposit"])
    for (const corridor of ["USD-NGN", "USDT-USD"])
      assert.ok(build(code, { corridor, destination_amount: 5, principal_ngn: 1e6, client_sell_rate: 1450, amount_ngn: 1e6 }, "2026-12-10").errors.some((e) => e.includes("corridor")), `${code} refuses ${corridor}`);
  const none = build("otc.rate_agreed", { corridor: "NGN-USD", client_sell_rate: 1448 }, "2026-12-10");
  assert.ok(none.errors.some((e) => e.includes("principal_ngn or destination_amount is required")));
});

check("Rates: client_sell_rate, quoted_buy_rate, actual_buy_rate; a journal stored with client_rate / quoted_rate / actual_rate reads the same; C1 shows its quoted buy rate", () => {
  const base = { principal_ngn: 14500000, fee_ngn: 5000, client_sell_rate: 1450, route: "A", rail: "STABYLPRO", corridor: "NGN-USD" };
  assert.deepEqual(c3Economics({ ...base, quoted_buy_rate: 1430, actual_buy_rate: 1433 }), c3Economics({ ...base, quoted_rate: 1430, actual_rate: 1433 }));
  // client_rate (stored before the rename) reads as client_sell_rate
  const { client_sell_rate, ...noSell } = base;
  assert.deepEqual(c3Economics({ ...noSell, client_rate: client_sell_rate, quoted_rate: 1430, actual_rate: 1433 }), c3Economics({ ...base, quoted_buy_rate: 1430, actual_buy_rate: 1433 }));
  assert.equal(lockUsdOwed({ principal_ngn: 14500000, client_rate: 1450 }), 10000);
  const e = c3Economics({ ...base, quoted_buy_rate: 1430, actual_buy_rate: 1433 });
  assert.deepEqual([e.usdOwed, e.ngnPaid, e.spread, e.variance], [10000, 14330000, 200000, 30000]);
  const lock = build("otc.rate_agreed", { corridor: "NGN-USD", destination_amount: 10000, client_sell_rate: 1450, quoted_buy_rate: 1430 }, "2026-12-10");
  assert.equal(lock.memo.rows.find(([k]) => k.startsWith("Quoted buy rate"))?.[1], 1430);
  assert.equal(lock.memo.rows.find(([k]) => k.startsWith("Expected spread"))?.[1], 200000);
});

check("FX forward: a C3 on a lock settling later than T+2 moves the market move since the lock out of 40110 into 79050; month-end MTM to 11910 / 79050", () => {
  const sample = RULES.find((r) => r.code === "otc.conversion_executed").sample;
  const fwd = { trade_id: "TRD-261210-0002", locked_on: "2026-12-10", expected_settlement_date: "2026-12-15", days: 5, principal_ngn: 10000000, lock_rate: 1368.16, rate: 1369, usd: -4.48 };
  const plain = build("otc.conversion_executed", sample, "2026-12-15");
  const j = build("otc.conversion_executed", { ...sample, forward: [fwd] }, "2026-12-15");
  assert.deepEqual(j.errors, []);
  const d = j.documents[0];
  assert.equal(d.totals.debit, d.totals.credit);
  assert.equal(line(d, "79050").debit, 4.48, "loss when the naira weakened");
  const sum2 = (xs) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;
  const spread = (doc) => sum2(doc.lines.filter((l) => l.account_no === "40110").map((l) => l.credit - l.debit));
  assert.equal(sum2([spread(d), -spread(plain.documents[0])]), 4.48, "40110 restated up by the move");
  assert.ok(j.memo.rows.some(([k]) => k.startsWith("Not regular-way")));
  const gain = build("otc.conversion_executed", { ...sample, forward: [{ ...fwd, usd: 2.5 }] }, "2026-12-15").documents[0];
  assert.equal(line(gain, "79050").credit, 2.5);
  // Month-end MTM of a lock still open, and its reversal on the 1st
  const mtm = (amt, rev) => build("fx.revaluation", { as_of: "2026-12-31", ...(rev ? { reversal_of: "RV" } : {}), lines: [{ kind: "forward", company: "STABYL-PAY", lcy: "USD", account_no: "11910", trade_id: "TRD-261228-0001", currency: "NGN", balance_fcy: 10000000, closing_rate: 1375, lock_rate: 1368.16, locked_on: "2026-12-28", amount_lcy: amt, dims: { PRODUCT: "OTC", CUSTOMER: "CL-1" } }] }, rev ? "2027-01-01" : "2026-12-31");
  const m = mtm(-36.36).documents[0], r = mtm(36.36, true).documents[0];
  assert.deepEqual([line(m, "11910").credit, line(m, "79050").debit, line(r, "11910").debit, line(r, "79050").credit], [36.36, 36.36, 36.36, 36.36]);
  assert.ok(!m.lines.some((l) => l.account_no === "79020"));
  // An OTC balance held without a corridor (Stabyl Payments' 13013 Due To Settyl, in NGN): its 79020 takes NGN-USD
  const ic = build("fx.revaluation", { as_of: "2026-11-30", lines: [{ company: "STABYL-PAY", lcy: "USD", account_no: "13013", currency: "NGN", balance_fcy: 28442155.37, closing_rate: 1380.7885, amount_lcy: -404.26, dims: { PRODUCT: "OTC" } }] }, "2026-11-30");
  assert.deepEqual(ic.errors, []);
  assert.equal(line(ic.documents[0], "79020").dims.CORRIDOR, "NGN-USD");
});

check("Gross P&L margin: the spread and the variance are net of the GST/HST carved out of 40110 / 40190, a forward's restatement included", () => {
  const p = { trade_id: "T", principal_ngn: 7250000, fee_ngn: 3500, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-VIA", rail: "LP02", corridor: "NGN-USD" };
  const margin = (codes, extra = {}) => {
    const payload = { ...p, ...extra };
    const taxDefaults = { ...TAX_DEFAULTS, [SP_ID]: { ...TAX_DEFAULTS[SP_ID], ...codes } };
    const j = buildJournal({ event_type: "otc.conversion_executed", external_id: "T", value_date: "2026-12-09", payload }, { ...ctx, taxDefaults });
    assert.deepEqual(j.errors, []);
    return { ...c3Margin(payload, j.documents), doc: j.documents[0] };
  };
  const pick = (m) => [m.spread, m.spreadTax, m.variance, m.varianceTax];
  assert.deepEqual(pick(margin({})), [100000, 0, 25000, 0], "exempt: the whole spread");
  const gst = margin({ 40110: "CA-GST5", 40120: "CA-GST5" });
  assert.deepEqual(pick(gst), [95238.1, 4761.9, 25000, 0]);
  assert.equal(gst.spread, line(gst.doc, "40110").amount_fcy, "what the C3 posts to 40110");
  const both = margin({ 40110: "CA-GST5", 40190: "CA-GST5" });
  assert.deepEqual(pick(both), [95238.1, 4761.9, 23809.52, 1190.48], "a taxed variance is a smaller cost");
  assert.equal(both.variance, line(both.doc, "40190").amount_fcy);
  // Favourable variance: a gain, its tax taken off the gain
  assert.deepEqual(pick(margin({ 40190: "CA-GST5" }, { actual_buy_rate: 1425 })), [100000, 0, -23809.52, -1190.48]);
  // Forward loss of USD 10.50: 40110 is restated up by it, GST 0.50 included; 79050 stays whole
  const f = margin({ 40110: "CA-GST5" }, { forward: [{ trade_id: "T", locked_on: "2026-12-01", expected_settlement_date: "2026-12-09", days: 8, principal_ngn: 7250000, lock_rate: 1368, rate: 1370, usd: -10.5 }] });
  assert.deepEqual([f.forwardNgn, f.spreadTax, f.spread], [-15067.5, 5479.4, 109588.1]);
});

check("narrations show their formula: C3 fee, spread and variance; realised FX against the book rate; all within BC's 100 characters", () => {
  const [dep, c3] = chain([
    ["otc.client_deposit", { trade_id: "TRD-261209-0064", client_id: "CL-1", amount_ngn: 14007000, corridor: "NGN-USD" }, 1369],
    ["otc.conversion_executed", { trade_id: "TRD-261209-0064", client_id: "CL-1", principal_ngn: 14000000, fee_ngn: 7000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-INC", rail: "LP03", corridor: "NGN-USD" }, 1369],
  ]);
  const d = c3.documents[0];
  assert.equal(line(d, "40120").description, "Customer fee: NGN 7,000 @ 1435");
  assert.equal(line(d, "40110").description, "Expected spread: NGN 14,000,000 − USD 9,655.17 × 1430 @ 1435");
  assert.equal(line(d, "40190").description, "Execution variance: USD 9,655.17 × (1435 − 1430) @ 1435");
  assert.match(line(d, "79010").description, /^Realised FX on 21010: NGN 14,007,000 @ 1435 \(deal\) vs @ 1369 \(book\)$/);
  for (const j of [dep, c3]) for (const doc of j.documents) for (const l of doc.lines) assert.ok(l.description.length <= 100, l.description);
  const flat = build("otc.conversion_executed", { trade_id: "T", principal_ngn: 1e6, fee_ngn: 0, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1430, route: "B-VIA", corridor: "NGN-USD" }).documents[0];
  assert.ok(!line(flat, "40120") && !line(flat, "40190"), "no fee and no variance: no lines");
});

check("per-transaction OTC steps post under the trade's stamp + fill + step code; A3a and A3b stay distinct; ≤ 20 characters", () => {
  const T = "TRD-20261210-0071";
  const c = { corridor: "NGN-USD", route: "A", trade_id: T };
  const docNo = (type, p) => {
    const j = build(type, { ...p, ...c });
    assert.deepEqual(j.errors, [], type);
    return j.documentNo;
  };
  assert.equal(docNo("otc.client_deposit", { amount_ngn: 10005000 }), `STB-${STAMP}-1C2`);
  assert.equal(docNo("otc.conversion_executed", { principal_ngn: 1e7, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, rail: "STABYLPRO" }), `STB-${STAMP}-1C3`);
  const a3a = docNo("otc.stablecoin_conversion", { from_asset: "USDT", to_asset: "USDC", amount_sent: 100, amount_received: 100, rail: "CODEX" });
  const a3b = docNo("otc.stablecoin_conversion", { from_asset: "USDC", to_asset: "OUSD", amount_sent: 100, amount_received: 100, rail: "OPENFX" });
  assert.deepEqual([a3a, a3b], [`STB-${STAMP}-1A3A`, `STB-${STAMP}-1A3B`]);
  assert.equal(docNo("otc.bridge_payout", { usd_amount: 100 }), `STB-${STAMP}-1A4A5`);
  // Every per-trade rule: a distinct code, and the longest (fill 9) fits BC's Code[20]
  const codes = RULES.filter((r) => r.tradeStep).flatMap((r) => (typeof r.tradeStep === "function" ? [...new Set([r.tradeStep({ to_asset: "OUSD" }), r.tradeStep({ to_asset: "USDC" }), r.tradeStep({ deposit_seq: 26 }), r.tradeStep({ payment_seq: 26 })])] : [r.tradeStep]));
  assert.equal(new Set(codes).size, codes.length, `duplicate step codes: ${codes}`);
  for (const code of codes) assert.match(stbDocumentNo(STAMP, code, 9), /^STB-\d{10}-[1-9][A-Z0-9]{2,5}$/, code);
  for (const code of codes) assert.ok(stbDocumentNo(STAMP, code, 9).length <= 20, code);
  // No trade_id (batch mode, facility-level steps): a number of its own
  assert.equal(build("otc.client_deposit", { amount_ngn: 1, corridor: "NGN-USD" }).documentNo, "TEST");
  // P1 applies the facility to a trade: it posts under the trade's stamp; without a trade, a number of its own
  assert.equal(build("otc.facility_drawdown", { amount_ngn: 1, trade_id: T }).documentNo, `STB-${STAMP}-1P1`);
  assert.equal(build("otc.facility_drawdown", { amount_ngn: 1 }).documentNo, "TEST");
});

check("Document No. STB-<stamp>-<fill><step>: every rule's stage fits; a trade keeps its first step's stamp; stamps never repeat; old trades and corrections keep theirs", () => {
  for (const r of RULES) {
    const stage = stageCode(r, r.sample || {});
    assert.match(stage, /^[A-Z0-9]{2,4}$/, `${r.code}: stage "${stage}"`);
    assert.ok(stbDocumentNo(STAMP, stage, 9).length <= 20, r.code);
  }
  const seq = {};
  const journals = [];
  let clock = 1765843200;
  const stage = (tradeId, st, fill = 1, keep = null) => {
    const docNo = makeDocNoFactory({ journals, seq, keep, nowSec: () => clock })({ tradeId, stage: st, fill });
    journals.push({ document_no: docNo, payload: { trade_id: tradeId } });
    return docNo;
  };
  // One trade: C1 stamps it; every later step and fill reuses the stamp, even staged later
  const T = "TRD-261216-0009";
  const c1 = stage(T, "C1");
  clock += 3600;
  const rest = [["C2"], ["C3"], ["C3", 2], ["A1"], ["B1", 2], ["C4"]].map(([st, f]) => stage(T, st, f));
  assert.deepEqual([c1, ...rest], ["1C1", "1C2", "1C3", "2C3", "1A1", "2B1", "1C4"].map((x) => `STB-1765843200-${x}`));
  // Two trades and a non-trade document in the same second: three stamps
  clock = 1765900000;
  const a = stage("TRD-261216-0010", "C2");
  const b = stage("TRD-261216-0011", "C2");
  const g = stage(null, "T2");
  assert.deepEqual([a, b, g], ["STB-1765900000-1C2", "STB-1765900001-1C2", "STB-1765900002-1T2"]);
  // A preview shows the next stamp without taking it
  const peek = makeDocNoFactory({ journals, seq, dryRun: true, nowSec: () => clock })({ tradeId: null, stage: "W1" });
  assert.equal(peek, "STB-1765900003-1W1");
  assert.equal(seq.stamp, 1765900002);
  // Daily interest (P6): one per day, numbered P6, P602 … P6ZZ, every one within BC's 20 characters
  const p6 = RULES.find((r) => r.code === "otc.facility_interest");
  assert.deepEqual([1, 2, 36, 1295].map((n) => stageCode(p6, { accrual_seq: n })), ["P6", "P602", "P610", "P6ZZ"]);
  assert.ok(stbDocumentNo(STAMP, stageCode(p6, { accrual_seq: 1295 })).length <= 20);
  // A trade begun under TRD- numbers keeps them
  journals.push({ document_no: "TRD-261209-0001-C3", payload: { trade_id: "TRD-261209-0001" } });
  assert.equal(stage("TRD-261209-0001", "C4"), "TRD-261209-0001-C4");
  assert.equal(stage("TRD-261209-0001", "B1", 2), "TRD-261209-00012B1");
  // A new trade's ID is a stamp (STB-<stamp>): its steps post under it, and the next stamp skips it
  const id = `STB-${nextStamp({ journals, seq, nowSec: () => clock })}`;
  assert.equal(id, "STB-1765900003");
  assert.deepEqual([stage(id, "C1"), stage(id, "C2"), stage(id, "C3", 2)], ["STB-1765900003-1C1", "STB-1765900003-1C2", "STB-1765900003-2C3"]);
  assert.equal(nextStamp({ journals, seq, nowSec: () => clock }), 1765900004);
  // A correction keeps its own stamp
  assert.equal(stage(null, "MJ", 1, "STB-1765000000-1MJ"), "STB-1765000000-1MJ");
  assert.equal(stage(null, "MJ", 1, "MJ-261209-0004"), "STB-1765900004-1MJ", "an old-format number is replaced");
  for (const j of journals) assert.ok(j.document_no.length <= 20, j.document_no);
});

check("Route A variant BANK: USDC → Augustus 10450 → payout; 10310, 10322, 10450 and 21020 clear", () => {
  const SP = "STABYL-PAY";
  const a = { route: "A", variant: "BANK", corridor: "NGN-USD" };
  const js = chain([
    ["otc.client_deposit", { amount_ngn: 10005000, corridor: "NGN-USD" }],
    ["otc.conversion_executed", { principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, rail: "AUGUSTUS", ...a }],
    ["otc.desk_funded", { kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, ...a }],
    ["otc.desk_purchase", { amount_ngn: 9896549.25, asset: "USDC", amount_received: 6896.55, rate: 1435, ...a }],
    ["otc.bank_offramp", { usdc_sent: 6896.55, usd_received: 6896.55, gas_usd: 0.4, ...a }],
    ["otc.bank_payout", { usd_amount: 6896.55, fee_usd: 0, ...a }],
  ]);
  for (const acct of ["10310", "10322", "21020"]) assert.deepEqual(netOf(js, SP, acct), [0, 0], acct);
  // What is left on 10450 is what Augustus charged: the off-ramp fee (7 bps = 4.83, so the $5 minimum) alone
  assert.equal(netOf(js, SP, "10450")[0], -5, "10450 keeps only the fees Augustus debited");
  assert.match(js[1].memo.rows[0][0], /Augustus/, "C3 memo names the variant");
  const off = js[4].documents[0];
  assert.deepEqual([line(off, "10450").dims.HOLDER, line(off, "50140").dims.RAIL, line(off, "50140").dims.ROUTE], ["OWN", "AUGUSTUS", "A"]);
  assert.equal(Math.round(off.lines.filter((l) => l.account_no === "50130").reduce((x, l) => x + l.debit, 0) * 100) / 100, 5, "off-ramp fee: the $5 minimum");
  assert.ok(!line(off, "50110"), "the USDC is received only to be off-ramped: no on-chain fee on top");
  // Schedule A can say the on-chain receipt is charged as well (Settings: onchainFeeOnOfframp)
  const both = buildJournal({ event_type: "otc.bank_offramp", external_id: "T", value_date: "2026-12-09", payload: { usdc_sent: 6896.55, usd_received: 6896.55, ...a } }, { ...ctx, charges: { augustusFeeSchedule: [{ ...AUGUSTUS_FEE_SCHEDULE[0], onchainFeeOnOfframp: true }] } }).documents[0];
  assert.equal(line(both, "50110").debit, 2, "on-chain USDC receipt $2 when Schedule A charges it");
  assert.ok(js[4].warnings.some((w) => w.includes("no final approval")), "no final approval yet: warned");
  const fee = build("otc.bank_payout", { usd_amount: 100, ...a }).documents[0];
  assert.equal(line(fee, "50110").debit, 15, "Fedwire by default: $15 (Schedule A)");
  assert.equal(line(fee, "50110").dims.RAIL, "AUGUSTUS");
  assert.equal(line(build("otc.bank_payout", { usd_amount: 100, payment_rail: "RTP", ...a }).documents[0], "50110").debit, 2, "RTP $2");
  assert.equal(line(build("otc.bank_payout", { usd_amount: 100, fee_usd: 20, ...a }).documents[0], "50110").debit, 20, "fee_usd overrides");
  const short = build("otc.bank_offramp", { usdc_sent: 100, usd_received: 99.5, ...a }).documents[0];
  assert.equal(line(short, "50135").debit, 0.5);
  assert.ok(build("otc.bank_offramp", { usdc_sent: 1, usd_received: 1, route: "A", corridor: "NGN-USD" }).errors.some((e) => e.includes("variant BANK")), "BRIDGE trade refused");
});

check("Route A arbitrage: USDT sold on Pro (A2X), re-routed to an LP (C3R); 40130 = the naira left; 21020 clears via B2D", () => {
  const SP = "STABYL-PAY";
  const a = { route: "A", corridor: "NGN-USD" };
  const b = { route: "B-DIRECT", corridor: "NGN-USD" };
  const setup = [
    ["otc.client_deposit", { amount_ngn: 10005000, corridor: "NGN-USD" }],
    ["otc.conversion_executed", { principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, rail: "STABYLPRO", ...a }],
    ["otc.desk_funded", { kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, ...a }],
    ["otc.desk_purchase", { amount_ngn: 9896549.25, asset: "USDT", amount_received: 6896.55, ...a }],
  ];
  const js = chain([
    ...setup,
    // Sold back at 1460: NGN 10,068,963
    ["otc.desk_arbitrage_sale", { asset: "USDT", amount_sold: 6896.55, proceeds_ngn: 10068963, ...a }],
    // The LP charges 1440 for the same USD 6,896.55: NGN 9,931,032; NGN 137,931 is left
    ["otc.conversion_rerouted", { usd_owed: 6896.55, sale_rate: 1460, proceeds_ngn: 10068963, lp_rate: 1440, lp_code: "LP01", ...b }],
    ["otc.lp_confirmed", { usd_amount: 6896.55, lp_code: "LP01", ...b }],
    ["otc.margin_remitted", { amount_ngn: 108450.75, corridor: "NGN-USD" }],
  ]);
  for (const acct of ["10321", "11510", "21020", "21010", "13013"]) assert.deepEqual(netOf(js, SP, acct), [0, 0], acct);
  assert.deepEqual(netOf(js, SP, "10310"), [137931, 94.47], "the naira left stays on the desk, carried at the sale rate");
  assert.deepEqual(netOf(js, SP, "40130"), [-94.47, -94.47], "gain = USD owed − NGN to the LP ÷ sale rate");
  const sale = js[4].documents[0];
  assert.deepEqual([line(sale, "10310").debit, line(sale, "10321").credit, line(sale, "10310").rate_source], [6896.55, 6896.55, "sale rate"]);
  assert.ok(!sale.lines.some((l) => /^[4-7]/.test(l.account_no)), "the sale itself has no P&L");
  const rr = js[5].documents[0];
  assert.deepEqual([line(rr, "11510").debit, line(rr, "11510").dims.RAIL, line(rr, "10310").amount_fcy, line(rr, "10310").credit], [6896.55, "LP01", 9931032, 6802.08]);
  assert.deepEqual([line(rr, "40130").credit, line(rr, "40130").dims.ROUTE, line(rr, "40130").dims.RAIL], [94.47, "B-DIRECT", "LP01"]);
  assert.equal(js[5].memo.rows.find((r) => r[0].startsWith("Naira left"))[1], 137931);
  // An LP dearer than the sale: a loss, debited to 40130 with a warning
  const loss = build("otc.conversion_rerouted", { usd_owed: 1000, sale_rate: 1440, lp_rate: 1450, lp_code: "LP02", ...b });
  assert.deepEqual([line(loss.documents[0], "40130").debit, loss.warnings.some((w) => w.includes("loses"))], [6.94, true]);
  // Refused: a route A re-route, no LP code, USDC that isn't what A2 can hold
  assert.ok(build("otc.conversion_rerouted", { usd_owed: 1, sale_rate: 1460, lp_rate: 1440, lp_code: "LP01", ...a }).errors.some((e) => e.includes("B-DIRECT, B-VIA or B-INC")));
  assert.ok(build("otc.conversion_rerouted", { usd_owed: 1, sale_rate: 1460, lp_rate: 1440, lp_code: "", ...b }).errors.some((e) => e.includes("lp_code")));
  assert.ok(build("otc.desk_arbitrage_sale", { asset: "OUSD", amount_sold: 1, proceeds_ngn: 1460, ...a }).errors.some((e) => e.includes("USDT or USDC")));
  assert.equal(stageCode(RULES.find((r) => r.code === "otc.desk_arbitrage_sale"), {}), "A2X");
  assert.equal(stageCode(RULES.find((r) => r.code === "otc.conversion_rerouted"), {}), "C3R");

  // Sell only what the LP needs: NGN 9,931,032 ÷ 1460 = 6,802.08 USDT (rounded up); the gain stays in the coin
  const lpOnly = chain([
    ...setup,
    ["otc.desk_arbitrage_sale", { asset: "USDT", amount_sold: 6802.08, proceeds_ngn: 9931036.8, ...a }],
    ["otc.conversion_rerouted", { usd_owed: 6896.55, sale_rate: 9931036.8 / 6802.08, proceeds_ngn: 9931036.8, lp_rate: 1440, lp_code: "LP01", ...b }],
  ]);
  assert.deepEqual(netOf(lpOnly, SP, "10321"), [94.47, 94.47], "94.47 USDT stays on the desk's hot wallet");
  assert.deepEqual(netOf(lpOnly, SP, "40130"), [-94.47, -94.47], "the same gain");
  assert.deepEqual(netOf(lpOnly, SP, "10310"), [4.8, 0], "only the rounding is left in naira");
  assert.deepEqual(lpOnly.at(-1).warnings, []);
  // Sold too little: C3R warns that the desk's other naira pays the rest
  const tooLittle = build("otc.conversion_rerouted", { usd_owed: 6896.55, sale_rate: 1460, proceeds_ngn: 9000000, lp_rate: 1440, lp_code: "LP01", ...b });
  assert.ok(tooLittle.warnings.some((w) => /raised NGN 9,000,000; LP01 is paid NGN 9,931,032: NGN 931,032 comes from the desk's other naira/.test(w)), tooLittle.warnings.join(" | "));
});

check("Route A variant LP: USDT → external LP (11510) → LP confirms payout; 10321, 11510 and 21020 clear", () => {
  const SP = "STABYL-PAY";
  const a = { route: "A", variant: "LP", corridor: "NGN-USD" };
  const js = chain([
    ["otc.client_deposit", { amount_ngn: 10005000, corridor: "NGN-USD" }],
    ["otc.conversion_executed", { principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, rail: "LP01", ...a }],
    ["otc.desk_funded", { kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, ...a }],
    ["otc.desk_purchase", { amount_ngn: 9896549.25, asset: "USDT", amount_received: 6896.55, rate: 1435, ...a }],
    ["otc.lp_stablecoin_sent", { usdt_sent: 6896.55, lp_code: "LP01", gas_usd: 1.1, ...a }],
    ["otc.lp_confirmed", { usd_amount: 6896.55, lp_fee_usd: 5, lp_code: "LP01", ...a }],
  ]);
  for (const acct of ["10310", "10321", "11510", "21020"]) assert.deepEqual(netOf(js, SP, acct), [0, 0], acct);
  const sent = js[4].documents[0];
  assert.deepEqual([line(sent, "11510").dims.RAIL, line(sent, "11510").debit], ["LP01", 6896.55]);
  const less = build("otc.lp_stablecoin_sent", { usdt_sent: 100, usd_credited: 99.7, lp_code: "LP02", ...a }).documents[0];
  assert.deepEqual([line(less, "11510").debit, line(less, "50135").debit, line(less, "50135").dims.RAIL], [99.7, 0.3, "LP02"]);
});

check("Route A variants: C3 checks variant against route and rail; R1 / R2 use the variant's account", () => {
  const c3 = (extra) => build("otc.conversion_executed", { principal_ngn: 1e7, fee_ngn: 0, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, corridor: "NGN-USD", ...extra });
  assert.deepEqual(c3({ route: "A", variant: "LP", rail: "LP01" }).errors, []);
  assert.ok(c3({ route: "A", variant: "LP", rail: "STABYLPRO" }).errors.some((e) => e.includes("LP needs rail")));
  assert.ok(c3({ route: "A", variant: "BANK", rail: "BRIDGE" }).errors.some((e) => e.includes("AUGUSTUS")));
  assert.ok(c3({ route: "B-DIRECT", variant: "BANK", rail: "LP01" }).errors.some((e) => e.includes("route A only")));
  assert.ok(c3({ route: "A", variant: "SWIFT", rail: "BRIDGE" }).errors.some((e) => e.includes("variant must be")));
  assert.deepEqual(c3({ route: "A", rail: "STABYLPRO" }).errors, [], "no variant: Bridge, as before");
  assert.ok(c3({ route: "A", rail: "LP01" }).errors.some((e) => e.includes("rail LP01 is an LP: use variant LP")), "no variant + an LP rail: refused");
  assert.ok(c3({ route: "A", variant: "BRIDGE", rail: "LP02" }).errors.some((e) => e.includes("use variant LP")));
  for (const [extra, acct, rail] of [[{ variant: "BANK" }, "10450", "AUGUSTUS"], [{ variant: "LP", lp_code: "LP03" }, "11510", "LP03"]]) {
    const p = { usd_amount: 6896.55, route: "A", corridor: "NGN-USD", ...extra };
    const js = chain([["otc.payout_returned", p], ["otc.payout_resent", { ...p, fee_usd: 2 }]]);
    const r1 = js[0].documents[0];
    assert.equal(line(r1, acct).debit, 6896.55, `${extra.variant}: R1 Dr ${acct}`);
    assert.equal(line(r1, "21020").dims.ROUTE, "A");
    assert.equal(js[1].documents[0].lines.find((l) => l.dims.RAIL).dims.RAIL, rail);
    assert.deepEqual(netOf(js, "STABYL-PAY", "21020"), [0, 0]);
  }
  assert.ok(build("otc.payout_returned", { usd_amount: 1, route: "A", variant: "LP", corridor: "NGN-USD" }).errors.some((e) => e.includes("lp_code")));
});

check("document numbers longer than BC's 20 characters are rejected at staging", () => {
  const p = RULES.find((r) => r.code === "otc.conversion_executed").sample;
  const j = buildJournal({ event_type: "otc.conversion_executed", external_id: "T", value_date: "2026-12-09", payload: p }, { ...ctx, docNoFactory: () => "STB-17658432000-1C3XY" });
  assert.ok(j.errors.some((e) => e.includes("Business Central allows 20")), JSON.stringify(j.errors));
});

check("COMPANY (Global Dimension 1) is on every line, set from the posting company, and sent to BC", () => {
  for (const r of RULES) {
    const j = build(r.code, r.sample, r.sampleDate);
    for (const d of j.documents) for (const l of d.lines) assert.equal(l.dims.COMPANY, d.company, `${r.code} ${d.company} ${l.account_no}`);
  }
  const j = build("otc.client_deposit", { amount_ngn: 10005000, corridor: "NGN-USD" });
  const req = buildBcRequest({ ...j, id: "J1", external_id: "T", value_date: "2026-12-09", event_type: "otc.client_deposit" }, { tenant: "t", environment: "e" });
  for (const rq of req.body.requests.filter((x) => x.body.lineNumber)) {
    const company = rq.id.startsWith("1.") ? "SETTYL" : "STABYL-PAY";
    assert.deepEqual(rq.body.dimensionSetLines.filter((d) => d.code === "COMPANY"), [{ code: "COMPANY", valueCode: company }]);
  }
});

check("missing ROUTE on an OTC revenue line is rejected", () => {
  const j = build("otc.conversion_executed", { principal_ngn: 1e7, fee_ngn: 0, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, rail: "LP01", corridor: "NGN-USD" });
  assert.ok(j.errors.some((e) => e.includes("ROUTE is mandatory")));
});

check("P6 interest for one day = NGN 7,320.74 (guide shows 7,320.73: exact value 7,320.7351 truncated)", () => {
  const j = build("otc.facility_interest", { principal_ngn: 9896549.25, corridor: "NGN-USD" });
  assert.equal(line(j.documents[0], "70110").debit, 7320.74);
});

check("W1 gross matches Stabyl Pro guide example; KongaPay fee steps to NGN 250 in 2027", () => {
  const p = { amount_ngn: 1000000, stabyl_fee_ngn: 100, presentation: "GROSS" };
  const d = build("pro.ngn_withdrawal", p).documents[0];
  assert.equal(line(d, "21110").amount_fcy, 1000150);
  assert.equal(line(d, "10410").amount_fcy, 1000050);
  const d27 = build("pro.ngn_withdrawal", p, "2027-01-04").documents[0];
  assert.equal(line(d27, "50110").amount_fcy, 250);
});

// ── Stabyl Pro guide ──
check("D2 USD deposit: Bridge 10330 (CLIENT); AUGUSTUS posts to the FBO 10451, its rail fee from the DDA 10450; warns until Augustus is live", () => {
  const b = build("pro.usd_deposit", { amount_usd: 50000 }).documents[0];
  assert.equal(line(b, "10330").dims.HOLDER, "CLIENT");
  assert.equal(line(b, "21110").dims.ASSET, "USD");
  const a = build("pro.usd_deposit", { amount_usd: 50000, account: "AUGUSTUS", payment_rail: "FEDWIRE" });
  const d = a.documents[0];
  assert.equal(line(d, "10451").debit, 50000);
  assert.equal(line(d, "10451").dims.HOLDER, "CLIENT");
  assert.equal(line(d, "50110").debit, 15, "incoming Fedwire $15, Stabyl's cost");
  assert.equal(line(d, "10450").credit, 15);
  assert.equal(line(d, "10450").dims.HOLDER, "OWN");
  assert.equal(line(d, "21110").credit, 50000, "the client is credited in full");
  assert.ok(a.warnings.some((w) => w.includes("no final approval")));
  const live = (date, liveFrom) => buildJournal({ event_type: "pro.usd_deposit", external_id: "T", value_date: date, payload: { amount_usd: 1, account: "AUGUSTUS" } }, { ...ctx, charges: { augustusLiveFrom: liveFrom } }).warnings;
  assert.ok(!live("2027-03-04", "2027-03-01").some((w) => w.includes("Augustus")), "no warning once live");
  assert.ok(live("2027-02-27", "2027-03-01").some((w) => w.includes("starts on 2027-03-01")), "before the live date: warned");
});

// ── Augustus National Bank (pilot agreement, Schedule A / B) ──
check("Augustus Schedule A: rail fees, on/off-ramp tiers on month-to-date volume (marginal), the $5 minimum", () => {
  const t = augustusTermsOn("2027-03-01");
  const fee = (o) => augustusFeeFor("2027-03-01", o).total;
  assert.deepEqual([fee({ kind: "RAIL_OUT", rail: "FEDWIRE" }), fee({ kind: "RAIL_OUT", rail: "SWIFT" }), fee({ kind: "RAIL_IN", rail: "ACH" }), fee({ kind: "RAIL_OUT", rail: "BOOK" }), fee({ kind: "ACH_RETURN" })], [15, 35, 0.5, 0, 30]);
  assert.equal(conversionFee(t, 100000, 0).total, 70, "7 bps up to 10M");
  assert.equal(conversionFee(t, 1000, 0).total, 5, "0.70 → the $5 minimum");
  assert.equal(conversionFee(t, 1000, 0).minimum_applied, true);
  assert.equal(conversionFee(t, 200000, 9900000).total, 130, "100k at 7 bps + 100k at 6 bps across 10M");
  assert.equal(conversionFee(t, 1000000, 30000000).total, 400, "4 bps above 25M");
  assert.equal(fee({ kind: "OFFRAMP", usd: 200000, mtdUsd: 24900000 }), 100 * 6 / 10000 * 1000 + 100 * 4 / 10000 * 1000, "across 25M");
  assert.throws(() => augustusFeeFor("2027-03-01", { kind: "RAIL_OUT", rail: "CARRIER_PIGEON" }));
});

check("Augustus deposits: tier by last month's average ADB; Client Rate = min(yield × EFFR, EFFR − 0.25), floored at 0; ACT/360 rounded down", () => {
  const t = augustusTermsOn("2027-03-01");
  assert.deepEqual([4999999.99, 5000000, 25000000, 60000000].map((b) => depositTierFor(b, t).yieldParticipationPct), [0, 30, 35, 40]);
  assert.deepEqual([4999999.99, 5000000, 60000000].map((b) => depositTierFor(b, t).txnDiscountPct), [0, 5, 15]);
  assert.equal(clientRatePct(4.33, 30), 1.299);
  assert.equal(clientRatePct(0.25, 40), 0, "EFFR at the spread: nothing");
  assert.equal(Math.round(clientRatePct(0.3, 40) * 1e6) / 1e6, 0.05, "the spread cap binds: EFFR − 0.25");
  assert.equal(clientRatePct(4.33, 0), 0, "below 5M: no yield participation");
  assert.equal(dailyInterest(1000000, 1.299), 36.08, "36.0833 rounded down");
  assert.equal(dailyInterest(100, 1), 0, "under a cent a day is nothing");
  const m = monthInterest("2027-06", { adbByDay: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`2027-06-${String(i + 1).padStart(2, "0")}`, 6000000])), effrPct: 4.33, tier: depositTierFor(6000000, t), stopFrom: "2027-06-21" });
  assert.equal(m.total, 216.5 * 20, "20 days at 216.50; none from the notice");
  assert.equal(m.average_adb, 6000000);
});

check("Augustus platform fee: not before it falls due, 3 months waived, then less the tier's discount unless removed; FBO account fees", () => {
  const tier = depositTierFor(6000000, augustusTermsOn("2027-06-01"));
  assert.equal(platformFeeFor("2027-02", { dueFrom: "2027-03", tier }).due, false);
  assert.equal(platformFeeFor("2027-06", {}).due, false, "no approval: nothing due");
  for (const p of ["2027-03", "2027-04", "2027-05"]) assert.equal(platformFeeFor(p, { dueFrom: "2027-03", tier }).waived, true, p);
  assert.equal(platformFeeFor("2027-06", { dueFrom: "2027-03", tier }).total, 15000, "50% tier discount");
  assert.equal(platformFeeFor("2027-06", { dueFrom: "2027-03", tier, discountsRemoved: true }).total, 30000);
  assert.equal(platformFeeFor("2027-06", { dueFrom: "2027-03", tier: depositTierFor(1000000, augustusTermsOn("2027-06-01")) }).total, 30000);
  assert.deepEqual(fboAccountFeesFor("2027-06", { opened: 10, openAtMonthEnd: 50 }), { issuance: 20, maintenance: 50, total: 70 });
  const days = (n, v) => Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`2027-06-${String(i + 1).padStart(2, "0")}`, i < n ? v : 3000000]));
  assert.equal(minimumBalanceRuns(days(9, 1000000), augustusTermsOn("2027-06-01")).breach_on, null, "9 days below: no breach");
  assert.equal(minimumBalanceRuns(days(10, 1000000), augustusTermsOn("2027-06-01")).breach_on, "2027-06-10", "the 10th day in a row");
});

check("Augustus month-end rules AU1–AU4: platform fee, interest, transaction-fee discount, FBO account fees", () => {
  const au = (code, payload) => build(code, payload, "2027-06-30");
  const pf = au("augustus.platform_fee", { period: "2027-06", fees_due_from: "2027-03", prior_avg_adb_usd: 6000000 });
  assert.deepEqual(pf.errors, []);
  assert.equal(line(pf.documents[0], "61030").debit, 15000);
  assert.equal(line(pf.documents[0], "10450").credit, 15000);
  assert.equal(line(pf.documents[0], "61030").dims.RAIL, "AUGUSTUS");
  assert.ok(au("augustus.platform_fee", { period: "2027-04", fees_due_from: "2027-03" }).errors.some((e) => /waived/i.test(e)), "a waived month posts nothing");
  const it = au("augustus.interest", { period: "2027-06", effr_pct: 4.33, prior_avg_adb_usd: 6000000, adb_by_day: { "2027-06-01": 6000000 } });
  assert.deepEqual(it.errors, []);
  assert.equal(line(it.documents[0], "40330").credit, 6495, "30 days × 216.50: the balance carries forward");
  assert.equal(line(it.documents[0], "10450").debit, 6495);
  assert.ok(au("augustus.interest", { period: "2027-06", effr_pct: 4.33, prior_avg_adb_usd: 1000000, adb_by_day: { "2027-06-01": 1000000 } }).errors.length, "below 5M: no interest to post");
  const dc = au("augustus.txn_fee_discount", { period: "2027-06", prior_avg_adb_usd: 6000000, rail_fees_usd: 100, conversion_fees_usd: 300 });
  assert.deepEqual(dc.errors, []);
  assert.equal(line(dc.documents[0], "10450").debit, 20, "5% of 400");
  assert.equal(line(dc.documents[0], "50110").credit, 5);
  assert.equal(line(dc.documents[0], "50130").credit, 15);
  assert.ok(au("augustus.txn_fee_discount", { period: "2027-06", prior_avg_adb_usd: 6000000, rail_fees_usd: 100, discounts_removed: true }).errors.length, "no discount once removed");
  const fb = au("augustus.fbo_account_fees", { period: "2027-06", accounts_opened: 10, accounts_open: 50 });
  assert.deepEqual(fb.errors, []);
  assert.equal(line(fb.documents[0], "50110").debit, 70);
  for (const j of [pf, it, dc, fb]) assert.ok(j.documents[0].lines.every((l) => l.dims.PRODUCT === "TREASURY"), j.rule.code);
});

check("A3d off-ramp fee on the month's running volume (augustusMtdUsd); R1 ACH return $30 at Augustus", () => {
  const a = { route: "A", variant: "BANK", corridor: "NGN-USD" };
  const j = buildJournal({ event_type: "otc.bank_offramp", external_id: "T", value_date: "2027-03-15", payload: { usdc_sent: 200000, usd_received: 200000, ...a } }, { ...ctx, augustusMtdUsd: 9900000 });
  assert.deepEqual(j.errors, []);
  assert.equal(sumOf(j.documents[0], "50130"), 130, "70 + 60 across 10M");
  assert.equal(sumOf(build("otc.bank_offramp", { usdc_sent: 200000, usd_received: 200000, mtd_volume_usd: 0, ...a }).documents[0], "50130"), 140, "mtd_volume_usd in the payload wins");
});

check("Augustus service helpers: each day's ADB across 10450 + 10451 with the opening; the month's rail and conversion fees", () => {
  const a = { route: "A", variant: "BANK", corridor: "NGN-USD" };
  const postedJ = (j, id, value_date) => ({ ...j, id, status: "posted", value_date, event_type: j.rule.code, documents: j.documents });
  const j1 = postedJ(build("pro.usd_deposit", { amount_usd: 50000, account: "AUGUSTUS", payment_rail: "FEDWIRE" }, "2027-06-03"), "J1", "2027-06-03");
  const j2 = postedJ(build("otc.bank_offramp", { usdc_sent: 100000, usd_received: 100000, ...a }, "2027-06-05"), "J2", "2027-06-05");
  const adb = augustusDailyBalances([j1, j2], "2027-06", { 10450: 2000000 });
  assert.equal(adb["2027-06-01"], 2000000);
  assert.equal(adb["2027-06-03"], 2000000 + 50000 - 15);
  assert.equal(adb["2027-06-30"], 2000000 + 50000 - 15 + 100000 - 70);
  assert.equal(Object.keys(adb).length, 30);
  assert.deepEqual(augustusMonthFees([j1, j2], "2027-06"), { rail_fees_usd: 15, conversion_fees_usd: 70 });
  assert.deepEqual(augustusMonthFees([j1, j2], "2027-07"), { rail_fees_usd: 0, conversion_fees_usd: 0 });
});

check("D5 Multigate GHS deposit: gross to 21110, 0.3% pay-in fee from OWN to 50170, client deposit fee to 40220; XOF 0.25%", () => {
  const d = build("pro.multigate_deposit", { asset: "GHS", amount: 150000, deposit_fee: 450 }).documents[0];
  const at = (acct, holder) => d.lines.find((l) => l.account_no === acct && l.dims.HOLDER === holder);
  assert.equal(at("10440", "CLIENT").amount_fcy, 150000);
  assert.equal(at("10440", "OWN").amount_fcy, 450);
  assert.equal(line(d, "50170").amount_fcy, 450);
  assert.equal(line(d, "40220").amount_fcy, 450);
  assert.equal(line(build("pro.multigate_deposit", { asset: "XOF", amount: 1000000 }).documents[0], "50170").amount_fcy, 2500);
  assert.ok(build("pro.multigate_deposit", { asset: "NGN", amount: 1 }).errors.some((e) => e.includes("GHS or XOF")));
});

check("D6 on-ramp: developer_fee defaults to the console's 0.15% of the USD deposited, amount_credited to the rest", () => {
  const doc = build("pro.bridge_va_onramp", { client_id: "CL-2230", usd_deposited: 30000, asset: "USDC", payment_rail: "FEDNOW" }).documents[0];
  assert.equal(line(doc, "40260").amount_fcy, 45, "0.15% of 30,000");
  assert.equal(doc.lines.find((l) => l.account_no === "10322" && l.dims.HOLDER === "CLIENT").amount_fcy, 29955);
  assert.equal(line(doc, "21110").amount_fcy, 29955);
  assert.equal(line(build("pro.bridge_va_onramp", { usd_deposited: 30000, asset: "USDC", developer_fee_bps: 20 }).documents[0], "40260").amount_fcy, 60, "developer_fee_bps overrides the console");
  assert.equal(build("pro.bridge_va_onramp", { usd_deposited: 30000, asset: "USDC", developer_fee: 0 }).documents[0].lines.some((l) => l.account_no === "40260" && l.amount_fcy > 0), false, "an explicit 0 is kept");
});

check("D3 refuses cNGN (CD1–CD2 charges its fee); deposits land in the hot wallet and treasury_amount moves to the treasury wallet", () => {
  const cngn = build("pro.stablecoin_deposit", { client_id: "CL-2207", asset: "CNGN", amount: 150000 });
  assert.ok(cngn.errors.some((e) => e.includes("CD1–CD2")), cngn.errors.join("; "));
  const d3 = build("pro.stablecoin_deposit", { client_id: "CL-2207", asset: "USDT", amount: 150000, treasury_amount: 100000 }).documents[0];
  const w = d3.lines.filter((l) => l.account_no === "10321");
  assert.deepEqual(w.map((l) => [l.dims.WALLET, l.dims.HOLDER, l.debit > 0 ? "D" : "C", l.amount_fcy]), [["HOT", "CLIENT", "D", 150000], ["TREASURY", "CLIENT", "D", 100000], ["HOT", "CLIENT", "C", 100000]]);
  assert.ok(build("pro.stablecoin_deposit", { asset: "USDT", amount: 100, treasury_amount: 101 }).errors.some((e) => e.includes("treasury_amount")));
  // A wallet line a rule doesn't place is in the hot wallet
  assert.equal(line(build("pro.stablecoin_withdrawal", { asset: "USDT", amount: 100 }).documents[0], "10321").dims.WALLET, "HOT");
  // cNGN: the 2 bps fee leaves 49,990,000 of the client's cNGN in the hot wallet; that much can go to treasury
  const cd = build("cngn.client_deposit", { client_id: "CL-3104", amount_cngn: 50000000, treasury_amount: 49990000 }).documents[0];
  assert.equal(line(cd, "40430").amount_fcy, 10000);
  assert.equal(cd.lines.find((l) => l.account_no === "10324" && l.dims.WALLET === "TREASURY").amount_fcy, 49990000);
  assert.ok(build("cngn.client_deposit", { amount_cngn: 50000000, treasury_amount: 50000000 }).errors.some((e) => e.includes("treasury_amount")), "the fee isn't client money to sweep");
});

check("Bridge float: a payout that leaves Stabyl's own USD at Bridge below the minimum warns; client USD doesn't count", () => {
  const docs = (t, p) => build(t, p).documents;
  // OUSD → USD at Bridge (A3c): 6,895.86 in, own; the payout is 6,896.55, the 0.69 spread short
  const offramp = docs("otc.bridge_offramp", { ousd_sent: 6895.86, usd_received: 6895.86, route: "A", corridor: "NGN-USD" });
  const payout = docs("otc.bridge_payout", { usd_amount: 6896.55, payment_rail: "WIRE", route: "A", corridor: "NGN-USD" });
  const short = bridgeFloatCheck(payout, [offramp]);
  assert.equal(short.after, -0.69);
  assert.match(short.warnings[0], /USD 6,895\.86; this takes USD 6,896\.55, leaving USD -0\.69\. Client money at Bridge would pay the difference\. Move USD 0\.69 from Operating Bank – USD \(10220\)/);
  assert.deepEqual(bridgeFloatCheck(payout, [offramp], { opening: 100 }).warnings, [], "the opening balance covers it");
  assert.match(bridgeFloatCheck(payout, [offramp], { opening: 100, minimum: 500 }).warnings[0], /below the USD 500\.00 minimum.*Move USD 400\.69/);
  // A Pro client's USD at Bridge (HOLDER = CLIENT) isn't Stabyl's float
  const clientUsd = docs("pro.usd_deposit", { client_id: "CL-2207", amount_usd: 50000, account: "BRIDGE" });
  assert.equal(bridgeFloatCheck(payout, [offramp, clientUsd]).after, -0.69);
  // Money coming in isn't checked
  assert.deepEqual(bridgeFloatCheck(offramp, []).warnings, []);
});

check("Withdrawals: blocked past the client's 21110 balance, warned past the hot wallet's", () => {
  const docs = (t, p) => build(t, p).documents;
  const dep = docs("cngn.client_deposit", { client_id: "CL-3104", amount_cngn: 50000000, treasury_amount: 40000000 }); // 49,990,000 to the client; 9,990,000 stays hot
  const wd = (amount_cngn, client_id = "CL-3104") => withdrawalChecks("cngn.client_withdrawal", docs("cngn.client_withdrawal", { client_id, amount_cngn, gas_recovered_cngn: 70, gas_usd: 0.04 }), [dep]);
  assert.deepEqual(wd(5000000), { errors: [], warnings: [] });
  // Within the client's balance, beyond the hot wallet's: a warning naming the treasury move
  const hot = wd(20000000);
  assert.deepEqual(hot.errors, []);
  assert.match(hot.warnings[0], /Hot wallet 10324 has CNGN 10,000,000\.00 .* sends CNGN 20,000,000\.00: move CNGN 10,000,000\.00 from the treasury wallet/);
  // The gas recovered counts against the client: 49,989,940 + 70 is 10 over
  assert.match(wd(49989940).errors[0], /CL-3104 has NGN 49,990,000\.00 \(CNGN 49,990,000\.00\) on 21110 .* takes NGN 49,990,010\.00: NGN 10\.00 short/);
  assert.match(wd(1000, "CL-9999").errors[0], /CL-9999 has NGN 0\.00/, "another client's balance doesn't count");
  assert.match(withdrawalChecks("pro.stablecoin_withdrawal", docs("pro.stablecoin_withdrawal", { asset: "USDT", amount: 10 }), []).errors[0], /Pick the client/);
  // Untagged wallet lines (before WALLET) are the hot wallet's
  const usdt = docs("pro.stablecoin_deposit", { client_id: "CL-2207", asset: "USDT", amount: 500 });
  for (const d of usdt) for (const l of d.lines) delete l.dims.WALLET;
  assert.deepEqual(withdrawalChecks("pro.stablecoin_withdrawal", docs("pro.stablecoin_withdrawal", { client_id: "CL-2207", asset: "USDT", amount: 400 }), [usdt]), { errors: [], warnings: [] });
  // Bank withdrawals: the client balance only
  assert.match(withdrawalChecks("pro.ngn_withdrawal", docs("pro.ngn_withdrawal", { client_id: "CL-2201", amount_ngn: 5000 }), []).errors[0], /CL-2201 has NGN 0\.00/);
  assert.deepEqual(withdrawalChecks("pro.stablecoin_deposit", usdt, []), { errors: [], warnings: [] }, "deposits aren't checked");
  // The Pro portal's balances are NGN (NGN + cNGN) and USD (USD + the coins), at face value
  const ngn = docs("pro.ngn_deposit", { client_id: "CL-3104", amount_ngn: 1000000 });
  assert.deepEqual(withdrawalChecks("cngn.client_withdrawal", docs("cngn.client_withdrawal", { client_id: "CL-3104", amount_cngn: 50500000, gas_recovered_cngn: 70 }), [dep, ngn]).errors, []);
  assert.match(withdrawalChecks("pro.ngn_withdrawal", docs("pro.ngn_withdrawal", { client_id: "CL-3104", amount_ngn: 51000000 }), [dep, ngn]).errors[0], /has NGN 50,990,000\.00 \(CNGN 49,990,000\.00 \+ NGN 1,000,000\.00\)/);
  const usdc = docs("pro.stablecoin_deposit", { client_id: "CL-2207", asset: "USDC", amount: 300 });
  assert.deepEqual(withdrawalChecks("pro.usd_withdrawal", docs("pro.usd_withdrawal", { client_id: "CL-2207", amount_usd: 750 }), [usdt, usdc]).errors, [], "USDT 500 + USDC 300 covers USD 750");
  assert.match(withdrawalChecks("pro.stablecoin_withdrawal", docs("pro.stablecoin_withdrawal", { client_id: "CL-2207", asset: "USDT", amount: 900 }), [usdt, usdc]).errors[0], /has USD 800\.00 \(USDT 500\.00 \+ USDC 300\.00\)/);
});

check("USDT off-ramp: O1 memo; O2 takes the client's USDT, owes the beneficiary USD and books the fee on top", () => {
  const terms = { trade_id: "STB-1", client_id: "CL-1101", destination_amount: 49855, fee_pct: 0.24 };
  const o1 = build("otc.offramp_agreed", { ...terms, expected_settlement_date: "2026-12-09" });
  assert.deepEqual(o1.errors, []);
  assert.equal(o1.documents.length, 0, "memo only");
  assert.deepEqual(o1.memo.rows.slice(0, 3).map((r) => r[1]), [49855, 119.65, 49974.65]);
  const o2 = (amount_received, extra = {}) => build("otc.offramp_received", { ...terms, amount_received, ...extra });
  const exact = o2(49974.65, { gas_usd: 0.3 });
  assert.deepEqual(exact.errors, []);
  const doc = exact.documents[0];
  assert.equal(doc.totals.debit, doc.totals.credit);
  assert.equal(line(doc, "10321").amount_fcy, 49974.65);
  assert.equal(line(doc, "10321").dims.HOLDER, "OWN");
  assert.equal(line(doc, "21020").amount_fcy, 49855);
  assert.equal(line(doc, "40120").amount_fcy, 119.65);
  assert.equal(line(doc, "40120").dims.CORRIDOR, "USDT-USD");
  assert.equal(sumOf(doc, "50140"), 0.3);
  assert.ok(!doc.lines.some((l) => ["21011", "11011", "50135"].includes(l.account_no)), "nothing over, short or off face");
  // Over: credited to the client's Stabyl Pro balance (client money); short: receivable from it. The beneficiary gets 49,855 either way.
  const over = o2(50000).documents[0];
  assert.equal(over.totals.debit, over.totals.credit);
  assert.ok(!over.lines.some((l) => l.account_no === "21011"), "no O3 refund liability");
  assert.equal(line(over, "21110").amount_fcy, 25.35);
  assert.equal(line(over, "21110").currency, "USDT");
  assert.equal(line(over, "21110").dims.PRODUCT, "PRO");
  assert.equal(line(over, "21110").dims.CUSTOMER, "CL-1101");
  const own = over.lines.find((l) => l.account_no === "10321" && l.dims.HOLDER === "OWN");
  const client = over.lines.find((l) => l.account_no === "10321" && l.dims.HOLDER === "CLIENT");
  assert.equal(own.amount_fcy, 49974.65);
  assert.equal(client.amount_fcy, 25.35);
  assert.equal(client.dims.PRODUCT, "PRO");
  assert.equal(line(over, "21020").amount_fcy, 49855);
  const short = o2(49900).documents[0];
  assert.equal(line(short, "11011").amount_fcy, 74.65);
  assert.equal(line(short, "21020").amount_fcy, 49855);
  assert.equal(short.totals.debit, short.totals.credit);
  // USDT below face: the residual is conversion spread
  const below = buildJournal({ event_type: "otc.offramp_received", external_id: "T", value_date: "2026-12-09", payload: { ...terms, amount_received: 49974.65 } }, { ...ctx, rates: { ...DEFAULT_RATES, USDT: 1.001 } }).documents[0];
  assert.equal(below.totals.debit, below.totals.credit);
  assert.ok(sumOf(below, "50135") > 0);
  assert.match(build("otc.offramp_received", { ...terms, destination_amount: 0, amount_received: 1 }).errors[0], /destination_amount/);
  assert.ok(build("otc.offramp_received", { ...terms, amount_received: 49974.65, corridor: "NGN-USD" }).errors.some((e) => e.startsWith("corridor must be USDT-USD")));
  // The Bridge leg takes the off-ramp corridor
  assert.deepEqual(build("otc.bridge_offramp", { trade_id: "STB-1", ousd_sent: 100, usd_received: 100, corridor: "USDT-USD", route: "A" }).errors, []);
});

check("USDT off-ramp: a top-up O2 (O2B…) clears the 11011 shortfall, anything over goes to the client's Pro balance (21110)", () => {
  const top = (amount_received, shortfall_open) => build("otc.offramp_received", { trade_id: "STB-1", client_id: "CL-1101", amount_received, shortfall_open, deposit_seq: 2 });
  const exact = top(74.65, 74.65);
  assert.deepEqual(exact.errors, []);
  const d = exact.documents[0];
  assert.equal(d.totals.debit, d.totals.credit);
  assert.equal(line(d, "10321").amount_fcy, 74.65);
  assert.equal(line(d, "11011").amount_fcy, 74.65);
  assert.ok(line(d, "11011").credit > 0, "the shortfall is credited off");
  assert.ok(!d.lines.some((l) => ["21020", "40120", "21011"].includes(l.account_no)), "a top-up owes no payout and books no fee again");
  assert.match(d.document_no, /O2B$/);
  const over = top(100, 74.65).documents[0];
  assert.equal(line(over, "11011").amount_fcy, 74.65);
  assert.equal(line(over, "21110").amount_fcy, 25.35);
  assert.equal(line(over, "21110").dims.PRODUCT, "PRO");
  assert.equal(over.lines.find((l) => l.account_no === "10321" && l.dims.HOLDER === "OWN").amount_fcy, 74.65);
  assert.equal(over.lines.find((l) => l.account_no === "10321" && l.dims.HOLDER === "CLIENT").amount_fcy, 25.35);
  assert.equal(over.totals.debit, over.totals.credit);
  const part = top(50, 74.65).documents[0];
  assert.equal(line(part, "11011").amount_fcy, 50);
  assert.ok(!part.lines.some((l) => l.account_no === "21110"));
  // O3 is retired: the excess sits on the client's Pro balance (withdraw W3, trade or off-ramp later)
  assert.ok(!RULES.some((r) => r.code === "otc.offramp_refund"));
});

check("Stabyl Pro T1: each match moves the two clients' balances; against the OTC desk only the client's side posts", () => {
  const m = { trade_ref: "PRO-TB-1", buyer_id: "CL-2201", seller_id: "CL-2207", base_asset: "USDT", base_amount: 5000, quote_asset: "NGN", quote_amount: 7250000 };
  const d = build("pro.order_match", m).documents[0];
  assert.equal(d.totals.debit, d.totals.credit);
  const on = (acct, side, cur, who) => d.lines.find((l) => l.account_no === acct && (side === "D" ? l.debit > 0 : l.credit > 0) && l.currency === cur && (!who || l.dims.CUSTOMER === who));
  assert.equal(on("21110", "D", "USDT", "CL-2207").amount_fcy, 5000, "the seller gives the USDT");
  assert.equal(on("21110", "C", "USDT", "CL-2201").amount_fcy, 5000, "the buyer gets it");
  assert.equal(on("21110", "D", "NGN", "CL-2201").amount_fcy, 7250000, "the buyer pays the naira");
  assert.equal(on("21110", "C", "NGN", "CL-2207").amount_fcy, 7250000, "the seller gets it");
  assert.ok(!d.lines.some((l) => /^4/.test(l.account_no)), "no revenue: fees are T2");
  // The desk buys the client's USDT: its own side is A2's; T1 moves the client's coin out of client money and its naira in
  const desk = build("pro.order_match", { ...m, buyer_id: "DESK" }).documents[0];
  assert.equal(desk.totals.debit, desk.totals.credit);
  assert.equal(desk.lines.find((l) => l.account_no === "10321").dims.HOLDER, "CLIENT");
  assert.ok(desk.lines.find((l) => l.account_no === "10321").credit > 0, "USDT out of client money");
  assert.ok(desk.lines.find((l) => l.account_no === "10410").debit > 0, "naira into client money");
  assert.ok(!desk.lines.some((l) => l.account_no === "10310" || l.dims.HOLDER === "OWN"), "the desk's own side is A2's, not T1's");
  assert.equal(desk.lines.filter((l) => l.account_no === "21110").every((l) => l.dims.CUSTOMER === "CL-2207"), true);
  // Credit-backed: the buyer owes the naira on 11710; the seller is credited in full
  const cr = build("pro.order_match", { ...m, buyer_id: "CL-2290", credit_side: "BUYER" });
  const c = cr.documents[0];
  assert.equal(c.lines.find((l) => l.account_no === "11710").amount_fcy, 7250000);
  assert.equal(c.lines.find((l) => l.account_no === "11710").dims.CUSTOMER, "CL-2290");
  assert.equal(on.call(null, "21110", "C", "NGN", "CL-2207") && c.lines.find((l) => l.account_no === "21110" && l.currency === "NGN" && l.credit > 0).dims.CUSTOMER, "CL-2207");
  assert.ok(!c.lines.some((l) => l.account_no === "21110" && l.dims.CUSTOMER === "CL-2290" && l.debit > 0), "the credit client's balance isn't debited");
  assert.ok(cr.memo.rows.some((r) => r[0].startsWith("Owed by CL-2290") && r[1] === 7250000 && r[2] === "NGN"));
  assert.ok(cr.memo.rows.some((r) => r[0].startsWith("Reserved for CL-2290") && r[1] === 5000 && r[2] === "USDT"));
  assert.match(build("pro.order_match", { ...m, seller_id: "DESK", credit_side: "BUYER" }).errors[0], /can't be against the OTC desk/);
  assert.match(build("pro.order_match", { ...m, seller_id: "CL-2201" }).errors[0], /both CL-2201/);
  // Entered at a rate: quote_amount is base × rate, shown in the memo
  const { quote_amount, ...atRate } = m;
  const r = build("pro.order_match", { ...atRate, quote_rate: 1450 });
  assert.deepEqual(r.errors, []);
  assert.equal(r.documents[0].lines.find((l) => l.account_no === "21110" && l.currency === "NGN" && l.debit > 0).amount_fcy, 7250000);
  assert.ok(r.memo.rows.some((row) => row[1] === 7250000 && row[2] === "NGN"), "the quote amount is in the memo");
  assert.match(build("pro.order_match", { ...m, quote_rate: 1500 }).errors[0], /isn't base_amount × quote_rate/);
  assert.match(build("pro.order_match", atRate).errors[0], /quote_rate/);
  assert.ok(build("pro.order_match", { ...m, credit_side: "maybe" }).errors.some((e) => /credit_side/.test(e)));
});

check("Stabyl Pro T1 trading fees: each external side on the asset it receives, to 40210; never the OTC desk", () => {
  const m = { trade_ref: "PRO-TB-1", buyer_id: "CL-2201", seller_id: "CL-2207", base_asset: "USDT", base_amount: 5000, quote_asset: "NGN", quote_amount: 7250000, buyer_fee: 2.5, buyer_fee_bps: 5, seller_fee: 2900, seller_fee_bps: 4, seller_fee_counterparty: "LP" };
  const d = build("pro.order_match", m).documents[0];
  assert.equal(d.totals.debit, d.totals.credit);
  const fee = (cur) => d.lines.find((l) => l.account_no === "40210" && l.currency === cur);
  assert.equal(fee("USDT").amount_fcy, 2.5, "the buyer pays in the USDT it gets");
  assert.equal(fee("USDT").dims.CUSTOMER, "CL-2201");
  assert.equal(fee("USDT").dims.COUNTERPARTY, "EXTERNAL");
  assert.equal(fee("NGN").amount_fcy, 2900, "the seller pays in the naira it gets");
  assert.equal(fee("NGN").dims.COUNTERPARTY, "LP");
  assert.ok(d.lines.some((l) => l.account_no === "21110" && l.debit > 0 && l.currency === "NGN" && l.dims.CUSTOMER === "CL-2207" && l.amount_fcy === 2900), "off the seller's balance");
  assert.match(build("pro.order_match", { ...m, buyer_id: "DESK" }).errors[0], /OTC desk pays no trading fee/);
  assert.equal(build("pro.order_match", { ...m, buyer_fee: 0, seller_fee: 0 }).documents[0].lines.some((l) => l.account_no === "40210"), false);
});

check("Stabyl Pro T5: a replacement trade at execution_rate, the client's fee reversed, its reserve netted on 21120, the difference to 79040", () => {
  // Meridian sold USDT 5,000 at 1,450 on credit: it owes USDT, its reserve is NGN 7,250,000 less its NGN 3,625 fee
  const p = { trade_ref: "PRO-TB-2", client_id: "CL-2291", asset: "USDT", amount: 5000, reserved_asset: "NGN", reserved_left: 7246375, reversed_fee: 3625, fee_counterparty: "EXTERNAL", credit_side: "seller", owed_lcy: 5000, counterparty_id: "CL-2201", counterparty_fee: 0 };
  const r2 = (n) => Math.round(n * 100) / 100;
  const sumFcy = (d, acct, ccy) => r2(d.lines.filter((l) => l.account_no === acct && (!ccy || l.currency === ccy)).reduce((t, l) => t + (l.debit > 0 ? 1 : -1) * l.amount_fcy, 0));
  const cust = (d, id, ccy) => r2(d.lines.filter((l) => l.account_no === "21110" && l.dims.CUSTOMER === id && l.currency === ccy).reduce((t, l) => t + (l.debit > 0 ? -1 : 1) * l.amount_fcy, 0));
  const same = build("pro.credit_trade_closeout", { ...p, execution_rate: 1450 });
  assert.deepEqual(same.errors, []);
  const d = same.documents[0];
  assert.equal(d.totals.debit, d.totals.credit);
  assert.equal(line(d, "40210").debit > 0 && line(d, "40210").amount_fcy, 3625, "the client's fee on the match reversed");
  assert.equal(line(d, "40210").dims.CUSTOMER, "CL-2291");
  assert.equal(sumFcy(d, "21120"), 0, "21120 nets to nothing");
  assert.equal(d.lines.find((l) => l.account_no === "21120" && l.credit > 0).amount_fcy, 7250000, "the whole reserve");
  assert.equal(d.lines.some((l) => l.account_no === "79040"), false, "at the trade's own rate: no gain or loss");
  assert.equal(line(d, "11710").amount_fcy, 5000);
  assert.equal(line(d, "11710").credit, 5000, "11710 clears at its carrying value");
  assert.equal(cust(d, "CL-2201", "USDT"), -5000, "the counterparty sells the USDT owed");
  assert.equal(cust(d, "CL-2201", "NGN"), 7250000, "and gets the naira at 1,450");
  assert.equal(line(d, "40270").amount_fcy, 72500, "1% of USDT 5,000 at 1,450, in naira");
  assert.equal(cust(d, "CL-2291", "NGN"), r2(3625 - 7250000 - 72500), "the client: fee back, reserve out, default fee");
  assert.equal(d.lines.some((l) => l.account_no === "10410"), false, "no money moves at the trade's rate");
  // The naira weakened (1,400): the replacement costs NGN 7,000,000, NGN 250,000 is a gain, client money → own
  const gain = build("pro.credit_trade_closeout", { ...p, execution_rate: 1400 }).documents[0];
  assert.equal(gain.totals.debit, gain.totals.credit);
  assert.equal(sumFcy(gain, "21120"), 0);
  assert.equal(line(gain, "79040").credit > 0 && line(gain, "79040").amount_fcy, 250000);
  assert.equal(line(gain, "10210").debit > 0 && line(gain, "10410").credit > 0, true, "into own funds");
  // It strengthened (1,500): NGN 7,500,000, NGN 250,000 is a loss, own funds → client money
  const loss = build("pro.credit_trade_closeout", { ...p, execution_rate: 1500 }).documents[0];
  assert.equal(loss.totals.debit, loss.totals.credit);
  assert.equal(line(loss, "79040").debit > 0 && line(loss, "79040").amount_fcy, 250000);
  assert.equal(line(loss, "10410").debit > 0 && line(loss, "10210").credit > 0, true, "funded from own funds");
  // The counterparty's trading fee, on the naira it gets
  const fee = build("pro.credit_trade_closeout", { ...p, execution_rate: 1450, counterparty_fee: 3625, counterparty_fee_bps: 5 }).documents[0];
  assert.ok(fee.lines.some((l) => l.account_no === "40210" && l.credit > 0 && l.dims.CUSTOMER === "CL-2201" && l.amount_fcy === 3625));
  // A buyer on credit, mirrored: Atrium owes NGN 7,250,000 with USDT 5,000 reserved; at 1,500 the
  // counterparty pays the naira for USDT 4,833.33, and USDT 166.67 is a gain
  const b = build("pro.credit_trade_closeout", { trade_ref: "PRO-TB-1", client_id: "CL-2290", asset: "NGN", amount: 7250000, reserved_asset: "USDT", reserved_left: 5000, credit_side: "buyer", owed_lcy: 5000, counterparty_id: "CL-2201", execution_rate: 1500 });
  assert.deepEqual(b.errors, []);
  const bd = b.documents[0];
  assert.equal(bd.totals.debit, bd.totals.credit);
  assert.equal(cust(bd, "CL-2201", "USDT"), 4833.33);
  assert.equal(cust(bd, "CL-2201", "NGN"), -7250000);
  assert.equal(line(bd, "79040").credit > 0 && line(bd, "79040").amount_fcy, 166.67);
  assert.equal(line(bd, "40270").amount_fcy, 48.33, "1% of NGN 7,250,000 at 1,500, in USDT");
  // Refused
  assert.match(build("pro.credit_trade_closeout", p).errors[0], /execution_rate is required \(NGN per USDT\)/);
  assert.match(build("pro.credit_trade_closeout", { ...p, execution_rate: 1450, counterparty_id: "" }).errors[0], /counterparty_id is required/);
  assert.match(build("pro.credit_trade_closeout", { ...p, execution_rate: 1450, counterparty_id: "CL-2291" }).errors[0], /the defaulting client/);
  assert.match(build("pro.credit_trade_closeout", { ...p, execution_rate: 1450, counterparty_id: "DESK" }).errors[0], /not the OTC desk/);
  assert.match(build("pro.credit_trade_closeout", { ...p, execution_rate: 1450, sold_amount: 7000000 }).errors[0], /sold_amount is what USDT/);
  assert.equal(build("pro.credit_trade_closeout", { ...p, default_fee_pct: 0, execution_rate: 1450 }).documents[0].lines.some((l) => l.account_no === "40270"), false);
});

check("T4 / T5 post under the credit trade's own stamp (STB-…-1T4, -2T4, -1T5); without one, a number of their own", () => {
  const t6 = { trade_ref: "PRO-TB-9", client_id: "CL-2290", asset: "NGN", amount: 1000, trade_stamp: "STB-1798130657" };
  assert.equal(build("pro.credit_trade_funded", { ...t6, doc_fill: 2 }).documentNo, "STB-1798130657-2T4");
  const t7 = { trade_ref: "PRO-TB-9", client_id: "CL-2291", asset: "USDT", amount: 100, reserved_asset: "NGN", reserved_left: 145000, credit_side: "seller", counterparty_id: "CL-2201", execution_rate: 1450, trade_stamp: "STB-1798130657", doc_fill: 1 };
  assert.equal(build("pro.credit_trade_closeout", t7).documentNo, "STB-1798130657-1T5");
  assert.notEqual(build("pro.credit_trade_funded", { ...t6, trade_stamp: undefined }).documentNo, "STB-1798130657-1T4");
});

check("T4: the credit client pays with new funds (client money in) or from its balance (21110)", () => {
  const p = { trade_ref: "PRO-CR-1", client_id: "CL-2290", asset: "NGN", amount: 1450000 };
  const ext = build("pro.credit_trade_funded", { ...p, funded_from: "EXTERNAL" }).documents[0];
  assert.ok(line(ext, "10410").debit > 0, "new naira into client money");
  assert.ok(line(ext, "11710").credit > 0);
  assert.equal(ext.lines.some((l) => l.account_no === "21110"), false);
  const bal = build("pro.credit_trade_funded", { ...p, funded_from: "BALANCE" }).documents[0];
  assert.equal(bal.totals.debit, bal.totals.credit);
  assert.equal(line(bal, "21110").amount_fcy, 1450000, "off the client's balance");
  assert.equal(line(bal, "21110").dims.CUSTOMER, "CL-2290");
  assert.equal(bal.lines.some((l) => l.account_no === "10410"), false, "no money moves");
  assert.match(build("pro.credit_trade_funded", { ...p, funded_from: "BALANCE", client_account: "10410" }).errors[0], /client_account is for new funds/);
  assert.ok(build("pro.credit_trade_funded", { ...p, funded_from: "CARD" }).errors.some((e) => /funded_from must be/.test(e)));
});

check("Withdrawals can't touch what's reserved against an open credit-backed order", () => {
  const docs = (t, p) => build(t, p).documents;
  const got = docs("pro.order_match", { trade_ref: "PRO-CR-1", buyer_id: "CL-2290", seller_id: "CL-2207", base_asset: "USDT", base_amount: 5000, quote_asset: "NGN", quote_amount: 7250000, credit_side: "BUYER" });
  const wd = (amount, reserved) => withdrawalChecks("pro.stablecoin_withdrawal", docs("pro.stablecoin_withdrawal", { client_id: "CL-2290", asset: "USDT", amount }), [got], reserved);
  assert.deepEqual(wd(5000, []).errors, [], "without a reservation the USDT is the client's");
  assert.match(wd(100, [{ customer: "CL-2290", asset: "USDT", amount: 5000, trade_ref: "PRO-CR-1" }]).errors[0], /reserved against credit-backed order PRO-CR-1/);
  assert.deepEqual(wd(1000, [{ customer: "CL-2290", asset: "USDT", amount: 4000, trade_ref: "PRO-CR-1" }]).errors, [], "the part released by a payment can go");
});

check("Each rule's choice fields take only its own options (RULE_OPTIONS)", () => {
  const refused = (event_type, payload, field) => build(event_type, payload).errors.some((e) => e.startsWith(`${field} must be`));
  assert.ok(refused("otc.desk_purchase", { trade_id: "TRD-X", amount_ngn: 1e6, asset: "OUSD", amount_received: 690, corridor: "NGN-USD", route: "A" }, "asset"), "the desk buys USDT or USDC");
  assert.ok(build("pro.stablecoin_withdrawal", { asset: "NGN", amount: 1 }).errors.length > 0, "no NGN out of a DFNS wallet");
  assert.ok(refused("cngn.mint_sent", { amount_ngn: 1e6, route: "A" }, "route"), "a mint goes through PORTAL or STRAILS");
  assert.deepEqual(build("cngn.mint_sent", { amount_ngn: 1e6, route: "STRAILS" }).errors, []);
  assert.ok(refused("otc.ifx_payout", { trade_id: "TRD-X", usd_amount: 1000, route: "B-DIRECT", corridor: "NGN-USD" }, "route"));
  for (const code of ["otc.reverse_conversion", "otc.reverse_naira_to_settyl", "otc.reverse_naira_payout", "otc.reverse_margin_remitted", "otc.offramp_refund"]) assert.ok(!RULES.some((r) => r.code === code), `${code} is retired`);
  // Lowercase is the same value
  assert.ok(!refused("pro.stablecoin_deposit", { asset: "usdt", amount: 1 }, "asset"));
  // Every rule's options are lists of the field's values (or null for free text)
  for (const r of RULES) for (const [k, v] of Object.entries(r.options || {})) assert.ok(v === null || (Array.isArray(v) && v.length), `${r.code}.${k}`);
});

check("Bridge fee: the total in one 50130 line, the accrual split on 20120 by invoice line", () => {
  const onramp = (asset, extra = {}) => build("pro.bridge_va_onramp", { client_id: "CL-2230", usd_deposited: 23526, asset, amount_credited: 23490.71, developer_fee: 35.29, payment_rail: "FEDNOW", ...extra }).documents[0];
  const doc = onramp("USDC");
  const dr = doc.lines.filter((l) => l.account_no === "50130"), cr = doc.lines.filter((l) => l.account_no === "20120");
  assert.deepEqual(dr.map((l) => l.amount_fcy), [35.79], "one 50130 line for the total");
  assert.equal(dr[0].dims.RAIL, "BRIDGE");
  assert.deepEqual(cr.map((l) => l.amount_fcy), [11.76, 23.53, 0.5]);
  assert.ok(cr[0].description.startsWith("Orchestration Volume Fee % (0.05%) accrued"), cr[0].description);
  assert.ok(cr[1].description.startsWith("Virtual Account Volume Fee (0.1%) accrued"), cr[1].description);
  assert.ok(cr[2].description.startsWith("FedNow fee accrued"), cr[2].description);
  assert.ok([...dr, ...cr].every((l) => l.description.length <= 100), "within BC's 100-character Description");
  // USDT on-ramps pay the orchestration rate as USDC does; OUSD 0.5% capped at USD 0.01
  assert.equal(onramp("USDT").lines.filter((l) => l.account_no === "20120")[0].amount_fcy, 11.76);
  const ousd = onramp("OUSD");
  assert.deepEqual(ousd.lines.filter((l) => l.account_no === "20120").map((l) => l.amount_fcy), [0.01, 23.53, 0.5], "OUSD orchestration capped at USD 0.01");
  assert.equal(sumOf(ousd, "50130"), 24.04);
  assert.equal(ousd.lines.find((l) => l.account_no === "10323" && l.dims.HOLDER === "CLIENT").amount_fcy, 23490.71, "OUSD to the client in 10323");
  assert.equal(bridgeFeeFor("2026-11-02", { kind: "VA_DEPOSIT", rail: "FEDNOW", usd: 1, sourceAsset: "OUSD" }).orchestration, 0.01, "0.5% of USD 1 is USD 0.005: rounds to the cap");
  assert.equal(bridgeFeeFor("2026-11-02", { kind: "VA_DEPOSIT", rail: "FEDNOW", usd: 1.5, sourceAsset: "OUSD" }).orchestration, 0.01);
  // A schedule saved before the OUSD terms existed still gets them
  assert.equal(bridgeFeeFor("2026-11-02", { kind: "VA_DEPOSIT", rail: "FEDNOW", usd: 23526, sourceAsset: "OUSD" }, [{ from: "2026-01-01", orchestrationBps: 5, vaDepositBps: 10, railFlatUsd: { FEDNOW: 0.5 } }]).orchestration, 0.01);
  // bridge_fee_usd has no components: one line each side
  const sent = onramp("USDC", { bridge_fee_usd: 40 });
  assert.deepEqual(sent.lines.filter((l) => ["50130", "20120"].includes(l.account_no)).map((l) => l.amount_fcy), [40, 40]);
});

check("W2 USD withdrawal: Bridge's rail fee accrued to 20120 (wire $10; SWIFT $20 + 0.05%), not out of 10330; the client's charge moves CLIENT → OWN", () => {
  const plain = build("pro.usd_withdrawal", { amount_usd: 20000 }).documents[0];
  assert.equal(sumOf(plain, "50130"), 10);
  assert.equal(line(plain, "50130").dims.RAIL, "BRIDGE");
  assert.equal(sumOf(plain, "20120"), 10);
  assert.equal(plain.lines.filter((l) => l.account_no === "10330" && l.dims.HOLDER === "OWN").length, 0, "Bridge bills monthly: nothing leaves 10330 at payout");
  assert.equal(line(plain, "21110").amount_fcy, 20000);
  const swift = build("pro.usd_withdrawal", { amount_usd: 20000, payment_rail: "SWIFT", client_charge_usd: 40 }).documents[0];
  assert.equal(sumOf(swift, "50130"), 30, "SWIFT $20 + 0.05% of 20,000");
  assert.deepEqual(swift.lines.filter((l) => l.account_no === "20120").map((l) => l.amount_fcy), [10, 20], "SWIFT Volume Fee and SWIFT Fee accrue separately");
  assert.equal(line(swift, "21110").amount_fcy, 20040);
  assert.equal(line(swift, "40240").amount_fcy, 40);
  assert.equal(swift.lines.find((l) => l.account_no === "10330" && l.dims.HOLDER === "OWN").debit, 40, "the client's charge becomes Stabyl's own USD");
  assert.equal(sumOf(build("pro.usd_withdrawal", { amount_usd: 20000, swift: true }).documents[0], "50130"), 30, "legacy swift: true is the SWIFT rail");
  assert.equal(netOf([build("pro.usd_withdrawal", { amount_usd: 20000, payment_rail: "SWIFT", client_charge_usd: 40 })], "STABYL-PAY", "10330")[0], -20000);
});

// ── Bridge fees: the order form by date and rail, accrued to 20120; invoice (BI), payment (BP), minimum (BM) ──
check("Bridge order form: wire $10, SWIFT $20 + 0.05% from 13 Oct, orchestration only off OUSD (7.5 bps → 5 bps on 13 Oct)", () => {
  assert.equal(bridgeFeeFor("2026-11-02", { rail: "WIRE", usd: 25000 }).total, 10, "OUSD-sourced wire: rail fee only");
  assert.equal(bridgeFeeFor("2026-11-02", { rail: "SWIFT", usd: 5000000 }).total, 2520, "SWIFT $20 + 0.05% of 5m");
  assert.equal(bridgeFeeFor("2026-11-02", { rail: "WIRE", usd: 25000, sourceAsset: "USDC" }).total, 22.5, "USDC-sourced: $10 + 5 bps");
  assert.equal(bridgeFeeFor("2026-10-12", { rail: "WIRE", usd: 100000, sourceAsset: "USDC" }).total, 85, "12 Oct: 7.5 bps");
  assert.equal(bridgeFeeFor("2026-10-13", { rail: "WIRE", usd: 100000, sourceAsset: "USDC" }).total, 60, "13 Oct: 5 bps");
  assert.equal(bridgeFeeFor("2026-10-12", { rail: "SWIFT", usd: 100000 }).total, 0, "no SWIFT fee before the 13 Oct amendment");
  assert.equal(bridgeFeeFor("2026-11-02", { kind: "RETURN", rail: "WIRE", usd: 1 }).total, 50);
  assert.equal(bridgeFeeFor("2026-11-02", { kind: "VA_DEPOSIT", rail: "FEDNOW", usd: 23526, sourceAsset: "USD" }).total, 35.79, "VA 0.10% + FedNow + 5 bps orchestration");
  assert.equal(bridgeMinimumFor("2026-10"), 17096.77, "Oct: $12,500 to the 12th, $20,000 from the 13th, by day");
  assert.equal(bridgeMinimumFor("2026-11"), 20000);
  assert.equal(bridgeMinimumFor("2026-09"), 8600, "Sep: $8,000 for 26 days, $12,500 from the 27th");
});

check("OUSD payout: Bridge's orchestration fee and its OUSD credit both post, as the invoice bills them; net unchanged", () => {
  const f = bridgeFeeFor("2026-12-22", { rail: "WIRE", usd: 10000 });
  assert.equal(f.total, 10, "net: the rail fee");
  assert.deepEqual(f.items.map((i) => [i.key, i.amount]), [["ORCH", 5], ["ORCH_CREDIT", -5], ["WIRE", 10]]);
  const lines = (j, acct) => j.documents[0].lines.filter((l) => l.account_no === acct).map((l) => [l.debit, l.credit]);
  const ousd = build("otc.bridge_payout", { usd_amount: 10000, payment_rail: "WIRE", source_asset: "OUSD", route: "A", corridor: "NGN-USD" }, "2026-12-22");
  assert.deepEqual(ousd.errors, []);
  assert.deepEqual(lines(ousd, "50130"), [[15, 0], [0, 5]], "gross fee, then the OUSD credit");
  assert.deepEqual(lines(ousd, "20120"), [[0, 5], [0, 10], [5, 0]], "Orchestration Volume Fee %, wire fee, then the credit");
  assert.ok(ousd.documents[0].lines.some((l) => l.account_no === "20120" && l.debit && /Discounted Token Orchestration Volume Credit/.test(l.description)));
  const usdc = build("otc.bridge_payout", { usd_amount: 10000, payment_rail: "WIRE", source_asset: "USDC", route: "A", corridor: "NGN-USD" }, "2026-12-22");
  assert.deepEqual(lines(usdc, "50130"), [[15, 0]], "from USDC: charged, no credit");
  assert.deepEqual(lines(usdc, "20120"), [[0, 5], [0, 10]]);
});

check("A4–A5 Bridge payout: the rail fee accrues Dr 50130 (RAIL BRIDGE) / Cr 20120; 10330 moves by the principal only", () => {
  const j = build("otc.bridge_payout", { trade_id: "TRD-X", usd_amount: 25000, payment_rail: "WIRE", route: "A", corridor: "NGN-USD" });
  assert.deepEqual(j.errors, []);
  const d = j.documents[0];
  // Net: from OUSD the orchestration fee (12.50) posts with its OUSD credit, so 50130 nets to the wire fee
  const net = (doc, acct) => Math.round(doc.lines.filter((l) => l.account_no === acct).reduce((t, l) => t + l.debit - l.credit, 0) * 100) / 100;
  assert.equal(net(d, "50130"), 10);
  assert.equal(line(d, "50130").dims.RAIL, "BRIDGE");
  assert.equal(net(d, "20120"), -10);
  assert.equal(netOf([j], "STABYL-PAY", "10330")[0], -25000);
  const usdc = build("otc.bridge_payout", { trade_id: "TRD-X", usd_amount: 25000, payment_rail: "WIRE", source_asset: "USDC", route: "A", corridor: "NGN-USD" });
  assert.equal(sumOf(usdc.documents[0], "50130"), 22.5);
  const fixed = build("otc.bridge_payout", { trade_id: "TRD-X", usd_amount: 25000, payment_rail: "WIRE", bridge_fee_usd: 12, route: "A", corridor: "NGN-USD" });
  assert.equal(sumOf(fixed.documents[0], "20120"), 12, "bridge_fee_usd overrides the order form");
});

check("D6 Bridge VA on-ramp (USD-NGN corridor): coin to the client, developer fee to 40260, Bridge's VA, rail and orchestration fees accrued", () => {
  const j = build("pro.bridge_va_onramp", { client_id: "CL-1", usd_deposited: 23526, asset: "USDC", amount_credited: 23490.71, developer_fee: 35.29, payment_rail: "FEDNOW" }, "2026-11-02");
  assert.deepEqual(j.errors, []);
  const d = j.documents[0];
  assert.equal(line(d, "21110").credit, 23490.71);
  assert.equal(line(d, "40260").credit, 35.29);
  assert.equal(sumOf(d, "50130"), 35.79);
  assert.equal(sumOf(d, "20120"), 35.79);
  assert.ok(d.lines.every((l) => l.dims.CORRIDOR === "USD-NGN"), "every line on the USD-NGN corridor");
  assert.ok(d.lines.filter((l) => ["40260", "50130"].includes(l.account_no)).every((l) => l.dims.PRODUCT === "PRO"));
});

check("BI Bridge invoice: Dr 20120 the month's accruals / Cr 20110 the invoice, true-up to 50130; BM accrues the minimum's shortfall; BP pays from 10330 OWN", () => {
  const lines = [{ name: "Wire Fee", qty: 10, rate: 10, amount: 100 }, { name: "Orchestration", qty: 1, rate: 855.7, amount: 855.7 }];
  const bi = build("otc.bridge_invoice", { invoice_no: "INV-T", period: "2026-11", lines, total: 955.7, accrued_usd: 979.58, minimum_accrued_usd: 19044.3 }, "2026-12-01");
  assert.deepEqual(bi.errors, []);
  const d = bi.documents[0];
  assert.equal(line(d, "20110").credit, 955.7);
  assert.equal(Math.round(d.lines.filter((l) => l.account_no === "20120").reduce((t, l) => t + l.debit - l.credit, 0) * 100) / 100, 979.58, "minimum already accrued by BM: only the month's fees clear");
  assert.equal(d.lines.find((l) => l.account_no === "50130").credit, 23.88, "accrued 979.58, billed 955.70: true-up 23.88 back to 50130");
  assert.ok(bi.warnings.some((w) => w.includes("didn't bill the 2026-11 minimum")));
  const noBm = build("otc.bridge_invoice", { invoice_no: "INV-T", period: "2026-11", lines, total: 955.7, accrued_usd: 979.58, minimum_accrued_usd: 0 }, "2026-12-01").documents[0];
  assert.equal(Math.round(noBm.lines.filter((l) => l.account_no === "20120").reduce((t, l) => t + l.credit - l.debit, 0) * 100) / 100, 18064.72, "no BM: the invoice accrues the shortfall itself");
  const waived = build("otc.bridge_invoice", { invoice_no: "INV-T", period: "2026-11", lines, total: 955.7, accrued_usd: 979.58, minimum_accrued_usd: 19044.3, release_minimum: true }, "2026-12-01").documents[0];
  assert.equal(Math.round(waived.lines.filter((l) => l.account_no === "20120").reduce((t, l) => t + l.debit - l.credit, 0) * 100) / 100, 20023.88, "waiver releases the minimum");
  assert.ok(bi.errors.length === 0 && build("otc.bridge_invoice", { invoice_no: "INV-T", period: "2026-11", lines, total: 1000, accrued_usd: 0 }, "2026-12-01").errors.some((e) => /add up|total/i.test(e)), "lines must add up to the total");
  const bm = build("otc.bridge_minimum_accrual", { period: "2026-11", fees_usd: 955.7 }, "2026-11-30");
  assert.deepEqual(bm.errors, []);
  assert.equal(sumOf(bm.documents[0], "20120"), 19044.3);
  assert.equal(line(bm.documents[0], "50130").dims.RAIL, "BRIDGE");
  const oct = build("otc.bridge_minimum_accrual", { period: "2026-10", fees_usd: 14533.62 }, "2026-10-31");
  assert.equal(sumOf(oct.documents[0], "20120"), 2563.15, "Oct pro-rated minimum 17,096.77 less 14,533.62 billed");
  const bp = build("otc.bridge_invoice_paid", { invoice_no: "INV-T", period: "2026-11", amount_usd: 955.7 }, "2026-12-04");
  assert.equal(line(bp.documents[0], "20110").debit, 955.7);
  assert.equal(bp.documents[0].lines.find((l) => l.account_no === "10330").dims.HOLDER, "OWN");
});

check("Bridge invoice recon reproduces the br2 workpaper: Oct (INV23477) and Nov (INV25757)", () => {
  const act = BRIDGE_ACTIVITY_2026_10_11.map((r, i) => normaliseBridgeRow(r, i));
  const v = (r, line, cat) => r.variances.find((x) => x.line === line && x.category === cat)?.amount;
  const oct = reconcileBridgeInvoice({ invoice: BRIDGE_INVOICE_OCT_2026, activity: act });
  assert.equal(v(oct, "Orchestration", "RATE"), 205.16, "billed 7.5 bps after the 13 Oct amendment's 5 bps");
  assert.equal(v(oct, "Orchestration", "CLASSIFICATION"), 369.83, "OUSD → GBP payouts billed Standard");
  assert.equal(v(oct, "SWIFT Fee", "COUNT"), -20, "the 13 Oct SWIFT not billed (12 Oct's had no fee)");
  assert.equal(v(oct, "FedNow fee", "COUNT"), -0.5);
  assert.equal(v(oct, "Virtual Account Volume Fee", "RATE"), -40.5, "VA volume billed at 0.05%, contract 0.10%");
  assert.equal(oct.dispute_total, 575.49);
  assert.equal(oct.minimum, 17096.77);
  assert.equal(oct.minimum_shortfall, 2563.15);
  const nov = reconcileBridgeInvoice({ invoice: BRIDGE_INVOICE_NOV_2026, activity: act });
  assert.equal(v(nov, "Orchestration", "RATE"), 35.88);
  assert.equal(v(nov, "Next Day ACH Fee", "COUNT"), -0.5);
  assert.equal(nov.dispute_total, 35.88);
  assert.equal(nov.minimum_shortfall, 19044.3);
});

check("Bridge invoice recon: OUSD on-ramps at 0.5% capped at $0.01, on their own invoice line or inside orchestration", () => {
  const onramp = (id, coin, usd) => normaliseBridgeRow({ "Transaction ID": id, "Txn date": "2026-12-03", Type: "On-ramp", Product: "Virtual account", Status: "payment_processed", "Source currency": "USD", "Source rail": "fednow", "Source amount": usd, "Destination currency": coin, "Destination rail": "ethereum", "Destination amount": usd });
  const act = [onramp("ONR-OUSD", "OUSD", 23526), onramp("ONR-USDC", "USDC", 10000)];
  assert.equal(act[0].bucket, "OUSD_ONRAMP");
  assert.equal(act[1].bucket, "STANDARD");
  const v = (r, line, cat) => r.variances.find((x) => x.line === line && x.category === cat)?.amount;
  const common = [{ name: "Virtual Account Volume Fee", qty: 33526, rate: 0.1, amount: 33.53 }, { name: "FedNow fee", qty: 2, rate: 0.5, amount: 1 }];
  // Billed inside Orchestration Volume Fee % at 0.05% on both: the OUSD one should have been $0.01
  const inside = reconcileBridgeInvoice({ invoice: { invoice_no: "INV-T1", period: "2026-12", lines: [{ name: "Orchestration Volume Fee %", qty: 33526, rate: 0.05, amount: 16.76 }, ...common] }, activity: act });
  assert.equal(v(inside, "OUSD on-ramp orchestration", "CLASSIFICATION"), 11.75, "23,526 × 0.05% = 11.76 billed vs 0.01 under the order form");
  assert.equal(v(inside, "Orchestration", "RATE"), undefined, "the USDC on-ramp is at the contract rate");
  assert.equal(v(inside, "Orchestration", "COUNT"), undefined, "nothing left unexplained");
  assert.equal(inside.lines.find((l) => l.key === "ORCH_NET").expected, 5.01, "USDC 10,000 × 0.05% + OUSD capped 0.01");
  assert.equal(inside.dispute_total, 11.75);
  assert.equal(inside.expected_fees, 39.54, "the on-ramp line is in the net orchestration, not counted twice");
  assert.deepEqual(inside.transactions.ousd_onramp, ["ONR-OUSD"]);
  // On its own invoice line: checked there, and out of the orchestration volume
  const own = (amount) => reconcileBridgeInvoice({ invoice: { invoice_no: "INV-T2", period: "2026-12", lines: [{ name: "Orchestration Volume Fee %", qty: 10000, rate: 0.05, amount: 5 }, { name: "OUSD On-ramp Orchestration", qty: 1, rate: 0.01, amount }, ...common] }, activity: act });
  const ok = own(0.01);
  assert.deepEqual(ok.variances.filter((x) => x.category !== "MINIMUM"), [], "billed as the order form says");
  assert.equal(ok.lines.find((l) => l.key === "ORCH_OUSD_ONRAMP").expected, 0.01);
  assert.equal(ok.lines.find((l) => l.key === "ORCH").schedule_qty, 10000, "the OUSD on-ramp is not in the orchestration volume");
  assert.equal(v(own(117.63), "OUSD On-ramp Orchestration", "RATE"), 117.62, "billed 0.5% without the cap");
});

check("W4 Multigate payout: GHS 10 / XOF 1,100 fee to 50110 (RAIL = MULTIGATE) from OWN", () => {
  const g = build("pro.multigate_payout", { asset: "GHS", amount: 60000 }).documents[0];
  assert.equal(line(g, "50110").amount_fcy, 10);
  assert.equal(line(g, "50110").dims.RAIL, "MULTIGATE");
  assert.equal(line(build("pro.multigate_payout", { asset: "XOF", amount: 500000 }).documents[0], "50110").amount_fcy, 1100);
});

check("T3 sweeps GHS fees CLIENT → OWN inside 10440, and USD from the Augustus FBO 10451 when asked", () => {
  const g = build("pro.fee_sweep", { asset: "GHS", amount: 450 }).documents[0];
  assert.deepEqual(g.lines.map((l) => [l.account_no, l.dims.HOLDER, l.dims.ASSET]), [["10440", "OWN", "GHS"], ["10440", "CLIENT", "GHS"]]);
  const u = build("pro.fee_sweep", { asset: "USD", amount: 10, client_account: "10451" }).documents[0];
  assert.deepEqual(u.lines.map((l) => l.account_no), ["10220", "10451"]);
  assert.ok(build("pro.fee_sweep", { asset: "USD", amount: 10, client_account: "10410" }).errors.some((e) => e.includes("not a client-money account")));
  assert.ok(build("pro.fee_sweep", { asset: "USD", amount: 10, client_account: "10450" }).errors.some((e) => e.includes("not a client-money account")), "the DDA holds Stabyl's own money only");
});

check("T1 credit → T4: a credit-backed order paid later clears 11710 in NGN and USD; the rate move goes to 79010", () => {
  const js = chain([
    ["pro.order_match", { trade_ref: "PRO-CR-1", buyer_id: "CL-2290", seller_id: "CL-2201", base_asset: "USDT", base_amount: 10000, quote_asset: "NGN", quote_amount: 15000000, credit_side: "BUYER", counterparty: "ATRIUM" }, 1435],
    ["pro.credit_trade_funded", { trade_ref: "PRO-CR-1", asset: "NGN", amount: 15000000, client_id: "CL-2290" }, 1450],
  ]);
  assert.deepEqual(netOf(js, "STABYL-PAY", "11710"), [0, 0]);
  assert.equal(line(js[0].documents[0], "11710").dims.COUNTERPARTY, "ATRIUM");
  assert.equal(line(js[1].documents[0], "10410").dims.HOLDER, "CLIENT");
  assert.equal(netOf(js, "STABYL-PAY", "79010")[1], 108.13); // 15M/1435 = 10,452.96 less 15M/1450 = 10,344.83: a loss
});

check("V2 weekly Vantage incentive on cNGN 100M = 172,602.74 (cNGN guide §6)", () => {
  const d = build("cngn.vantage_accrual", { eod_balance_cngn: 100000000, days: 7 }).documents[0];
  assert.equal(line(d, "40410").amount_fcy, 172602.74);
});

// ── cNGN guide ──
const holderNet = (journals, acct, holder) => {
  let fcy = 0;
  for (const j of journals) for (const d of j.documents) for (const l of d.lines) if (l.account_no === acct && l.dims.HOLDER === holder) fcy += (l.debit > 0 ? 1 : -1) * l.amount_fcy;
  return Math.round(fcy * 100) / 100 + 0;
};

check("cNGN §5 illustrative: deposit of 50,000,000 → fee cNGN 10,000 (≈ $6.97 at 1,435), moved from CLIENT to OWN", () => {
  const d = build("cngn.client_deposit", { client_id: "CL-1", amount_cngn: 50000000 }).documents[0];
  const fee = d.lines.find((l) => l.account_no === "40430");
  assert.equal(fee.amount_fcy, 10000);
  assert.equal(fee.credit, 6.97);
  for (const l of d.lines) assert.equal(l.dims.PRODUCT, "CNGN");
  for (const l of d.lines.filter((x) => x.account_no === "21110")) assert.equal(l.dims.HOLDER, "CLIENT");
});

check("cNGN M1 → M2 at par: 11640 clears in NGN and USD; no FX on the same rate, realised FX when the rate moves", () => {
  const same = chain([["cngn.mint_sent", { amount_ngn: 100000000 }], ["cngn.minted", { amount_cngn: 100000000 }]]);
  assert.deepEqual(netOf(same, "STABYL-PAY", "11640"), [0, 0]);
  assert.equal(line(same[1].documents[0], "79010"), undefined);
  const moved = chain([["cngn.mint_sent", { amount_ngn: 100000000 }, 1435], ["cngn.minted", { amount_cngn: 100000000 }, 1450]]);
  assert.deepEqual(netOf(moved, "STABYL-PAY", "11640"), [0, 0]);
  assert.equal(line(moved[1].documents[0], "79010").debit, 720.89); // 100M/1435 − 100M/1450
});

check("cNGN M3 → M4: redemption at par clears 11650; gas to 50140; over ₦500M warns", () => {
  const [m3, m4] = chain([["cngn.redemption_sent", { amount_cngn: 40000000, gas_usd: 0.04 }], ["cngn.redemption_received", { amount_ngn: 40000000 }]]);
  assert.deepEqual(netOf([m3, m4], "STABYL-PAY", "11650"), [0, 0]);
  assert.equal(line(m3.documents[0], "50140").debit, 0.04);
  assert.match(build("cngn.redemption_sent", { amount_cngn: 600000000 }).warnings.join(" "), /notice/);
});

check("cNGN CD1–CD3: after deposit and withdrawal with gas recovered, 10324 (CLIENT) still equals 21110", () => {
  const js = chain([
    ["cngn.client_deposit", { client_id: "CL-1", amount_cngn: 50000000, sweep_gas_usd: 0.05 }],
    ["cngn.client_withdrawal", { client_id: "CL-1", amount_cngn: 20000000, gas_usd: 0.04, gas_recovered_cngn: 60 }],
  ]);
  assert.equal(holderNet(js, "10324", "CLIENT"), -netOf(js, "STABYL-PAY", "21110")[0]);
  assert.equal(holderNet(js, "10324", "CLIENT"), 50000000 - 10000 - 20000000 - 60);
  assert.equal(holderNet(js, "10324", "OWN"), 10060);
  assert.equal(line(js[1].documents[0], "40240").amount_fcy, 60);
  const fee = build("cngn.client_withdrawal", { client_id: "CL-1", amount_cngn: 20000000, fee_bps: 2 });
  assert.match(fee.warnings.join(" "), /C4/);
});

check("cNGN V2 × 7 → V3: Friday payment clears 11620; a statement difference trues up 40410", () => {
  const days = Array.from({ length: 7 }, () => ["cngn.vantage_accrual", { eod_balance_cngn: 100000000 }]);
  const js = chain([...days, ["cngn.vantage_payment", { amount_cngn: 172602.74 }]]);
  assert.deepEqual(netOf(js, "STABYL-PAY", "11620"), [0, 0]);
  assert.equal(netOf(js, "STABYL-PAY", "40410")[0], -172602.74);
  const up = chain([...days, ["cngn.vantage_payment", { amount_cngn: 172700 }]]);
  assert.equal(line(up[7].documents[0], "40410").amount_fcy, 97.29); // 7 × 24,657.53 accrued = 172,602.71
  assert.deepEqual(netOf(up, "STABYL-PAY", "11620"), [0, 0]);
});

check("cNGN §7 illustrative: rebate NGN 100,000 (≈ $69.69) paid in USDT clears 11630; NGN payment trues up 40420", () => {
  const usdt = chain([["cngn.polytope_accrual", { qualifying_volume_ngn: 500000000 }], ["cngn.polytope_payment", { asset: "USDT", amount: 69.69 }]]);
  assert.equal(line(usdt[0].documents[0], "40420").credit, 69.69);
  assert.deepEqual(netOf(usdt, "STABYL-PAY", "11630"), [0, 0]);
  assert.equal(line(usdt[1].documents[0], "10321").debit, 69.69);
  const ngn = chain([["cngn.polytope_accrual", { qualifying_volume_ngn: 500000000 }], ["cngn.polytope_payment", { asset: "NGN", amount: 99000 }]]);
  assert.deepEqual(netOf(ngn, "STABYL-PAY", "11630"), [0, 0]);
  assert.equal(line(ngn[1].documents[0], "40420").amount_fcy, 1000);
  assert.match(build("cngn.polytope_payment", { asset: "BTC", amount: 1 }).errors.join(" "), /USDT, USDC or NGN/);
});

check("RB3 spread = $40 on USDC 100,040 → USDT 100,000 (Rebalancing guide §4)", () => {
  const d = build("rebalancing.settle", { sent_asset: "USDC", amount_sent: 100040, received_asset: "USDT", amount_received: 100000, rail: "CODEX", trigger: "WITHDRAWAL" }).documents[0];
  assert.equal(line(d, "50135").debit, 40);
});

check("OS3 true-up of $120 (Treasury guide §4)", () => {
  const d = build("treasury.os_fee_received", { ousd_received: 34120, accrued_usd: 34000 }).documents[0];
  assert.equal(line(d, "40310").credit, 120);
});

// ── Treasury Revenue guide ──
const lcyOn = (doc, acct, extra = () => true) => Math.round(doc.lines.filter((l) => l.account_no === acct && extra(l)).reduce((s, l) => s + l.debit - l.credit, 0) * 100) / 100 + 0;

check("Treasury §4 illustrative: OS2 $34,000 at 31 Oct, then OS4 + OS3 at 34,120 OUSD clears 11610 and books $34,120 revenue", () => {
  const [os2, os4, os3] = chain([
    ["treasury.os_fee_accrual", { period: "2026-10", amount_usd: 34000 }],
    ["treasury.os_fee_trueup", { period: "2026-10", statement_usd: 34120, accrued_usd: 34000 }],
    ["treasury.os_fee_received", { period: "2026-10", ousd_received: 34120, accrued_usd: 34120 }],
  ]);
  assert.deepEqual(netOf([os2, os4, os3], "STABYL-PAY", "11610"), [0, 0]);
  assert.deepEqual(netOf([os2, os4, os3], "STABYL-PAY", "40310"), [-34120, -34120]);
  assert.equal(line(os4.documents[0], "40310").credit, 120);
  assert.equal(line(os3.documents[0], "10326").debit, 34120);
  for (const j of [os2, os4, os3]) for (const l of j.documents[0].lines) assert.equal(l.dims.PRODUCT, "TREASURY");
});

check("OS3 with OUSD at $0.998: 10326 at fair value, $68.24 value difference to 79010", () => {
  const d = build("treasury.os_fee_received", { ousd_received: 34120, ousd_price: 0.998, accrued_usd: 34120 }).documents[0];
  assert.equal(line(d, "10326").debit, 34051.76);
  assert.equal(line(d, "79010").debit, 68.24);
  assert.ok(!line(d, "40310"), "no revenue true-up: quantity matches");
});

check("OS2 gross (T2): 40310 gross, programme fee to 50310, 11610 nets to the amount Open Standard pays", () => {
  const j = build("treasury.os_fee_accrual", { period: "2026-11", amount_usd: 34000, programme_fee_usd: 6000, presentation: "GROSS" });
  assert.deepEqual(j.errors, []);
  const d = j.documents[0];
  assert.equal(lcyOn(d, "40310"), -40000);
  assert.equal(lcyOn(d, "50310"), 6000);
  assert.equal(lcyOn(d, "11610"), 34000);
  assert.match(build("treasury.os_fee_accrual", { period: "2026-11", amount_usd: 34000, presentation: "GROSS" }).errors.join(" "), /programme_fee_usd/);
});

check("OS5 moves rewards OUSD 10326 → 10323 with gas to 50140 (PRODUCT = TREASURY)", () => {
  const d = build("treasury.rewards_transfer", { amount_ousd: 34120, gas_usd: 0.9 }).documents[0];
  assert.equal(lcyOn(d, "10323"), 34120);
  assert.equal(lcyOn(d, "10326"), -34120);
  assert.equal(line(d, "50140").debit, 0.9);
  assert.equal(line(d, "50140").dims.RAIL, "BRIDGE");
});

check("OS6 USDC 100,040 → OUSD 100,000 via Codex: $40 spread to 50135, gas to 50140", () => {
  const d = build("treasury.ousd_conversion", { from_asset: "USDC", amount_sent: 100040, ousd_received: 100000, rail: "CODEX", gas_usd: 1.2 }).documents[0];
  assert.equal(lcyOn(d, "10323"), 100000);
  assert.equal(lcyOn(d, "10322"), -100040);
  assert.equal(line(d, "50135").debit, 40);
  assert.deepEqual([line(d, "50135").dims.PRODUCT, line(d, "50135").dims.RAIL, line(d, "50135").dims.ASSET], ["TREASURY", "CODEX", "USDC"]);
  const usd = build("treasury.ousd_conversion", { from_asset: "USD", amount_sent: 50000, ousd_received: 50000, rail: "OPENFX" });
  assert.deepEqual(usd.errors, []);
  assert.equal(lcyOn(usd.documents[0], "10330"), -50000);
  assert.match(build("treasury.ousd_conversion", { from_asset: "USDC", amount_sent: 1, ousd_received: 1, rail: "BRIDGE" }).errors.join(" "), /CODEX or OPENFX/);
});

check("BR1 credits USDB rewards to 40320 up to 31 Oct 2026; BR2 refuses a later value date", () => {
  const ok = build("treasury.bridge_rewards", { usdb_amount: 18250.4 }, "2026-10-31");
  assert.deepEqual(ok.errors, []);
  assert.equal(line(ok.documents[0], "40320").credit, 18250.4);
  assert.equal(line(ok.documents[0], "10325").currency, "USDB");
  assert.match(build("treasury.bridge_rewards", { usdb_amount: 100 }, "2026-11-01").errors.join(" "), /ended on 2026-10-31/);
});

check("BR3 switches 10325 from USDB to OUSD at carrying value; a value difference goes to 79010", () => {
  const steps = [
    ["treasury.bridge_rewards", { usdb_amount: 1000, usdb_price: 1.0 }],
    ["treasury.bridge_usdb_to_ousd", { usdb_amount: 1000, ousd_amount: 1000, ousd_price: 0.999 }],
  ];
  const done = [];
  for (const [event_type, payload] of steps) done.push(buildJournal({ event_type, external_id: "T", value_date: "2026-10-31", payload }, { rates: DEFAULT_RATES, docNoFactory: DOCNO, book: ledgerFrom(done) }));
  const usdb = netOf(done, "STABYL-PAY", "10325");
  assert.equal(lcyOn(done[1].documents[0], "10325", (l) => l.currency === "USDB"), -1000);
  assert.equal(lcyOn(done[1].documents[0], "10325", (l) => l.currency === "OUSD"), 999);
  assert.equal(line(done[1].documents[0], "79010").debit, 1);
  assert.equal(usdb[1], 999, "10325 now carries 1,000 OUSD at $999");
});

// What Business Central receives for each treasury event (bc.js buildBcRequest), checked offline
const TREASURY_RAIL = { "treasury.rewards_transfer": "BRIDGE", "treasury.ousd_conversion": "CODEX", "treasury.bridge_rewards": "BRIDGE", "treasury.bridge_usdb_to_ousd": "BRIDGE", "augustus.platform_fee": "AUGUSTUS", "augustus.interest": "AUGUSTUS", "augustus.txn_fee_discount": "AUGUSTUS", "augustus.fbo_account_fees": "AUGUSTUS" };
const ASSET_TAGGED = ["10323", "10325", "10326", "40310", "40320", "50135", "50140"];
for (const rule of RULES.filter((r) => r.product === "TREASURY")) {
  check(`BC request for ${rule.step} (${rule.code}): TREASURY batch, coin currencies, dimensions, balanced in LCY`, () => {
    const j = build(rule.code, rule.sample, rule.sampleDate || "2026-12-09");
    assert.deepEqual(j.errors, []);
    assert.deepEqual(j.documents.map((d) => d.company), ["STABYL-PAY"]);
    const lines = buildBcRequest(j, { tenant: "t" }).body.requests.filter((r) => r.url.endsWith("/journalLines")).map((r) => r.body);
    assert.ok(lines.length >= 2);
    let lcy = 0;
    for (const b of lines) {
      const dims = Object.fromEntries(b.dimensionSetLines.map((d) => [d.code, d.valueCode]));
      assert.equal(b.journalBatchName, "TREASURY");
      assert.equal(Math.sign(b.amount), Math.sign(b.amountLCY), `${b.accountNumber} amount and amountLCY share a sign`);
      assert.equal(dims.COMPANY, "STABYL-PAY");
      assert.equal(dims.PRODUCT, "TREASURY");
      assert.equal(dims.RAIL, TREASURY_RAIL[rule.code] || "OPENSTANDARD");
      if (ASSET_TAGGED.includes(b.accountNumber)) assert.ok(dims.ASSET, `${b.accountNumber} carries ASSET`);
      // a wallet line goes in its coin, everything else in USD (LCY, sent as "")
      if (["10322", "10323", "10325", "10326"].includes(b.accountNumber)) assert.ok(["OUSD", "USDB", "USDC"].includes(b.currencyCode), `${b.accountNumber} in ${b.currencyCode}`);
      else assert.equal(b.currencyCode, "", `${b.accountNumber} in USD`);
      lcy += b.amountLCY;
    }
    assert.ok(Math.abs(lcy) < 0.005, `LCY nets to ${lcy}`);
    if (rule.code === "treasury.bridge_usdb_to_ousd")
      assert.deepEqual(lines.filter((b) => b.accountNumber === "10325").map((b) => b.currencyCode).sort(), ["OUSD", "USDB"]);
  });
}

// ── Funding lots: a linked step relieves at its own trade's rate, not the pooled average ──
// Steps are [id, event_type, payload, BC daily NGN rate, lot sources | null]; null = pooled book.
const lotChain = (steps) => {
  const done = [];
  for (const [id, event_type, payload, ngn, sources] of steps) {
    const rates = { ...DEFAULT_RATES, NGN: ngn, CNGN: ngn };
    const book = sources ? lotFrom(done, sources) : ledgerFrom(done);
    const j = buildJournal({ event_type, external_id: id, value_date: "2026-12-09", payload }, { rates, docNoFactory: DOCNO, book });
    assert.deepEqual(j.errors, [], `${id} ${event_type}`);
    done.push({ ...j, id, funding: sources ? { sources } : null });
  }
  return done;
};
const c2r = (n) => Math.round(n * 100) / 100 + 0;
const lotNet = (journals, sources, acct) => {
  const b = lotFrom(journals, sources)("STABYL-PAY", acct, "NGN");
  return [c2r(b?.fcy || 0), c2r(b?.lcy || 0)];
};
const lcyOf = (j, acct) => c2r(j.documents.flatMap((d) => d.lines).filter((l) => l.account_no === acct).reduce((s, l) => s + l.debit - l.credit, 0));
const dep = (amount_ngn) => ["otc.client_deposit", { amount_ngn, corridor: "NGN-USD" }];
const conv = (principal_ngn, fee_ngn, extra = {}) => ["otc.conversion_executed", { principal_ngn, fee_ngn, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "A", rail: "STABYLPRO", corridor: "NGN-USD", ...extra }];

check("a C3 linked to its C2 relieves 21010 at that C2's rate, not the pool's", () => {
  const js = lotChain([
    ["C2a", ...dep(10005000), 1364.82, null],
    ["C2b", ...dep(10005000), 1400, null],
    ["C3a", ...conv(10000000, 5000), 1367, ["C2a"]],
  ]);
  assert.equal(lcyOf(js[2], "21010"), -lcyOf(js[0], "21010"), "C3 debits 21010 at C2a's USD");
  assert.deepEqual(lotNet(js, ["C2a"], "21010"), [0, 0], "C2a's lot clears in NGN and USD");
  assert.deepEqual(lotNet(js, ["C2b"], "21010"), [-10005000, lcyOf(js[1], "21010")], "C2b's lot is untouched");
});

check("a short deposit and its top-up (C2, C2B) feed one C3 at their blended rate", () => {
  const js = lotChain([
    ["S1", ...dep(10000000), 1360, null],
    ["S2", "otc.client_deposit", { amount_ngn: 5007500, corridor: "NGN-USD", trade_id: "TRD-20261211-0001", deposit_seq: 2 }, 1380, null],
    ["S3", ...conv(15000000, 7500), 1367, ["S1", "S2"]],
  ]);
  assert.ok(js[1].documentNo.endsWith("-1C2B"), `top-up posts as -1C2B (got ${js[1].documentNo})`);
  assert.equal(lcyOf(js[2], "21010"), c2r(-(lcyOf(js[0], "21010") + lcyOf(js[1], "21010"))), "C3 debits 21010 at both deposits' USD");
  assert.deepEqual(lotNet(js, ["S1", "S2"], "21010"), [0, 0], "the trade's lot clears");
});

check("batch C3 split per client: each client's 21010 clears by CUSTOMER; revenue adds up to the batch", () => {
  const rates = (ngn) => ({ ...DEFAULT_RATES, NGN: ngn, CNGN: ngn });
  const mk = (id, cl, amt, ngn) => ({ ...buildJournal({ event_type: "otc.client_deposit", external_id: id, value_date: "2026-12-12", payload: { amount_ngn: amt, client_id: cl, corridor: "NGN-USD" } }, { rates: rates(ngn), docNoFactory: () => id, book: () => null }), id, funding: null });
  const deps = [mk("D1", "CL-1", 10005000, 1360), mk("D2", "CL-2", 15007500, 1366), mk("D3", "CL-3", 20010000, 1372)];
  const legs = [["D1", "CL-1", 10000000, 5000], ["D2", "CL-2", 15000000, 7500], ["D3", "CL-3", 20000000, 10000]].map(([key, client_id, principal_ngn, fee_ngn]) => ({ key, trade_id: key, client_id, sources: [key], principal_ngn, fee_ngn, client_sell_rate: 1450, usd_owed: Math.floor((principal_ngn / 1450) * 100) / 100, amount_ngn: principal_ngn + fee_ngn }));
  const usd = c2r(legs.reduce((t, l) => t + l.usd_owed, 0));
  const p = { principal_ngn: 45000000, fee_ngn: 22500, usd_owed: usd, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "A", rail: "STABYLPRO", corridor: "NGN-USD", legs };
  const lotBooks = Object.fromEntries(legs.map((l) => [l.key, lotFrom(deps, [l.key])]));
  const c3 = buildJournal({ event_type: "otc.conversion_executed", external_id: "B", value_date: "2026-12-12", payload: p }, { rates: rates(1367), docNoFactory: () => "B", book: lotFrom(deps, ["D1", "D2", "D3"]), lotBooks });
  assert.deepEqual(c3.errors, []);
  const all = [...deps, { ...c3, id: "B" }].flatMap((j) => j.documents.flatMap((d) => d.lines));
  for (const cl of ["CL-1", "CL-2", "CL-3"]) {
    const r = all.filter((l) => l.account_no === "21010" && l.dims.CUSTOMER === cl);
    assert.equal(c2r(r.reduce((t, l) => t + l.debit - l.credit, 0)), 0, `${cl} 21010 USD`);
  }
  const sumAcct = (acct) => c2r(c3.documents[0].lines.filter((l) => l.account_no === acct).reduce((t, l) => t + l.credit - l.debit, 0));
  const whole = buildJournal({ event_type: "otc.conversion_executed", external_id: "W", value_date: "2026-12-12", payload: { ...p, legs: undefined } }, { rates: rates(1367), docNoFactory: () => "W", book: lotFrom(deps, ["D1", "D2", "D3"]) });
  const wholeAcct = (acct) => c2r(whole.documents[0].lines.filter((l) => l.account_no === acct).reduce((t, l) => t + l.credit - l.debit, 0));
  assert.equal(sumAcct("21020"), wholeAcct("21020"), "USD owed");
  for (const acct of ["40110", "40120", "40190"]) assert.ok(Math.abs(sumAcct(acct) - wholeAcct(acct)) <= 0.03, `${acct} per client ≈ batch`);
  assert.equal(c3.documents[0].lines.filter((l) => l.account_no === "40110").length, 3, "spread per client");
});

check("batch C3 with different locks: each client at its own client rate and quote; the batch's spread is the legs' sum", () => {
  const rates = (ngn) => ({ ...DEFAULT_RATES, NGN: ngn, CNGN: ngn });
  const mk = (id, cl, amt) => ({ ...buildJournal({ event_type: "otc.client_deposit", external_id: id, value_date: "2026-12-12", payload: { amount_ngn: amt, client_id: cl, corridor: "NGN-USD" } }, { rates: rates(1435), docNoFactory: () => id, book: () => null }), id, funding: null });
  const spec = [["D1", "CL-1", 5000, 1450, 1430, 2500], ["D2", "CL-2", 3000, 1460, 1425, 1500], ["D3", "CL-3", 2000, 1440, 1432, 1000]];
  const deps = spec.map(([id, cl, usd, rate, , fee]) => mk(id, cl, usd * rate + fee));
  const legs = spec.map(([key, client_id, usd, rate, quote, fee]) => ({ key, trade_id: key, client_id, sources: [key], principal_ngn: usd * rate, fee_ngn: fee, client_sell_rate: rate, quoted_buy_rate: quote, usd_owed: usd, amount_ngn: usd * rate + fee }));
  const p = { principal_ngn: 14630000, fee_ngn: 5000, usd_owed: 10000, client_sell_rate: 1463, quoted_buy_rate: 1428.9, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01", corridor: "NGN-USD", legs };
  const c3 = buildJournal({ event_type: "otc.conversion_executed", external_id: "B", value_date: "2026-12-12", payload: p }, { rates: rates(1435), docNoFactory: () => "B", book: lotFrom(deps, ["D1", "D2", "D3"]), lotBooks: Object.fromEntries(legs.map((l) => [l.key, lotFrom(deps, [l.key])])) });
  assert.deepEqual(c3.errors, []);
  const lines = c3.documents[0].lines;
  for (const [, cl, usd, rate, quote] of spec) {
    const sp = lines.find((l) => l.account_no === "40110" && l.dims.CUSTOMER === cl);
    assert.equal(sp.amount_fcy, usd * rate - usd * quote, `${cl} spread at its own quote`);
    assert.ok(sp.description.includes(`× ${quote}`), sp.description);
    const v = lines.find((l) => l.account_no === "40190" && l.dims.CUSTOMER === cl);
    assert.equal(v.amount_fcy, usd * (1435 - quote), `${cl} variance against its own quote`);
  }
  const memo = Object.fromEntries(c3.memo.rows.map((r) => [r[0], r[1]]));
  assert.equal(memo["Expected spread (40110)"], spec.reduce((t, [, , usd, rate, quote]) => t + usd * (rate - quote), 0), "batch spread = Σ legs");
});

check("a payout clears 21020 by client: one line per batch client (payout_split)", () => {
  const split = [{ client_id: "CL-1", trade_id: "T1", usd: 6896.55 }, { client_id: "CL-2", trade_id: "T2", usd: 10344.82 }];
  const j = buildJournal({ event_type: "otc.bridge_payout", external_id: "PO", value_date: "2026-12-12", payload: { usd_amount: 17241.37, payments: 2, route: "A", corridor: "NGN-USD", payout_split: split } }, { rates: DEFAULT_RATES, docNoFactory: () => "PO" });
  assert.deepEqual(j.errors, []);
  const d = j.documents[0].lines.filter((l) => l.account_no === "21020");
  assert.deepEqual(d.map((l) => [l.dims.CUSTOMER, l.debit]), [["CL-1", 6896.55], ["CL-2", 10344.82]]);
});

check("batch: three C2s at different rates → one C3 → A1 → C4 clears the lot", () => {
  const S = ["D1", "D2", "D3"];
  const js = lotChain([
    ["D1", ...dep(10005000), 1360, null],
    ["D2", ...dep(10005000), 1365, null],
    ["OTHER", ...dep(5000000), 1400, null], // another trade's naira in the same accounts
    ["D3", ...dep(10005000), 1370, null],
    ["C3", ...conv(30000000, 15000, { usd_owed: 20689.65 }), 1367, S],
    ["A1", "otc.desk_funded", { kongapay_fee_ngn: 0, amount_ngn: 29689647.75, rate: 1435, route: "A", corridor: "NGN-USD" }, 1367, S],
    ["C4", "otc.margin_remitted", { amount_ngn: 325352.25, corridor: "NGN-USD" }, 1367, S],
  ]);
  const depLcy = c2r(js.filter((j) => S.includes(j.id)).reduce((s, j) => s - lcyOf(j, "21010"), 0));
  assert.equal(lcyOf(js[4], "21010"), depLcy, "C3 relieves exactly the three deposits' USD");
  assert.deepEqual(lotNet(js, S, "21010"), [0, 0], "21010 in the batch lot");
  assert.deepEqual(lotNet(js, S, "13013"), [0, 0], "13013 in the batch lot");
});

check("pre-funded: P2 → C3 → P3 → C4 clears 11010 and 13013 in the trade's lot", () => {
  const S = ["P2"];
  const js = lotChain([
    ["P2", "otc.prefunded_funding", { kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, route: "A", corridor: "NGN-USD" }, 1364.82, null],
    ["NOISE", ...dep(10005000), 1400, null],
    ["C3", ...conv(10000000, 5000, { prefunded: true }), 1364.82, S],
    ["P3", "otc.prefunded_client_paid", { amount_ngn: 10005000, corridor: "NGN-USD" }, 1367, S],
    ["C4", "otc.margin_remitted", { amount_ngn: 108450.75, corridor: "NGN-USD", prefunded: true }, 1367, S],
  ]);
  assert.deepEqual(lotNet(js, S, "11010"), [0, 0], "11010 in the lot");
  assert.deepEqual(lotNet(js, S, "13013"), [0, 0], "13013 in the lot");
});

check("C3 economics: NGN paid + margin = principal + fee; a batch's usd_owed is used as sent", () => {
  const one = c3Economics({ principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435 });
  assert.equal(one.usdOwed, 6896.55);
  assert.equal(c2r(one.ngnPaid + one.margin), 10005000);
  assert.equal(c3Economics({ principal_ngn: 30000000, fee_ngn: 0, client_sell_rate: 1450, actual_buy_rate: 1435, usd_owed: 20689.64 }).usdOwed, 20689.64);
});

check("A1 and C4 at the C3's NGN paid and margin clear the trade's 21010 and 13013", () => {
  const c3p = conv(10000000, 5000)[1];
  const e = c3Economics(c3p);
  const js = lotChain([
    ["C2", ...dep(10005000), 1364.82, null],
    ["C3", "otc.conversion_executed", c3p, 1367, ["C2"]],
    ["A1", "otc.desk_funded", { kongapay_fee_ngn: 0, amount_ngn: e.ngnPaid, rate: c3p.actual_buy_rate, route: "A", corridor: "NGN-USD" }, 1367, ["C2"]],
    ["C4", "otc.margin_remitted", { amount_ngn: e.margin, corridor: "NGN-USD" }, 1370, ["C2"]],
  ]);
  assert.deepEqual(lotNet(js, ["C2"], "21010"), [0, 0], "21010 in the lot");
  assert.deepEqual(lotNet(js, ["C2"], "13013"), [0, 0], "13013 in the lot");
});

check("pre-funded client paying in two parts (P3, P3B) clears 11010", () => {
  const S = ["P2"];
  const js = lotChain([
    ["P2", "otc.prefunded_funding", { kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, route: "A", corridor: "NGN-USD" }, 1364.82, null],
    ["C3", ...conv(10000000, 5000, { prefunded: true }), 1364.82, S],
    ["P3", "otc.prefunded_client_paid", { amount_ngn: 6000000, corridor: "NGN-USD", trade_id: "TRD-20261212-0001" }, 1367, S],
    ["P3B", "otc.prefunded_client_paid", { amount_ngn: 4005000, corridor: "NGN-USD", trade_id: "TRD-20261212-0001", payment_seq: 2 }, 1372, S],
  ]);
  assert.ok(js[3].documentNo.endsWith("-1P3B"), `top-up posts as -1P3B (got ${js[3].documentNo})`);
  assert.deepEqual(lotNet(js, S, "11010"), [0, 0], "11010 in the lot");
});

check("month-end revaluation and its day-1 reversal don't move a trade's lot rate", () => {
  const reval = (sign) => ["fx.revaluation", { as_of: "2026-12-31", ...(sign < 0 ? { reversal_of: "RV" } : {}), lines: [{ company: "STABYL-PAY", account_no: "21010", currency: "NGN", balance_fcy: -10005000, amount_lcy: sign * 120.5, dims: { PRODUCT: "OTC", CORRIDOR: "NGN-USD" } }] }];
  const js = lotChain([
    ["C2", ...dep(10005000), 1364.82, null],
    ["RV", ...reval(1), 1450, null],
    ["RVR", ...reval(-1), 1450, null],
    ["C3", ...conv(10000000, 5000), 1367, ["C2"]],
  ]);
  assert.equal(lcyOf(js[3], "21010"), -lcyOf(js[0], "21010"), "C3 relieves at C2's booking rate");
  assert.deepEqual(lotNet(js, ["C2"], "21010"), [0, 0], "the lot clears");
  const pool = ledgerFrom(js.slice(0, 3))("STABYL-PAY", "21010", "NGN");
  assert.equal(c2r(pool.lcy), lcyOf(js[0], "21010"), "pool is back at the booking rate after the reversal");
});

check("a C2 or P2 starts its own lot: at its own rate, no 79010, whatever else is open", () => {
  const p2 = ["otc.prefunded_funding", { kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, route: "B-DIRECT", lp_code: "LP01", corridor: "NGN-USD" }];
  // Other trades' deposits are open in 13013 at 1367
  const open = lotChain([["OPEN", ...dep(20010000), 1367, null]]);
  const at = (ev, book, ngn) => buildJournal({ event_type: ev[0], external_id: "X", value_date: "2026-12-09", payload: ev[1] }, { rates: { ...DEFAULT_RATES, NGN: ngn, CNGN: ngn }, docNoFactory: DOCNO, book });
  const has79010 = (j) => j.documents.some((d) => d.lines.some((l) => l.account_no === "79010"));
  assert.ok(has79010(at(p2, ledgerFrom(open), 1367)), "regression: the pooled book would relieve other trades' 13013");
  const own = at(p2, () => null, 1367);
  assert.deepEqual(own.errors, []);
  assert.ok(!has79010(own), "P2 posts no 79010");
  assert.equal(lcyOf(own, "13013"), c2r(-9896549.25 / 1435), "P2 13013 at the deal rate");
  // A C2 while a P2 is outstanding (13013 negative in the pool): C2's lines add, they never relieve
  const pre = lotChain([["P2", ...p2, 1367, []]]);
  const c2 = at(dep(10005000), ledgerFrom(pre), 1367);
  assert.ok(!has79010(c2), "C2 posts no 79010");
  assert.equal(lcyOf(c2, "13013"), c2r(10005000 / 1367), "C2 13013 at the daily rate");
});

check("B1 / P2 derive usd_due from amount_ngn ÷ rate; a different usd_due is refused", () => {
  const b1 = (extra) => build("otc.lp_funded", { kongapay_fee_ngn: 0, amount_ngn: 10000000, rate: 1435, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD", ...extra });
  const ok = b1({});
  assert.deepEqual(ok.errors, []);
  assert.equal(line(ok.documents.find((d) => d.company === "STABYL-PAY"), "11510").debit, 6968.64);
  assert.match(b1({ usd_due: 6896.55 }).errors.join(" "), /usd_due 6896\.55 doesn't match amount_ngn ÷ rate = 6968\.64/);
  const p2 = build("otc.prefunded_funding", { kongapay_fee_ngn: 0, amount_ngn: 10000000, rate: 1435, route: "B-DIRECT", lp_code: "LP01", corridor: "NGN-USD" });
  assert.deepEqual(p2.errors, []);
});

// ── OTC exceptions (guide §10) ──
check("client cancels before execution (C2 → C2R with a fee): 21010, 13013 and Settyl's client naira clear; the fee is revenue and reaches 10210", () => {
  const js = chain([
    ["otc.client_deposit", { amount_ngn: 10005000, corridor: "NGN-USD", client_id: "CL-1042" }, 1450],
    ["otc.client_refund", { kongapay_fee_ngn: 0, reason: "CANCELLED", amount_ngn: 9980000, cancellation_fee_ngn: 25000, route: "B-DIRECT", corridor: "NGN-USD", client_id: "CL-1042" }, 1440],
  ]);
  assert.deepEqual(netOf(js, "STABYL-PAY", "21010"), [0, 0], "21010 clears in NGN and USD");
  assert.deepEqual(netOf(js, "STABYL-PAY", "13013"), [0, 0], "13013 clears in NGN and USD");
  assert.deepEqual(netOf(js, "SETTYL", "10130"), [0, 0], "Settyl's client account is empty: client-funds test passes");
  assert.deepEqual(netOf(js, "SETTYL", "13012"), [0, 0]);
  assert.equal(netOf(js, "STABYL-PAY", "40120")[0], -25000, "fee kept as 40120");
  assert.equal(netOf(js, "STABYL-PAY", "10210")[0], 25000, "fee remitted to 10210");
  assert.equal(line(js[1].documents[1], "40120").dims.ROUTE, "B-DIRECT");
  // Without remitting, the fee stays in Settyl's client account (the client-funds test flags it)
  const kept = chain([
    ["otc.client_deposit", { amount_ngn: 10005000, corridor: "NGN-USD" }, 1450],
    ["otc.client_refund", { kongapay_fee_ngn: 0, reason: "CANCELLED", amount_ngn: 9980000, cancellation_fee_ngn: 25000, remit_fee: false, route: "A", corridor: "NGN-USD" }, 1450],
  ]);
  assert.equal(netOf(kept, "SETTYL", "10130")[0], 25000);
  assert.equal(netOf(kept, "STABYL-PAY", "21010")[0], 0);
});

check("partial fill: C3 on the executed part, B1 and C4, then the unfilled rest refunded (C2R) clears the lot in NGN and USD", () => {
  const js = chain([
    ["otc.client_deposit", { amount_ngn: 20010000, corridor: "NGN-USD" }, 1450],
    ["otc.conversion_executed", { principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01", corridor: "NGN-USD" }, 1440],
    ["otc.lp_funded", { kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" }, 1440],
    ["otc.margin_remitted", { amount_ngn: 108450.75, corridor: "NGN-USD" }, 1440],
    ["otc.client_refund", { kongapay_fee_ngn: 0, reason: "UNFILLED", amount_ngn: 10005000, corridor: "NGN-USD" }, 1462],
  ]);
  assert.deepEqual(netOf(js, "STABYL-PAY", "21010"), [0, 0]);
  assert.deepEqual(netOf(js, "STABYL-PAY", "13013"), [0, 0]);
  assert.deepEqual(netOf(js, "SETTYL", "10130"), [0, 0]);
  const refused = build("otc.client_refund", { reason: "EXCESS", amount_ngn: 100, cancellation_fee_ngn: 10, route: "A", corridor: "NGN-USD" });
  assert.ok(refused.errors.some((e) => e.includes("not to an excess refund")), JSON.stringify(refused.errors));
});

check("partial fill completed later: a second C3 on the same trade ID (fill 2) converts the rest; B1 and C4 per fill clear the lot", () => {
  const p = { client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01", corridor: "NGN-USD" };
  const js = chain([
    ["otc.client_deposit", { amount_ngn: 20010000, corridor: "NGN-USD" }, 1450],
    ["otc.conversion_executed", { trade_id: "TRD-261209-0001", principal_ngn: 10000000, fee_ngn: 5000, ...p }, 1440],
    ["otc.lp_funded", { kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" }, 1440],
    ["otc.margin_remitted", { amount_ngn: 108450.75, corridor: "NGN-USD" }, 1440],
    ["otc.conversion_executed", { trade_id: "TRD-261209-0001", fill_seq: 2, principal_ngn: 10000000, fee_ngn: 5000, ...p }, 1440],
    ["otc.lp_funded", { trade_id: "TRD-261209-0001", fill_seq: 2, kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" }, 1440],
    ["otc.margin_remitted", { trade_id: "TRD-261209-0001", fill_seq: 2, amount_ngn: 108450.75, corridor: "NGN-USD" }, 1440],
  ]);
  assert.deepEqual(netOf(js, "STABYL-PAY", "21010"), [0, 0]);
  assert.deepEqual(netOf(js, "STABYL-PAY", "13013"), [0, 0]);
  const fill2 = js[4];
  assert.equal(js[1].documentNo, `STB-${STAMP}-1C3`);
  assert.equal(fill2.documentNo, `STB-${STAMP}-2C3`);
  assert.equal(js[5].documentNo, `STB-${STAMP}-2B1`);
  assert.equal(js[6].documentNo, `STB-${STAMP}-2C4`);
  for (const acct of ["21010", "21020", "40110", "40120"]) assert.ok(line(fill2.documents[0], acct).description.includes("fill 2"), `${acct}: ${line(fill2.documents[0], acct).description}`);
  assert.ok(fill2.memo.rows.some((r) => r[0].includes("fill 2 of trade TRD-261209-0001")));
});

check("posting: BC entries under the same Document No. count as already posted only when they are that document", () => {
  const j = { value_date: "2026-12-15" };
  const doc = { lines: [{ account_no: "13013", debit: 7999.6, credit: 0 }, { account_no: "21010", debit: 0, credit: 7999.6 }] };
  const ours = [{ postingDate: "2026-12-15", accountNumber: "13013", debitAmount: 7999.6, creditAmount: 0 }, { postingDate: "2026-12-15", accountNumber: "21010", debitAmount: 0, creditAmount: 7999.6 }];
  assert.equal(sameDocument(j, doc, ours), true);
  // An old trade's deposit that reused the number: other date and amount
  assert.equal(sameDocument(j, doc, [{ postingDate: "2026-12-11", accountNumber: "13013", debitAmount: 18293.71, creditAmount: 0 }, { postingDate: "2026-12-11", accountNumber: "21010", debitAmount: 0, creditAmount: 18293.71 }]), false);
  assert.equal(sameDocument(j, doc, ours.map((e) => ({ ...e, postingDate: "2026-12-14" }))), false);
});

check("payout fails: R1 reopens 21020 against the route's account, R2 pays it out again; each route nets to zero", () => {
  for (const [route, acct, extra] of [["A", "10330", {}], ["B-DIRECT", "11510", { lp_code: "LP01" }], ["B-VIA", "10350", {}]]) {
    const p = { usd_amount: 6896.55, route, corridor: "NGN-USD", ...extra };
    const js = chain([["otc.payout_returned", p], ["otc.payout_resent", { ...p, payee: "CLIENT" }]]);
    assert.equal(line(js[0].documents[0], acct).debit, 6896.55, `${route}: R1 Dr ${acct}`);
    assert.equal(line(js[0].documents[0], "21020").credit, 6896.55, `${route}: R1 Cr 21020`);
    assert.deepEqual(netOf(js, "STABYL-PAY", "21020"), [0, 0], route);
    assert.deepEqual(netOf(js, "STABYL-PAY", acct), [0, 0], route);
  }
  const inc = chain([
    ["otc.payout_returned", { usd_amount: 6896.55, route: "B-INC", corridor: "NGN-USD" }],
    ["otc.payout_resent", { usd_amount: 6896.55, route: "B-INC", corridor: "NGN-USD" }],
  ]);
  assert.equal(line(inc[0].documents[0], "10510").debit, 6896.55, "B-Inc: back into Mercury");
  for (const [co, acct] of [["STABYL-PAY", "21020"], ["STABYL-PAY", "13015"], ["STABYL-INC", "13012"], ["STABYL-INC", "10510"]]) assert.deepEqual(netOf(inc, co, acct), [0, 0], `B-Inc ${co} ${acct}`);
  // A rail fee on the re-sent payout stays in cost; the LP's is payable on 21510
  const lp = build("otc.payout_resent", { usd_amount: 6896.55, route: "B-DIRECT", lp_code: "LP01", corridor: "NGN-USD", fee_usd: 5 });
  assert.equal(line(lp.documents[0], "50120").debit, 5);
  assert.equal(line(lp.documents[0], "21510").credit, 5);
  assert.ok(build("otc.payout_returned", { usd_amount: 1, route: "B-DIRECT", corridor: "NGN-USD" }).errors.some((e) => e.includes("lp_code")));
});

check("month-end BC reconciliation: matches, LCY drift and BC's own Exch. Rate Adjustment", () => {
  const SP = { id: "STABYL-PAY", lcy: "USD" };
  // 21010: client naira booked at 1435, revalued at month end by the console (LCY-only line)
  const consoleTotals = { 21010: { lcy: -6972.13 + 1.5, fcy: { NGN: -10005000 } } };
  const posted = [
    { debitAmount: 0, creditAmount: 6972.13, sourceCurrencyCode: "NGN", sourceCurrencyAmount: -10005000, sourceCode: "GENJNL" },
    { debitAmount: 1.5, creditAmount: 0, sourceCurrencyCode: "", sourceCurrencyAmount: 0, sourceCode: "GENJNL" },
  ];
  const [same] = reconcileFxAccounts(SP, ["21010"], consoleTotals, { 21010: posted });
  assert.ok(same.ok, same.issues.join("; "));
  assert.equal(same.lcy_difference, 0);

  const drift = reconcileFxAccounts(SP, ["21010"], consoleTotals, { 21010: [...posted, { debitAmount: 0, creditAmount: 3.2, sourceCurrencyCode: "", sourceCurrencyAmount: 0, sourceCode: "GENJNL" }] })[0];
  assert.ok(!drift.ok);
  assert.equal(drift.lcy_difference, -3.2);

  // BC revalued the account as well: flagged even though it is only an LCY move
  const bcAdj = reconcileFxAccounts(SP, ["21010"], consoleTotals, { 21010: [...posted, { debitAmount: 0, creditAmount: 1.5, sourceCurrencyCode: "", sourceCurrencyAmount: 0, sourceCode: "EXCHRATADJ" }] })[0];
  assert.ok(!bcAdj.ok);
  assert.equal(bcAdj.bc_exch_adjustments, 1);
  assert.ok(bcAdj.issues.some((i) => i.includes("Exch. Rate Adjustment")));

  // A currency balance BC holds that the console doesn't
  const fcy = reconcileFxAccounts(SP, ["21010"], consoleTotals, { 21010: [...posted, { debitAmount: 0, creditAmount: 0, sourceCurrencyCode: "NGN", sourceCurrencyAmount: -500, sourceCode: "GENJNL" }] })[0];
  assert.ok(fcy.issues.some((i) => i.startsWith("NGN balance")));

  // A tax account: BC derives a tax entry's naira from the tax rounded in USD (0.17 at the line's
  // rate is NGN 244.25; the console carves NGN 238.10 out of NGN 5,000). LCY only: the naira is memo
  const tax = { 20150: { lcy: -0.17, fcy: { NGN: -238.1 } } };
  const taxBc = [{ debitAmount: 0, creditAmount: 0.17, sourceCurrencyCode: "NGN", sourceCurrencyAmount: -244.25, sourceCode: "GENJNL" }];
  const [memo] = reconcileFxAccounts(SP, ["20150"], tax, { 20150: taxBc });
  assert.ok(memo.ok, memo.issues.join("; "));
  assert.deepEqual(memo.currencies, [{ currency: "NGN", console_fcy: -238.1, bc_fcy: -244.25, difference: -6.15, memo: true }], "the naira difference is still listed");
  const [taxDrift] = reconcileFxAccounts(SP, ["20150"], tax, { 20150: [...taxBc, { debitAmount: 0, creditAmount: 2, sourceCurrencyCode: "", sourceCurrencyAmount: 0, sourceCode: "GENJNL" }] });
  assert.ok(!taxDrift.ok && taxDrift.issues.every((i) => i.startsWith("LCY differs")), taxDrift.issues.join("; "));
});

// ───────────────── OTC daily controls (OTC guide §13) ─────────────────
console.log("\nOTC daily controls");
// Posted journals for the controls: steps are [event_type, payload, value_date?]
const posted = (steps) => {
  const js = chain(steps.map(([t, p]) => [t, p]));
  return js.map((j, i) => {
    assert.deepEqual(j.errors, [], steps[i][0]);
    return { id: `J${String(i).padStart(3, "0")}`, status: "posted", value_date: steps[i][2] || "2026-12-09", event_type: steps[i][0], payload: steps[i][1], documents: j.documents, history: [] };
  });
};
const ledgerState = (journals, extra = {}) => ({ journals, openings: { "STABYL-PAY": {}, SETTYL: {}, "STABYL-INC": {} }, rates: { ...DEFAULT_RATES }, settings: { makerChecker: true }, statements: [], controlRuns: [], seq: {}, ...extra });
const runCtl = (state, id, asOf = "2026-12-09") => ctl.runOne(state, id, { asOf });
const T = "TRD-20261207-0042";
const tradeB = {
  deposit: ["otc.client_deposit", { trade_id: T, client_id: "CL-1042", amount_ngn: 10005000, corridor: "NGN-USD" }, "2026-12-07"],
  c3: ["otc.conversion_executed", { trade_id: T, client_id: "CL-1042", principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01", corridor: "NGN-USD" }, "2026-12-07"],
  b1: ["otc.lp_funded", { kongapay_fee_ngn: 0, trade_id: T, amount_ngn: 9896549.25, rate: 1435, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" }, "2026-12-07"],
  b2: ["otc.lp_confirmed", { trade_id: T, usd_amount: 6896.55, lp_fee_usd: 5, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" }, "2026-12-08"],
  c4: ["otc.margin_remitted", { trade_id: T, amount_ngn: 108450.75, corridor: "NGN-USD" }, "2026-12-08"],
};
const key = (state, body) => ctl.addStatement(state, { as_of: "2026-12-09", ...body }, "ops");

check("openItems clears first-in first-out, and a later opening nets against an early clearing", () => {
  const l = (value_date, debit, amount, trade_id) => ({ value_date, debit: debit ? amount : 0, credit: debit ? 0 : amount, amount_fcy: amount, payload: { trade_id } });
  const items = openItems([l("2026-12-01", false, 100, "A"), l("2026-12-02", false, 50, "A"), l("2026-12-03", true, 120, "A"), l("2026-12-01", true, 30, "B"), l("2026-12-04", false, 30, "B")], { opens: "credit" });
  assert.deepEqual(items.map((i) => [i.key, i.value_date, i.open]), [["A", "2026-12-02", 30]]);
  const early = openItems([l("2026-12-01", true, 40, "C"), l("2026-12-02", false, 100, "C")], { opens: "credit" });
  assert.deepEqual(early.map((i) => i.open), [60], "payout before its C3 nets against it");
});

check("matchItems finds matched, different, ledger-only and statement-only tickets", () => {
  const m = matchItems([{ ref: "T1", amount: 10 }, { ref: "T2", amount: 20 }, { ref: "T3", amount: 5 }], [{ ref: "T1", amount: 10 }, { ref: "T2", amount: 21 }, { ref: "T4", amount: 7 }]);
  assert.deepEqual([m.matched.length, m.different.length, m.ledger_only.length, m.statement_only.length, m.clean], [1, 1, 1, 1, false]);
});

check("payout coverage: a trade's open payout is backed step by step; the margin and other trades' surplus don't count; own spare USD covers small gaps", () => {
  const cov = (js, extra) => runCtl(ledgerState(js, extra), "otc.payout_coverage");
  const trade = (r, id = T) => r.rows.flatMap((x) => x.coverage || []).find((t) => t.trade_id === id);
  const near1 = (a, b) => assert.ok(Math.abs(a - b) <= 0.011, `${a} ≈ ${b}`);
  // C3: the committed naira at Settyl, not the margin with it
  const atC3 = cov(posted([tradeB.deposit, tradeB.c3]));
  assert.equal(atC3.status, "pass", JSON.stringify(atC3.rows));
  assert.deepEqual(trade(atC3).parts, { naira: 6896.55 });
  // B1: the LP owes it; C4 doesn't change that
  const atB1 = cov(posted([tradeB.deposit, tradeB.c3, tradeB.b1, tradeB.c4]));
  assert.equal(atB1.status, "pass");
  assert.deepEqual([trade(atB1).parts, atB1.figures.lp_exposure_usd], [{ lp: 6896.55 }, { LP01: 6896.55 }]);
  // Paid out: nothing open, and nothing to check
  const done = cov(posted([tradeB.deposit, tradeB.c3, tradeB.b1, tradeB.b2, tradeB.c4]));
  assert.deepEqual([done.status, trade(done)], ["pass", undefined]);

  // No deposit behind the C3's naira: Settyl doesn't hold it
  const noCash = posted([tradeB.deposit, tradeB.c3]);
  for (const d of noCash[0].documents) if (d.company === "SETTYL") d.lines = d.lines.filter((l) => l.account_no !== "10130");
  assert.ok(cov(noCash).rows.find((x) => x.label.startsWith("Naira committed")).pass === false);

  // Route A short by a fee: covered by own money (pass within the limit, alert above it), else a fail
  const A = { trade_id: T, route: "A", corridor: "NGN-USD" };
  const routeA = (received) => posted([
    tradeB.deposit,
    ["otc.conversion_executed", { ...tradeB.c3[1], route: "A", rail: "STABYLPRO" }, "2026-12-07"],
    ["otc.desk_funded", { ...A, kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435 }, "2026-12-07"],
    ["otc.desk_purchase", { ...A, asset: "USDT", amount_ngn: 9896549.25, amount_received: received }, "2026-12-07"],
  ]);
  const funded = { openings: { "STABYL-PAY": { 10220: 1000 }, SETTYL: {}, "STABYL-INC": {} } };
  const small = cov(routeA(6890), funded);
  near1(trade(small).short, 6.55);
  assert.deepEqual([small.status, trade(small).parts.stablecoin, small.figures.own_spare_usd], ["pass", 6890, 1000]);
  const big = cov(routeA(6800), funded);
  assert.equal(big.status, "alert", "140 bps short, covered");
  const bare = cov(routeA(6890));
  assert.equal(bare.status, "fail", "nothing of Stabyl's own to cover it");
  // Another trade's surplus coin is not spare, nor backing for this one
  const other = posted([["otc.desk_purchase", { ...A, trade_id: "TRD-OTHER", asset: "USDT", amount_ngn: 1435000, amount_received: 1000 }, "2026-12-07"]]).map((j) => ({ ...j, id: "JX" }));
  assert.equal(cov([...routeA(6890), ...other]).status, "fail");

  // Pre-funded: the LP was paid by P2, so the C3 commits no client naira
  const pre = posted([["otc.prefunded_funding", { trade_id: T, kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" }, "2026-12-07"], ["otc.conversion_executed", { ...tradeB.c3[1], prefunded: true }, "2026-12-07"]]);
  assert.deepEqual([cov(pre).status, trade(cov(pre)).parts], ["pass", { lp: 6896.55 }]);

  // NGN-EUR: owed on 21022, backed in EUR at the trade's own rate, then by 11511
  const eur = { trade_id: "T-EUR", corridor: "NGN-EUR", route: "B-DIRECT" };
  const eurSteps = [
    ["otc.client_deposit", { ...eur, client_id: "CL-1", amount_ngn: 8505000 }, "2026-12-07"],
    ["otc.conversion_executed", { ...eur, client_id: "CL-1", principal_ngn: 8500000, fee_ngn: 5000, client_sell_rate: 1700, quoted_buy_rate: 1680, actual_buy_rate: 1685, rail: "LP01" }, "2026-12-07"],
    ["otc.lp_funded", { ...eur, kongapay_fee_ngn: 0, amount_ngn: 8425000, rate: 1685, lp_code: "LP01" }, "2026-12-07"],
  ];
  assert.deepEqual(trade(cov(posted(eurSteps.slice(0, 2))), "T-EUR").parts, { naira: 5000 });
  const e1 = cov(posted(eurSteps));
  assert.deepEqual([e1.status, trade(e1, "T-EUR").currency, trade(e1, "T-EUR").parts], ["pass", "EUR", { lp: 5000 }]);
});

check("client funds: 10130 = 21010 = platform after C4; fails by the margin before C4", () => {
  const before = ledgerState(posted([tradeB.deposit, tradeB.c3, tradeB.b1]));
  const r1 = runCtl(before, "otc.client_funds");
  const lbl = (r, l) => r.rows.find((x) => x.label.startsWith(l));
  assert.equal(lbl(r1, "Settyl client naira").difference, 108450.75, "margin still in Settyl's client account");
  assert.equal(lbl(r1, "21010 vs platform").pass, false, "no platform statement keyed");
  const after = ledgerState(posted([tradeB.deposit, tradeB.c3, tradeB.b1, tradeB.b2, tradeB.c4]));
  key(after, { type: "PLATFORM_UNCONVERTED", balance: 0 });
  key(after, { type: "KONGAPAY", account: "10130", balance: 0 });
  const r2 = runCtl(after, "otc.client_funds");
  assert.equal(r2.status, "pass", JSON.stringify(r2.rows));
  key(after, { type: "PLATFORM_UNCONVERTED", balance: 500 });
  assert.equal(lbl(runCtl(after, "otc.client_funds"), "21010 vs platform").recon.unexplained, -500, "a later statement for the same date replaces the first");
  assert.equal(after.statements.filter((x) => x.type === "PLATFORM_UNCONVERTED").length, 1);
});

check("C2 and P3 post Settyl's debit to where the naira landed (received_into); 10130 when left out", () => {
  const into = (received_into) => line(build("otc.client_deposit", { amount_ngn: 1000, corridor: "NGN-USD", received_into }).documents[0], { KONGAPAY: "10130", WEMA: "10140", PROVIDUS: "10141", KONGAPAY_DIRECT: "11110" }[received_into || "KONGAPAY"]);
  for (const k of [undefined, "KONGAPAY", "WEMA", "PROVIDUS", "KONGAPAY_DIRECT"]) {
    const l = into(k);
    assert.equal(l?.debit, 1000, String(k));
    assert.equal(l.dims.HOLDER, "CLIENT");
  }
  const bad = build("otc.client_deposit", { amount_ngn: 1000, received_into: "GTBANK" });
  assert.ok(bad.errors.some((e) => /received_into must be/.test(e)), JSON.stringify(bad.errors));
  // Stabyl Payments' side doesn't change: the client's liability arises on receipt
  assert.equal(line(build("otc.client_deposit", { amount_ngn: 10005000, received_into: "KONGAPAY_DIRECT" }).documents[1], "21010").credit, 6972.13);
  const p3 = build("otc.prefunded_client_paid", { amount_ngn: 1000, received_into: "PROVIDUS", trade_id: T });
  assert.equal(line(p3.documents[0], "10141")?.debit, 1000);
});

check("C2S sweeps client naira into 10130: Settyl only, HOLDER = CLIENT, nothing left on the receiving account", () => {
  const js = chain([
    ["otc.client_deposit", { trade_id: T, amount_ngn: 10005000, received_into: "KONGAPAY_DIRECT", corridor: "NGN-USD" }],
    ["otc.client_funds_swept", { trade_id: T, from: "KONGAPAY_DIRECT", amount_ngn: 10005000, corridor: "NGN-USD" }],
  ]);
  assert.deepEqual(netOf(js, "SETTYL", "11110"), [0, 0]);
  assert.deepEqual(netOf(js, "SETTYL", "10130"), [10005000, 10005000]);
  const sweep = js[1];
  assert.equal(sweep.documents.length, 1);
  assert.equal(sweep.documents[0].company, "SETTYL");
  assert.ok(sweep.documents[0].lines.every((l) => l.dims.HOLDER === "CLIENT"));
  assert.equal(sweep.documentNo, `STB-${STAMP}-1C2S`);
  assert.equal(build("otc.client_funds_swept", { trade_id: T, from: "WEMA", amount_ngn: 1, sweep_seq: 2 }).documentNo, `STB-${STAMP}-1C2SB`);
  assert.ok(build("otc.client_funds_swept", { from: "KONGAPAY", amount_ngn: 1 }).errors.some((e) => /needs no sweep/.test(e)));
  assert.ok(build("otc.client_funds_swept", { from: "WEMA", amount_ngn: 0 }).errors.some((e) => /more than 0/.test(e)));
});

check("client funds: client naira counts in 10130, Wema, Providus and at KongaPay; banks reconcile; KongaPay credits by T+1", () => {
  const wema = ["otc.client_deposit", { ...tradeB.deposit[1], received_into: "WEMA" }, "2026-12-07"];
  const sweep = ["otc.client_funds_swept", { trade_id: T, from: "WEMA", amount_ngn: 10005000, corridor: "NGN-USD" }, "2026-12-07"];
  const lbl = (r, l) => r.rows.find((x) => x.label.startsWith(l));
  // Received into Wema, not yet swept: still client naira, so 21010 is covered
  const s1 = ledgerState(posted([wema]));
  const r1 = runCtl(s1, "otc.client_funds");
  assert.equal(lbl(r1, "Settyl client naira").pass, true, JSON.stringify(r1.rows));
  assert.equal(lbl(r1, "Settyl 10140").pass, false, "no Wema statement keyed");
  // Swept daily: received on Mon 7th, due by Tue 8th. Waiting on the 8th, overdue on the 9th
  const unswept = (r) => lbl(r, "Client naira at Wema not swept");
  const due = unswept(runCtl(s1, "otc.client_funds", "2026-12-08"));
  assert.equal(due.pass, true, JSON.stringify(due));
  assert.equal(due.ledger, 10005000);
  assert.equal(due.items[0].due_by, "2026-12-08");
  assert.equal(unswept(r1).pass, false);
  assert.match(unswept(r1).explain, /1 Wema receipt\(s\) not swept to 10130 by the next business day/);
  // Received on Fri 4th: due Mon 7th, over the weekend
  const fri = runCtl(ledgerState(posted([["otc.client_deposit", { ...tradeB.deposit[1], received_into: "PROVIDUS" }, "2026-12-04"]])), "otc.client_funds", "2026-12-07");
  assert.equal(lbl(fri, "Client naira at Providus not swept").pass, true);
  assert.equal(lbl(fri, "Client naira at Providus not swept").items[0].due_by, "2026-12-07");
  // The full trade through the sweep: passes with every statement keyed
  const s2 = ledgerState(posted([wema, sweep, tradeB.c3, tradeB.b1, tradeB.b2, tradeB.c4]));
  key(s2, { type: "PLATFORM_UNCONVERTED", balance: 0 });
  key(s2, { type: "KONGAPAY", account: "10130", balance: 0 });
  key(s2, { type: "BANK", account: "10140", balance: 0 });
  assert.equal(s2.statements[0].source, "WEMA", "BANK takes its source from the account");
  const r2 = runCtl(s2, "otc.client_funds");
  assert.equal(r2.status, "pass", JSON.stringify(r2.rows));
  assert.equal(unswept(r2), undefined, "nothing left to sweep: no row");
  assert.throws(() => key(s2, { type: "BANK", account: "10130", balance: 0 }), /10140 \(Wema\) or 10141/);
  // Paid to KongaPay's own account on the 3rd, not credited by the 9th: the in-transit row fails
  const kp = ["otc.client_deposit", { ...tradeB.deposit[1], received_into: "KONGAPAY_DIRECT" }, "2026-12-03"];
  const r3 = runCtl(ledgerState(posted([kp])), "otc.client_funds");
  const transit = lbl(r3, "Client naira in transit at KongaPay");
  assert.equal(transit.pass, false);
  assert.equal(transit.ledger, 10005000);
  assert.equal(lbl(r3, "Settyl client naira").pass, true);
});

check("margin remittance: C3 margin outstanding until C4, then cleared", () => {
  const r1 = runCtl(ledgerState(posted([tradeB.deposit, tradeB.c3])), "otc.margin_remittance");
  assert.equal(r1.rows[1].ledger, 108450.75);
  assert.equal(r1.pass, false);
  const r2 = runCtl(ledgerState(posted([tradeB.deposit, tradeB.c3, tradeB.c4])), "otc.margin_remittance");
  assert.equal(r2.rows[1].pass, true);
});

check("payout liability and ageing: 21020 by trade vs the LP's pending list, late after T+2 business days", () => {
  const s = ledgerState(posted([tradeB.deposit, tradeB.c3, tradeB.b1]));
  assert.equal(runCtl(s, "otc.payout_liability").rows[1].pass, false, "no LP01 list keyed");
  key(s, { type: "PENDING_PAYOUTS", source: "LP01", items: [{ ref: T, amount: 6896.55 }] });
  assert.equal(runCtl(s, "otc.payout_liability").status, "pass");
  key(s, { type: "PENDING_PAYOUTS", source: "LP01", items: [{ ref: "TRD-OTHER", amount: 6896.55 }] });
  assert.equal(runCtl(s, "otc.payout_liability").rows[1].match.ledger_only.length, 1, "totals agree but tickets don't");
  assert.equal(runCtl(s, "otc.payout_ageing", "2026-12-09").pass, true, "Mon 7 Dec is due by Wed 9 Dec");
  assert.equal(runCtl(s, "otc.payout_ageing", "2026-12-10").pass, false);
  const paid = ledgerState(posted([tradeB.deposit, tradeB.c3, tradeB.b1, tradeB.b2]));
  assert.equal(runCtl(paid, "otc.payout_ageing", "2026-12-31").rows[0].explain, "Nothing open");
});

check("LP: 11510 and 21510 by LP vs the LP's statement, matched by ticket", () => {
  const s = ledgerState(posted([tradeB.deposit, tradeB.c3, tradeB.b1]));
  key(s, { type: "LP_STATEMENT", source: "LP01", items: [{ ref: T, amount: 6896.55 }] });
  assert.equal(runCtl(s, "otc.lp").status, "pass");
  const done = ledgerState(posted([tradeB.deposit, tradeB.c3, tradeB.b1, tradeB.b2]));
  key(done, { type: "LP_STATEMENT", source: "LP01", balance: 0 });
  const r = runCtl(done, "otc.lp");
  assert.equal(r.rows[0].ledger, -5, "the LP's fee is payable");
  assert.equal(r.pass, false);
});

check("Settyl own money: facility and pre-funding explain 10131; anything else does not", () => {
  const s = ledgerState(
    posted([
      ["otc.facility_disbursed", { amount_ngn: 9896549.25 }],
      ["otc.facility_drawdown", { amount_ngn: 9896549.25 }],
      ["otc.prefunded_funding", { kongapay_fee_ngn: 0, amount_ngn: 9896549.25, rate: 1435, route: "B-DIRECT", lp_code: "LP01", corridor: "NGN-USD", trade_id: "TRD-P" }],
    ]),
  );
  key(s, { type: "KONGAPAY", account: "10131", balance: 0 });
  const r = runCtl(s, "otc.settyl_own_money");
  assert.equal(r.status, "pass", JSON.stringify(r.rows));
  assert.equal(r.figures.facility_outstanding, 9896549.25);
  const manual = buildJournal({ event_type: "manual.journal", external_id: "T", value_date: "2026-12-09", payload: { company: "SETTYL", lines: [{ account_no: "10131", debit: 100, dims: { HOLDER: "OWN" } }, { account_no: "30010", credit: 100 }] } }, ctx);
  assert.deepEqual(manual.errors, []);
  s.journals.push({ id: "J900", status: "posted", value_date: "2026-12-09", event_type: "manual.journal", payload: {}, documents: manual.documents });
  assert.equal(runCtl(s, "otc.settyl_own_money").rows[1].pass, false);
});

check("intercompany: Settyl and Stabyl Payments agree in NGN after C2 and B1", () => {
  const r = runCtl(ledgerState(posted([tradeB.deposit, tradeB.c3, tradeB.b1])), "otc.intercompany");
  assert.equal(r.status, "pass", JSON.stringify(r.rows));
  assert.equal(r.figures.settyl_position, -108450.75, "Settyl still owes Stabyl Payments the margin");
});

check("execution variance in bps alerts above the threshold; FX sanity stays near zero", () => {
  const s = ledgerState(posted([tradeB.deposit, tradeB.c3]));
  const r = runCtl(s, "otc.execution_variance");
  assert.equal(r.rows[0].bps, 34.84);
  assert.equal(r.status, "alert");
  s.settings.controls = { execution_variance_alert_bps: 50 };
  assert.equal(runCtl(s, "otc.execution_variance").status, "pass");
  assert.equal(runCtl(s, "otc.fx_sanity").status, "pass");
});

check("fixed-cost allocation: C5 posted and split, but the Stabyl, Inc. recharge is missing", () => {
  const s = ledgerState(posted([["otc.settlement_service_fee", RULES.find((x) => x.code === "otc.settlement_service_fee").sample, "2026-11-30"]]));
  const r = runCtl(s, "otc.fixed_cost_allocation", "2026-12-09");
  assert.equal(r.period, "2026-11");
  assert.equal(r.rows[0].pass, true);
  assert.equal(r.rows.find((x) => x.label.startsWith("Stabyl, Inc. recharge")).pass, false);
});

check("Stabyl, Inc. shared-cost recharge (ICR): Inc books its cost (61020) and recharge income (40530) at cost + markup, Stabyl Payments 61010; the group eliminates 40530 / 61010; it clears the fixed-cost control", () => {
  const j = build("ic.shared_cost_recharge", { period: "2026-11", amount_usd: 2500, markup_pct: 0 }, "2026-11-30");
  assert.deepEqual(j.errors, []);
  const inc = j.documents.find((d) => d.company === "STABYL-INC"), sp = j.documents.find((d) => d.company === "STABYL-PAY");
  assert.deepEqual([line(inc, "61020").debit, line(inc, "10510").credit, line(inc, "13011").debit, line(inc, "40530").credit, line(sp, "61010").debit, line(sp, "13016").credit], [2500, 2500, 2500, 2500, 2500, 2500], "at cost with markup_pct 0");
  const dflt = build("ic.shared_cost_recharge", { period: "2026-11", amount_usd: 2500 }, "2026-11-30");
  assert.equal(line(dflt.documents.find((d) => d.company === "STABYL-PAY"), "61010").debit, 2625, "the console's shared-services markup (5%) by default; the PEOPLE pool's key sends it all to Stabyl Payments");
  assert.equal(line(sp, "61010").dims.PRODUCT, "TREASURY");
  const m = build("ic.shared_cost_recharge", { period: "2026-11", amount_usd: 2500, markup_pct: 5 }, "2026-11-30");
  const mi = m.documents.find((d) => d.company === "STABYL-INC"), ms = m.documents.find((d) => d.company === "STABYL-PAY");
  assert.deepEqual([line(mi, "61020").debit, line(mi, "40530").credit, line(ms, "61010").debit], [2500, 2625, 2625], "cost + 5%: Stabyl, Inc. earns 125");
  for (const no of ["40530", "61010"]) assert.equal(consolidationAccountOf(no === "40530" ? "STABYL-INC" : "STABYL-PAY", no), "49900", `${no} eliminates in Stabyl Group`);
  assert.equal(consolidationAccountOf("STABYL-INC", "61020"), "61020", "Stabyl, Inc.'s cost is the group's");
  // Management view: Stabyl, Inc. shows its cost and income; the group keeps only the cost
  const ms2 = ledgerState(posted([["ic.shared_cost_recharge", { period: "2026-12", amount_usd: 2500, markup_pct: 5 }, "2026-12-09"]]));
  const incView = managementAccounts(ms2, { company: "STABYL-INC", from: "2026-12-01", to: "2026-12-31" });
  assert.equal(incView.income_statement.net_profit, 125, "Stabyl, Inc. earns its markup");
  const gView = managementAccounts(ms2, { company: "GROUP", from: "2026-12-01", to: "2026-12-31" });
  assert.equal(gView.income_statement.net_profit, -2500, "the group's cost is Stabyl, Inc.'s 2,500; the recharge cancels");
  const s = ledgerState(posted([["otc.settlement_service_fee", RULES.find((x) => x.code === "otc.settlement_service_fee").sample, "2026-11-30"], ["ic.shared_cost_recharge", { period: "2026-11", amount_usd: 2500 }, "2026-11-30"]]));
  const r = runCtl(s, "otc.fixed_cost_allocation", "2026-12-09");
  const icr = r.rows.find((x) => x.label.startsWith("Stabyl, Inc. recharge"));
  assert.equal(icr.pass, true, icr.explain);
});

check("Bridge minimum: the shortfall is split across the month's routes and corridors by USD volume (as C5 by principal); the server works the split out from the month's C3s", () => {
  const c3 = (route, rail, corridor, principal, extra = {}) => ["otc.conversion_executed", { trade_id: `T-${route}-${corridor}`, principal_ngn: principal, fee_ngn: 0, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route, rail, corridor, ...extra }, "2026-12-08"];
  const js = posted([
    ["otc.client_deposit", { amount_ngn: 60000000, corridor: "NGN-USD" }, "2026-12-07"],
    c3("A", "STABYLPRO", "NGN-USD", 14500000),
    c3("B-DIRECT", "LP01", "NGN-USD", 29000000),
    c3("B-INC", "LP03", "NGN-USD", 14500000),
  ]);
  const split = monthVolumeByRoute(js, "2026-12");
  assert.deepEqual(split.map((a) => [a.route, a.corridor, a.usd_volume]), [["A", "NGN-USD", 10000], ["B-DIRECT", "NGN-USD", 20000], ["B-INC", "NGN-USD", 10000]]);
  assert.deepEqual(monthVolumeByRoute(js, "2026-11"), [], "another month's trades don't count");
  const bm = build("otc.bridge_minimum_accrual", { period: "2026-12", minimum_usd: 20000, fees_usd: 400, allocations: split }, "2026-12-31");
  assert.deepEqual(bm.errors, []);
  const by = Object.fromEntries(bm.documents[0].lines.filter((l) => l.account_no === "50130").map((l) => [l.dims.ROUTE, l.debit]));
  assert.deepEqual(by, { A: 4900, "B-DIRECT": 9800, "B-INC": 4900 }, "19,600 by volume 1 : 2 : 1");
  assert.ok(bm.documents[0].lines.filter((l) => l.account_no === "50130").every((l) => l.commitment_usd === l.debit));
  // Route margin: each route carries its share apart from its trading margin
  const rm = runCtl(ledgerState([...js, { ...posted([["otc.bridge_minimum_accrual", { period: "2026-12", minimum_usd: 20000, fees_usd: 400, allocations: split }, "2026-12-09"]])[0], id: "JBM" }]), "otc.route_margin");
  assert.deepEqual(Object.fromEntries(rm.rows.map((x) => [x.route, x.bridge_minimum_shortfall])), { A: 4900, "B-DIRECT": 9800, "B-INC": 4900 });
  // C5 is split the same way, by principal: 14.5M : 29M : 14.5M
  const w = monthPrincipalByRoute(js, "2026-12");
  assert.deepEqual(w.map((a) => [a.route, a.principal_ngn]), [["A", 14500000], ["B-DIRECT", 29000000], ["B-INC", 14500000]]);
  const c5 = build("otc.settlement_service_fee", { period: "2026-12", amount_ngn: 1000000, allocations: w }, "2026-12-31");
  assert.deepEqual(c5.errors, []);
  const fee = Object.fromEntries(c5.documents.find((d) => d.company === "STABYL-PAY").lines.filter((l) => l.account_no === "50150").map((l) => [l.dims.ROUTE, l.amount_fcy]));
  assert.deepEqual(fee, { A: 250000, "B-DIRECT": 500000, "B-INC": 250000 });
  // amount_usd allocations still set the split by hand
  assert.deepEqual(build("otc.bridge_minimum_accrual", { period: "2026-12", minimum_usd: 20000, fees_usd: 400, allocations: [{ route: "A", corridor: "NGN-USD", amount_usd: 19600 }] }).errors, []);
});

check("statements are validated; saved runs need a different checker and a note on exceptions", () => {
  const s = ledgerState(posted([tradeB.deposit]));
  assert.throws(() => key(s, { type: "NOPE", balance: 1 }), /type must be/);
  assert.throws(() => key(s, { type: "LP_STATEMENT", source: "BRIDGE", balance: 1 }), /LP code/);
  assert.throws(() => key(s, { type: "WALLET", account: "10999", balance: 1 }), /account must be/);
  assert.throws(() => key(s, { type: "PENDING_PAYOUTS", source: "IFX", balance: 10, items: [{ ref: "X", amount: 9 }] }), /items total/);
  const run = ctl.saveRun(s, "otc-daily", { asOf: "2026-12-09", actor: "ada" });
  assert.equal(run.total, 15, "13 daily controls, Augustus and payout coverage");
  assert.throws(() => ctl.signOff(s, run.id, { actor: "ada", note: "ok" }), /Maker-checker/);
  assert.throws(() => ctl.signOff(s, run.id, { actor: "tunde", note: "" }), /exception/);
  assert.equal(ctl.signOff(s, run.id, { actor: "tunde", note: "Statements to follow" }).signoff.by, "tunde");
  assert.throws(() => ctl.signOff(s, run.id, { actor: "tunde", note: "again" }), /already|was signed/);
});

check("Augustus control: 10450 / 10451 vs statements, the $2M minimum over 31 days, statement differences reported within 30 days", () => {
  const live = (openings10450, extra = {}) => ledgerState([], { openings: { "STABYL-PAY": { 10450: openings10450 }, SETTYL: {}, "STABYL-INC": {} }, settings: { makerChecker: true, otcCharges: { augustusLiveFrom: "2027-01-01" } }, ...extra });
  // Not live: informs, doesn't fail
  const off = runCtl(ledgerState([]), "otc.augustus", "2027-03-31");
  assert.equal(off.status, "pass");
  assert.ok(off.rows[0].explain.includes("no final approval"));
  // Live, balance kept, statements agree
  const ok = live(2500000);
  ctl.addStatement(ok, { type: "AUGUSTUS", account: "10450", as_of: "2027-03-31", balance: 2500000 }, "ops");
  ctl.addStatement(ok, { type: "AUGUSTUS", account: "10451", as_of: "2027-03-31", balance: 0, items: [] }, "ops");
  assert.equal(runCtl(ok, "otc.augustus", "2027-03-31").status, "pass");
  // Below the minimum for 31 days
  const low = live(1000000);
  ctl.addStatement(low, { type: "AUGUSTUS", account: "10450", as_of: "2027-03-31", balance: 1000000 }, "ops");
  ctl.addStatement(low, { type: "AUGUSTUS", account: "10451", as_of: "2027-03-31", balance: 0 }, "ops");
  const r = runCtl(low, "otc.augustus", "2027-03-31");
  assert.equal(r.status, "fail");
  assert.ok(r.rows.find((x) => x.label.startsWith("Aggregate Daily Balance")).explain.includes("10 days in a row"));
  // A statement 40 days old still different from the ledger, with nothing since
  const stale = live(2500000);
  ctl.addStatement(stale, { type: "AUGUSTUS", account: "10450", as_of: "2027-02-19", balance: 2500100 }, "ops");
  const d = runCtl(stale, "otc.augustus", "2027-03-31").rows.find((x) => x.label.startsWith("Statement differences"));
  assert.equal(d.pass, false);
  assert.ok(d.explain.includes("past the 30-day deadline"));
  assert.throws(() => ctl.addStatement(stale, { type: "AUGUSTUS", account: "10330", as_of: "2027-03-31", balance: 1 }, "ops"), /10450 .* or 10451/);
});

check("daily rates into BC: per-company cross rates, existing dates kept", () => {
  const day = { USD: 1, NGN: 1368.37, CNGN: 1368.37, USDT: 1, USDC: 1, OUSD: 1, USDB: 1, GBP: 0.77, EUR: 0.93, CAD: 1.44, GHS: 11.9, XOF: 608 };
  const usdCo = ratesToAdd("USD", new Set(["GBP|2026-12-13"]), { "2026-12-13": day });
  assert.equal(usdCo.length, Object.keys(DEFAULT_RATES).length - 2); // all but USD (LCY) and GBP (already there)
  assert.deepEqual(usdCo.find((r) => r.currencyCode === "NGN"), { currencyCode: "NGN", startingDate: "2026-12-13", exchangeRateAmount: 1368.37, relationalExchangeRateAmount: 1 });
  const ngnCo = ratesToAdd("NGN", new Set(), { "2026-12-13": day });
  assert.deepEqual(ngnCo.find((r) => r.currencyCode === "USD"), { currencyCode: "USD", startingDate: "2026-12-13", exchangeRateAmount: 1, relationalExchangeRateAmount: 1368.37 });
  assert.ok(!ngnCo.some((r) => r.currencyCode === "NGN"));
  // a CSV day with only NGN: a USD company gets NGN (and CNGN off the default peg is untouched)
  assert.deepEqual(ratesToAdd("USD", new Set(), { "2026-12-09": { NGN: 1364.82 } }).map((r) => r.currencyCode), ["NGN"]);
});

check("CBN NGN: business days, weekend and holiday carry-forward, final once published", () => {
  // Fri 11 Dec, Mon 14 Dec, Tue 15 Dec published; Wed 16 not yet
  const series = { "2026-12-11": 1395.9937, "2026-12-14": 1397.0317, "2026-12-15": 1398.1756 };
  assert.deepEqual(cbnNgnOn(series, "2026-12-14"), { rate: 1397.0317, rate_date: "2026-12-14", final: true });
  assert.deepEqual(cbnNgnOn(series, "2026-12-12"), { rate: 1395.9937, rate_date: "2026-12-11", final: true }); // Saturday
  assert.deepEqual(cbnNgnOn(series, "2026-12-13"), { rate: 1395.9937, rate_date: "2026-12-11", final: true }); // Sunday
  assert.deepEqual(cbnNgnOn(series, "2026-12-16"), { rate: 1398.1756, rate_date: "2026-12-15", final: false }); // not published yet
  // a weekday holiday (no rate for Thu 10) is final once a later day is published
  assert.deepEqual(cbnNgnOn({ "2026-12-09": 1393.17, "2026-12-11": 1395.99 }, "2026-12-10"), { rate: 1393.17, rate_date: "2026-12-09", final: true });
  // a weekend whose Friday isn't out yet is not final
  assert.equal(cbnNgnOn({ "2026-12-10": 1394.79 }, "2026-12-12").final, false);
  assert.equal(cbnNgnOn(series, "2026-12-01"), null);
});

check("daily rates into BC: rates that differ from the history are replaced", () => {
  const day = { USD: 1, NGN: 1393.1736, CNGN: 1393.1736, USDT: 1, USDC: 1, OUSD: 1, USDB: 1, GBP: 0.77, EUR: 0.93, CAD: 1.44, GHS: 11.9, XOF: 608 };
  const d = "2026-12-09";
  const old = { ...day, NGN: 1364.82, CNGN: 1364.82 };
  const inBc = (lcy, rates) => new Map(ratesToAdd(lcy, new Set(), { [d]: rates }).map((r, i) => [`${r.currencyCode}|${d}`, { id: `id${i}`, ...r }]));
  // USD company: only NGN and CNGN moved
  const usd = ratesToReplace("USD", inBc("USD", old), { [d]: day });
  assert.deepEqual(usd.map((r) => r.body.currencyCode).sort(), ["CNGN", "NGN"]);
  assert.equal(usd.find((r) => r.body.currencyCode === "NGN").body.exchangeRateAmount, 1393.1736);
  assert.ok(usd.every((r) => r.id));
  // NGN company: every currency's cross rate moved (CNGN stays 1:1 with NGN, so not)
  const ngn = ratesToReplace("NGN", inBc("NGN", old), { [d]: day });
  assert.equal(ngn.length, Object.keys(DEFAULT_RATES).length - 2);
  assert.equal(ngn.find((r) => r.body.currencyCode === "USD").body.relationalExchangeRateAmount, 1393.1736);
  // unchanged, or the same rate written another way: nothing to replace
  assert.equal(ratesToReplace("USD", inBc("USD", day), { [d]: day }).length, 0);
  const scaled = new Map([[`NGN|${d}`, { id: "x", exchangeRateAmount: 1, relationalExchangeRateAmount: 1 / 1393.1736 }]]);
  assert.equal(ratesToReplace("USD", scaled, { [d]: day }).length, 0);
});

check("rate history: days without a CBN NGN rate are fetched again, manual days never", () => {
  const today = new Date().toISOString().slice(0, 10);
  const y = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  const y2 = new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10);
  const y3 = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10);
  const state = {
    rateHistoryMeta: {
      [y3]: { source: "historical" }, // OXR NGN: re-source
      [y2]: { source: "manual" },
      [y]: { source: "historical", ngn: { source: "cbn", final: true } },
      [today]: { source: "latest", ngn: { source: "cbn", final: false } },
    },
  };
  assert.deepEqual(datesToFetch(state, y3), [y3]);
  assert.deepEqual(datesToFetch(state, y3, { cbn: false }), []);
  assert.deepEqual(datesToFetch(state, y3, { force: true }), [y3, today]);
  // today held with OXR's NGN: fetched again without forcing
  state.rateHistoryMeta[today] = { source: "latest" };
  assert.deepEqual(datesToFetch(state, y3), [y3, today]);
});

// ───────────────── Reconciling items and transaction matching ─────────────────
console.log("\nReconciliations");
const recRow = (state, id, asOf, label) => runCtl(state, id, asOf).rows.find((x) => x.label.startsWith(label));

check("reconcile: statement + items = ledger; items carry forward until cleared and alert once overdue", () => {
  const s = ledgerState(posted([tradeB.deposit, tradeB.c3, tradeB.b1]));
  for (const d of ["2026-12-08", "2026-12-09", "2026-12-10"]) key(s, { type: "PENDING_PAYOUTS", source: "LP01", balance: 0, as_of: d });
  let x = recRow(s, "otc.payout_liability", "2026-12-08", "LP01");
  assert.equal(x.pass, false);
  assert.equal(x.recon.unexplained, 6896.55);
  assert.equal(x.suggested_items[0].reference, T, "the unmatched ticket is offered as an item");
  ctl.addReconItem(s, { rec: "PENDING_PAYOUTS:LP01", category: "TIMING", side: "ledger", amount: 6896.55, reference: T, reason: "LP paid, B2 not posted", raised_on: "2026-12-08", expected_clear: "2026-12-09" }, "ops");
  x = recRow(s, "otc.payout_liability", "2026-12-09", "LP01");
  assert.deepEqual([x.pass, x.status, x.recon.adjusted_statement, x.recon.unexplained], [true, undefined, 6896.55, 0], "carried forward to the next day");
  x = recRow(s, "otc.payout_liability", "2026-12-10", "LP01");
  assert.deepEqual([x.pass, x.status], [true, "alert"], "past its expected clear date");
  assert.equal(runCtl(s, "otc.payout_liability", "2026-12-08").rows[1].pass, true, "raised on the 8th: open that day");
  ctl.clearReconItem(s, s.reconItems[0].id, { actor: "ops", note: "B2 posted", cleared_on: "2026-12-10" });
  assert.equal(recRow(s, "otc.payout_liability", "2026-12-10", "LP01").pass, false, "cleared: no longer explains the 10th");
  assert.equal(recRow(s, "otc.payout_liability", "2026-12-09", "LP01").pass, true, "still explains the 9th");
  assert.throws(() => ctl.addReconItem(s, { rec: "PENDING_PAYOUTS:LP01", category: "IN_TRANSIT", side: "statement", amount: 1, reason: "x", raised_on: "2026-12-09" }, "ops"), /always on the ledger side/);
  assert.throws(() => ctl.addReconItem(s, { rec: "NOPE", category: "TIMING", side: "ledger", amount: 1, reason: "x", raised_on: "2026-12-09" }, "ops"), /rec must name/);
  assert.throws(() => ctl.deleteReconItem(s, s.reconItems[0].id), /cleared/);
});

// Settyl 10130 after C2, B1 and C4: +10,005,000 −9,896,549.25 −108,450.75
const kongapay = () => {
  const js = posted([tradeB.deposit, tradeB.c3, tradeB.b1, tradeB.c4]);
  js[0].reference = "KPAY-STL-881201";
  return ledgerState(js);
};
const kpLines = [
  { date: "2026-12-07", ref: "KPAY-STL-881201", description: "Deposit", amount: 10005000 },
  { date: "2026-12-07", ref: "LP01 PAY", description: "To LP01", amount: -9896549.25 },
  { date: "2026-12-08", ref: "", description: "Margin to Stabyl Payments", amount: -108450.75 },
];
const kpImport = (s, lines = kpLines, extra = {}) => ctl.importStatementLines(s, { company: "SETTYL", account: "10130", opening_balance: 0, closing_balance: r2sum(lines), lines, as_of: "2026-12-09", ...extra }, "ops");
const r2sum = (ls) => Math.round(ls.reduce((t, l) => t + l.amount, 0) * 100) / 100;

check("statement lines: the import proves opening + lines = closing, keys the closing balance, and refuses duplicates", () => {
  const s = kongapay();
  assert.throws(() => kpImport(s, kpLines, { closing_balance: 5 }), /not the closing/);
  assert.equal(s.statementLines?.length || 0, 0, "nothing imported");
  const imp = kpImport(s);
  assert.equal(imp.statement.type, "KONGAPAY");
  assert.equal(imp.statement.as_of, "2026-12-09");
  assert.throws(() => kpImport(s), /already imported/);
});

check("auto-match: by reference first, then by amount and date; everything matched reconciles", () => {
  const s = kongapay();
  kpImport(s);
  const out = ctl.autoMatch(s, "SETTYL", "10130", { asOf: "2026-12-09", actor: "ops" });
  assert.deepEqual(out.matches.map((m) => m.rule), ["reference", "amount_date", "amount_date"]);
  const x = recRow(s, "otc.client_funds", "2026-12-09", "Settyl 10130 vs KongaPay");
  assert.deepEqual([x.pass, x.recon.items.length], [true, 0]);
});

check("unmatched lines become reconciling items: in transit (ledger) and not posted (statement)", () => {
  const s = kongapay();
  const lines = [kpLines[0], kpLines[1], { date: "2026-12-08", ref: "KPAY-CHG", description: "KongaPay charge", amount: -50 }];
  kpImport(s, lines);
  ctl.autoMatch(s, "SETTYL", "10130", { asOf: "2026-12-09", actor: "ops" });
  const x = recRow(s, "otc.client_funds", "2026-12-09", "Settyl 10130 vs KongaPay");
  assert.deepEqual(x.recon.items.map((i) => [i.category, i.side, i.amount]).sort(), [["IN_TRANSIT", "ledger", -108450.75], ["NOT_POSTED", "statement", -50]]);
  assert.equal(x.recon.unexplained, 0);
  assert.equal(x.pass, true);
  assert.equal(recRow(s, "otc.client_funds", "2026-12-20", "Settyl 10130 vs KongaPay").pass, false, "no statement for the 20th");
});

check("auto-match leaves ambiguous lines alone; a manual match must add up, and can be undone", () => {
  const s = kongapay();
  const lines = [{ date: "2026-12-07", ref: "A", amount: 10005000 }, { date: "2026-12-07", ref: "B", amount: 10005000 }, { date: "2026-12-08", ref: "C", amount: -20010000 + 10005000 }];
  kpImport(s, lines);
  const out = ctl.autoMatch(s, "SETTYL", "10130", { asOf: "2026-12-09", actor: "ops" });
  assert.ok(!out.matches.some((m) => ["A", "B"].includes(s.statementLines.find((l) => l.id === m.statement_line_ids[0]).ref)), "two statement lines fit one deposit: neither is matched");
  const v = ctl.matchingView(s, "SETTYL", "10130", { asOf: "2026-12-09" });
  const dep = v.unmatched_ledger.find((l) => l.amount === 10005000);
  const b1 = v.unmatched_ledger.find((l) => l.amount === -9896549.25);
  assert.throws(() => ctl.manualMatch(s, { company: "SETTYL", account: "10130", statement_line_ids: [v.unmatched_statement[0].id], ledger_keys: [b1.key] }, { asOf: "2026-12-09", actor: "ops" }), /must add up/);
  const mt = ctl.manualMatch(s, { company: "SETTYL", account: "10130", statement_line_ids: [v.unmatched_statement[0].id], ledger_keys: [dep.key] }, { asOf: "2026-12-09", actor: "ops" });
  assert.equal(ctl.matchingView(s, "SETTYL", "10130", { asOf: "2026-12-09" }).unmatched_ledger.length, v.unmatched_ledger.length - 1);
  ctl.unmatch(s, mt.id);
  assert.equal(ctl.matchingView(s, "SETTYL", "10130", { asOf: "2026-12-09" }).unmatched_ledger.length, v.unmatched_ledger.length);
});

check("auto-match: a Bridge payout is the principal alone on 10330 (the fee is accrued), and the invoice's debit matches BP by reference", () => {
  const js = posted([
    ["otc.bridge_payout", { trade_id: "TRD-B", usd_amount: 1000, swift: true, payments: 1, route: "A", corridor: "NGN-USD" }],
    ["otc.bridge_invoice_paid", { invoice_no: "INV-T1", period: "2026-11", amount_usd: 955.7 }],
  ]);
  js[0].reference = "BRIDGE-PO-1";
  js[1].reference = "INV-T1";
  const s = ledgerState(js);
  ctl.importStatementLines(s, { company: "STABYL-PAY", account: "10330", lines: [{ date: "2026-12-09", ref: "BRIDGE-PO-1", amount: -1000 }, { date: "2026-12-09", ref: "INV-T1", amount: -955.7 }] }, "ops");
  const out = ctl.autoMatch(s, "STABYL-PAY", "10330", { asOf: "2026-12-09", actor: "ops" });
  assert.equal(out.matches.length, 2, "payout 1,000 and invoice 955.70, one line each");
  assert.ok(out.matches.every((m) => m.ledger_keys.length === 1));
});

check("a run with an unexplained difference can't be signed off without a note", () => {
  const s = kongapay();
  kpImport(s, kpLines.slice(0, 2), { closing_balance: undefined, opening_balance: undefined });
  const run = ctl.saveRun(s, "otc-daily", { asOf: "2026-12-09", actor: "ada" });
  assert.ok(run.results.find((r) => r.id === "otc.client_funds").rows.some((x) => x.recon && x.pass === false));
  assert.throws(() => ctl.signOff(s, run.id, { actor: "tunde", note: " " }), /exception/);
});

check("route margin: an agent-introduced trade's commission (50180) is a cost of its route", () => {
  const agent = { agent_id: "AG-001", agent_name: "Ade", basis: "PERCENT", rate: 10 };
  const run = (c3) => runCtl(ledgerState(posted([tradeB.deposit, c3, tradeB.b1, tradeB.b2])), "otc.route_margin").rows.find((x) => x.route === "B-DIRECT");
  const plain = run(tradeB.c3);
  const withAgent = run([tradeB.c3[0], { ...tradeB.c3[1], agent }, tradeB.c3[2]]);
  // 10% of spread + fee (NGN 142,933.50) = NGN 14,293.35 at the deal rate
  assert.ok(withAgent.components.agent_commission_50180 > 0, JSON.stringify(withAgent.components));
  assert.equal(plain.components.agent_commission_50180, 0);
  assert.equal(withAgent.ledger, Math.round((plain.ledger - withAgent.components.agent_commission_50180) * 100) / 100, "the margin is net of the commission");
  assert.ok(withAgent.bps < plain.bps);
  assert.ok(!("—" in withAgent.components.costs_by_rail) && withAgent.components.costs_50110_50160 === plain.components.costs_50110_50160, "kept apart from the rail costs");
});

check("margin remittance: a trade filled in two (fill_seq), each fill's C4 against its own C3, is fully remitted", () => {
  const c3 = { trade_id: "TRD-2F", principal_ngn: 5000000, fee_ngn: 2500, client_sell_rate: 1450, quoted_buy_rate: 1430, route: "B-DIRECT", rail: "LP01", corridor: "NGN-USD" };
  const m1 = 54232.55, m2 = 50784.28;
  const j = (id, event_type, payload, value_date) => ({ id, status: "posted", event_type, value_date, payload, documents: [], history: [] });
  const js = [
    j("J1", "otc.conversion_executed", { ...c3, actual_buy_rate: 1435 }, "2026-12-08"),
    j("J2", "otc.margin_remitted", { trade_id: "TRD-2F", amount_ngn: m1 }, "2026-12-08"),
    j("J3", "otc.conversion_executed", { ...c3, actual_buy_rate: 1436, fill_seq: 2 }, "2026-12-09"),
    j("J4", "otc.margin_remitted", { trade_id: "TRD-2F", fill_seq: 2, amount_ngn: m2 }, "2026-12-09"),
  ];
  const r = runCtl(ledgerState(js), "otc.margin_remittance");
  assert.equal(r.trades.length, 2, "one row per fill");
  assert.ok(r.trades.every((t) => Math.abs(t.outstanding) < 0.01), JSON.stringify(r.trades));
  assert.equal(r.rows.find((x) => /not yet remitted/.test(x.label)).pass, true);
});

check("Bridge control: a GBP payout is checked at FPS and a USDC / USDT on-ramp at its own orchestration rate, as the rules accrue them", () => {
  const js = posted([
    ["otc.bridge_payout", { trade_id: "TRD-GBP", gbp_amount: 5000, usd_amount: 6369.5, source_asset: "OUSD", beneficiary: "Leeds Tools Ltd", route: "A", corridor: "NGN-GBP" }],
    ["pro.bridge_va_onramp", { client_id: "CL-2230", usd_deposited: 20000, asset: "USDC", payment_rail: "FEDNOW", va_reference: "VA-T1" }],
    ["pro.bridge_va_onramp", { client_id: "CL-2230", usd_deposited: 15000, asset: "USDT", payment_rail: "FEDNOW", va_reference: "VA-T2" }],
  ]);
  const fees = runCtl(ledgerState(js), "otc.bridge").rows.find((x) => /order form/.test(x.label)).items;
  assert.equal(fees.length, 3);
  for (const f of fees) assert.equal(f.pass, true, `${f.event_type}: charged ${f.charged}, expected ${f.expected}`);
});

check("route margin: the Bridge minimum's shortfall is shown apart, not in the bps; a waiver on the invoice takes it out, its fee true-up stays a rail cost", () => {
  const trade = [tradeB.deposit, tradeB.c3, tradeB.b1, tradeB.b2];
  const bm = ["otc.bridge_minimum_accrual", { period: "2026-12", minimum_usd: 19000, fees_usd: 0, allocations: [{ route: "B-DIRECT", corridor: "NGN-USD", amount_usd: 19000 }] }];
  const bi = ["otc.bridge_invoice", { invoice_no: "INV-RM", period: "2026-12", lines: [{ name: "Other usage and account fees", qty: 1, rate: 955.7, amount: 955.7 }], total: 955.7, accrued_usd: 979.58, minimum_accrued_usd: 19000, minimum_usd: 19000, release_minimum: true, route: "B-DIRECT", corridor: "NGN-USD" }];
  const run = (steps) => runCtl(ledgerState(posted(steps)), "otc.route_margin").rows.find((x) => x.route === "B-DIRECT");
  const plain = run(trade);
  const withMin = run([...trade, bm]);
  assert.equal(withMin.bridge_minimum_shortfall, 19000);
  assert.equal(withMin.ledger, plain.ledger, "the trading margin leaves the minimum out");
  assert.equal(withMin.bps, plain.bps);
  assert.equal(withMin.status, plain.status, "the minimum doesn't set off the target alert");
  assert.equal(withMin.components.costs_50110_50160, plain.components.costs_50110_50160);
  assert.equal(withMin.margin_after_commitments, Math.round((plain.ledger - 19000) * 100) / 100);
  assert.ok(withMin.bps_after_commitments < withMin.bps && /Bridge minimum shortfall/.test(withMin.explain));
  const waived = run([...trade, bm, bi]);
  assert.equal(waived.bridge_minimum_shortfall, 0, "the waiver reverses the commitment");
  // invoice 955.70 vs 979.58 accrued: a 23.88 credit to Bridge's rail costs
  assert.equal(waived.components.costs_50110_50160, Math.round((plain.components.costs_50110_50160 - 23.88) * 100) / 100);
  assert.equal(waived.components.costs_by_rail.BRIDGE, -23.88);
});

check("agent commission: C3 accrues PERCENT of spread + fee or NGN per USD (50180 / 20130 AGENT); Settyl pays it at AC net of WHT (20170)", () => {
  const c3 = { principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01", corridor: "NGN-USD", client_id: "CL-1" };
  const sp = (j) => j.documents.find((d) => d.company === "STABYL-PAY");
  // Spread NGN 137,933.50 (10,000,000 − 6,896.55 × 1,430) + fee 5,000 = 142,933.50; 10% = 14,293.35
  const pctJ = build("otc.conversion_executed", { ...c3, agent: { agent_id: "AG-001", agent_name: "Ade", basis: "PERCENT", rate: 10 } });
  assert.deepEqual(pctJ.errors, []);
  assert.equal(line(sp(pctJ), "50180").amount_fcy, 14293.35);
  assert.equal(line(sp(pctJ), "20130").dims.AGENT, "AG-001");
  assert.equal(line(sp(pctJ), "50180").dims.ROUTE, "B-DIRECT");
  // 50 kobo per USD on USD 6,896.55 = NGN 3,448.28
  const usdJ = build("otc.conversion_executed", { ...c3, agent: { agent_id: "AG-002", basis: "PER_USD", rate: 0.5 } });
  assert.equal(line(sp(usdJ), "20130").amount_fcy, 3448.28);
  assert.ok(!line(sp(build("otc.conversion_executed", c3)), "50180"), "no agent: no commission");
  // A loss-making trade earns a PERCENT agent nothing
  assert.ok(!line(sp(build("otc.conversion_executed", { ...c3, fee_ngn: 0, quoted_buy_rate: 1460, agent: { agent_id: "AG-001", basis: "PERCENT", rate: 10 } })), "50180"));
  // AC: Settyl pays the agent: 5% WHT to its 20170 (NG-WHT5), the rest from 10131, the gross due
  // from Stabyl Payments (13011). Stabyl Payments: 20130 at the accrual's rate (lcy 6.97 for
  // NGN 10,000) against 13014 Due To – Settyl, FX to 79010
  const ac = build("otc.agent_commission_paid", { trade_id: "STB-1", agent_id: "AG-001", amount_ngn: 10000, wht_pct: 5, corridor: "NGN-USD", route: "B-DIRECT", accrual: { ngn: 10000, lcy: 6.97 } });
  assert.deepEqual(ac.errors, []);
  const d = sp(ac);
  const st = ac.documents.find((x) => x.company === "SETTYL");
  assert.equal(line(d, "20130").debit, 6.97, "20130 relieved at its accrual rate");
  assert.equal(line(d, "13014").amount_fcy, 10000);
  assert.ok(!line(d, "20140") && !line(d, "10210"), "Stabyl Payments no longer pays or withholds");
  assert.equal(line(st, "20170").amount_fcy, 500);
  assert.equal(line(st, "20170").tax_code, "NG-WHT5");
  assert.equal(line(st, "20170").tax_kind, "wht");
  assert.equal(line(st, "10131").amount_fcy, 9500);
  assert.equal(line(st, "13011").amount_fcy, 10000);
  assert.equal(d.totals.debit, d.totals.credit);
  assert.equal(st.totals.debit, st.totals.credit);
  assert.equal(build("otc.agent_commission_paid", { trade_id: "STB-1", agent_id: "AG-001", amount_ngn: 10000, wht_pct: 10 }).documents.find((x) => x.company === "SETTYL").lines.find((l) => l.account_no === "20170").tax_code, "NG-WHT10");
  assert.ok(build("otc.agent_commission_paid", { trade_id: "STB-1", agent_id: "AG-001", amount_ngn: 10000, wht_pct: 7 }).errors.some((e) => /no Settyl WHT code/.test(e)), "a WHT rate with no code is refused");
  assert.ok(!build("otc.agent_commission_paid", { trade_id: "STB-1", agent_id: "AG-001", amount_ngn: 10000, wht_pct: 0 }).documents.find((x) => x.company === "SETTYL").lines.some((l) => l.account_no === "20170"), "0% withholds nothing");
  assert.ok(build("otc.agent_commission_paid", { trade_id: "STB-1", agent_id: "AGENT1", amount_ngn: 10, wht_pct: 5 }).errors.some((e) => /AG-nnn/.test(e)));
});

check("an off-ramp takes its O2 variant's steps only: Bridge, Augustus (BANK) or an external LP", () => {
  const o2 = (variant) => ({ corridor: "USDT-USD", route: "A", variant });
  const ok = { BRIDGE: ["otc.stablecoin_conversion", "otc.bridge_offramp", "otc.bridge_payout"], BANK: ["otc.stablecoin_conversion", "otc.bank_offramp", "otc.bank_payout"], LP: ["otc.lp_stablecoin_sent", "otc.lp_confirmed"] };
  const all = [...new Set(Object.values(ok).flat())];
  for (const [v, steps] of Object.entries(ok)) {
    for (const s of all) assert.equal(fitsFill(s, o2(v)), steps.includes(s), `${v}: ${s}`);
    for (const s of ["otc.payout_returned", "otc.payout_resent"]) assert.ok(fitsFill(s, o2(v)), `${v}: ${s}`);
    assert.ok(!fitsFill("otc.desk_purchase", o2(v)), `${v}: no desk buy on an off-ramp`);
  }
  assert.ok(fitsFill("otc.bridge_offramp", { corridor: "USDT-USD", route: "A" }), "an O2 with no variant is Bridge");
});

check("a pre-funded C3 takes P2's route, LP (rail) and rate; P2s that disagree are refused", () => {
  const j = (id, payload) => ({ id, payload });
  assert.deepEqual(p2Terms([j("P2a", { route: "B-DIRECT", lp_code: "LP01", rate: 1435 })]).terms, { route: "B-DIRECT", rail: "LP01", actual_buy_rate: 1435 });
  assert.deepEqual(p2Terms([j("P2a", { route: "A", rate: 1435 })]).terms, { route: "A", actual_buy_rate: 1435 }, "route A: the C3 keeps its own rail");
  assert.match(p2Terms([j("P2a", { route: "B-DIRECT", lp_code: "LP01", rate: 1435 }), j("P2b", { route: "B-DIRECT", lp_code: "LP02", rate: 1435 })]).error, /differs in route, LP or rate/);
  assert.match(p2Terms([j("P2a", { route: "A", rate: 1435 }), j("P2b", { route: "A", rate: 1440 })]).error, /differs/);
});

check("management accounts: statements tie out per company and for the group, intercompany eliminated", () => {
  const doc = (company, ...lines) => ({ company, lines: lines.map(([account_no, amt]) => ({ account_no, debit: amt > 0 ? amt : 0, credit: amt < 0 ? -amt : 0 })) });
  const J = (value_date, status, ...documents) => ({ value_date, status, documents });
  const s = {
    rates: { USD: 1, NGN: 1500 },
    openings: { "STABYL-PAY": { 10220: 1000, 30010: -1000 }, SETTYL: { 10131: 1500000, 30010: -1500000 }, "STABYL-INC": {} },
    journals: [
      J("2026-11-30", "posted", doc("STABYL-PAY", ["10220", 200], ["40210", -200])), // before the period: brought forward
      J("2026-12-05", "posted", doc("STABYL-PAY", ["10220", 500], ["40210", -500])), // fee received in cash
      J("2026-12-06", "posted", doc("STABYL-PAY", ["50110", 50], ["20110", -50])), // rail fee accrued, not paid
      // Settyl recharges Stabyl Payments: IC income and cost, against the IC accounts
      J("2026-12-07", "posted", doc("SETTYL", ["13011", 30000], ["40510", -30000]), doc("STABYL-PAY", ["50150", 20], ["13014", -20])),
      J("2026-12-08", "queued", doc("STABYL-PAY", ["10220", 999], ["40210", -999])), // not posted: left out
    ],
  };
  const pay = managementAccounts(s, { company: "STABYL-PAY", from: "2026-12-01", to: "2026-12-31" });
  assert.equal(pay.income_statement.revenue.total, 500);
  assert.equal(pay.income_statement.cost_of_sales.total, 70);
  assert.equal(pay.income_statement.net_profit, 430);
  assert.ok(pay.balance_sheet.balanced, `balance sheet off by ${pay.balance_sheet.difference}`);
  assert.equal(pay.balance_sheet.total_assets, 1700);
  assert.equal(pay.balance_sheet.equity.lines.find((l) => l.name === "Retained earnings brought forward").amount, 200);
  assert.equal(pay.cash_flow.cash_start, 1200);
  assert.equal(pay.cash_flow.cash_end, 1700);
  assert.ok(pay.cash_flow.reconciles, `cash flow off by ${pay.cash_flow.difference}`);
  assert.equal(pay.unposted_in_period, 1);
  const st = managementAccounts(s, { company: "SETTYL", from: "2026-12-01", to: "2026-12-31" });
  assert.equal(st.currency, "NGN");
  assert.equal(st.income_statement.net_profit, 30000);
  assert.ok(st.balance_sheet.balanced && st.cash_flow.reconciles);
  const g = managementAccounts(s, { company: "GROUP", from: "2026-12-01", to: "2026-12-31" });
  assert.equal(g.currency, "USD");
  assert.equal(g.income_statement.net_profit, 450, "the recharge cancels: 500 fee − 50 rail fee");
  assert.ok(!g.income_statement.revenue.lines.some((l) => l.name === "Intercompany Service Income"));
  assert.ok(!g.balance_sheet.assets.lines.some((l) => l.name === "Intercompany Receivables"));
  assert.ok(g.balance_sheet.balanced && g.cash_flow.reconciles);
  assert.equal(g.balance_sheet.total_assets, 2700, "Stabyl Payments 1,700 + Settyl NGN 1,500,000 at 1,500");
  assert.throws(() => managementAccounts(s, { company: "NOPE" }), /Unknown company/);
});

check("management accounts: VAT on an intercompany recharge is the group's cost, not an intercompany difference; recovered VAT nets to nothing", () => {
  const L = (account_no, amt, extra = {}) => ({ account_no, debit: amt > 0 ? amt : 0, credit: amt < 0 ? -amt : 0, ...extra });
  const J = (...documents) => ({ value_date: "2026-12-07", status: "posted", documents });
  const base = { rates: { USD: 1, NGN: 1500 }, openings: {} };
  // Settyl charges NGN 32,250 with 7.5% VAT carved out (30,000 + 2,250); Stabyl Payments books USD 21.50 gross
  const charged = J(
    { company: "SETTYL", lines: [L("13011", 32250), L("40510", -30000, { tax_base: true, tax_code: "NG-VAT7.5", tax_lcy: 2250 }), L("20160", -2250, { tax_of: 20000 })] },
    { company: "STABYL-PAY", lines: [L("50150", 21.5), L("13014", -21.5)] },
  );
  const g = managementAccounts({ ...base, journals: [charged] }, { company: "GROUP", from: "2026-12-01", to: "2026-12-31" });
  assert.ok(!g.balance_sheet.equity.lines.some((l) => /intercompany difference|rounding/i.test(l.name)), JSON.stringify(g.balance_sheet.equity.lines));
  assert.equal(g.income_statement.cost_of_sales.total, 1.5, "the VAT, NGN 2,250 at 1,500, is the group's cost");
  assert.deepEqual(g.income_statement.cost_of_sales.lines.map((l) => [l.name, l.amount, l.accounts.map((a) => a.account_no)]), [["Irrecoverable VAT on Intercompany Recharges", 1.5, ["IC-VAT"]]], "on its own line, not on 50150");
  assert.equal(g.income_statement.net_profit, -1.5);
  assert.ok(!g.income_statement.revenue.lines.length, "the income is eliminated");
  assert.ok(g.balance_sheet.balanced && g.cash_flow.reconciles);
  // The payer recovers it (input VAT on its cost): nothing left as cost
  const recovered = J(
    { company: "SETTYL", lines: [L("13011", 32250), L("40510", -30000, { tax_base: true, tax_lcy: 2250 }), L("20160", -2250, { tax_of: 20000 })] },
    { company: "STABYL-PAY", lines: [L("50150", 20, { tax_base: true, tax_lcy: 1.5 }), L("11950", 1.5, { tax_of: 10000 }), L("13014", -21.5)] },
  );
  const r = managementAccounts({ ...base, journals: [recovered] }, { company: "GROUP", from: "2026-12-01", to: "2026-12-31" });
  assert.equal(r.income_statement.net_profit, 0);
  assert.ok(!r.balance_sheet.equity.lines.some((l) => /intercompany difference|rounding/i.test(l.name)));
  assert.ok(r.balance_sheet.balanced);
});

check("management accounts: an intercompany balance booked in NGN by a USD company eliminates at the closing rate; the remeasurement (and its revaluation) is unrealised FX", () => {
  const L = (account_no, amt, extra = {}) => ({ account_no, debit: amt > 0 ? amt : 0, credit: amt < 0 ? -amt : 0, ...extra });
  const base = { rates: { USD: 1, NGN: 1500 }, openings: {} };
  // Settyl pays NGN 1,435,000 for Stabyl Payments, which books its 13013 at the deal rate (1435: USD 1,000)
  const p2 = { value_date: "2026-11-17", status: "posted", event_type: "otc.prefunded_funding", documents: [
    { company: "SETTYL", lines: [L("13012", 1435000, { currency: "NGN", amount_fcy: 1435000 }), L("10131", -1435000, { currency: "NGN", amount_fcy: 1435000 })] },
    { company: "STABYL-PAY", lines: [L("11010", 1000), L("13013", -1000, { currency: "NGN", amount_fcy: 1435000 })] },
  ] };
  // and revalues it at month-end (LCY only)
  const reval = { value_date: "2026-11-30", status: "posted", event_type: "fx.revaluation", documents: [
    { company: "STABYL-PAY", lines: [L("13013", 20, { currency: "USD", amount_fcy: 20 }), L("79020", -20, { currency: "USD", amount_fcy: 20 })] },
  ] };
  const g = managementAccounts({ ...base, journals: [p2, reval] }, { company: "GROUP", from: "2026-11-01", to: "2026-11-30" });
  assert.equal(g.ic_difference, 0);
  assert.ok(!g.balance_sheet.equity.lines.some((l) => /intercompany difference|rounding/i.test(l.name)), JSON.stringify(g.balance_sheet.equity.lines));
  assert.equal(g.income_statement.net_profit, 43.33, "USD 1,000 booked against NGN 1,435,000 at 1,500 (956.67): a 43.33 gain, the revaluation replaced");
  assert.ok(g.balance_sheet.balanced && g.cash_flow.reconciles);
  // Each entity's own view keeps its books as posted
  assert.equal(managementAccounts({ ...base, journals: [p2, reval] }, { company: "STABYL-PAY", from: "2026-11-01", to: "2026-11-30" }).income_statement.net_profit, 20);
});

// ── Tax framework ────────────────────────────────────────────────────────────────────────────
console.log("\nTax");
const carve = (amount, rate) => Math.round(((amount * rate) / (1 + rate) + Number.EPSILON) * 100) / 100;
const mj = (company, lines) => build("manual.journal", { company, product: "OTC", narration: "tax test", lines });
const OTC_DIMS = { PRODUCT: "OTC", CORRIDOR: "NGN-USD", ROUTE: "A" };
const hst = () => mj("STABYL-PAY", [
  { account_no: "10220", debit: 113, currency: "USD", dims: { HOLDER: "OWN" } },
  { account_no: "40120", credit: 113, currency: "USD", dims: OTC_DIMS, tax_code: "CA-HST13" },
]);
// A default switched to a taxable code for one test, as the advisors' matrix will switch them
const withDefault = (company, account, code, fn) => {
  const was = TAX_DEFAULTS[company][account];
  TAX_DEFAULTS[company][account] = code;
  try {
    return fn();
  } finally {
    TAX_DEFAULTS[company][account] = was;
  }
};
const postedJ = (j, id, value_date = "2026-12-09") => ({ ...j, id, status: "posted", value_date, event_type: j.rule.code, documents: j.documents });

check("tax codes: every company has a list, its accounts are in that company, every revenue account has a valid default", () => {
  for (const c of COMPANIES) {
    assert.ok(taxCodesFor(c.id).length, `${c.id} has no tax codes`);
    for (const t of taxCodesFor(c.id)) {
      for (const no of [t.payable, t.receivable]) assert.ok(ACCOUNTS.find((a) => a.no === no)?.companies.includes(c.id), `${t.code}: ${no} is not in ${c.id}`);
      assert.ok(t.jurisdiction.length <= 10, `${t.code}: BC's Tax Jurisdiction code is Code[10]`);
    }
    for (const a of ACCOUNTS.filter((x) => x.type === "Posting" && x.category === "revenue" && x.companies.includes(c.id)))
      assert.ok(taxCodeOf(c.id, TAX_DEFAULTS[c.id][a.no]), `${c.id} ${a.no} has no valid default tax code`);
  }
});

check("tax carve-out: USD 113.00 at CA-HST13 is 100.00 to 40120 and 13.00 to 20150, the document balanced to the cent", () => {
  const j = hst();
  assert.deepEqual(j.errors, []);
  const d = j.documents[0];
  assert.equal(line(d, "40120").credit, 100);
  assert.equal(line(d, "40120").amount_fcy, 100);
  assert.equal(line(d, "40120").tax_code, "CA-HST13");
  assert.equal(line(d, "40120").tax_direction, "output");
  assert.equal(line(d, "20150").credit, 13);
  assert.equal(line(d, "20150").tax_of, line(d, "40120").line_no);
  assert.equal(line(d, "10220").debit, 113, "the cash line is unchanged");
  assert.equal(d.totals.debit, d.totals.credit);
  assert.ok(!line(d, "79030"), "no rounding line");
});

check("tax carve-out: Settyl's NGN service fee (C5) at NG-VAT7.5, and a foreign-currency line taxed at the line's rate", () => {
  const j = withDefault("SETTYL", "40510", "NG-VAT7.5", () => build("otc.settlement_service_fee", RULES.find((r) => r.code === "otc.settlement_service_fee").sample));
  assert.deepEqual(j.errors, []);
  const st = j.documents.find((x) => x.company === "SETTYL");
  const gross = line(st, "40510").amount_fcy + line(st, "20160").amount_fcy;
  assert.equal(line(st, "20160").amount_fcy, carve(gross, 0.075));
  assert.equal(st.totals.debit, st.totals.credit);
  assert.ok(!line(j.documents.find((x) => x.company === "STABYL-PAY"), "11950"), "no input tax without a purchase code on 50150");
  // NGN revenue in Stabyl Payments (USD LCY) at CA-GST5: the tax line is in NGN at the same rate
  const f = mj("STABYL-PAY", [
    { account_no: "10210", debit: 107500, currency: "NGN", dims: { HOLDER: "OWN" } },
    { account_no: "40120", credit: 107500, currency: "NGN", dims: OTC_DIMS, tax_code: "CA-GST5" },
  ]);
  assert.deepEqual(f.errors, []);
  const d = f.documents[0];
  const lcy = line(d, "10210").debit;
  assert.equal(line(d, "20150").currency, "NGN");
  assert.equal(line(d, "20150").amount_fcy, carve(107500, 0.05));
  assert.equal(line(d, "20150").credit, carve(lcy, 0.05));
  assert.equal(line(d, "20150").exchange_rate, line(d, "40120").exchange_rate);
  assert.equal(d.totals.debit, d.totals.credit);
});

check("tax codes on lines: the exempt default only tags, null switches it off, a code from another company is refused", () => {
  const c5 = build("otc.settlement_service_fee", RULES.find((r) => r.code === "otc.settlement_service_fee").sample);
  const st = c5.documents.find((x) => x.company === "SETTYL");
  assert.equal(line(st, "40510").tax_code, "NG-EXEMPT");
  assert.ok(!line(st, "20160"), "exempt: no tax line");
  const off = mj("STABYL-PAY", [
    { account_no: "10220", debit: 50, currency: "USD", dims: { HOLDER: "OWN" } },
    { account_no: "40120", credit: 50, currency: "USD", dims: OTC_DIMS, tax_code: null },
  ]);
  assert.equal(line(off.documents[0], "40120").tax_code, undefined);
  const wrong = mj("STABYL-PAY", [
    { account_no: "10220", debit: 50, currency: "USD", dims: { HOLDER: "OWN" } },
    { account_no: "40120", credit: 50, currency: "USD", dims: OTC_DIMS, tax_code: "NG-VAT7.5" },
  ]);
  assert.ok(wrong.errors.some((e) => /NG-VAT7\.5 is not one of Stabyl Payments/.test(e)), wrong.errors.join("; "));
  // WHT: checked against the gross it names, and only on a WHT account
  const wht = (account, amount) => mj("SETTYL", [
    { account_no: "13011", debit: 10000, currency: "NGN" },
    { account_no: "10131", credit: 10000 - amount, currency: "NGN", dims: { HOLDER: "OWN" } },
    { account_no: account, credit: amount, currency: "NGN", tax_code: "NG-WHT5", wht_base: 10000 },
  ]);
  assert.deepEqual(wht("20170", 500).errors, []);
  assert.ok(wht("20170", 600).errors.some((e) => /NG-WHT5 on 10000 is 500, not 600/.test(e)));
  assert.ok(wht("20110", 500).errors.some((e) => /NG-WHT5 lines post to 20170 or 11970/.test(e)));
});

check("default tax codes (Tax page): a setting overrides the built-in default for the journals built after it, null leaves an account untaxed, reset goes back", () => {
  const st = { settings: {} };
  const fee = (taxDefaults) => buildJournal({ event_type: "manual.journal", external_id: "T", value_date: "2026-12-09", payload: { company: "STABYL-PAY", product: "OTC", narration: "tax test", lines: [{ account_no: "10220", debit: 113, currency: "USD", dims: { HOLDER: "OWN" } }, { account_no: "40120", credit: 113, currency: "USD", dims: OTC_DIMS }] } }, { ...ctx, taxDefaults }).documents[0];
  assert.equal(line(fee(taxDefaultsOf(st)), "40120").tax_code, "CA-EXEMPT", "no setting: the built-in default");
  const out = setTaxDefaults(st, { company: "STABYL-PAY", changes: [{ account_no: "40120", tax_code: "CA-HST13" }, { account_no: "50150", tax_code: "CA-GST5" }], note: "matrix v1" }, "tester");
  assert.deepEqual(out.changed.sort(), ["40120", "50150"]);
  assert.equal(out.accounts.find((a) => a.account_no === "40120").source, "setting");
  assert.equal(out.accounts.find((a) => a.account_no === "40120").built_in, "CA-EXEMPT");
  const d = fee(taxDefaultsOf(st));
  assert.equal(line(d, "40120").amount_fcy, 100);
  assert.equal(line(d, "20150").amount_fcy, 13);
  assert.equal(st.settings.taxDefaultsHistory.length, 2);
  assert.deepEqual([st.settings.taxDefaultsHistory[0].from, st.settings.taxDefaultsHistory[0].to, st.settings.taxDefaultsHistory[0].by, st.settings.taxDefaultsHistory[0].note], ["CA-EXEMPT", "CA-HST13", "tester", "matrix v1"]);
  assert.equal(TAX_DEFAULTS["STABYL-PAY"]["40120"], "CA-EXEMPT", "the built-in table is not changed");
  // A rule line's own tax_code still wins over the setting
  assert.ok(!line(mj("STABYL-PAY", [{ account_no: "10220", debit: 50, currency: "USD", dims: { HOLDER: "OWN" } }, { account_no: "40120", credit: 50, currency: "USD", dims: OTC_DIMS, tax_code: null }]).documents[0], "20150"));
  // null: no default at all
  setTaxDefaults(st, { company: "STABYL-PAY", changes: [{ account_no: "40120", tax_code: null }] }, "tester");
  assert.equal(line(fee(taxDefaultsOf(st)), "40120").tax_code, undefined);
  assert.equal(taxDefaultsView(st, "STABYL-PAY").accounts.find((a) => a.account_no === "40120").tax_code, null);
  // reset, and a change back to the built-in code, leave no setting
  setTaxDefaults(st, { company: "STABYL-PAY", changes: [{ account_no: "40120", reset: true }, { account_no: "50150", tax_code: null }] }, "tester");
  assert.ok(!st.settings.taxDefaults?.["STABYL-PAY"], "nothing left to store");
  assert.equal(line(fee(taxDefaultsOf(st)), "40120").tax_code, "CA-EXEMPT");
  // A change that changes nothing isn't in the history
  const n = st.settings.taxDefaultsHistory.length;
  assert.deepEqual(setTaxDefaults(st, { company: "STABYL-PAY", changes: [{ account_no: "40120", tax_code: "CA-EXEMPT" }] }, "tester").changed, []);
  assert.equal(st.settings.taxDefaultsHistory.length, n);
  // Refused: another company's code, a WHT code, a balance sheet account, an unknown company
  const refused = (body, re) => assert.throws(() => setTaxDefaults(st, body, "tester"), (e) => e.status === 400 && re.test(e.message));
  refused({ company: "STABYL-PAY", changes: [{ account_no: "40120", tax_code: "NG-VAT7.5" }] }, /not one of Stabyl Payments/);
  refused({ company: "SETTYL", changes: [{ account_no: "40510", tax_code: "NG-WHT5" }] }, /WHT code/);
  refused({ company: "STABYL-PAY", changes: [{ account_no: "10220", tax_code: "CA-HST13" }] }, /revenue or expense posting account/);
  refused({ company: "GROUP", changes: [{ account_no: "40120", tax_code: "CA-HST13" }] }, /company must be one of/);
  refused({ company: "STABYL-PAY", changes: [] }, /changes must be a list/);
});

check("BC request: with BC_SEND_TAX the tax line folds into its base line (gross or net) with tax area, group and Sale; off, it goes as a plain line", () => {
  const j = { ...hst(), id: "J1", external_id: "T", value_date: "2026-12-09", event_type: "manual.journal" };
  const sent = () => buildBcRequest(j, { tenant: "t" }).body.requests.filter((r) => r.url.endsWith("/journalLines")).map((r) => r.body);
  const saved = { sendTax: bcConfig.sendTax, taxAmountBasis: bcConfig.taxAmountBasis };
  try {
    bcConfig.sendTax = false;
    let lines = sent();
    assert.equal(lines.length, 3);
    assert.ok(lines.every((l) => !l.taxAreaCode && !l.genPostingType));
    bcConfig.sendTax = true;
    bcConfig.taxAmountBasis = "gross";
    lines = sent();
    assert.equal(lines.length, 2, "the 20150 tax line isn't sent: BC posts it");
    const rev = lines.find((l) => l.accountNumber === "40120");
    assert.equal(rev.amount, -113);
    assert.equal(rev.amountLCY, -113);
    assert.equal(rev.taxAreaCode, "CA-HST13");
    assert.equal(rev.taxGroupCode, "CA-HST13");
    assert.equal(rev.taxLiable, true);
    assert.equal(rev.genPostingType, "Sale");
    assert.ok(!lines.find((l) => l.accountNumber === "10220").taxAreaCode, "untagged lines carry no tax fields");
    bcConfig.taxAmountBasis = "net";
    assert.equal(sent().find((l) => l.accountNumber === "40120").amount, -100);
  } finally {
    Object.assign(bcConfig, saved);
  }
});

check("simulated posting refuses a tax line that no longer matches its base at the code's rate", () => {
  const j = { ...hst(), id: "J1", value_date: "2026-12-09", event_type: "manual.journal" };
  const state = () => ({ settings: { allowPostingFrom: "2026-01-01", allowPostingTo: "2026-12-31" }, seq: { gl: { "STABYL-PAY": 0, SETTYL: 0, "STABYL-INC": 0 } } });
  assert.equal(simulatePost(j, state()).ok, true);
  const bad = { ...j, documents: structuredClone(j.documents) };
  const t = bad.documents[0].lines.find((l) => l.account_no === "20150");
  t.credit += 1;
  bad.documents[0].lines.find((l) => l.account_no === "10220").debit += 1;
  const res = simulatePost(bad, state());
  assert.equal(res.ok, false);
  assert.equal(res.body.error.code, "Stabyl_TaxMismatch");
});

check("tax report: supplies, output tax, exempt supplies and WHT by code, in LCY and (Stabyl Payments) CAD", () => {
  const vat = withDefault("SETTYL", "40510", "NG-VAT7.5", () => build("otc.settlement_service_fee", RULES.find((r) => r.code === "otc.settlement_service_fee").sample));
  const ac = build("otc.agent_commission_paid", { trade_id: "STB-1", agent_id: "AG-001", amount_ngn: 10000, wht_pct: 5 });
  const s = { rates: DEFAULT_RATES, rateHistory: { "2026-12-09": { ...DEFAULT_RATES, CAD: 1.4 } }, journals: [postedJ(hst(), "J1"), postedJ(vat, "J2"), postedJ(ac, "J3"), { ...postedJ(hst(), "J4"), status: "draft" }] };
  const sp = taxReport(s, { company: "STABYL-PAY", from: "2026-12-01", to: "2026-12-31" });
  const h = sp.codes.find((c) => c.code === "CA-HST13");
  assert.deepEqual([h.lcy.supplies, h.lcy.output_tax], [100, 13]);
  assert.deepEqual([h.cad.supplies, h.cad.output_tax], [140, 18.2], "CAD at the posting date's rate");
  assert.equal(sp.totals.lcy.taxable_supplies, 100);
  assert.equal(sp.totals.lcy.net_tax_payable, 13);
  assert.equal(sp.unposted, 1);
  const st = taxReport(s, { company: "SETTYL", from: "2026-12-01", to: "2026-12-31" });
  const v = st.codes.find((c) => c.code === "NG-VAT7.5");
  assert.equal(v.lcy.output_tax, carve(v.lcy.supplies + v.lcy.output_tax, 0.075));
  const w = st.codes.find((c) => c.code === "NG-WHT5");
  assert.deepEqual([w.lcy.wht_deducted, w.lcy.wht_base], [500, 10000]);
  assert.equal(st.totals.lcy.wht_deducted, 500);
  assert.equal(st.return_currency, null);
  assert.throws(() => taxReport(s, { company: "NOPE" }), /company must be/);
});

check("tax.lines control: clean when every tax line holds; flags drift and a line on a tax account without a tax code", () => {
  const untagged = mj("SETTYL", [
    { account_no: "13011", debit: 7500, currency: "NGN" },
    { account_no: "20160", credit: 7500, currency: "NGN" },
  ]);
  const base = { statements: [], settings: {}, rates: DEFAULT_RATES };
  const clean = ctl.runOne({ ...base, journals: [postedJ(hst(), "J1")] }, "tax.lines", { asOf: "2026-12-31" });
  assert.equal(clean.pass, true, JSON.stringify(clean.rows));
  const h2 = hst();
  const drifted = postedJ({ ...h2, documents: structuredClone(h2.documents) }, "J2");
  drifted.documents[0].lines.find((l) => l.account_no === "20150").credit = 14;
  const out = ctl.runOne({ ...base, journals: [drifted, postedJ(untagged, "J3")] }, "tax.lines", { asOf: "2026-12-31" });
  assert.equal(out.pass, false);
  assert.deepEqual(out.rows.map((r) => r.kind).sort(), ["rate", "untagged"]);
  assert.equal(ctl.runOne({ ...base, journals: [postedJ(hst(), "J1", "2026-11-09")] }, "tax.lines", { asOf: "2026-12-31" }).rows.length, 0, "only the month of as_of");
});

console.log("\nShared costs and transfer pricing (report §14)");

// Journals as the service stores them, each at its own value date (and so its own rules: a C4 in 2027
// takes the settlement fee)
const at = (event_type, payload, value_date, id, charges = null) => {
  const j = buildJournal({ event_type, external_id: id, value_date, payload }, { ...ctx, charges });
  assert.deepEqual(j.errors, [], `${event_type} ${value_date}`);
  return { id, status: "posted", value_date, event_type, payload, documents: j.documents, memoOnly: j.memoOnly, history: [] };
};
const docOf = (j, c) => j.documents.find((d) => d.company === c);
const sumLines = (j, c, acct) => r2t(docOf(j, c).lines.filter((l) => l.account_no === acct).reduce((t, l) => t + l.amount_fcy, 0));
const r2t = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

check("facility booked once (P0): P1 earmarks and posts nothing; P5 releases, and repays 25010 only when repaid_to_kongapay", () => {
  const p0 = at("otc.facility_disbursed", { amount_ngn: 2000000000 }, "2026-11-01", "J1");
  assert.deepEqual([line(docOf(p0, "SETTYL"), "10131").debit, line(docOf(p0, "SETTYL"), "25010").credit], [2000000000, 2000000000]);
  assert.equal(tp.facilityShortfall([p0], {}, 2000000000), 0, "nothing missing once P0 is in");
  assert.equal(tp.facilityShortfall([], { SETTYL: { 25010: -500000000 } }, 2000000000), 1500000000, "P0 proposes what 25010 is missing (an opening balance counts)");
  const p1 = build("otc.facility_drawdown", { amount_ngn: 600000000, trade_id: T });
  assert.deepEqual([p1.errors, p1.memoOnly, p1.documents.length], [[], true, 0]);
  const release = build("otc.facility_repaid", { amount_ngn: 600000000 });
  assert.equal(release.memoOnly, true, "a release with no interest posts nothing");
  const withInterest = build("otc.facility_repaid", { amount_ngn: 600000000, interest_ngn: 1000 });
  assert.deepEqual(docOf(withInterest, "SETTYL").lines.map((l) => l.account_no), ["25020", "10131"], "interest paid only: the loan stays on 25010");
  const repaid = build("otc.facility_repaid", { amount_ngn: 600000000, interest_ngn: 1000, repaid_to_kongapay: true });
  assert.equal(line(docOf(repaid, "SETTYL"), "25010").debit, 600000000);
  assert.match(build("otc.facility_disbursed", { amount_ngn: 0 }).errors[0], /already holds the whole facility/);
});

check("idle interest (P6I): the facility outstanding less what trades use that day; NGN 1.4B idle at 27% is 1,035,616.44 a day; Nov–Dec catch-up 90,246,575.34", () => {
  const p0 = at("otc.facility_disbursed", { amount_ngn: 2000000000 }, "2026-11-01", "J1");
  const p6 = at("otc.facility_interest", { trade_id: T, principal_ngn: 600000000, days: 2, corridor: "NGN-USD" }, "2026-12-09", "J2");
  assert.deepEqual(tp.idleOn([p0, p6], {}, "2026-12-10"), { outstanding: 2000000000, applied: 600000000, idle: 1400000000 }, "P6 for 2 days covers 9 and 10 Dec");
  assert.equal(tp.idleOn([p0, p6], {}, "2026-12-11").idle, 2000000000);
  assert.equal(tp.idleOn([p0], {}, "2026-10-31").outstanding, 0, "nothing before the disbursement");
  const one = build("otc.facility_idle_interest", { outstanding_ngn: 2000000000, applied_ngn: 600000000 });
  assert.equal(line(docOf(one, "SETTYL"), "70110").debit, 1035616.44);
  assert.equal(line(docOf(one, "SETTYL"), "70110").dims.ROUTE, undefined, "no route: it belongs to no trade");
  const span = tp.idleSpan([p0], {}, "2026-12-31", 61);
  assert.equal(span.idle_ngn_days, 2000000000 * 61);
  const catchUp = build("otc.facility_idle_interest", { catch_up: true, days: 61, outstanding_ngn: 2000000000, idle_ngn_days: span.idle_ngn_days }, "2026-12-31");
  assert.equal(line(docOf(catchUp, "SETTYL"), "70110").debit, 90246575.34);
  // Less the applied interest already booked: the days a trade used 600M accrue on 1.4B only
  const less = tp.idleSpan([p0, p6], {}, "2026-12-31", 61);
  assert.equal(less.idle_ngn_days, 2000000000 * 61 - 600000000 * 2);
  const done = tp.idleDaysAccrued([at("otc.facility_idle_interest", { outstanding_ngn: 2000000000, days: 3, catch_up: true }, "2026-12-03", "J3")]);
  assert.deepEqual([...done].sort(), ["2026-12-01", "2026-12-02", "2026-12-03"], "a catch-up's days end on its value date");
  assert.match(build("otc.facility_idle_interest", { outstanding_ngn: 1000, applied_ngn: 1000 }).errors[0], /No idle interest/);
});

check("P7: applied interest by route, idle interest unattributed and handling with its markup, all at cost; interest grossed up for 12.5% Canadian withholding (90,246,575.34 → 103,138,943.25)", () => {
  const j = build("otc.cost_of_funds_recharge", { period: "2026-12", idle_interest_ngn: 90246575.34 }, "2026-12-31");
  assert.deepEqual(j.errors, []);
  const st = docOf(j, "SETTYL"), sp = docOf(j, SP_ID);
  assert.equal(sumLines(j, SP_ID, "50160"), 103138943.25);
  assert.equal(line(st, "11970").amount_fcy, 12892367.91, "the tax, Settyl's WHT receivable");
  assert.equal(line(st, "11970").tax_code, "CA-WHT12.5");
  assert.equal(line(st, "13012").amount_fcy, 90246575.34, "Settyl receives the interest in full");
  assert.equal(line(sp, "13013").amount_fcy, 90246575.34, "both sides of the intercompany agree");
  assert.equal(line(sp, "20180").tax_code, "CA-NR12.5");
  assert.equal(line(sp, "50160").unattributed, true);
  assert.equal(st.totals.debit, st.totals.credit);
  assert.equal(sp.totals.debit, sp.totals.credit);
  assert.equal(consolidationAccountOf("SETTYL", "40520"), IC_RECHARGE_ELIMINATION);
  // Three lines, the handling not grossed up
  const three = build("otc.cost_of_funds_recharge", { allocations: [{ route: "A", corridor: "NGN-USD", interest_ngn: 8750 }], idle_interest_ngn: 875, handling_cost_ngn: 1000, handling_markup_pct: 5 });
  assert.deepEqual(docOf(three, SP_ID).lines.filter((l) => l.account_no === "50160").map((l) => [l.amount_fcy, l.dims.ROUTE || null]), [[10000, "A"], [1000, null], [1050, null]]);
  // Proposal from the ledger: the month's P6 by the route of its trade's payout (P2), and its P6I
  const p2 = { id: "J1", status: "posted", value_date: "2026-12-01", event_type: "otc.prefunded_funding", payload: { trade_id: T, route: "B-DIRECT", corridor: "NGN-USD" }, documents: [] };
  const p6 = at("otc.facility_interest", { trade_id: T, principal_ngn: 365000, corridor: "NGN-USD" }, "2026-12-01", "J2");
  const p6i = at("otc.facility_idle_interest", { outstanding_ngn: 365000, applied_ngn: 0 }, "2026-12-02", "J3");
  assert.deepEqual(tp.costOfFundsProposal([p2, p6, p6i], "2026-12"), { period: "2026-12", allocations: [{ route: "B-DIRECT", corridor: "NGN-USD", interest_ngn: 270 }], interest_ngn: 270, idle_interest_ngn: 270 });
  assert.match(build("otc.cost_of_funds_recharge", { period: "2026-12", interest_ngn: 1, markup_pct: 5, route: "A", corridor: "NGN-USD" }).warnings.join(" "), /markup_pct is no longer used/);
});

check("settlement fee at C4 from its start date: a share of the margin to Settyl (40510 / 50150), none on a zero margin; the client-funds test still passes; C5 is refused for those months", () => {
  const c4 = build("otc.margin_remitted", { amount_ngn: 108450.75, corridor: "NGN-USD", route: "B-DIRECT" }, "2027-01-05");
  assert.deepEqual(c4.errors, []);
  const st = docOf(c4, "SETTYL"), sp = docOf(c4, SP_ID);
  assert.equal(line(st, "40510").amount_fcy, 10845.08, "10% (the indicative fee) of the margin");
  assert.equal(line(st, "10130").amount_fcy, 108450.75, "the whole margin leaves client money");
  assert.equal(line(st, "10131").amount_fcy, 10845.08, "Settyl's fee to its own funds");
  assert.deepEqual([line(sp, "10210").amount_fcy, line(sp, "50150").amount_fcy, line(sp, "50150").dims.ROUTE], [97605.67, 10845.08, "B-DIRECT"]);
  assert.equal(line(sp, "13013").amount_fcy, line(st, "13012").amount_fcy, "intercompany agrees");
  const before = build("otc.margin_remitted", { amount_ngn: 108450.75, corridor: "NGN-USD", route: "B-DIRECT" }, "2026-12-31");
  assert.equal(line(docOf(before, "SETTYL"), "40510"), undefined, "no fee before the schedule starts");
  const zero = build("otc.margin_remitted", { amount_ngn: 0.01, corridor: "NGN-USD", route: "A", fee_pct: 0 }, "2027-01-05");
  assert.equal(line(docOf(zero, "SETTYL"), "40510"), undefined);
  assert.match(build("otc.margin_remitted", { amount_ngn: 1000, corridor: "NGN-USD" }, "2027-01-05").errors[0], /route is required/);
  // fee_pct from the budget: 12m × 1.08 ÷ 129.6m expected margin = 10%
  const charges = { settlementFeeSchedule: [{ from: "2027-01-01", fee_pct: null, markup_pct: 8, budget_cost_ngn: 12000000, expected_margin_ngn: 129600000 }] };
  const byBudget = buildJournal({ event_type: "otc.margin_remitted", external_id: "T", value_date: "2027-02-01", payload: { amount_ngn: 1000, corridor: "NGN-USD", route: "A" } }, { ...ctx, charges });
  assert.equal(line(docOf(byBudget, "SETTYL"), "40510").amount_fcy, 100);
  assert.match(build("otc.settlement_service_fee", { period: "2027-01", amount_ngn: 1000, route: "A", corridor: "NGN-USD" }, "2027-01-31").errors[0], /there is no monthly C5 for 2027-01/);
  assert.deepEqual(build("otc.settlement_service_fee", { period: "2026-12", amount_ngn: 1000, route: "A", corridor: "NGN-USD" }, "2026-12-31").errors, [], "December 2026 still has its C5");
});

check("C5T true-up: up when the fees fall short of the cost base + markup, down when they exceed it; the proposal reads Settyl's ledger", () => {
  const up = build("otc.settlement_fee_true_up", { year: "2027", cost_base_ngn: 10000000, imported_ngn: 500000, fees_charged_ngn: 9000000, markup_pct: 8, route: "A", corridor: "NGN-USD" }, "2027-12-31");
  assert.deepEqual(up.errors, []);
  assert.equal(line(docOf(up, "SETTYL"), "40510").credit > 0, true);
  assert.equal(line(docOf(up, "SETTYL"), "40510").amount_fcy, 2300000, "10m × 1.08 + 0.5m − 9m");
  const down = build("otc.settlement_fee_true_up", { year: "2027", cost_base_ngn: 1000000, fees_charged_ngn: 2000000, markup_pct: 8, allocations: [{ route: "A", corridor: "NGN-USD", principal_ngn: 1 }, { route: "B-DIRECT", corridor: "NGN-USD", principal_ngn: 3 }] }, "2027-12-31");
  assert.deepEqual(down.errors, []);
  assert.deepEqual(docOf(down, SP_ID).lines.filter((l) => l.account_no === "50150").map((l) => [l.amount_fcy, l.credit > 0]), [[230000, true], [690000, true]], "920,000 credited back, split by the year's fees");
  assert.equal(line(docOf(down, SP_ID), "13013").debit > 0, true);
  // The proposal: Settyl's expense accounts less pass-throughs, interest and group charges; fees from C4 / C5
  const c4 = at("otc.margin_remitted", { amount_ngn: 100000, corridor: "NGN-USD", route: "A" }, "2027-01-05", "J1");
  const cost = at("manual.journal", { company: "SETTYL", product: "OTC", narration: "Settyl payroll", lines: [{ account_no: "61010", debit: 0.01, currency: "USD", dims: { PRODUCT: "OTC", CORRIDOR: "NGN-USD" } }, { account_no: "13016", credit: 0.01, currency: "USD", ic_partner: "STABYL-INC" }] }, "2027-03-31", "J2");
  const x = tp.trueUpProposal([c4, cost], "2027");
  assert.deepEqual([x.fees_charged_ngn, x.cost_base_ngn, x.allocations], [10000, 0, [{ route: "A", corridor: "NGN-USD", principal_ngn: 10000 }]]);
  assert.equal(x.imported_ngn, line(docOf(cost, "SETTYL"), "61010").debit, "61010 at cost, outside the marked-up base");
});

check("shared costs (ICR) by pool and key: Settyl's share is an imported service, 10% WHT and 7.5% self-accounted VAT; OWNER costs stay with the parent; the group eliminates every pair", () => {
  const j = build("ic.shared_cost_recharge", { period: "2026-12", pool: "TECH", amount_usd: 2500, markup_pct: 5, recipients: { "STABYL-PAY": 70, SETTYL: 30 } });
  assert.deepEqual(j.errors, []);
  const inc = docOf(j, "STABYL-INC"), st = docOf(j, "SETTYL"), sp = docOf(j, SP_ID);
  assert.equal(sumLines(j, "STABYL-INC", "40530"), 2625);
  assert.deepEqual([line(sp, "61010").amount_fcy, line(st, "61010").amount_fcy], [1837.5, 787.5]);
  assert.deepEqual([line(st, "13016").amount_fcy, line(inc, "13013").amount_fcy, line(inc, "11975").amount_fcy], [708.75, 708.75, 78.75], "net of the 10% WHT on both sides");
  assert.equal(line(st, "20170").tax_code, "NG-WHT10");
  assert.deepEqual([line(st, "11960").tax_code, line(st, "20165").tax_code, line(st, "11960").amount_fcy], ["NG-IMPVAT", "NG-IMPVAT", line(st, "20165").amount_fcy]);
  assert.equal(st.totals.debit, st.totals.credit);
  // The key from the console's pool, dated by month
  const charges = { sharedCostPools: [{ pool: "TECH", from: "2026-01", key: "users", shares: { "STABYL-PAY": 1 }, markup_pct: 5 }, { pool: "TECH", from: "2026-12", key: "users", shares: { "STABYL-PAY": 3, SETTYL: 1 }, markup_pct: 5 }] };
  const keyed = (period) => buildJournal({ event_type: "ic.shared_cost_recharge", external_id: "T", value_date: "2026-12-09", payload: { period, pool: "TECH", amount_usd: 1000 } }, { ...ctx, charges });
  assert.equal(keyed("2026-11").documents.length, 2, "November's key: all to Stabyl Payments");
  assert.deepEqual(docOf(keyed("2026-12"), "SETTYL") && line(docOf(keyed("2026-12"), "SETTYL"), "61010").amount_fcy, 262.5, "December's: a quarter to Settyl");
  assert.match(build("ic.shared_cost_recharge", { period: "2026-12", pool: "OWNER", amount_usd: 100 }).errors[0], /stay with Stabyl, Inc/);
  // Tax report: Settyl's WHT deducted and self-accounted VAT (output and input, net nil)
  const r = taxReport({ rates: DEFAULT_RATES, journals: [postedJ(j, "J1")] }, { company: "SETTYL", from: "2026-12-01", to: "2026-12-31" });
  const v = r.codes.find((c) => c.code === "NG-IMPVAT");
  assert.equal(v.lcy.output_tax, v.lcy.input_tax);
  assert.equal(r.codes.find((c) => c.code === "NG-WHT10").lcy.wht_deducted, line(st, "20170").credit);
  // Group: Settyl / Inc eliminate on 13093, the recharge on 49900
  const net = {};
  for (const d of j.documents) for (const l of d.lines) {
    const to = consolidationAccountOf(d.company, l.account_no);
    net[to] = (net[to] || 0) + (l.debit - l.credit) / (companyById(d.company).lcy === "NGN" ? DEFAULT_RATES.NGN : 1);
  }
  for (const a of ["13092", "13093"]) assert.ok(Math.abs(net[a] || 0) < 0.05, `${a} left ${net[a]}`);
});

check("NG-EXPORT: Settyl's settlement income zero-rated (0%, a taxable supply), reported apart from exempt supplies; D23 recharges Bridge's GBP cost at cost", () => {
  const tc = taxCodeOf("SETTYL", "NG-EXPORT");
  assert.deepEqual([tc.rate, tc.exempt, tc.zeroRated], [0, false, true]);
  const c5 = withDefault("SETTYL", "40510", "NG-EXPORT", () => build("otc.settlement_service_fee", RULES.find((r) => r.code === "otc.settlement_service_fee").sample));
  assert.equal(line(docOf(c5, "SETTYL"), "20160"), undefined, "no VAT carved out");
  const r = taxReport({ rates: DEFAULT_RATES, journals: [postedJ(c5, "J1", "2026-11-30")] }, { company: "SETTYL", from: "2026-11-01", to: "2026-11-30" });
  assert.deepEqual([r.totals.lcy.zero_rated_supplies, r.totals.lcy.exempt_supplies, r.totals.lcy.taxable_supplies], [1250000, 0, 1250000]);
  const state = { settings: {} };
  setTaxDefaults(state, { company: "SETTYL", changes: [{ account_no: "40510", tax_code: "NG-EXPORT" }] }, "test");
  assert.equal(taxDefaultsOf(state).SETTYL["40510"], "NG-EXPORT");
  const d23 = build("ic.bridge_cost_recharge", { period: "2026-12", fee_usd: 120, minimum_share_usd: 30 });
  assert.deepEqual(d23.errors, []);
  assert.deepEqual([line(docOf(d23, SP_ID), "50130").credit, line(docOf(d23, "STABYL-INC"), "50130").debit], [150, 150]);
});

check("fixed-cost control from the fee's start: C4s without a fee fail, P7 must recharge the month's P6 + P6I, markups outside their ranges fail, December needs its C5T; the export lists every charge by pair", () => {
  const settings = { otcCharges: { settlementFeeSchedule: [{ from: "2026-11-01", fee_pct: 10, markup_pct: 8 }], incRechargeMarkupPct: 5, costOfFundsHandlingMarkupPct: 20 } };
  const c4 = at("otc.margin_remitted", { amount_ngn: 100000, corridor: "NGN-USD", route: "A", fee_pct: 0 }, "2026-12-05", "J1");
  const p6i = at("otc.facility_idle_interest", { outstanding_ngn: 365000 }, "2026-12-02", "J2");
  const icr = at("ic.shared_cost_recharge", { period: "2026-12", amount_usd: 1000 }, "2026-12-31", "J3");
  const s = ledgerState([c4, p6i, icr], { settings: { makerChecker: true, ...settings } });
  const r = runCtl(s, "otc.fixed_cost_allocation", "2026-12-31");
  const rowOf = (start) => r.rows.find((x) => x.label.startsWith(start));
  assert.equal(r.rows.some((x) => x.label.startsWith("C5")), false, "no monthly C5 once the fee is charged at C4");
  assert.equal(rowOf("Settlement fee at C4").pass, false, "a C4 with a margin and no fee");
  assert.equal(rowOf("P7 recharges the month's interest").pass, false, "P6I accrued, nothing recharged");
  assert.match(rowOf("Markups inside").explain, /P7 handling markup 20% is outside 3–10%/);
  assert.equal(rowOf("Settlement fee true-up").pass, false, "December: C5T missing");
  assert.equal(rowOf("Stabyl, Inc. recharge").pass, true);
  const p7 = at("otc.cost_of_funds_recharge", { period: "2026-12", idle_interest_ngn: 270 }, "2026-12-31", "J4");
  const ok = runCtl(ledgerState([p6i, icr, p7], { settings: { makerChecker: true, ...settings } }), "otc.fixed_cost_allocation", "2026-12-31");
  assert.equal(ok.rows.find((x) => x.label.startsWith("P7 recharges")).pass, true);
  assert.equal(ok.rows.find((x) => x.label.startsWith("P7 cost-of-funds")).pass, true, "the idle line needs no route");
  // Export: one row per charge, by company pair
  const rows = tp.icChargesExport([c4, p7, icr, at("otc.margin_remitted", { amount_ngn: 100000, corridor: "NGN-USD", route: "A" }, "2027-01-05", "J5")], "2026");
  assert.deepEqual(rows.map((x) => [x.pair, x.type, x.amount]), [["SETTYL → STABYL-PAY", "Cost of funds (P7)", 308.57], ["STABYL-INC → STABYL-PAY", "Shared services (ICR)", 1050]], "a C4 with no fee charges nothing; 2027's C4 is in 2027's export");
  assert.match(tp.icChargesCsv(rows).split("\n")[0], /^month,pair,type/);
});

check("facility control: 25010 holds the facility (P0) less repayments; the month's P6 + P6I against KongaPay's interest charge when keyed", () => {
  const p0 = at("otc.facility_disbursed", { amount_ngn: 2000000000 }, "2026-11-01", "J1");
  const p6i = at("otc.facility_idle_interest", { outstanding_ngn: 2000000000 }, "2026-12-01", "J2");
  const s = ledgerState([p0, p6i]);
  key(s, { type: "FACILITY", source: "KONGAPAY", balance: 2000000000, interest: line(docOf(p6i, "SETTYL"), "25020").credit, interest_charged: line(docOf(p6i, "SETTYL"), "25020").credit });
  const r = runCtl(s, "otc.facility");
  assert.equal(r.rows.find((x) => x.label.startsWith("25010 holds")).pass, true);
  assert.equal(r.rows.find((x) => x.label.startsWith("Interest accrued")).pass, true);
  const short = runCtl(ledgerState([p6i]), "otc.facility");
  assert.match(short.rows.find((x) => x.label.startsWith("25010 holds")).explain, /book the disbursement \(P0/);
});

check("Augustus Schedule A from Settings: a dated waiver on incoming or outgoing rail fees; D6 on-ramps through Augustus (USDC, on-ramp + incoming fee from 10450)", () => {
  const base = AUGUSTUS_FEE_SCHEDULE[0];
  const charges = { augustusFeeSchedule: [base, { from: "2027-02-01", note: "Outgoing fees waived", railOutWaived: true }, { from: "2027-04-01", note: "Waiver ends; Fedwire repriced", railOutWaived: false, railOutUsd: { FEDWIRE: 12 } }] };
  const b = (event_type, payload, value_date) => buildJournal({ event_type, external_id: "T", value_date, payload }, { ...ctx, charges });
  const a = { route: "A", variant: "BANK", corridor: "NGN-USD" };
  assert.equal(line(b("otc.bank_payout", { usd_amount: 100, ...a }, "2027-01-15").documents[0], "50110").debit, 15, "before the waiver: $15");
  const waived = b("otc.bank_payout", { usd_amount: 100, ...a }, "2027-03-10");
  assert.ok(!line(waived.documents[0], "50110"), "waived: no fee line");
  assert.match(waived.memo.rows[0][0], /FEDWIRE outgoing fee USD 15 waived/);
  assert.equal(line(b("pro.usd_deposit", { amount_usd: 500, account: "AUGUSTUS", payment_rail: "FEDWIRE" }, "2027-03-10").documents[0], "50110").debit, 15, "incoming fees aren't waived");
  assert.equal(line(b("otc.bank_payout", { usd_amount: 100, ...a }, "2027-04-02").documents[0], "50110").debit, 12, "waiver off, the amendment's price");
  // D6 through Augustus: USDC to the DFNS wallet, the developer fee kept, Augustus's fees debited from 10450
  const d6 = buildJournal({ event_type: "pro.bridge_va_onramp", external_id: "T", value_date: "2027-03-10", payload: { client_id: "CL-1", provider: "AUGUSTUS", usd_deposited: 100000, asset: "USDC", developer_fee: 150, amount_credited: 99850, payment_rail: "FEDWIRE" } }, { ...ctx, augustusMtdUsd: 0 });
  assert.deepEqual(d6.errors, []);
  const d = d6.documents[0];
  assert.equal(d.lines.find((l) => l.account_no === "10322" && l.dims.HOLDER === "CLIENT").debit, 99850);
  assert.equal(line(d, "21110").credit, 99850);
  assert.equal(line(d, "40260").credit, 150);
  assert.equal(line(d, "50130").debit, 70, "on-ramp 7 bps of 100,000");
  assert.equal(line(d, "50110").debit, 15, "Fedwire incoming $15");
  assert.equal(line(d, "50110").tax_code, "CA-EXEMPT");
  assert.equal(line(d, "10450").credit + d.lines.filter((l) => l.account_no === "10450").slice(1).reduce((x, l) => x + l.credit, 0), 85, "both fees from Stabyl's own account");
  assert.ok(!line(d, "20120"), "nothing accrued to Bridge");
  assert.equal(sumOf(buildJournal({ event_type: "pro.bridge_va_onramp", external_id: "T", value_date: "2027-03-10", payload: { provider: "AUGUSTUS", usd_deposited: 200000, asset: "USDC", developer_fee: 0, amount_credited: 200000 } }, { ...ctx, augustusMtdUsd: 9900000 }).documents[0], "50130"), 130, "the month's conversion volume sets the tier, as for A3d");
  assert.match(build("pro.bridge_va_onramp", { provider: "AUGUSTUS", usd_deposited: 100, asset: "USDT", developer_fee: 0, amount_credited: 100 }).errors.join(" "), /USDC only/);
  assert.ok(line(build("pro.bridge_va_onramp", { usd_deposited: 23526, asset: "USDC", developer_fee: 35.29, amount_credited: 23490.71 }).documents[0], "20120"), "no provider: Bridge, as before");
  assert.match(build("pro.bridge_va_onramp", { usd_deposited: 100, asset: "USDC", payment_rail: "ACH" }).errors.join(" "), /FEDNOW only/, "Bridge's virtual accounts: FedNow only");
  assert.deepEqual(build("pro.bridge_va_onramp", { usd_deposited: 100, asset: "USDC", payment_rail: "fednow" }).errors, [], "FedNow in any case");
});

check("Augustus fees carry no GST: 50110 set to CA-GST5 for other suppliers leaves the AU3 and AU4 fees whole, tagged CA-EXEMPT", () => {
  const gst = { "STABYL-PAY": { "50110": "CA-GST5" } };
  const b = (event_type, payload, value_date) => buildJournal({ event_type, external_id: "T", value_date, payload }, { ...ctx, taxDefaults: gst }).documents[0];
  const au4 = b("augustus.fbo_account_fees", { period: "2027-06", accounts_opened: 10, accounts_open: 50 }, "2027-06-30");
  assert.equal(line(au4, "50110").debit, 70, "10 × $2 + 50 × $1, no 5/105 carved out");
  assert.equal(line(au4, "50110").tax_code, "CA-EXEMPT");
  assert.ok(!line(au4, "11950"), "no GST receivable");
  const au3 = b("augustus.txn_fee_discount", { period: "2027-06", prior_avg_adb_usd: 6000000, rail_fees_usd: 100, conversion_fees_usd: 300 }, "2027-06-30");
  assert.equal(line(au3, "50110").credit, 5);
  assert.equal(line(au3, "50130").credit, 15);
  // Another supplier's fee on 50110 still takes the account's GST default
  const other = buildJournal({ event_type: "manual.journal", external_id: "T", value_date: "2026-12-09", payload: { company: "STABYL-PAY", product: "OTC", narration: "fee", lines: [{ account_no: "50110", debit: 105, currency: "USD" }, { account_no: "10220", credit: 105, currency: "USD", dims: { HOLDER: "OWN" } }] } }, { ...ctx, taxDefaults: gst }).documents[0];
  assert.equal(line(other, "50110").debit, 100, "GST 5 carved out of 105");
});

check("opening balances (OB): one document per company against 30010; an NGN account in a USD company keeps the opening's LCY", () => {
  const j = build("opening.balances", {
    as_of: "2026-11-01",
    lines: [
      { company: "STABYL-PAY", account_no: "10220", currency: "USD", amount: 120000, amount_lcy: 120000, holder: "OWN" },
      { company: "STABYL-PAY", account_no: "10210", currency: "NGN", amount: 50000000, amount_lcy: 34843.21, holder: "OWN" },
      { company: "STABYL-PAY", account_no: "10451", currency: "USD", amount: 2000, amount_lcy: 2000, holder: "CLIENT" },
      { company: "SETTYL", account_no: "10131", currency: "NGN", amount: -1500, amount_lcy: -1500, holder: "OWN" },
    ],
  }, "2026-11-01");
  assert.deepEqual(j.errors, []);
  assert.deepEqual(j.documents.map((d) => d.company).sort(), ["SETTYL", "STABYL-PAY"]);
  const pay = j.documents.find((d) => d.company === "STABYL-PAY");
  assert.equal(pay.totals.debit, pay.totals.credit);
  assert.equal(line(pay, "10210").debit, 34843.21, "LCY as entered");
  assert.equal(line(pay, "10210").amount_fcy, 50000000);
  assert.equal(line(pay, "10451").dimensions?.HOLDER ?? line(pay, "10451").dims?.HOLDER, "CLIENT");
  assert.equal(pay.lines.filter((l) => l.account_no === "30010").reduce((t, l) => t + l.credit - l.debit, 0), 156843.21, "30010 takes the offset");
  const st = j.documents.find((d) => d.company === "SETTYL");
  assert.equal(line(st, "10131").credit, 1500, "an overdrawn opening credits the account");
  assert.equal(line(st, "30010").debit, 1500);
});

console.log(`\n${passed} checks passed`);
