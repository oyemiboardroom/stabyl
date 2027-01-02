// Builds postman/Stabyl-trade-scenarios.postman_collection.json: every OTC, Stabyl Pro and cNGN
// flow the console posts, as worked trades, each step sent with direct: true (staged, approved and
// posted to Business Central in one call by the technical user).
//   node postman/scripts/build-trade-scenarios.mjs
// Edit the scenarios here, not the JSON.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "Stabyl-trade-scenarios.postman_collection.json");

// ── request builders ──────────────────────────────────────────────────────────────────────────
// A step: one platform event posted direct. save: { variable: "path.in.response" }; checks:
// [label, actual expression, expected value] run after the shared checks. The response is `r`;
// helpers: dr(account, company?) / cr(account, company?) sum a G/L account's debits / credits
// (in the line's currency), has(account) says whether any line posts to it, memo(text) finds a
// memo row.
let scenario = "";
const step = (name, event_type, date, payload, { save = {}, checks = [], ext = null, allowRecorded = false, expect = null } = {}) => ({ kind: "event", name, event_type, date, payload, save, checks, ext, allowRecorded, expect });
const call = (name, method, url, { body = null, save = {}, checks = [], script = "", pre = "" } = {}) => ({ kind: "call", name, method, url, body, save, checks, script, pre });

const OTC = { client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435 };
const TEN_M = { principal_ngn: 10000000, fee_ngn: 5000 }; // USD owed 6,896.55; NGN paid 9,896,549.25; margin 108,450.75
const USD_TEN_M = 6896.55;

// ── OTC ───────────────────────────────────────────────────────────────────────────────────────
const otc = [
  {
    id: "01",
    name: "01 Route B-direct, regular-way",
    description: "C1 → C2 → C3 (LP01) → B1 → B2-direct with the LP's fee → C4. The guide's per-transaction example: NGN 10,000,000 + 5,000 fee at 1450 / 1430 / 1435.",
    steps: [
      step("C1 Rate locked", "otc.rate_agreed", "d0", { client_id: "CL-1042", client_name: "Adeyemi Imports Ltd", corridor: "NGN-USD", principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, expected_settlement_date: "{{d0}}" }, { save: { t01: "payload.trade_id" } }),
      step("C2 Client deposit", "otc.client_deposit", "d0", { trade_id: "{{t01}}", amount_ngn: 10005000 }, { checks: [["Cr 21010 NGN 10,005,000", "cr('21010')", 10005000]] }),
      step("C3 Conversion (B-direct, LP01)", "otc.conversion_executed", "d0", { trade_id: "{{t01}}", ...TEN_M, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01" }, { checks: [["Cr 21020 USD owed", "cr('21020')", USD_TEN_M], ["Cr 40110 spread", "cr('40110')", 137933.5]] }),
      step("B1 LP paid in naira", "otc.lp_funded", "d0", { trade_id: "{{t01}}", lp_code: "LP01", route: "B-DIRECT" }, { checks: [["Dr 11510 USD due from LP01", "dr('11510')", USD_TEN_M]] }),
      call("Payout coverage: LP01's receivable backs the payout", "GET", "/controls/run/otc.payout_coverage?as_of={{d0}}", {
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const t = pm.response.json().rows.flatMap((r) => r.coverage || []).find((x) => x.trade_id === pm.collectionVariables.get("t01"));
pm.test("USD 6,896.55 owed, backed in full by the LP", () => pm.expect([t.open, t.backing, t.short, t.parts]).to.eql([6896.55, 6896.55, 0, { lp: 6896.55 }]));`,
      }),
      step("B2-direct LP confirms the payout", "otc.lp_confirmed", "d0", { trade_id: "{{t01}}", usd_amount: USD_TEN_M, lp_fee_usd: 5, lp_code: "LP01", route: "B-DIRECT" }, { checks: [["Dr 21020", "dr('21020')", USD_TEN_M], ["LP fee to 50120", "dr('50120')", 5]] }),
      call("Payout coverage: nothing left open once the LP has paid", "GET", "/controls/run/otc.payout_coverage?as_of={{d0}}", {
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const t = pm.response.json().rows.flatMap((r) => r.coverage || []).find((x) => x.trade_id === pm.collectionVariables.get("t01"));
pm.test("the trade is no longer listed", () => pm.expect(t).to.be.undefined);`,
      }),
      step("C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t01}}" }, { checks: [["Dr 10210 margin", "dr('10210')", 108450.75]] }),
    ],
  },
  {
    id: "02",
    name: "02 Route B-via, paid into Wema",
    description: "The client pays into Settyl's Wema account (C2 received_into WEMA); the naira is swept into the KongaPay settlement account (C2S) before the LP is paid. The LP pays IFX, which pays the beneficiary.",
    steps: [
      step("C1 Rate locked (USD 5,000)", "otc.rate_agreed", "d0", { client_id: "CL-1112", client_name: "Ogun Textiles Ltd", corridor: "NGN-USD", destination_amount: 5000, fee_ngn: 3500, client_sell_rate: 1450, quoted_buy_rate: 1430, expected_settlement_date: "{{d0}}" }, { save: { t02: "payload.trade_id" } }),
      step("C2 Client deposit into Wema", "otc.client_deposit", "d0", { trade_id: "{{t02}}", amount_ngn: 7253500, received_into: "WEMA" }, { checks: [["Dr 10140 Wema (Settyl)", "dr('10140','SETTYL')", 7253500]] }),
      step("C2S Swept from Wema to 10130", "otc.client_funds_swept", "d0", { trade_id: "{{t02}}", from: "WEMA" }, { checks: [["Dr 10130", "dr('10130','SETTYL')", 7253500], ["Cr 10140", "cr('10140','SETTYL')", 7253500]] }),
      step("C3 Conversion (B-via, LP02), fee from the lock", "otc.conversion_executed", "d0", { trade_id: "{{t02}}", principal_ngn: 7250000, actual_buy_rate: 1435, route: "B-VIA", rail: "LP02" }, { checks: [["Cr 21020 USD 5,000", "cr('21020')", 5000], ["Cr 40120 the lock's fee NGN 3,500", "cr('40120')", 3500]] }),
      step("B1 LP02 paid in naira", "otc.lp_funded", "d0", { trade_id: "{{t02}}", lp_code: "LP02", route: "B-VIA" }),
      step("B2-via IFX receives the USD", "otc.ifx_received", "d0", { trade_id: "{{t02}}", usd_amount: 5000, lp_code: "LP02", route: "B-VIA" }, { checks: [["Dr 10350 IFX", "dr('10350')", 5000]] }),
      step("B2-via IFX pays the beneficiary", "otc.ifx_payout", "d0", { trade_id: "{{t02}}", usd_amount: 5000, ifx_fee_usd: 15, beneficiary: "Ningbo Textile Machinery", route: "B-VIA" }, { checks: [["Dr 21020", "dr('21020')", 5000]] }),
      step("C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t02}}" }),
      call("Tracker: the trade is complete, nothing unfilled", "GET", "/trade-tracker?q={{t02}}", {
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const row = (pm.response.json().rows || []).find((r) => r.trade_id === pm.collectionVariables.get("t02"));
pm.test("complete", () => { pm.expect(row, "tracker row").to.be.ok; pm.expect(row.state).to.eql("complete"); });
pm.test("nothing unfilled", () => pm.expect(row.unfilled).to.be.below(0.005));
// 40120's default tax code (Tax page, read in 00 Setup) may carve GST/HST out of the fee: the P&L counts what is left
const taxRate = (account) => JSON.parse(pm.collectionVariables.get("taxRatesPay") || "{}")[JSON.parse(pm.collectionVariables.get("taxDefaultsPay") || "{}")[account]] || 0;
const feeRate = taxRate("40120");
// USD 5,000 at 1450 / 1430 / 1435: spread NGN 100,000, variance NGN 25,000
pm.test("expected spread is net of any GST/HST in 40110", () => pm.expect(row.expected_spread).to.be.closeTo(100000 / (1 + taxRate("40110")), 0.011));
pm.test("execution variance is net of any GST/HST in 40190", () => pm.expect(row.execution_variance).to.be.closeTo(25000 / (1 + taxRate("40190")), 0.011));
pm.test("Gross P&L counts the lock's fee (40120 NGN 3,500, less any GST/HST in it)", () => pm.expect(row.income_ngn).to.be.closeTo(Math.round((3500 / (1 + feeRate)) * 100) / 100, 0.011));
pm.test("Gross P&L = spread − variance + fee − charges", () => pm.expect(row.gross_pnl).to.be.closeTo(row.expected_spread - row.execution_variance + row.income_ngn + (row.fx_forward_ngn || 0) + (row.arbitrage_gain_ngn || 0) - row.charges_ngn, 0.011));`,
      }),
    ],
  },
  {
    id: "03",
    name: "03 Route B-Inc, paid into Providus",
    description: "No rate lock. The client pays into Providus, swept to 10130. The LP pays Stabyl, Inc.'s Mercury account and Mercury pays out through the intercompany accounts; Mercury's $5 payout fee is recharged by Stabyl, Inc. to Stabyl Payments at cost (50110 RAIL = MERCURY / 13016).",
    steps: [
      step("C2 Client deposit into Providus", "otc.client_deposit", "d0", { client_id: "CL-1120", client_name: "Enugu Medical Supplies", corridor: "NGN-USD", amount_ngn: 5002500, received_into: "PROVIDUS" }, { save: { t03: "payload.trade_id" }, checks: [["Dr 10141 Providus (Settyl)", "dr('10141','SETTYL')", 5002500]] }),
      step("C2S Swept from Providus to 10130", "otc.client_funds_swept", "d0", { trade_id: "{{t03}}", from: "PROVIDUS" }),
      step("C3 Conversion (B-Inc, LP03)", "otc.conversion_executed", "d0", { trade_id: "{{t03}}", principal_ngn: 5000000, fee_ngn: 2500, ...OTC, route: "B-INC", rail: "LP03" }, { checks: [["Cr 21020 USD 3,448.27", "cr('21020')", 3448.27]] }),
      step("B1 LP03 paid in naira", "otc.lp_funded", "d0", { trade_id: "{{t03}}", lp_code: "LP03", route: "B-INC" }),
      step("B2-Inc Mercury receives the USD", "otc.mercury_received", "d0", { trade_id: "{{t03}}", usd_amount: 3448.27, lp_code: "LP03", route: "B-INC" }, { checks: [["Dr 10510 Mercury (Stabyl, Inc.)", "dr('10510','STABYL-INC')", 3448.27]] }),
      step("B2-Inc Mercury pays the beneficiary (fee recharged)", "otc.mercury_payout", "d0", { trade_id: "{{t03}}", usd_amount: 3448.27, mercury_fee_usd: 5, beneficiary: "Medline Industries LP", route: "B-INC" }, { checks: [["Cr 10510 payout + Mercury fee", "cr('10510','STABYL-INC')", 3453.27], ["Cr 13015 trade's IC clears", "cr('13015','STABYL-PAY')", 3448.27], ["Dr 13011 fee recharged (Stabyl, Inc.)", "dr('13011','STABYL-INC')", 5], ["Dr 50110 Mercury fee (Stabyl Payments)", "dr('50110','STABYL-PAY')", 5], ["Cr 13016 Due To – Stabyl, Inc.", "cr('13016','STABYL-PAY')", 5]] }),
      step("C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t03}}" }),
    ],
  },
  {
    id: "03b",
    name: "03b OTC agent commission",
    description: "Two agents: one paid 10% of the C3's spread + fee, one a flat NGN 0.50 per USD. Each C3 for a client attached to an agent accrues the commission (Dr 50180 / Cr 20130, AGENT). AC pays it per trade: Settyl pays the agent from 10131 less 5% WHT (20170, tax code NG-WHT5) and Stabyl Payments owes Settyl the gross (Dr 20130 / Cr 13014; Settyl Dr 13011). A part payment leaves the rest for ACB, and paying again with nothing open is refused. The agent list shows each agent's clients; a PERCENT rate over 100 is refused; once the 10% agent is made inactive, its client's next C3 accrues nothing.",
    steps: [
      call("Agents: 10% of spread + fee", "POST", "/agents", { body: { name: "PM agent pct {{runTag}}", basis: "PERCENT", rate: 10 }, save: { pmAgentPct: "id" }, script: `pm.test("HTTP 201", () => pm.response.to.have.status(201));\npm.test("AG- ID", () => pm.expect(pm.response.json().id).to.match(/^AG-\\d{3,}$/));` }),
      call("Agents: NGN 0.50 per USD", "POST", "/agents", { body: { name: "PM agent per USD {{runTag}}", basis: "PER_USD", rate: 0.5 }, save: { pmAgentUsd: "id" }, script: `pm.test("HTTP 201", () => pm.response.to.have.status(201));` }),
      call("Clients: introduced by the 10% agent", "POST", "/clients", { body: { name: "PM agent client pct {{runTag}}", agent_id: "{{pmAgentPct}}" }, save: { pmAgentClientPct: "id" }, script: `pm.test("HTTP 201", () => pm.response.to.have.status(201));\npm.test("agent attached", () => pm.expect(pm.response.json().agent_id).to.eql(pm.collectionVariables.get("pmAgentPct")));` }),
      call("Clients: introduced by the per-USD agent", "POST", "/clients", { body: { name: "PM agent client usd {{runTag}}", agent_id: "{{pmAgentUsd}}" }, save: { pmAgentClientUsd: "id" }, script: `pm.test("HTTP 201", () => pm.response.to.have.status(201));` }),
      step("C2 Deposit (10% agent's client)", "otc.client_deposit", "d0", { client_id: "{{pmAgentClientPct}}", corridor: "NGN-USD", amount_ngn: 10005000 }, { save: { t03b: "payload.trade_id" } }),
      step("C3 Conversion: 10% of spread + fee accrued", "otc.conversion_executed", "d0", { trade_id: "{{t03b}}", ...TEN_M, ...OTC, route: "B-DIRECT", rail: "LP01" }, { checks: [["Dr 50180 NGN 14,293.35 (10% of 142,933.50)", "dr('50180')", 14293.35], ["Cr 20130 owed to the agent", "cr('20130')", 14293.35]] }),
      step("AC Agent paid, 5% WHT withheld", "otc.agent_commission_paid", "d0", { trade_id: "{{t03b}}", wht_pct: 5 }, { checks: [["Dr 20130 the gross", "dr('20130','STABYL-PAY')", 14293.35], ["Cr 13014 owed to Settyl", "cr('13014','STABYL-PAY')", 14293.35], ["Settyl Dr 13011 the gross", "dr('13011','SETTYL')", 14293.35], ["Settyl Cr 20170 WHT 714.67", "cr('20170','SETTYL')", 714.67], ["WHT tagged NG-WHT5", "lines('20170','SETTYL')[0].tax_code", "NG-WHT5"], ["Settyl Cr 10131 net 13,578.68", "cr('10131','SETTYL')", 13578.68], ["document AC", "/-1AC$/.test(r.document_no)", true]] }),
      step("AC again: refused (nothing open)", "otc.agent_commission_paid", "d0", { trade_id: "{{t03b}}" }, { expect: "failed", checks: [["refused", "(r.errors || []).some((e) => /no agent commission open/.test(e))", true]] }),
      step("C2 Deposit (per-USD agent's client)", "otc.client_deposit", "d0", { client_id: "{{pmAgentClientUsd}}", corridor: "NGN-USD", amount_ngn: 10005000 }, { save: { t03c: "payload.trade_id" } }),
      step("C3 Conversion: NGN 0.50 × USD 6,896.55 accrued", "otc.conversion_executed", "d0", { trade_id: "{{t03c}}", ...TEN_M, ...OTC, route: "B-DIRECT", rail: "LP01" }, { checks: [["Cr 20130 NGN 3,448.28", "cr('20130')", 3448.28]] }),
      step("AC Part payment (NGN 1,000)", "otc.agent_commission_paid", "d0", { trade_id: "{{t03c}}", amount_ngn: 1000, wht_pct: 5 }, { checks: [["Settyl Cr 20170 WHT 50", "cr('20170','SETTYL')", 50], ["warned: rest stays open", "(r.warnings || []).some((w) => /stays open on 20130/.test(w))", true]] }),
      step("ACB The rest", "otc.agent_commission_paid", "d0", { trade_id: "{{t03c}}", wht_pct: 5 }, { checks: [["document ACB", "/-1ACB$/.test(r.document_no)", true], ["Dr 20130 the rest, 2,448.28", "dr('20130')", 2448.28]] }),
      call("Agents: list shows each agent's clients", "GET", "/agents", { script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const a = pm.response.json().find((x) => x.id === pm.collectionVariables.get("pmAgentPct"));
pm.test("the 10% agent is listed", () => pm.expect(a).to.be.an("object"));
pm.test("with the client it introduced", () => pm.expect(a.clients.map((c) => c.id)).to.include(pm.collectionVariables.get("pmAgentClientPct")));` }),
      call("Agents: get one", "GET", "/agents/{{pmAgentPct}}", { script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const a = pm.response.json();
pm.test("PERCENT 10, active", () => pm.expect([a.basis, a.rate, a.status]).to.eql(["PERCENT", 10, "active"]));` }),
      call("Agents: a PERCENT rate over 100 refused", "PATCH", "/agents/{{pmAgentPct}}", { body: { rate: 150 }, script: `pm.test("HTTP 400", () => pm.response.to.have.status(400));
pm.test("says why", () => pm.expect(pm.response.json().error.message).to.match(/percentage from 0 to 100/));` }),
      call("Agents: deactivated", "PATCH", "/agents/{{pmAgentPct}}", { body: { status: "inactive" }, script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const a = pm.response.json();
pm.test("inactive", () => pm.expect(a.status).to.eql("inactive"));
pm.test("the change is in its history", () => pm.expect(a.history[a.history.length - 1].note).to.match(/status: active → inactive/));` }),
      step("C2 Deposit (inactive agent's client)", "otc.client_deposit", "d0", { client_id: "{{pmAgentClientPct}}", corridor: "NGN-USD", amount_ngn: 10005000 }, { save: { t03d: "payload.trade_id" } }),
      step("C3 Conversion: inactive agent, nothing accrued", "otc.conversion_executed", "d0", { trade_id: "{{t03d}}", ...TEN_M, ...OTC, route: "B-DIRECT", rail: "LP01" }, { checks: [["no 50180", "has('50180')", false], ["no 20130", "has('20130')", false]] }),
    ],
  },
  {
    id: "04",
    name: "04 Route A via Bridge",
    description: "The desk buys USDT on Stabyl Pro (A1, A2); a third-party maker filled the order, so its exchange fee in naira is Stabyl Pro revenue (A2b, counterparty EXTERNAL). USDT → USDC (Codex) → OUSD (OpenFX) → Bridge off-ramp → wire payout from OUSD.",
    steps: [
      step("C1 Rate locked", "otc.rate_agreed", "d0", { client_id: "CL-1077", client_name: "Kanem Agro Exports", corridor: "NGN-USD", principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, expected_settlement_date: "{{d0}}" }, { save: { t04: "payload.trade_id" } }),
      step("C2 Client deposit", "otc.client_deposit", "d0", { trade_id: "{{t04}}", amount_ngn: 10005000 }),
      step("C3 Conversion (A, Stabyl Pro)", "otc.conversion_executed", "d0", { trade_id: "{{t04}}", ...TEN_M, actual_buy_rate: 1435, route: "A", rail: "STABYLPRO" }),
      step("A1 Desk funded on Stabyl Pro", "otc.desk_funded", "d0", { trade_id: "{{t04}}" }, { checks: [["Dr 10310 desk NGN", "dr('10310')", 9896549.25]] }),
      step("A2 Desk buys USDT", "otc.desk_purchase", "d0", { trade_id: "{{t04}}", amount_ngn: 9896549.25, asset: "USDT", amount_received: USD_TEN_M, route: "A" }, { ext: "A2", checks: [["Dr 10321 USDT", "dr('10321')", USD_TEN_M]] }),
      step("A2b Maker's exchange fee, NGN, EXTERNAL", "otc.desk_maker_fee", "d0", { trade_id: "{{t04}}", order_ref: "PM-SC-04-A2-{{runTag}}", maker_id: "CL-2207", asset: "NGN", fee_amount: 4948.27, counterparty: "EXTERNAL" }, { checks: [["PRODUCT PRO", "r.product", "PRO"], ["Cr 40210 NGN 4,948.27", "cr('40210')", 4948.27]] }),
      step("A3a USDT → USDC (Codex)", "otc.stablecoin_conversion", "d0", { trade_id: "{{t04}}", from_asset: "USDT", to_asset: "USDC", amount_sent: USD_TEN_M, amount_received: 6895.86, gas_usd: 1.2, rail: "CODEX", route: "A" }),
      step("A3b USDC → OUSD (OpenFX)", "otc.stablecoin_conversion", "d0", { trade_id: "{{t04}}", from_asset: "USDC", to_asset: "OUSD", amount_sent: 6895.86, amount_received: 6895.86, gas_usd: 0.85, rail: "OPENFX", route: "A" }),
      step("A3c Bridge off-ramp", "otc.bridge_offramp", "d0", { trade_id: "{{t04}}", ousd_sent: 6895.86, usd_received: 6895.86, gas_usd: 0.9, route: "A" }),
      step("A4–A5 Bridge wire payout from OUSD", "otc.bridge_payout", "d0", { trade_id: "{{t04}}", usd_amount: USD_TEN_M, payment_rail: "WIRE", source_asset: "OUSD", payments: 1, beneficiary: "Guangzhou Agri Machinery", route: "A" }, { checks: [["Cr 10330 principal", "cr('10330')", USD_TEN_M], ["Bridge fee accrued to 50130", "has('50130')", true]] }),
      step("C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t04}}" }),
    ],
  },
  {
    id: "04b",
    name: "04b USDT off-ramp via Bridge",
    description: "The Blotter's OFFRAMP: the client sends USDT and its beneficiary is paid USD through Bridge. O1 agrees USD 49,855 to the beneficiary with a 0.24% fee on top (USD 119.65), so USDT 49,974.65 is due. O2 takes the USDT into the DFNS hot wallet (Stabyl's own at once): Dr 10321 / Cr 21020 USD owed / Cr 40120 fee. Then the Bridge leg of route A: A3a USDT → USDC (Codex), A3b USDC → OUSD (OpenFX), A3c Bridge off-ramp, A4–A5 the wire. No A1, A2 or C4: there is no naira. A second off-ramp arrives short and is sent with the O1's full destination: the beneficiary is still owed the full USD and the gap is receivable from the client (11011). The client tops it up (O2B, as a C2 top-up): the shortfall clears and the USDT over it is the client's money, credited to its Stabyl Pro balance (Dr 10321 CLIENT / Cr 21110, PRODUCT PRO) to trade, withdraw or off-ramp later. A third arrives short with destination_amount left out: the beneficiary is paid pro rata (USD 10,000 × 9,990 / 10,024 = 9,966.08) and the fee is the rest (23.92), so nothing is short.",
    steps: [
      step("O1 Off-ramp agreed (USD 49,855, fee 0.24%)", "otc.offramp_agreed", "d0", { client_id: "CL-1077", client_name: "Kanem Agro Exports", destination_amount: 49855, fee_pct: 0.24, beneficiary: "LOTUSMONT LIMITED", expected_settlement_date: "{{d0}}" }, { expect: "recorded", save: { t04b: "payload.trade_id" } }),
      step("O2 USDT received", "otc.offramp_received", "d0", { trade_id: "{{t04b}}", amount_received: 49974.65, gas_usd: 0.3 }, { checks: [["Dr 10321 USDT 49,974.65", "dr('10321')", 49974.65], ["Cr 21020 USD 49,855 owed", "cr('21020')", 49855], ["Cr 40120 fee 119.65", "cr('40120')", 119.65], ["nothing short or over", "has('11011') || has('21110')", false]] }),
      step("A3a USDT → USDC (Codex)", "otc.stablecoin_conversion", "d0", { trade_id: "{{t04b}}", from_asset: "USDT", to_asset: "USDC", amount_sent: 49855, amount_received: 49850, gas_usd: 1.2, rail: "CODEX" }, { checks: [["corridor from O2", "r.payload.corridor", "USDT-USD"]] }),
      step("A3b USDC → OUSD (OpenFX)", "otc.stablecoin_conversion", "d0", { trade_id: "{{t04b}}", from_asset: "USDC", to_asset: "OUSD", amount_sent: 49850, amount_received: 49850, gas_usd: 0.85, rail: "OPENFX" }),
      step("A3c Bridge off-ramp", "otc.bridge_offramp", "d0", { trade_id: "{{t04b}}", ousd_sent: 49850, usd_received: 49850, gas_usd: 0.9 }),
      step("A4–A5 Bridge wire payout from OUSD", "otc.bridge_payout", "d0", { trade_id: "{{t04b}}", usd_amount: 49855, payment_rail: "WIRE", source_asset: "OUSD", payments: 1, beneficiary: "LOTUSMONT LIMITED" }, { checks: [["Dr 21020 the USD owed", "dr('21020')", 49855], ["Bridge fee accrued to 50130", "has('50130')", true]] }),
      step("O1 Off-ramp agreed (USD 10,000, fee 0.24%)", "otc.offramp_agreed", "d0", { client_id: "CL-1077", client_name: "Kanem Agro Exports", destination_amount: 10000, fee_pct: 0.24, beneficiary: "LOTUSMONT LIMITED", expected_settlement_date: "{{d0}}" }, { expect: "recorded", save: { t04c: "payload.trade_id" } }),
      step("O2 USDT received short (9,990 of 10,024), full payout kept", "otc.offramp_received", "d0", { trade_id: "{{t04c}}", amount_received: 9990, destination_amount: 10000 }, { checks: [["Cr 21020 still the full USD 10,000", "cr('21020')", 10000], ["Dr 11011 USD 34 receivable", "dr('11011')", 34], ["warned", "(r.warnings || []).some((w) => /receivable from the client/.test(w))", true]] }),
      step("O2B Top-up: USDT 40 (34 short)", "otc.offramp_received", "d0", { trade_id: "{{t04c}}", amount_received: 40 }, { checks: [["document O2B", "/O2B$/.test(r.document_no)", true], ["Cr 11011 the 34 short", "cr('11011')", 34], ["Cr 21110 the 6 over, to the client's Pro balance", "cr('21110')", 6], ["Dr 10321 all 40 received", "dr('10321')", 40], ["warned", "(r.warnings || []).some((w) => /Stabyl Pro balance/.test(w))", true], ["no payout or fee again", "has('21020') || has('40120')", false]] }),
      step("O2 Top-up again: refused (nothing short)", "otc.offramp_received", "d0", { trade_id: "{{t04c}}", amount_received: 5 }, { expect: "failed", checks: [["refused", "(r.errors || []).some((e) => /nothing to top up/.test(e))", true]] }),
      step("O1 Off-ramp agreed (USD 10,000, fee 0.24%), to be paid pro rata", "otc.offramp_agreed", "d0", { client_id: "CL-1077", client_name: "Kanem Agro Exports", destination_amount: 10000, fee_pct: 0.24, beneficiary: "LOTUSMONT LIMITED", expected_settlement_date: "{{d0}}" }, { expect: "recorded", save: { t04d: "payload.trade_id" } }),
      step("O2 USDT received short (9,990 of 10,024): paid pro rata", "otc.offramp_received", "d0", { trade_id: "{{t04d}}", amount_received: 9990 }, { checks: [["Cr 21020 USD 9,966.08 pro rata", "cr('21020')", 9966.08], ["Cr 40120 fee the rest, 23.92", "cr('40120')", 23.92], ["nothing short or over", "has('11011') || has('21110')", false], ["warned", "(r.warnings || []).some((w) => /pro rata/.test(w))", true]] }),
    ],
  },
  {
    id: "04e",
    name: "04e USDT off-ramp via Augustus or an external LP",
    description: "O2 picks the route A variant the client's USDT goes out by. BANK (Augustus): A3a USDT → USDC, A3d USDC to Augustus, off-ramped into Stabyl Payments' deposit account (10450; the off-ramp fee, 7 bps with a $5 minimum, to 50130; no on-chain fee on USDC sent to be off-ramped), A4b Augustus pays the beneficiary by Fedwire ($15 to 50110, from Schedule A). A Bridge step on that trade is refused. LP: A3l sends the USDT to LP01 (Dr 11510), B2-direct confirms LP01 paid the beneficiary (Dr 21020 / Cr 11510). An LP O2 without the LP's code is refused.",
    steps: [
      step("O1 Off-ramp agreed (USD 5,000, fee 0.24%), via Augustus", "otc.offramp_agreed", "d0", { client_id: "CL-1077", client_name: "Kanem Agro Exports", destination_amount: 5000, fee_pct: 0.24, beneficiary: "LOTUSMONT LIMITED", expected_settlement_date: "{{d0}}" }, { expect: "recorded", save: { t04e: "payload.trade_id" } }),
      step("O2 USDT received, variant BANK (Augustus)", "otc.offramp_received", "d0", { trade_id: "{{t04e}}", amount_received: 5012, variant: "BANK" }, { checks: [["variant BANK", "r.payload.variant", "BANK"], ["Cr 21020 USD 5,000 owed", "cr('21020')", 5000]] }),
      step("A3c Bridge off-ramp: refused on an Augustus off-ramp", "otc.bridge_offramp", "d0", { trade_id: "{{t04e}}", ousd_sent: 5000, usd_received: 5000 }, { expect: "failed", checks: [["refused", "(r.errors || []).some((e) => /doesn't belong to it/.test(e))", true]] }),
      step("A3a USDT → USDC (Codex)", "otc.stablecoin_conversion", "d0", { trade_id: "{{t04e}}", from_asset: "USDT", to_asset: "USDC", amount_sent: 5000, amount_received: 5000, rail: "CODEX" }),
      step("A3d USDC to Augustus, off-ramped", "otc.bank_offramp", "d0", { trade_id: "{{t04e}}", usdc_sent: 5000, usd_received: 5000, gas_usd: 0.4 }, { checks: [["Dr 10450 Augustus", "dr('10450')", 5000], ["corridor from O2", "r.payload.corridor", "USDT-USD"], ["off-ramp fee: the $5 minimum to 50130", "dr('50130')", 5], ["no on-chain fee on off-ramped USDC (50110)", "has('50110')", false], ["fees paid from 10450", "cr('10450')", 5]] }),
      step("A4b Augustus pays the beneficiary", "otc.bank_payout", "d0", { trade_id: "{{t04e}}", usd_amount: 5000, payment_rail: "FEDWIRE", beneficiary: "LOTUSMONT LIMITED" }, { checks: [["Dr 21020 the USD owed", "dr('21020')", 5000], ["Fedwire $15 to 50110 (Schedule A)", "dr('50110')", 15]] }),
      step("O1 Off-ramp agreed (USD 5,000, fee 0.24%), via LP01", "otc.offramp_agreed", "d0", { client_id: "CL-1077", client_name: "Kanem Agro Exports", destination_amount: 5000, fee_pct: 0.24, beneficiary: "LOTUSMONT LIMITED", expected_settlement_date: "{{d0}}" }, { expect: "recorded", save: { t04f: "payload.trade_id" } }),
      step("O2 variant LP without the LP's code: refused", "otc.offramp_received", "d0", { trade_id: "{{t04f}}", amount_received: 5012, variant: "LP" }, { expect: "failed", checks: [["refused", "(r.errors || []).some((e) => /variant LP needs rail/.test(e))", true]] }),
      step("O2 USDT received, variant LP (LP01)", "otc.offramp_received", "d0", { trade_id: "{{t04f}}", amount_received: 5012, variant: "LP", rail: "LP01" }, { checks: [["variant LP", "r.payload.variant", "LP"], ["rail LP01", "r.payload.rail", "LP01"]] }),
      step("A3l USDT sent to LP01", "otc.lp_stablecoin_sent", "d0", { trade_id: "{{t04f}}", usdt_sent: 5000, usd_credited: 5000, gas_usd: 1.1 }, { checks: [["Dr 11510 LP01 owes the USD", "dr('11510')", 5000], ["lp_code from O2", "r.payload.lp_code", "LP01"]] }),
      step("B2-direct LP01 paid the beneficiary", "otc.lp_confirmed", "d0", { trade_id: "{{t04f}}", usd_amount: 5000, lp_fee_usd: 2 }, { checks: [["Dr 21020 the USD owed", "dr('21020')", 5000], ["Cr 11510 cleared", "cr('11510')", 5000]] }),
    ],
  },
  {
    id: "05",
    name: "05 Route A via Augustus (BANK)",
    description: "Variant BANK: the desk buys USDC and sends it to Augustus, which off-ramps it into Stabyl Payments' deposit account (10450) and pays the beneficiary. Augustus's fees come from Schedule A: the off-ramp fee on the month's running volume ($5 minimum) at A3d (no on-chain fee on the USDC it off-ramps), the payment rail's fee at A4b (RTP $2 here).",
    steps: [
      step("C2 Client deposit", "otc.client_deposit", "d0", { client_id: "CL-1090", client_name: "Benue Pharma Ltd", corridor: "NGN-USD", amount_ngn: 10005000 }, { save: { t05: "payload.trade_id" } }),
      step("C3 Conversion (A, variant BANK)", "otc.conversion_executed", "d0", { trade_id: "{{t05}}", ...TEN_M, ...OTC, route: "A", variant: "BANK", rail: "AUGUSTUS" }),
      step("A1 Desk funded", "otc.desk_funded", "d0", { trade_id: "{{t05}}" }),
      step("A2 Desk buys USDC", "otc.desk_purchase", "d0", { trade_id: "{{t05}}", amount_ngn: 9896549.25, asset: "USDC", amount_received: USD_TEN_M, route: "A" }, { checks: [["Dr 10322 USDC", "dr('10322')", USD_TEN_M]] }),
      step("A3d USDC to Augustus, off-ramped", "otc.bank_offramp", "d0", { trade_id: "{{t05}}", usdc_sent: USD_TEN_M, usd_received: USD_TEN_M, gas_usd: 0.4, route: "A", variant: "BANK" }, { checks: [["Dr 10450 Augustus", "dr('10450')", USD_TEN_M], ["off-ramp fee to 50130 (RAIL AUGUSTUS)", "lines('50130').every((l) => l.dims.RAIL === 'AUGUSTUS') && dr('50130') >= 5", true]] }),
      step("A4b Augustus pays the beneficiary", "otc.bank_payout", "d0", { trade_id: "{{t05}}", usd_amount: USD_TEN_M, payment_rail: "RTP", beneficiary: "Shenzhen Parts Co.", route: "A", variant: "BANK" }, { checks: [["Dr 21020", "dr('21020')", USD_TEN_M], ["RTP $2 to 50110", "dr('50110')", 2]] }),
      step("C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t05}}" }),
    ],
  },
  {
    id: "06",
    name: "06 Route A via external LP, paid to KongaPay directly",
    description: "The client pays KongaPay's own account (KONGAPAY_DIRECT, 11110 in transit); KongaPay credits Settyl (C2S). Variant LP: the desk's USDT goes to LP01, which pays the beneficiary (B2-direct). The maker's fee here is in USDT from an LP (counterparty LP).",
    steps: [
      step("C2 Client paid KongaPay directly", "otc.client_deposit", "d0", { client_id: "CL-1101", client_name: "Delta Cocoa Exporters", corridor: "NGN-USD", amount_ngn: 10005000, received_into: "KONGAPAY_DIRECT" }, { save: { t06: "payload.trade_id" }, checks: [["Dr 11110 (Settyl)", "dr('11110','SETTYL')", 10005000]] }),
      step("C2S KongaPay credits Settyl", "otc.client_funds_swept", "d0", { trade_id: "{{t06}}", from: "KONGAPAY_DIRECT" }),
      step("C3 Conversion (A, variant LP, LP01)", "otc.conversion_executed", "d0", { trade_id: "{{t06}}", ...TEN_M, ...OTC, route: "A", variant: "LP", rail: "LP01" }),
      step("A1 Desk funded", "otc.desk_funded", "d0", { trade_id: "{{t06}}" }),
      step("A2 Desk buys USDT", "otc.desk_purchase", "d0", { trade_id: "{{t06}}", amount_ngn: 9896549.25, asset: "USDT", amount_received: USD_TEN_M, route: "A" }, { ext: "A2" }),
      step("A2b Maker's exchange fee, USDT, LP", "otc.desk_maker_fee", "d0", { trade_id: "{{t06}}", order_ref: "PM-SC-06-A2-{{runTag}}", maker_id: "LP01", asset: "USDT", fee_amount: 3.45, counterparty: "LP" }, { checks: [["Cr 40210 USDT 3.45", "cr('40210')", 3.45]] }),
      step("A3l USDT sent to LP01", "otc.lp_stablecoin_sent", "d0", { trade_id: "{{t06}}", usdt_sent: USD_TEN_M, usd_credited: USD_TEN_M, lp_code: "LP01", gas_usd: 1.1, route: "A", variant: "LP" }, { checks: [["Dr 11510 LP01", "dr('11510')", USD_TEN_M]] }),
      step("B2-direct LP01 pays the beneficiary", "otc.lp_confirmed", "d0", { trade_id: "{{t06}}", usd_amount: USD_TEN_M, lp_code: "LP01", route: "A" }),
      step("C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t06}}" }),
    ],
  },
  {
    id: "07",
    name: "07 Route A arbitrage",
    description: "After A2 the desk sells the USDC back on Stabyl Pro at 1460 (A2X) and the fill is re-routed to LP01 at 1440 (C3R), both posted by the arbitrage endpoint with direct: true. LP01 confirms the payout (B2-direct). The maker's fee on the A2 is in USDC (EXTERNAL).",
    steps: [
      step("C2 Client deposit", "otc.client_deposit", "d0", { client_id: "CL-1131", client_name: "Kaduna Agro Processing", corridor: "NGN-USD", amount_ngn: 10005000 }, { save: { t07: "payload.trade_id" } }),
      step("C3 Conversion (A)", "otc.conversion_executed", "d0", { trade_id: "{{t07}}", ...TEN_M, ...OTC, route: "A", rail: "STABYLPRO" }),
      step("A1 Desk funded", "otc.desk_funded", "d0", { trade_id: "{{t07}}" }),
      step("A2 Desk buys USDC", "otc.desk_purchase", "d0", { trade_id: "{{t07}}", amount_ngn: 9896549.25, asset: "USDC", amount_received: USD_TEN_M, route: "A" }, { ext: "A2" }),
      step("A2b Maker's exchange fee, USDC, EXTERNAL", "otc.desk_maker_fee", "d0", { trade_id: "{{t07}}", order_ref: "PM-SC-07-A2-{{runTag}}", maker_id: "CL-2207", asset: "USDC", fee_amount: 3.45, counterparty: "EXTERNAL" }, { checks: [["Cr 40210 USDC 3.45", "cr('40210')", 3.45]] }),
      call("A2X + C3R Arbitrage (sell at 1460, LP01 at 1440)", "POST", "/trades/{{t07}}/arbitrage", {
        body: { direct: true, value_date: "{{d0}}", external_id: "PM-SC-07-ARB-{{runTag}}", route: "B-DIRECT", lp_code: "LP01", lp_rate: 1440, proceeds_ngn: 10068963 },
        script: `pm.test("HTTP 201", () => pm.response.to.have.status(201));
const r = pm.response.json();
const js = r.journals || [r.sale, r.reroute].filter(Boolean);
pm.test("no errors", () => pm.expect(r.errors || [], JSON.stringify(r.errors)).to.be.empty);
pm.test("A2X and C3R posted", () => { pm.expect(js.length).to.eql(2); js.forEach((j) => pm.expect(j.status, j.id + " " + JSON.stringify(j.errors || j.bc?.response?.error || "")).to.eql("posted")); });`,
      }),
      step("B2-direct LP01 pays the beneficiary", "otc.lp_confirmed", "d0", { trade_id: "{{t07}}", usd_amount: USD_TEN_M, lp_code: "LP01", route: "B-DIRECT" }),
      step("C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t07}}" }),
    ],
  },
  {
    id: "07b",
    name: "07b Route A arbitrage, gain kept in USDT",
    description: "As 07, but the desk sells only the USDT LP01 needs: the arbitrage endpoint gets sale_rate 1460 and no amount_sold, so it sells NGN 9,931,032 ÷ 1460 = 6,802.08 USDT (rounded up) and keeps 94.47 USDT on the desk's hot wallet. 40130 is the same USD 94.47; only NGN 4.80 of rounding is left in naira. A dry run shows the sizing first.",
    steps: [
      step("C2 Client deposit", "otc.client_deposit", "d0", { client_id: "CL-1145", client_name: "Lekki Freight Services", corridor: "NGN-USD", amount_ngn: 10005000 }, { save: { t07b: "payload.trade_id" } }),
      step("C3 Conversion (A)", "otc.conversion_executed", "d0", { trade_id: "{{t07b}}", ...TEN_M, ...OTC, route: "A", rail: "STABYLPRO" }),
      step("A1 Desk funded", "otc.desk_funded", "d0", { trade_id: "{{t07b}}" }),
      step("A2 Desk buys USDT", "otc.desk_purchase", "d0", { trade_id: "{{t07b}}", amount_ngn: 9896549.25, asset: "USDT", amount_received: USD_TEN_M, route: "A" }, { ext: "A2" }),
      call("A2X + C3R dry run (sell only what LP01 needs)", "POST", "/trades/{{t07b}}/arbitrage", {
        body: { dry_run: true, value_date: "{{d0}}", route: "B-DIRECT", lp_code: "LP01", lp_rate: 1440, sale_rate: 1460 },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
pm.test("valid", () => pm.expect(r.valid, JSON.stringify(r.errors)).to.eql(true));
pm.test("sells 6,802.08 USDT", () => pm.expect(r.sizing && r.sizing.amount_sold).to.eql(6802.08));
pm.test("keeps 94.47 USDT", () => pm.expect(r.reroute.coin_kept).to.eql(94.47));
pm.test("gain USD 94.47", () => pm.expect(r.reroute.gain_usd).to.eql(94.47));`,
      }),
      call("A2X + C3R Arbitrage (sell only what LP01 needs)", "POST", "/trades/{{t07b}}/arbitrage", {
        body: { direct: true, value_date: "{{d0}}", external_id: "PM-SC-07b-ARB-{{runTag}}", route: "B-DIRECT", lp_code: "LP01", lp_rate: 1440, sale_rate: 1460 },
        script: `pm.test("HTTP 201", () => pm.response.to.have.status(201));
const r = pm.response.json();
const js = [r.sale, r.reroute].filter(Boolean);
pm.test("no errors", () => pm.expect(r.errors || [], JSON.stringify(r.errors)).to.be.empty);
pm.test("A2X and C3R posted", () => { pm.expect(js.length).to.eql(2); js.forEach((j) => pm.expect(j.status, j.id + " " + JSON.stringify(j.errors || j.bc?.response?.error || "")).to.eql("posted")); });
const ln = (j, no) => (j && j.documents || []).flatMap((d) => d.lines).filter((l) => l.account_no === no);
pm.test("Cr 10321 USDT 6,802.08 sold", () => pm.expect(ln(r.sale, "10321").reduce((s, l) => s + (l.credit > 0 ? l.amount_fcy : 0), 0)).to.eql(6802.08));
pm.test("Cr 40130 gain 94.47", () => pm.expect(ln(r.reroute, "40130").reduce((s, l) => s + l.credit, 0)).to.eql(94.47));
pm.test("no shortfall warning", () => pm.expect((r.reroute && r.reroute.warnings || []).filter((w) => /raised NGN/.test(w))).to.be.empty);`,
      }),
      step("B2-direct LP01 pays the beneficiary", "otc.lp_confirmed", "d0", { trade_id: "{{t07b}}", usd_amount: USD_TEN_M, lp_code: "LP01", route: "B-DIRECT" }),
      step("C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t07b}}" }),
    ],
  },
  {
    id: "08",
    name: "08 Payout returned and re-sent",
    description: "Route A via Bridge, paid by SWIFT. The payout comes back (R1, Bridge's return fee accrued) and is sent again (R2).",
    steps: [
      step("C2 Client deposit", "otc.client_deposit", "d0", { client_id: "CL-1145", client_name: "Lekki Freight Services", corridor: "NGN-USD", amount_ngn: 10005000 }, { save: { t08: "payload.trade_id" } }),
      step("C3 Conversion (A)", "otc.conversion_executed", "d0", { trade_id: "{{t08}}", ...TEN_M, ...OTC, route: "A", rail: "STABYLPRO" }),
      step("A1 Desk funded", "otc.desk_funded", "d0", { trade_id: "{{t08}}" }),
      step("A2 Desk buys USDT", "otc.desk_purchase", "d0", { trade_id: "{{t08}}", amount_ngn: 9896549.25, asset: "USDT", amount_received: USD_TEN_M, route: "A" }),
      step("A3a USDT → USDC (Codex)", "otc.stablecoin_conversion", "d0", { trade_id: "{{t08}}", from_asset: "USDT", to_asset: "USDC", amount_sent: USD_TEN_M, amount_received: 6895.86, gas_usd: 1.2, rail: "CODEX", route: "A" }),
      step("A3b USDC → OUSD (Codex)", "otc.stablecoin_conversion", "d0", { trade_id: "{{t08}}", from_asset: "USDC", to_asset: "OUSD", amount_sent: 6895.86, amount_received: 6895.86, gas_usd: 0.85, rail: "CODEX", route: "A" }),
      step("A3c Bridge off-ramp", "otc.bridge_offramp", "d0", { trade_id: "{{t08}}", ousd_sent: 6895.86, usd_received: 6895.86, gas_usd: 0.9, route: "A" }),
      step("A4–A5 Bridge SWIFT payout", "otc.bridge_payout", "d0", { trade_id: "{{t08}}", usd_amount: USD_TEN_M, payment_rail: "SWIFT", source_asset: "OUSD", payments: 1, beneficiary: "Shenzhen Parts Co.", route: "A" }),
      step("R1 Payout returned", "otc.payout_returned", "d1", { trade_id: "{{t08}}", usd_amount: USD_TEN_M, route: "A", beneficiary: "Shenzhen Parts Co.", reason: "Beneficiary account closed" }, { checks: [["Cr 21020 reopened", "cr('21020')", USD_TEN_M], ["Dr 10330 back at Bridge", "dr('10330')", USD_TEN_M]] }),
      step("R2 Payout re-sent", "otc.payout_resent", "d1", { trade_id: "{{t08}}", usd_amount: USD_TEN_M, route: "A", payee: "BENEFICIARY", beneficiary: "Shenzhen Parts Co." }, { checks: [["Dr 21020", "dr('21020')", USD_TEN_M]] }),
      step("C4 Margin remitted", "otc.margin_remitted", "d1", { trade_id: "{{t08}}" }),
    ],
  },
  {
    id: "09",
    name: "09 Daily batch",
    description: "Three clients lock at different client rates and quotes, and pay; one C3 converts the three deposits together (funding_journal_ids), each client at its own lock's rates (the C3 sends neither rate). It gets a trade ID of its own, which B1, B2 and C4 use. 21010 clears by client; the payout clears 21020 by client.",
    steps: [
      step("C1 Client 1 locks USD 5,000", "otc.rate_agreed", "d0", { client_id: "CL-1042", client_name: "Adeyemi Imports Ltd", corridor: "NGN-USD", destination_amount: 5000, fee_ngn: 2500, client_sell_rate: 1450, quoted_buy_rate: 1430, expected_settlement_date: "{{d0}}" }, { save: { t09a: "payload.trade_id" } }),
      step("C1 Client 2 locks USD 3,000", "otc.rate_agreed", "d0", { client_id: "CL-1077", client_name: "Kanem Agro Exports", corridor: "NGN-USD", destination_amount: 3000, fee_ngn: 1500, client_sell_rate: 1460, quoted_buy_rate: 1425, expected_settlement_date: "{{d0}}" }, { save: { t09b: "payload.trade_id" } }),
      step("C1 Client 3 locks USD 2,000", "otc.rate_agreed", "d0", { client_id: "CL-1090", client_name: "Benue Pharma Ltd", corridor: "NGN-USD", destination_amount: 2000, fee_ngn: 1000, client_sell_rate: 1440, quoted_buy_rate: 1432, expected_settlement_date: "{{d0}}" }, { save: { t09c: "payload.trade_id" } }),
      step("C2 Client 1 deposit", "otc.client_deposit", "d0", { trade_id: "{{t09a}}", amount_ngn: 7252500 }, { save: { j09a: "id" } }),
      step("C2 Client 2 deposit", "otc.client_deposit", "d0", { trade_id: "{{t09b}}", amount_ngn: 4381500 }, { save: { j09b: "id" } }),
      step("C2 Client 3 deposit", "otc.client_deposit", "d0", { trade_id: "{{t09c}}", amount_ngn: 2881000 }, { save: { j09c: "id" } }),
      step("C3 Batch conversion of the three (B-direct, LP01)", "otc.conversion_executed", "d0", { funding_journal_ids: ["{{j09a}}", "{{j09b}}", "{{j09c}}"], principal_ngn: 14510000, fee_ngn: 5000, usd_owed: 10000, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01", corridor: "NGN-USD" }, {
        save: { t09: "payload.trade_id" },
        checks: [
          ["three legs", "(r.payload.legs || []).length", 3],
          ["Cr 21020 USD 10,000", "cr('21020')", 10000],
          ["client 1 spread at its own lock: 5,000 × (1450 − 1430)", "gross(lines('40110').find((l) => l.dims.CUSTOMER === 'CL-1042'))", 100000],
          ["client 2 spread at its own lock: 3,000 × (1460 − 1425)", "gross(lines('40110').find((l) => l.dims.CUSTOMER === 'CL-1077'))", 105000],
          ["client 3 spread at its own lock: 2,000 × (1440 − 1432)", "gross(lines('40110').find((l) => l.dims.CUSTOMER === 'CL-1090'))", 16000],
          ["batch client rate = blend, 14,510,000 ÷ 10,000", "r.payload.client_sell_rate", 1451],
          ["batch quoted rate = blend weighted by USD", "r.payload.quoted_buy_rate", 1428.9],
        ],
      }),
      step("B1 LP01 paid in naira", "otc.lp_funded", "d0", { trade_id: "{{t09}}", lp_code: "LP01", route: "B-DIRECT" }),
      step("B2-direct LP01 pays the three beneficiaries", "otc.lp_confirmed", "d0", { trade_id: "{{t09}}", usd_amount: 10000, lp_code: "LP01", route: "B-DIRECT" }, { checks: [["21020 cleared by client (3 lines)", "lines('21020').length", 3]] }),
      step("C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t09}}" }),
    ],
  },
  {
    id: "10",
    name: "10 Partial fill, rest refunded",
    description: "A USD 10,000 lock is filled for half; the unfilled rest is refunded to the client (C2R UNFILLED).",
    steps: [
      step("C1 Rate locked (USD 10,000)", "otc.rate_agreed", "d0", { client_id: "CL-1112", client_name: "Ogun Textiles Ltd", corridor: "NGN-USD", destination_amount: 10000, fee_ngn: 7500, client_sell_rate: 1450, quoted_buy_rate: 1430, expected_settlement_date: "{{d0}}" }, { save: { t10: "payload.trade_id" } }),
      step("C2 Client deposit", "otc.client_deposit", "d0", { trade_id: "{{t10}}", amount_ngn: 14507500 }),
      step("C3 Half filled (B-direct, LP01)", "otc.conversion_executed", "d0", { trade_id: "{{t10}}", principal_ngn: 7250000, fee_ngn: 3750, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01" }, { checks: [["Cr 21020 USD 5,000", "cr('21020')", 5000]] }),
      step("B1 LP01 paid in naira", "otc.lp_funded", "d0", { trade_id: "{{t10}}", lp_code: "LP01", route: "B-DIRECT" }),
      step("B2-direct LP01 pays out", "otc.lp_confirmed", "d0", { trade_id: "{{t10}}", usd_amount: 5000, lp_code: "LP01", route: "B-DIRECT" }),
      step("C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t10}}" }),
      step("C2R Unfilled rest refunded", "otc.client_refund", "d0", { trade_id: "{{t10}}", reason: "UNFILLED", amount_ngn: 7253750, corridor: "NGN-USD" }, { checks: [["Dr 21010 NGN 7,253,750", "dr('21010')", 7253750]] }),
    ],
  },
  {
    id: "11",
    name: "11 Partial fill completed later",
    description: "Half the deposit converts (fill 1), the rest later the same trade (fill 2: its Document Nos carry 2C3, 2B1, 2C4).",
    steps: [
      step("C2 Client deposit", "otc.client_deposit", "d0", { client_id: "CL-1101", client_name: "Delta Cocoa Exporters", corridor: "NGN-USD", amount_ngn: 10005000 }, { save: { t11: "payload.trade_id" } }),
      step("C3 Fill 1 (B-direct, LP01)", "otc.conversion_executed", "d0", { trade_id: "{{t11}}", principal_ngn: 5000000, fee_ngn: 2500, ...OTC, route: "B-DIRECT", rail: "LP01" }, { save: { j11f1: "id" }, checks: [["Document No. …-1C3", "/-1C3$/.test(r.document_no)", true]] }),
      step("B1 Fill 1, LP01 paid", "otc.lp_funded", "d0", { trade_id: "{{t11}}", funding_journal_id: "{{j11f1}}", lp_code: "LP01", route: "B-DIRECT" }),
      step("B2-direct Fill 1 paid out", "otc.lp_confirmed", "d0", { trade_id: "{{t11}}", usd_amount: 3448.27, lp_code: "LP01", route: "B-DIRECT" }),
      step("C4 Fill 1 margin", "otc.margin_remitted", "d0", { trade_id: "{{t11}}", funding_journal_id: "{{j11f1}}" }),
      step("C3 Fill 2 (B-direct, LP01)", "otc.conversion_executed", "d1", { trade_id: "{{t11}}", principal_ngn: 5000000, fee_ngn: 2500, client_sell_rate: 1450, actual_buy_rate: 1436, route: "B-DIRECT", rail: "LP01" }, { save: { j11f2: "id" }, checks: [["fill 2", "r.payload.fill_seq", 2], ["Document No. …-2C3", "/-2C3$/.test(r.document_no)", true]] }),
      step("B1 Fill 2, LP01 paid", "otc.lp_funded", "d1", { trade_id: "{{t11}}", funding_journal_id: "{{j11f2}}", lp_code: "LP01", route: "B-DIRECT" }),
      step("B2-direct Fill 2 paid out", "otc.lp_confirmed", "d1", { trade_id: "{{t11}}", usd_amount: 3448.27, lp_code: "LP01", route: "B-DIRECT" }),
      step("C4 Fill 2 margin", "otc.margin_remitted", "d1", { trade_id: "{{t11}}", funding_journal_id: "{{j11f2}}" }),
    ],
  },
  {
    id: "12",
    name: "12 Short deposit and top-up",
    description: "The client pays NGN 10,000,000 of NGN 14,507,500, then tops up the rest (C2B). One C3 converts both at their blended rate.",
    steps: [
      step("C1 Rate locked (USD 10,000)", "otc.rate_agreed", "d0", { client_id: "CL-1120", client_name: "Enugu Medical Supplies", corridor: "NGN-USD", destination_amount: 10000, fee_ngn: 7500, client_sell_rate: 1450, quoted_buy_rate: 1430, expected_settlement_date: "{{d1}}" }, { save: { t12: "payload.trade_id" } }),
      step("C2 Short deposit", "otc.client_deposit", "d0", { trade_id: "{{t12}}", amount_ngn: 10000000 }),
      step("C2B Top-up", "otc.client_deposit", "d1", { trade_id: "{{t12}}", amount_ngn: 4507500 }, { checks: [["deposit 2 (C2B)", "/C2B$/.test(r.document_no)", true]] }),
      step("C3 Conversion (B-direct, LP01)", "otc.conversion_executed", "d1", { trade_id: "{{t12}}", principal_ngn: 14500000, fee_ngn: 7500, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01" }),
      step("B1 LP01 paid in naira", "otc.lp_funded", "d1", { trade_id: "{{t12}}", lp_code: "LP01", route: "B-DIRECT" }),
      step("B2-direct LP01 pays out", "otc.lp_confirmed", "d1", { trade_id: "{{t12}}", usd_amount: 10000, lp_code: "LP01", route: "B-DIRECT" }),
      step("C4 Margin remitted", "otc.margin_remitted", "d1", { trade_id: "{{t12}}" }),
    ],
  },
  {
    id: "13",
    name: "13 Cancelled, and an excess deposit",
    description: "a) The client cancels before execution: refunded less the cancellation fee set under OTC charges (C2R CANCELLED, sent without cancellation_fee_ngn). b) The client pays NGN 47,500 more than the trade: the excess is refunded after it settles (C2R EXCESS).",
    steps: [
      step("a C2 Client deposit", "otc.client_deposit", "d0", { client_id: "CL-1131", client_name: "Kaduna Agro Processing", corridor: "NGN-USD", amount_ngn: 10005000 }, { save: { t13a: "payload.trade_id" } }),
      step("a C2R Cancelled, refunded less the console's cancellation fee", "otc.client_refund", "d0", { trade_id: "{{t13a}}", reason: "CANCELLED", amount_ngn: 10005000, route: "B-DIRECT", corridor: "NGN-USD" }, {
        checks: [
          ["Dr 21010 the whole deposit", "dr('21010')", 10005000],
          ["Cr 40120 the cancellation fee set under OTC charges", "r.payload.cancellation_fee_ngn > 0 && cr('40120') === r.payload.cancellation_fee_ngn", true],
          ["refund = deposit less the fee", "r.payload.amount_ngn + r.payload.cancellation_fee_ngn", 10005000],
        ],
      }),
      call("a Tracker: the cancellation fee is in the trade's Gross P&L", "GET", "/trade-tracker?state=all&q={{t13a}}", {
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const row = (pm.response.json().rows || []).find((r) => r.trade_id === pm.collectionVariables.get("t13a"));
pm.test("refunded", () => { pm.expect(row, "tracker row").to.be.ok; pm.expect(row.state).to.eql("refunded"); });
pm.test("income = the fee kept on the C2R (40120)", () => pm.expect(row.income_ngn).to.be.above(0) && pm.expect(row.trade_income.map((i) => i.account_no)).to.include("40120"));
pm.test("Gross P&L = fee − charges (no fill)", () => pm.expect(row.gross_pnl).to.be.closeTo(row.income_ngn - row.charges_ngn, 0.011));`,
      }),
      step("b C1 Rate locked (USD 5,000)", "otc.rate_agreed", "d0", { client_id: "CL-1145", client_name: "Lekki Freight Services", corridor: "NGN-USD", destination_amount: 5000, fee_ngn: 2500, client_sell_rate: 1450, quoted_buy_rate: 1430, expected_settlement_date: "{{d0}}" }, { save: { t13b: "payload.trade_id" } }),
      step("b C2 Client deposit (NGN 47,500 over)", "otc.client_deposit", "d0", { trade_id: "{{t13b}}", amount_ngn: 7300000 }),
      step("b C3 Conversion (B-direct, LP01)", "otc.conversion_executed", "d0", { trade_id: "{{t13b}}", principal_ngn: 7250000, fee_ngn: 2500, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01" }),
      step("b B1 LP01 paid", "otc.lp_funded", "d0", { trade_id: "{{t13b}}", lp_code: "LP01", route: "B-DIRECT" }),
      step("b B2-direct LP01 pays out", "otc.lp_confirmed", "d0", { trade_id: "{{t13b}}", usd_amount: 5000, lp_code: "LP01", route: "B-DIRECT" }),
      step("b C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t13b}}" }),
      step("b C2R Excess refunded", "otc.client_refund", "d0", { trade_id: "{{t13b}}", reason: "EXCESS", amount_ngn: 47500, route: "B-DIRECT", corridor: "NGN-USD" }, { checks: [["Dr 21010 NGN 47,500", "dr('21010')", 47500]] }),
    ],
  },
  {
    id: "14",
    name: "14 FX forward (lock settles after T+2)",
    description: "The rate is locked on dLock to settle on d0 (more than T+2: not regular-way). The C3 moves the market move since the lock day out of the spread (40110) to 79050.",
    steps: [
      step("C1 Rate locked, settles later than T+2", "otc.rate_agreed", "dLock", { client_id: "CL-1077", client_name: "Kanem Agro Exports", corridor: "NGN-USD", destination_amount: 10000, fee_ngn: 7500, client_sell_rate: 1448, quoted_buy_rate: 1429, expected_settlement_date: "{{d0}}" }, { save: { t14: "payload.trade_id" }, checks: [["not regular-way", "JSON.stringify(r.memo || r.payload).includes('FX forward')", true]] }),
      step("C2 Client deposit", "otc.client_deposit", "d0", { trade_id: "{{t14}}", amount_ngn: 14487500 }),
      step("C3 Conversion (B-direct, LP01): forward move to 79050", "otc.conversion_executed", "d0", { trade_id: "{{t14}}", principal_ngn: 14480000, fee_ngn: 7500, actual_buy_rate: 1434, route: "B-DIRECT", rail: "LP01" }, { checks: [["forward measured", "Array.isArray(r.payload.forward) && r.payload.forward.length", 1]] }),
      step("B1 LP01 paid", "otc.lp_funded", "d0", { trade_id: "{{t14}}", lp_code: "LP01", route: "B-DIRECT" }),
      step("B2-direct LP01 pays out", "otc.lp_confirmed", "d0", { trade_id: "{{t14}}", usd_amount: 10000, lp_code: "LP01", route: "B-DIRECT" }),
      step("C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t14}}" }),
    ],
  },
  {
    id: "15",
    name: "15 Pre-funded",
    description: "Settyl earmarks part of the KongaPay facility for the trade (P1, recorded with no G/L entry: P0 booked the loan) and pays LP01 from 10131 before the client pays (P2; posting it enrols the trade in the daily facility interest, P6). The C3 books a client receivable (11010). The client pays in two parts (P3, P3B), the naira is released to own funds (P4), the margin remitted (C4), the earmark released and the interest paid (P5; the 25010 principal stays, since the facility isn't repaid to KongaPay) and that interest recharged to Stabyl Payments at cost, grossed up for the 12.5% Canadian withholding (P7, the applied-interest line only). The P6 job (POST /jobs/facility-interest, run here for the trade; the server also runs it daily) accrues to today, so a back-dated run accrues a day or two past P5's date; P5 and P7 take what was posted.",
    steps: [
      step("C1 Rate locked", "otc.rate_agreed", "d0", { client_id: "CL-1101", client_name: "Delta Cocoa Exporters", corridor: "NGN-USD", principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, expected_settlement_date: "{{d1}}" }, { save: { t15: "payload.trade_id" } }),
      step("P1 Facility earmarked for the trade (no G/L entry)", "otc.facility_drawdown", "d0", { trade_id: "{{t15}}", amount_ngn: 9896549.25, facility_ref: "KPAY/ICL/2026/001" }, { expect: "recorded", checks: [["nothing posted", "has('25010') || has('10131')", false]] }),
      step("P2 LP01 pre-funded from the facility", "otc.prefunded_funding", "d0", { trade_id: "{{t15}}", amount_ngn: 9896549.25, rate: 1435, route: "B-DIRECT", lp_code: "LP01" }, { checks: [["interest enrolled (P6)", "r.resent ? true : !!r.interest_schedule && !(r.interest_schedule.problems || []).length", true]] }), // a resent P2's journal has no schedule: the P6 requests below check the enrolment
      step("C3 Conversion, pre-funded (11010)", "otc.conversion_executed", "d0", { trade_id: "{{t15}}", ...TEN_M, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01", prefunded: true }, { checks: [["Dr 11010 receivable", "dr('11010')", 10005000]] }),
      step("B2-direct LP01 pays out", "otc.lp_confirmed", "d0", { trade_id: "{{t15}}", usd_amount: USD_TEN_M, lp_fee_usd: 5, lp_code: "LP01", route: "B-DIRECT" }),
      step("P3 Client pays part 1", "otc.prefunded_client_paid", "d1", { trade_id: "{{t15}}", amount_ngn: 6000000, corridor: "NGN-USD" }),
      step("P3B Client pays the rest", "otc.prefunded_client_paid", "d1", { trade_id: "{{t15}}", amount_ngn: 4005000, corridor: "NGN-USD" }),
      step("P4 Released to own funds", "otc.prefunded_released", "d1", { trade_id: "{{t15}}", amount_ngn: 10005000 }),
      step("C4 Margin remitted (from own funds)", "otc.margin_remitted", "d1", { trade_id: "{{t15}}", prefunded: true }, { checks: [["Cr 10131 own funds (Settyl)", "cr('10131','SETTYL')", 108450.75]] }),
      call("P6 Interest job: accrue the trade to today", "POST", "/jobs/facility-interest", { body: { trade_id: "{{t15}}" }, script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
pm.test("no problems", () => pm.expect(r.problems).to.eql([]));
pm.test("only this trade accrued", () => (r.posted || []).forEach((x) => pm.expect(x.trade_id).to.eql(pm.collectionVariables.get("t15"))));
console.log("P6 job posted", (r.posted || []).length, "day(s)");` }),
      call("P6 Interest accrued on the trade", "GET", "/journals?q={{t15}}&limit=100&view=summary", {
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const p6 = (pm.response.json().data || []).filter((j) => j.event_type === "otc.facility_interest" && j.status === "posted");
const total = Math.round(p6.reduce((s, j) => s + Number(j.amount || 0), 0) * 100) / 100;
pm.test("daily interest posted (P6)", () => pm.expect(p6.length).to.be.above(0));
pm.collectionVariables.set("p6Total", String(total));
console.log("P6", p6.length, "days, NGN", total);`,
      }),
      step("P5 Facility repaid with the interest", "otc.facility_repaid", "d2", { trade_id: "{{t15}}", amount_ngn: 9896549.25, interest_ngn: "{{p6Total}}", facility_ref: "KPAY/ICL/2026/001" }, { checks: [["no interest left owing", "(r.warnings || []).some((w) => /is owed/.test(w))", false]] }),
      // The trade's interest only: idle interest and handling are left at 0 here (folder 18 previews the month's P7)
      step("P7 Cost of funds recharged (at cost, grossed up for Part XIII)", "otc.cost_of_funds_recharge", "d2", { period: "{{period}}", allocations: [{ route: "B-DIRECT", corridor: "NGN-USD", interest_ngn: "{{p6Total}}" }], idle_interest_ngn: 0, handling_cost_ngn: 0 }, {
        checks: [
          ["recharged to Stabyl Payments", "(r.documents || []).some((d) => d.company === 'STABYL-PAY')", true],
          ["Settyl's 40520 = interest ÷ (1 − 12.5%)", "Math.abs(cr('40520', 'SETTYL') - Math.round(Number(pm.collectionVariables.get('p6Total')) / 0.875 * 100) / 100) < 0.011", true],
          ["Part XIII tax on 20180", "has('20180')", true],
          ["Settyl's 11970 + 13012 = 40520", "Math.abs(dr('11970', 'SETTYL') + dr('13012', 'SETTYL') - cr('40520', 'SETTYL')) < 0.011", true],
        ],
      }),
    ],
  },
  {
    id: "16",
    name: "16 Other corridors (NGN-GBP, NGN-EUR)",
    description: "Naira in, paid out in GBP and EUR. EUR goes through an LP (route B-direct only); GBP through an LP or through Bridge (route A, Faster Payments). What is owed sits on 21023 / 21022 and the LP's debt on 11512 / 11511, in that currency; the naira is converted to USD at the deal rate × the day's GBP / EUR per USD rate. On the Bridge leg, Bridge's exchange charge (the USD it spent over the GBP at mid) goes to 50135.",
    steps: [
      step("GBP C1 Rate locked (GBP 5,000)", "otc.rate_agreed", "d0", { client_id: "CL-1042", client_name: "Adeyemi Imports Ltd", corridor: "NGN-GBP", destination_amount: 5000, fee_ngn: 5000, client_sell_rate: 1950, quoted_buy_rate: 1930, expected_settlement_date: "{{d0}}" }, { save: { t16g: "payload.trade_id" } }),
      step("GBP C2 Client deposit", "otc.client_deposit", "d0", { trade_id: "{{t16g}}", amount_ngn: 9755000 }),
      step("GBP C3 Conversion (B-direct, LP01)", "otc.conversion_executed", "d0", { trade_id: "{{t16g}}", principal_ngn: 9750000, fee_ngn: 5000, actual_buy_rate: 1935, route: "B-DIRECT", rail: "LP01" }, { checks: [["Cr 21023 GBP 5,000 owed", "cr('21023')", 5000], ["Nothing on 21020", "has('21020')", false]] }),
      step("GBP B1 LP01 paid", "otc.lp_funded", "d0", { trade_id: "{{t16g}}", lp_code: "LP01", route: "B-DIRECT" }, { checks: [["Dr 11512 GBP due from LP01", "dr('11512')", 5000]] }),
      step("GBP B2-direct LP01 pays out", "otc.lp_confirmed", "d0", { trade_id: "{{t16g}}", usd_amount: 5000, lp_code: "LP01", route: "B-DIRECT" }, { checks: [["Dr 21023 GBP 5,000", "dr('21023')", 5000], ["Cr 11512 GBP 5,000", "cr('11512')", 5000]] }),
      step("GBP C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t16g}}" }),
      step("GBP via Bridge C1 Rate locked (GBP 5,000)", "otc.rate_agreed", "d0", { client_id: "CL-1042", client_name: "Adeyemi Imports Ltd", corridor: "NGN-GBP", destination_amount: 5000, fee_ngn: 5000, client_sell_rate: 1950, quoted_buy_rate: 1930, expected_settlement_date: "{{d0}}" }, { save: { t16b: "payload.trade_id" } }),
      step("GBP via Bridge C2 Client deposit", "otc.client_deposit", "d0", { trade_id: "{{t16b}}", amount_ngn: 9755000 }),
      step("GBP via Bridge C3 Conversion (A, Bridge)", "otc.conversion_executed", "d0", { trade_id: "{{t16b}}", principal_ngn: 9750000, fee_ngn: 5000, actual_buy_rate: 1935, route: "A", rail: "STABYLPRO" }, { checks: [["Cr 21023 GBP 5,000 owed", "cr('21023')", 5000], ["Nothing on 21020", "has('21020')", false]] }),
      step("GBP via Bridge A1 Desk funded", "otc.desk_funded", "d0", { trade_id: "{{t16b}}" }),
      step("GBP via Bridge A2 Desk buys USDT", "otc.desk_purchase", "d0", { trade_id: "{{t16b}}", amount_ngn: 9675000, asset: "USDT", amount_received: 6370, route: "A" }),
      step("GBP via Bridge A3a USDT → USDC", "otc.stablecoin_conversion", "d0", { trade_id: "{{t16b}}", from_asset: "USDT", to_asset: "USDC", amount_sent: 6370, amount_received: 6369.5, gas_usd: 1.2, rail: "CODEX", route: "A" }),
      step("GBP via Bridge A3b USDC → OUSD", "otc.stablecoin_conversion", "d0", { trade_id: "{{t16b}}", from_asset: "USDC", to_asset: "OUSD", amount_sent: 6369.5, amount_received: 6369.5, gas_usd: 0.85, rail: "OPENFX", route: "A" }),
      step("GBP via Bridge A3c Bridge off-ramp", "otc.bridge_offramp", "d0", { trade_id: "{{t16b}}", ousd_sent: 6369.5, usd_received: 6369.5, gas_usd: 0.9, route: "A" }),
      step("GBP via Bridge A4–A5 Faster Payments payout", "otc.bridge_payout", "d0", { trade_id: "{{t16b}}", gbp_amount: 5000, usd_amount: 6369.5, source_asset: "OUSD", beneficiary: "Leeds Tools Ltd", route: "A" }, {
        checks: [["Dr 21023 GBP 5,000", "dr('21023')", 5000], ["Cr 10330 the USD Bridge spent", "cr('10330')", 6369.5], ["Exchange charge on 50135", "has('50135')", true], ["FPS fee accrued to 50130", "has('50130')", true]],
      }),
      step("GBP via Bridge C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t16b}}" }),
      step("EUR C1 Rate locked (EUR 5,000)", "otc.rate_agreed", "d0", { client_id: "CL-1077", client_name: "Kanem Agro Exports", corridor: "NGN-EUR", destination_amount: 5000, fee_ngn: 5000, client_sell_rate: 1700, quoted_buy_rate: 1680, expected_settlement_date: "{{d0}}" }, { save: { t16e: "payload.trade_id" } }),
      step("EUR C2 Client deposit", "otc.client_deposit", "d0", { trade_id: "{{t16e}}", amount_ngn: 8505000 }),
      step("EUR C3 Conversion (B-direct, LP01)", "otc.conversion_executed", "d0", { trade_id: "{{t16e}}", principal_ngn: 8500000, fee_ngn: 5000, actual_buy_rate: 1685, route: "B-DIRECT", rail: "LP01" }, { checks: [["Cr 21022 EUR 5,000 owed", "cr('21022')", 5000], ["Nothing on 21020", "has('21020')", false]] }),
      step("EUR B1 LP01 paid", "otc.lp_funded", "d0", { trade_id: "{{t16e}}", lp_code: "LP01", route: "B-DIRECT" }, { checks: [["Dr 11511 EUR due from LP01", "dr('11511')", 5000]] }),
      step("EUR B2-direct LP01 pays out", "otc.lp_confirmed", "d0", { trade_id: "{{t16e}}", usd_amount: 5000, lp_code: "LP01", route: "B-DIRECT" }, { checks: [["Dr 21022 EUR 5,000", "dr('21022')", 5000], ["Cr 11511 EUR 5,000", "cr('11511')", 5000]] }),
      step("EUR C4 Margin remitted", "otc.margin_remitted", "d0", { trade_id: "{{t16e}}" }),
      call("EUR on route A is refused (preview)", "POST", "/events/preview", {
        body: { event_type: "otc.conversion_executed", external_id: "PM-SC-16-RA-{{runTag}}", value_date: "{{d0}}", payload: { client_id: "CL-1077", client_name: "Kanem Agro Exports", corridor: "NGN-EUR", principal_ngn: 8500000, fee_ngn: 5000, client_sell_rate: 1700, quoted_buy_rate: 1680, actual_buy_rate: 1685, route: "A", rail: "BRIDGE" } },
        script: `const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
pm.test("refused: EUR pays out through an LP, route B-DIRECT only", () => pm.expect(errs).to.match(/route must be B-DIRECT, not A/));`,
      }),
      call("Payout liability: EUR and GBP payables in their own currency", "GET", "/controls/run/otc.payout_liability?as_of={{d0}}", {
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const rows = pm.response.json().rows || [];
for (const [acct, ccy] of [["21022", "EUR"], ["21023", "GBP"]]) {
  const t = rows.find((x) => x.label === acct + " total vs open items");
  pm.test(acct + " is checked in " + ccy, () => { pm.expect(t, acct + " row").to.be.ok; pm.expect(t.currency).to.eql(ccy); });
  pm.test(acct + " equals its open payouts", () => pm.expect(t.pass).to.eql(true));
}`,
      }),
      call("LP control: LP01's EUR and GBP rows", "GET", "/controls/run/otc.lp?as_of={{d0}}", {
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const rows = pm.response.json().rows || [];
for (const ccy of ["EUR", "GBP"]) {
  const r = rows.find((x) => x.label === "LP01 (" + ccy + ")");
  pm.test("LP01 (" + ccy + ") row in " + ccy, () => { pm.expect(r, "row").to.be.ok; pm.expect(r.currency).to.eql(ccy); });
}`,
      }),
    ],
  },
  {
    id: "17",
    name: "17 Monthly fixed costs",
    description: "Settyl's settlement service fee for the month (C5, the console's monthly amount), split by the server across every route and corridor active in the month by the principal each converted, and Stabyl, Inc.'s shared costs recharged to Stabyl Payments (ICR, USD 2,500 at the console's markup: Stabyl, Inc. Dr 61020 / Cr 10510 and Dr 13011 / Cr 40530; Stabyl Payments Dr 61010 / Cr 13016). W1 then pays the recharge (balance RECHARGE).",
    steps: [
      step("C5 Settlement service fee", "otc.settlement_service_fee", "d2", { period: "{{period}}" }, { checks: [["split across the month's routes (a 50150 line each)", "lines('50150', 'STABYL-PAY').length > 1", true], ["every 50150 line has ROUTE and CORRIDOR", "lines('50150', 'STABYL-PAY').every((l) => l.dims && l.dims.ROUTE && l.dims.CORRIDOR)", true]] }),
      step("ICR Stabyl, Inc. shared costs recharged", "ic.shared_cost_recharge", "d2", { period: "{{period}}", amount_usd: 2500, description: "Mercury account, US compliance and payroll" }, { checks: [["Stabyl, Inc. Dr 61020 its cost", "dr('61020', 'STABYL-INC')", 2500], ["Stabyl, Inc. Cr 10510", "cr('10510', 'STABYL-INC')", 2500], ["Stabyl, Inc. 13011 = 40530", "dr('13011', 'STABYL-INC') === cr('40530', 'STABYL-INC') && cr('40530', 'STABYL-INC') >= 2500", true], ["Stabyl Payments 61010 = 13016 = 40530", "dr('61010', 'STABYL-PAY') === cr('13016', 'STABYL-PAY') && dr('61010', 'STABYL-PAY') === cr('40530', 'STABYL-INC')", true]] }),
    ],
  },
  {
    id: "18",
    name: "18 Transfer pricing (report §14)",
    description: "The intercompany charges of report §14, previewed (nothing posts) except the Stabyl, Inc. recharge to Settyl. P0 books the KongaPay facility once, its form proposing what 25010 is missing. P6I accrues idle interest daily (the interest schedule posts it). P7's form proposes the month's applied (P6) and idle (P6I) interest. From 2027 the settlement fee is charged at C4 and C5 is refused. C5T trues the year up in December. ICR splits a pool's cost to Settyl as an imported service (10% WHT, 7.5% self-accounted VAT). ICB is D23, Bridge's GBP cost recharged to Stabyl, Inc. at cost. Then the settings history, next year's fee proposal and the year's intercompany export.",
    steps: [
      call('P0 Facility disbursed: the form proposes what 25010 is missing', "POST", "/events/preview", {
        body: { event_type: 'otc.facility_disbursed', external_id: "PM-SC-18-FACILITY_DISBURSED-{{runTag}}", value_date: '{{d0}}', payload: { facility_ref: "KPAY/ICL/2026/001" } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no, co) => (r.documents || []).filter((d) => !co || d.company === co).flatMap((d) => d.lines).filter((l) => l.account_no === no);
// Booked once: on an environment where 25010 already holds the facility it is refused, saying so
pm.test("proposes the shortfall, or says the facility is booked", () => pm.expect(errs ? /already holds the whole facility/.test(errs) : Number(r.payload.amount_ngn) > 0, errs).to.eql(true));
if (!errs) pm.test("Dr 10131 / Cr 25010", () => pm.expect(ln("25010", "SETTYL").length).to.eql(1));`,
      }),
      call("P6I Idle interest for the day (proposed from 25010 and the day's P6)", "POST", "/events/preview", {
        body: { event_type: 'otc.facility_idle_interest', external_id: "PM-SC-18-FACILITY_IDLE_INTEREST-{{runTag}}", value_date: '{{d0}}', payload: {} },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no, co) => (r.documents || []).filter((d) => !co || d.company === co).flatMap((d) => d.lines).filter((l) => l.account_no === no);
// The schedule normally posts the day already: then the preview is refused as a duplicate
pm.test("accrued, or refused as already accrued", () => pm.expect(errs ? /already accrued|disbursement \\(P0\\)|whole facility is applied/.test(errs) : ln("70110", "SETTYL").length === 1, errs).to.eql(true));
if (!errs) pm.test("70110 has no route (not attributed)", () => pm.expect(ln("70110", "SETTYL")[0].dims.ROUTE).to.be.undefined);`,
      }),
      call("P7 The month's cost of funds: the idle interest proposed from the month's P6I", "POST", "/events/preview", {
        body: { event_type: 'otc.cost_of_funds_recharge', external_id: "PM-SC-18-COST_OF_FUNDS_RECHARGE-{{runTag}}", value_date: '{{d2}}', payload: { period: "{{period}}", allocations: [{ route: "B-DIRECT", corridor: "NGN-USD", interest_ngn: 1000 }], handling_cost_ngn: 100000 } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no, co) => (r.documents || []).filter((d) => !co || d.company === co).flatMap((d) => d.lines).filter((l) => l.account_no === no);
pm.test("no errors", () => pm.expect(errs).to.eql(""));
pm.test("handling at cost + 5%, not attributed", () => { const h = ln("40520", "SETTYL").find((l) => /handling/.test(l.description)); pm.expect(h && h.credit).to.be.closeTo(105000, 0.011); pm.expect(h.unattributed).to.eql(true); });
pm.test("Part XIII withholding on the interest", () => pm.expect(ln("20180", "STABYL-PAY").length).to.eql(1));`,
      }),
      call('C5 in 2027 is refused (the settlement fee is charged at C4)', "POST", "/events/preview", {
        body: { event_type: 'otc.settlement_service_fee', external_id: "PM-SC-18-SETTLEMENT_SERVICE_FEE-{{runTag}}", value_date: '2027-01-31', payload: { period: "2027-01", amount_ngn: 1250000 } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no, co) => (r.documents || []).filter((d) => !co || d.company === co).flatMap((d) => d.lines).filter((l) => l.account_no === no);
pm.test("refused", () => pm.expect(errs).to.match(/settlement fee/i));`,
      }),
      call('C5T Settlement fee true-up for the year (proposed from the ledger)', "POST", "/events/preview", {
        pre: `pm.collectionVariables.set("tpYear", String(pm.collectionVariables.get("period")).slice(0, 4));`,
        body: { event_type: 'otc.settlement_fee_true_up', external_id: "PM-SC-18-SETTLEMENT_FEE_TRUE_UP-{{runTag}}", value_date: '{{d2}}', payload: { year: "{{tpYear}}", route: "B-DIRECT", corridor: "NGN-USD" } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no, co) => (r.documents || []).filter((d) => !co || d.company === co).flatMap((d) => d.lines).filter((l) => l.account_no === no);
pm.test("proposed, or already trued up", () => pm.expect(!errs || /already trues up|nothing to true up|no difference/i.test(errs), errs).to.eql(true));
if (!errs) pm.test("on 40510 (Settyl) and 50150 (Stabyl Payments)", () => { pm.expect(ln("40510", "SETTYL").length).to.be.above(0); pm.expect(ln("50150", "STABYL-PAY").length).to.be.above(0); });`,
      }),
      call("ICB Bridge's GBP cost recharged to Stabyl, Inc. at cost (D23)", "POST", "/events/preview", {
        body: { event_type: 'ic.bridge_cost_recharge', external_id: "PM-SC-18-BRIDGE_COST_RECHARGE-{{runTag}}", value_date: '{{d2}}', payload: { fee_usd: 120, period: "{{period}}", corridor: "NGN-GBP", route: "B-INC" } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no, co) => (r.documents || []).filter((d) => !co || d.company === co).flatMap((d) => d.lines).filter((l) => l.account_no === no);
pm.test("no errors", () => pm.expect(errs).to.eql(""));
pm.test("Stabyl Payments Cr 50130, Stabyl, Inc. Dr 50130", () => { pm.expect(ln("50130", "STABYL-PAY").length).to.eql(1); pm.expect(ln("50130", "STABYL-INC").length).to.eql(1); });`,
      }),
      step("ICR TECH pool split 80/20, Settyl's share an imported service", "ic.shared_cost_recharge", "d2", { period: "{{period}}", pool: "TECH", amount_usd: 1000, recipients: { "STABYL-PAY": 80, SETTYL: 20 }, description: "Cloud hosting and tooling" }, {
        checks: [
          ["Stabyl, Inc. Dr 61020 its cost", "dr('61020', 'STABYL-INC')", 1000],
          ["Stabyl Payments 61010 USD 840 (80% + 5%)", "dr('61010', 'STABYL-PAY')", 840],
          ["Settyl withholds 10% (20170)", "has('20170')", true],
          ["Settyl self-accounts the VAT (11960 = 20165)", "has('20165') && dr('11960', 'SETTYL') === cr('20165', 'SETTYL')", true],
          ["Stabyl, Inc. 11975 = the WHT", "dr('11975', 'STABYL-INC')", 21],
        ],
      }),
      step("ICR PROFESSIONAL pool, split by the pool's own key (no recipients)", "ic.shared_cost_recharge", "d2", { period: "{{period}}", pool: "PROFESSIONAL", amount_usd: 400, description: "Audit and legal" }, {
        checks: [["Stabyl, Inc. Dr 61020 its cost", "dr('61020', 'STABYL-INC')", 400], ["the key's recipients each recharged at cost + 5%", "Math.abs(cr('40530', 'STABYL-INC') - 420) < 0.011", true]],
      }),
      // A trade whose C4 keeps Settyl's settlement fee: fee_pct applies it before the schedule's start (2027)
      step("Fee at C4: C1 Rate locked", "otc.rate_agreed", "d0", { client_id: "CL-1042", client_name: "Adeyemi Imports Ltd", corridor: "NGN-USD", ...TEN_M, client_sell_rate: 1450, quoted_buy_rate: 1430, expected_settlement_date: "{{d0}}" }, { save: { t18f: "payload.trade_id" } }),
      step("Fee at C4: C2 Client deposit", "otc.client_deposit", "d0", { trade_id: "{{t18f}}", amount_ngn: 10005000 }),
      step("Fee at C4: C3 Conversion (B-direct, LP01)", "otc.conversion_executed", "d0", { trade_id: "{{t18f}}", ...TEN_M, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01" }),
      step("Fee at C4: B1 LP paid", "otc.lp_funded", "d0", { trade_id: "{{t18f}}", lp_code: "LP01", route: "B-DIRECT" }),
      step("Fee at C4: B2-direct LP pays out", "otc.lp_confirmed", "d0", { trade_id: "{{t18f}}", usd_amount: USD_TEN_M, lp_fee_usd: 5, lp_code: "LP01", route: "B-DIRECT" }),
      step("Fee at C4: C4 keeps 10% of the margin for Settyl", "otc.margin_remitted", "d0", { trade_id: "{{t18f}}", fee_pct: 10 }, {
        checks: [
          ["Settyl Cr 40510 the fee (10% of 108,450.75)", "Math.abs(cr('40510', 'SETTYL') - 10845.08) < 0.011", true],
          ["Settyl Dr 10131 (OWN) the fee", "Math.abs(dr('10131', 'SETTYL') - 10845.08) < 0.011", true],
          ["Stabyl Payments Dr 50150 the fee, with ROUTE", "lines('50150', 'STABYL-PAY').length === 1 && !!lines('50150', 'STABYL-PAY')[0].dims.ROUTE", true],
          ["Stabyl Payments Dr 10210 the rest", "Math.abs(dr('10210', 'STABYL-PAY') - 97605.67) < 0.011", true],
        ],
      }),
      // P5 repaying KongaPay: previewed, since posting it would shrink the shared facility on every run
      step("Repaid to KongaPay: C1 Rate locked", "otc.rate_agreed", "d0", { client_id: "CL-1101", client_name: "Delta Cocoa Exporters", corridor: "NGN-USD", principal_ngn: 5000000, fee_ngn: 2500, client_sell_rate: 1450, quoted_buy_rate: 1430, expected_settlement_date: "{{d1}}" }, { save: { t18r: "payload.trade_id" } }),
      step("Repaid to KongaPay: P1 Facility earmarked", "otc.facility_drawdown", "d0", { trade_id: "{{t18r}}", amount_ngn: 4948274.63, facility_ref: "KPAY/ICL/2026/001" }, { expect: "recorded" }),
      call("Repaid to KongaPay: P5 with repaid_to_kongapay (preview)", "POST", "/events/preview", {
        body: { event_type: "otc.facility_repaid", external_id: "PM-SC-18-P5K-{{runTag}}", value_date: "{{d1}}", payload: { trade_id: "{{t18r}}", amount_ngn: 4948274.63, repaid_to_kongapay: true, facility_ref: "KPAY/ICL/2026/001" } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no, co) => (r.documents || []).filter((d) => !co || d.company === co).flatMap((d) => d.lines).filter((l) => l.account_no === no);
pm.test("no errors", () => pm.expect(errs).to.eql(""));
pm.test("the principal repaid: Dr 25010 / Cr 10131", () => { pm.expect(ln("25010", "SETTYL").reduce((s, l) => s + l.debit, 0)).to.be.closeTo(4948274.63, 0.011); pm.expect(ln("10131", "SETTYL").reduce((s, l) => s + l.credit, 0)).to.be.closeTo(4948274.63, 0.011); });`,
      }),
      step("Repaid to KongaPay: P5 releases the earmark (the loan stays)", "otc.facility_repaid", "d1", { trade_id: "{{t18r}}", amount_ngn: 4948274.63, facility_ref: "KPAY/ICL/2026/001" }, { expect: "recorded", checks: [["25010 untouched", "has('25010')", false]] }),
      call("C5T The true-up can go down (preview, fees above cost + markup)", "POST", "/events/preview", {
        pre: `pm.collectionVariables.set("tpYear", String(pm.collectionVariables.get("period")).slice(0, 4));`,
        body: { event_type: "otc.settlement_fee_true_up", external_id: "PM-SC-18-C5TD-{{runTag}}", value_date: "{{d2}}", payload: { year: "{{tpYear}}", cost_base_ngn: 1000000, imported_ngn: 0, fees_charged_ngn: 5000000, markup_pct: 8, route: "B-DIRECT", corridor: "NGN-USD" } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no, co) => (r.documents || []).filter((d) => !co || d.company === co).flatMap((d) => d.lines).filter((l) => l.account_no === no);
pm.test("no errors, or this year is already trued up", () => pm.expect(!errs || /already trues up/.test(errs), errs).to.eql(true));
if (!errs) pm.test("Settyl Dr 40510 NGN 3,920,000 (1,000,000 × 1.08 − 5,000,000)", () => pm.expect(ln("40510", "SETTYL").reduce((s, l) => s + l.debit - l.credit, 0)).to.be.closeTo(3920000, 0.011));`,
      }),
      call("Transfer-pricing settings history", "GET", "/settings/otc-charges/history", { script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
pm.test("a list", () => pm.expect(pm.response.json().data).to.be.an("array"));` }),
      call("Next year's settlement fee proposed from this year", "GET", "/transfer-pricing/settlement-fee-proposal?year={{nextYear}}", {
        pre: `pm.collectionVariables.set("nextYear", String(Number(String(pm.collectionVariables.get("period")).slice(0, 4)) + 1));`,
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
pm.test("cost base, markup and margins", () => { pm.expect(r.cost_base_ngn).to.be.a("number"); pm.expect(r.markup_pct).to.be.a("number"); pm.expect(r.expected_margin_ngn).to.be.a("number"); });`,
      }),
      call("The year's intercompany charges (local file export)", "GET", "/intercompany/export?year={{nextYear}}", {
        pre: `pm.collectionVariables.set("nextYear", String(Number(String(pm.collectionVariables.get("period")).slice(0, 4))));`,
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const rows = pm.response.json().rows || [];
pm.test("this run's Settyl recharge is in it", () => pm.expect(rows.some((x) => x.pair === "STABYL-INC → SETTYL" && x.type === "Shared services (ICR)")).to.eql(true));`,
      }),
    ],
  },
];

// ── Stabyl Pro ────────────────────────────────────────────────────────────────────────────────
const pro = [
  {
    id: "P1",
    name: "P1 NGN client",
    description: "Naira in through the KongaPay virtual account, out gross and net of Stabyl's fee; the day's naira trading fees and their sweep to own funds.",
    steps: [
      step("D1 NGN deposit", "pro.ngn_deposit", "d0", { client_id: "CL-2201", client_name: "Okafor Ventures", amount_ngn: 25000000 }, { checks: [["Cr 21110 NGN 25,000,000", "cr('21110')", 25000000]] }),
      step("W1 NGN withdrawal, GROSS", "pro.ngn_withdrawal", "d0", { client_id: "CL-2201", client_name: "Okafor Ventures", amount_ngn: 1000000, stabyl_fee_ngn: 100, presentation: "GROSS" }),
      step("W1 NGN withdrawal, NET", "pro.ngn_withdrawal", "d0", { client_id: "CL-2201", client_name: "Okafor Ventures", amount_ngn: 500000, stabyl_fee_ngn: 100, presentation: "NET" }),
      // More than the client's NGN balance (NGN + cNGN on the Pro portal): refused, nothing posts
      step("W1 NGN withdrawal over the client's balance (refused)", "pro.ngn_withdrawal", "d0", { client_id: "CL-2201", client_name: "Okafor Ventures", amount_ngn: 10000000000, stabyl_fee_ngn: 100, presentation: "GROSS" }, {
        expect: "failed",
        checks: [
          ["refused for the client's NGN balance", "(r.errors || []).some((e) => /^CL-2201 has NGN [\\d,.]+.* on 21110 .*NGN [\\d,.]+ short$/.test(e))", true],
          ["refused at validation, never sent to BC", "r.failure_stage", "validation"],
        ],
      }),
      step("T2 NGN trading fees (EXTERNAL)", "pro.trading_fee", "d0", { trade_date: "{{d0}}", asset: "NGN", fee_amount: 9800, counterparty: "EXTERNAL", trades: 214 }, { checks: [["Cr 40210 NGN 9,800", "cr('40210')", 9800]] }),
      // No amount: the platform sweeps what's left (the surplus less sweeps staged), at least today's fees
      step("T3 NGN fees swept to own funds (amount from the platform)", "pro.fee_sweep", "d0", { asset: "NGN" }, { checks: [["swept at least the day's NGN 9,800 + 200 fees", "dr('10210') >= 10000", true], ["what was swept leaves 10410", "cr('10410') === dr('10210')", true]] }),
    ],
  },
  {
    id: "P2",
    name: "P2 USD client",
    description: "USD in at Bridge and at Augustus; out by wire (with a client charge) and by SWIFT. Bridge's rail fees accrue to 20120.",
    steps: [
      step("D2 USD deposit at Bridge", "pro.usd_deposit", "d0", { client_id: "CL-2214", client_name: "Harbor Freight Imports", amount_usd: 50000, account: "BRIDGE" }, { checks: [["Dr 10330 (CLIENT)", "dr('10330')", 50000]] }),
      step("D2 USD deposit at Augustus", "pro.usd_deposit", "d0", { client_id: "CL-2214", client_name: "Harbor Freight Imports", amount_usd: 25000, account: "AUGUSTUS", payment_rail: "FEDWIRE" }, { checks: [["Dr 10451 FBO (CLIENT)", "dr('10451')", 25000], ["Cr 21110 the client in full", "cr('21110')", 25000], ["incoming Fedwire $15 to 50110", "dr('50110')", 15], ["paid from the DDA 10450", "cr('10450')", 15]] }),
      step("W2 USD withdrawal by wire, client charged", "pro.usd_withdrawal", "d1", { withdrawal_ref: "WDP2A-{{rt}}", client_id: "CL-2214", client_name: "Harbor Freight Imports", amount_usd: 20000, payment_rail: "WIRE", client_charge_usd: 10 }, { checks: [["Bridge wire fee accrued", "has('20120')", true]] }),
      step("W2 USD withdrawal by SWIFT", "pro.usd_withdrawal", "d1", { withdrawal_ref: "WDP2B-{{rt}}", client_id: "CL-2214", client_name: "Harbor Freight Imports", amount_usd: 10000, payment_rail: "SWIFT" }),
    ],
  },
  {
    id: "P3",
    name: "P3 Stablecoin client, with rebalancing",
    description: "USDT in, part swept to the treasury wallet. The hot wallet is topped up through Codex (RB2 release, RB3 settle: USDC 100,040 → USDT 100,000, $40 spread to 50135) before the client withdraws USDT 100,000.",
    steps: [
      step("D3 USDT deposit, 50,000 to treasury", "pro.stablecoin_deposit", "d0", { client_id: "CL-2207", client_name: "Lagoon Capital", asset: "USDT", amount: 150000, treasury_amount: 50000, sweep_gas_usd: 0.6, tx_hash: "0x9f3c…a71e" }, { checks: [["Cr 21110 USDT 150,000", "cr('21110')", 150000]] }),
      step("RB2 USDC released to Codex", "rebalancing.release", "d1", { withdrawal_ref: "WDP3-{{rt}}", asset: "USDC", amount: 100040, rail: "CODEX", gas_usd: 1.4, trigger: "WITHDRAWAL" }),
      step("RB3 USDT received from Codex", "rebalancing.settle", "d1", { withdrawal_ref: "WDP3-{{rt}}", sent_asset: "USDC", amount_sent: 100040, received_asset: "USDT", amount_received: 100000, rail: "CODEX", trigger: "WITHDRAWAL", gas_usd: 1.6 }, { checks: [["$40 spread to 50135", "dr('50135')", 40]] }),
      step("W3 USDT withdrawal", "pro.stablecoin_withdrawal", "d1", { withdrawal_ref: "WDP3-{{rt}}", client_id: "CL-2207", client_name: "Lagoon Capital", asset: "USDT", amount: 100000, mtm_charge: 50, network_fee: 1.5, gas_usd: 1.1 }),
    ],
  },
  {
    id: "P4",
    name: "P4 Multigate (GHS, XOF)",
    description: "Cedi and CFA franc collected through Multigate (pay-in fee from own funds, the client's deposit fee as revenue) and paid out (flat payout fee).",
    steps: [
      step("D5 GHS deposit", "pro.multigate_deposit", "d0", { client_id: "CL-2240", client_name: "Accra Cocoa Traders", asset: "GHS", amount: 150000, deposit_fee: 450 }),
      step("W4 GHS payout", "pro.multigate_payout", "d1", { withdrawal_ref: "WDGHS-{{rt}}", client_id: "CL-2240", client_name: "Accra Cocoa Traders", asset: "GHS", amount: 60000 }, { checks: [["GHS 10 fee to 50110", "dr('50110')", 10]] }),
      step("D5 XOF deposit", "pro.multigate_deposit", "d0", { client_id: "CL-2241", client_name: "Dakar Agri Commodities", asset: "XOF", amount: 5000000, deposit_fee: 12500 }),
      step("W4 XOF payout", "pro.multigate_payout", "d1", { withdrawal_ref: "WDXOF-{{rt}}", client_id: "CL-2241", client_name: "Dakar Agri Commodities", asset: "XOF", amount: 2000000 }, { checks: [["XOF 1,100 fee to 50110", "dr('50110')", 1100]] }),
    ],
  },
  {
    id: "P5",
    name: "P5 Client USD on-ramped through a Bridge or Augustus virtual account (D6)",
    description: "Through Bridge: every asset (USDC, USDT, OUSD), by FedNow only (Bridge's virtual accounts; another payment_rail is refused); the developer fee from the console (0.15%) or as sent; Bridge's fee from the order form or as sent (bridge_fee_usd). Through Augustus (provider AUGUSTUS): USDC only, any Schedule A incoming rail (Fedwire by default); the on-ramp fee (50130) and the rail fee (50110) paid from Stabyl's deposit account (10450).",
    steps: [
      step("D6 USDC / FEDNOW, console developer fee", "pro.bridge_va_onramp", "d0", { client_id: "CL-2230", client_name: "Swift Harbour Logistics", usd_deposited: 20000, asset: "USDC", payment_rail: "FEDNOW", va_reference: "PM-VA-1-{{runTag}}" }, { checks: [["Dr 10322 USDC (CLIENT) 19,970", "dr('10322')", 20000], ["Cr 40260 developer fee $30", "cr('40260')", 30], ["Cr 21110 USDC 19,970", "cr('21110')", 19970]] }),
      step("D6 USDT / FEDNOW", "pro.bridge_va_onramp", "d0", { client_id: "CL-2230", client_name: "Swift Harbour Logistics", usd_deposited: 15000, asset: "USDT", payment_rail: "FEDNOW", va_reference: "PM-VA-2-{{runTag}}" }, { checks: [["Cr 21110 USDT", "cr('21110')", 14977.5], ["Dr 10321 USDT", "dr('10321')", 15000]] }),
      step("D6 OUSD / FEDNOW", "pro.bridge_va_onramp", "d0", { client_id: "CL-2230", client_name: "Swift Harbour Logistics", usd_deposited: 30000, asset: "OUSD", payment_rail: "FEDNOW", va_reference: "PM-VA-3-{{runTag}}" }, { checks: [["Dr 10323 OUSD", "dr('10323')", 30000], ["Cr 21110 OUSD", "cr('21110')", 29955]] }),
      step("D6 USDC by SWIFT through Bridge: refused (FedNow only)", "pro.bridge_va_onramp", "d1", { client_id: "CL-2230", client_name: "Swift Harbour Logistics", usd_deposited: 40000, asset: "USDC", payment_rail: "SWIFT", va_reference: "PM-VA-4-{{runTag}}" }, { expect: "failed", checks: [["refused", "(r.errors || []).some((e) => /FEDNOW only/.test(e))", true]] }),
      step("D6 USDT, no payment_rail (FedNow)", "pro.bridge_va_onramp", "d1", { client_id: "CL-2230", client_name: "Swift Harbour Logistics", usd_deposited: 5000, asset: "USDT", va_reference: "PM-VA-5-{{runTag}}" }, { checks: [["Bridge fee accrued (20120)", "has('20120')", true]] }),
      step("D6 USDC, developer fee as sent", "pro.bridge_va_onramp", "d1", { client_id: "CL-2230", client_name: "Swift Harbour Logistics", usd_deposited: 23526, asset: "USDC", amount_credited: 23490.71, developer_fee: 35.29, payment_rail: "FEDNOW", va_reference: "PM-VA-6-{{runTag}}" }, { checks: [["Cr 40260 $35.29", "cr('40260')", 35.29], ["Cr 21110 23,490.71", "cr('21110')", 23490.71]] }),
      step("D6 USDT, Bridge fee as sent (bridge_fee_usd)", "pro.bridge_va_onramp", "d1", { client_id: "CL-2230", client_name: "Swift Harbour Logistics", usd_deposited: 10000, asset: "USDT", payment_rail: "FEDNOW", bridge_fee_usd: 12.5, va_reference: "PM-VA-7-{{runTag}}" }, { checks: [["one 20120 line of $12.50", "lines('20120').length === 1 && cr('20120')", 12.5]] }),
      step("D6 USDC through Augustus, Fedwire", "pro.bridge_va_onramp", "d1", { client_id: "CL-2230", client_name: "Swift Harbour Logistics", provider: "AUGUSTUS", usd_deposited: 20000, asset: "USDC", payment_rail: "FEDWIRE", va_reference: "PM-VA-8-{{runTag}}" }, { checks: [["Cr 21110 USDC 19,970", "cr('21110')", 19970], ["Cr 40260 developer fee $30", "cr('40260')", 30], ["Fedwire incoming $15 to 50110", "dr('50110')", 15], ["on-ramp fee to 50130 (RAIL AUGUSTUS, at least $5)", "lines('50130').every((l) => l.dims.RAIL === 'AUGUSTUS') && dr('50130') >= 5", true], ["fees paid from 10450", "Math.abs(cr('10450') - dr('50110') - dr('50130')) < 0.005", true], ["nothing accrued to Bridge", "has('20120')", false]] }),
      step("D6 USDT through Augustus: refused (USDC only)", "pro.bridge_va_onramp", "d1", { client_id: "CL-2230", client_name: "Swift Harbour Logistics", provider: "AUGUSTUS", usd_deposited: 5000, asset: "USDT", va_reference: "PM-VA-9-{{runTag}}" }, { expect: "failed", checks: [["refused", "(r.errors || []).some((e) => /USDC only/.test(e))", true]] }),
    ],
  },
  {
    id: "P6",
    name: "P6 Credit trades",
    description: "Atrium buys on credit and pays the next day (credit-backed T1 → T4). Meridian sells on credit, defaults and is closed out with a replacement trade with Okafor at a moved rate (T1 → T5: a close-out loss). Credit-backed orders need the client's credit privilege (Clients), so both get it first.",
    steps: [
      call("Clients: Atrium has the credit privilege (USD 100,000)", "PATCH", "/clients/CL-2290", { body: { credit_enabled: true, credit_limit_usd: 100000, pro_role: "ATRIUM" }, script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));\npm.test("credit enabled", () => pm.expect(pm.response.json().credit_enabled).to.eql(true));` }),
      call("Clients: Meridian has the credit privilege (USD 50,000)", "PATCH", "/clients/CL-2291", { body: { credit_enabled: true, credit_limit_usd: 50000 }, script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));` }),
      step("T1 Credit-backed: Atrium buys USDT 10,000 at 1,500", "pro.order_match", "d0", { trade_ref: "PM-SC-P6-CR1-{{runTag}}", buyer_id: "CL-2290", seller_id: "CL-2201", base_asset: "USDT", base_amount: 10000, quote_asset: "NGN", quote_rate: 1500, credit_side: "BUYER" }, {
        save: { pmP6T1: "document_no" },
        checks: [["Dr 11710 the naira owed", "dr('11710')", 15000000], ["owed by Atrium", "lines('11710')[0].dims.CUSTOMER", "CL-2290"], ["Okafor credited the naira", "lines('21110').find((l) => l.currency === 'NGN' && l.credit > 0).dims.CUSTOMER", "CL-2201"]],
      }),
      step("T4 Atrium pays the next day", "pro.credit_trade_funded", "d1", { trade_ref: "PM-SC-P6-CR1-{{runTag}}" }, {
        checks: [["Cr 11710", "cr('11710')", 15000000], ["under the trade's document number", "r.document_no === String(pm.collectionVariables.get('pmP6T1')).replace(/-1T1$/, '-1T4')", true]],
      }),
      step("T1 Credit-backed: Meridian sells USDC 20,000 at 1,450", "pro.order_match", "d0", { trade_ref: "PM-SC-P6-CR2-{{runTag}}", buyer_id: "CL-2207", seller_id: "CL-2291", base_asset: "USDC", base_amount: 20000, quote_asset: "NGN", quote_rate: 1450, credit_side: "SELLER" }, {
        checks: [["Dr 11710 the USDC owed", "dr('11710')", 20000]],
      }),
      step("T5 Meridian defaults: replacement trade with Okafor at 1,455", "pro.credit_trade_closeout", "d2", { trade_ref: "PM-SC-P6-CR2-{{runTag}}", counterparty_id: "CL-2201", execution_rate: 1455 }, {
        checks: [
          ["Cr 11710 the USDC owed", "cr('11710')", 20000],
          ["Okafor sells the USDC", "lines('21110').find((l) => l.currency === 'USDC' && l.debit > 0).dims.CUSTOMER", "CL-2201"],
          ["Meridian's whole reserve to 21120", "lines('21120').find((l) => l.credit > 0).amount_fcy", 29000000],
          ["21120 nets to nothing", "Math.abs(dr('21120') - cr('21120')) < 0.01", true],
          ["NGN 29,100,000 for a NGN 29,000,000 reserve: a close-out loss (79040)", "dr('79040')", 100000],
        ],
      }),
    ],
  },
  {
    id: "P7",
    name: "P7 Trading fees, every counterparty",
    description: "The day's fee summary by asset and counterparty (EXTERNAL, LP, ATRIUM), and a coin fee swept to own funds.",
    steps: [
      step("T2 USDT fees (EXTERNAL)", "pro.trading_fee", "d1", { trade_date: "{{d1}}", asset: "USDT", fee_amount: 42.5, counterparty: "EXTERNAL", trades: 37 }),
      step("T2 USDC fees (LP)", "pro.trading_fee", "d1", { trade_date: "{{d1}}", asset: "USDC", fee_amount: 18, counterparty: "LP", trades: 9 }),
      step("T2 Atrium fees (refused: the market maker pays no trading fee)", "pro.trading_fee", "d1", { trade_date: "{{d1}}", asset: "NGN", fee_amount: 12000, counterparty: "ATRIUM", trades: 21 }, { expect: "failed", checks: [["ATRIUM isn't a fee counterparty", "(r.errors || []).some((e) => /counterparty must be EXTERNAL, LP/.test(e))", true]] }),
      step("T3 USDT fees swept to own funds (amount from the platform)", "pro.fee_sweep", "d1", { asset: "USDT" }, { checks: [["swept at least the day's USDT 42.50 fees", "dr('10411') >= 42.5", true]] }),
    ],
  },
  {
    id: "P8",
    name: "P8 Order book (T1) and credit-backed orders",
    description: "Each match on the order book posts between the two clients' balances on 21110, with each external side's trading fee on the asset it receives (its own rate, else 5 bps; Atrium and the OTC desk pay none). A match against the OTC desk books only the client's side (the desk's is its OTC step). A credit-backed order needs the client's credit privilege and headroom in its USD limit: what it owes is Dr 11710, what it got is reserved (no withdrawal) until it pays (T4) or, past the 48-hour terms, Stabyl closes it out at spot (T5): the reserved coin taken, the naira funded from own funds, the 1% default fee (40270) and the close-out gain or loss (79040).",
    steps: [
      call("Clients: a client without the credit privilege", "POST", "/clients", { body: { name: "PM no-credit {{runTag}}" }, save: { pmNoCredit: "id" }, script: `pm.test("HTTP 201", () => pm.response.to.have.status(201));` }),
      call("Clients: Atrium has the credit privilege (USD 100,000)", "PATCH", "/clients/CL-2290", { body: { credit_enabled: true, credit_limit_usd: 100000, pro_role: "ATRIUM" }, script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));\npm.test("credit enabled", () => pm.expect(pm.response.json().credit_enabled).to.eql(true));` }),
      step("T1 Match, client to client (USDT 1,000 at 1,450)", "pro.order_match", "d0", { trade_ref: "PM-TB-1-{{runTag}}", buyer_id: "CL-2201", buyer_name: "Okafor Ventures", seller_id: "CL-2207", seller_name: "Lagoon Capital", base_asset: "USDT", base_amount: 1000, quote_asset: "NGN", quote_amount: 1450000, counterparty: "EXTERNAL" }, {
        checks: [
          ["the seller gives the USDT", "lines('21110').find((l) => l.currency === 'USDT' && l.debit > 0).dims.CUSTOMER", "CL-2207"],
          ["the buyer gets it", "lines('21110').find((l) => l.currency === 'USDT' && l.credit > 0).dims.CUSTOMER", "CL-2201"],
          ["the buyer pays the naira", "lines('21110').find((l) => l.currency === 'NGN' && l.debit > 0).dims.CUSTOMER", "CL-2201"],
          ["the buyer's fee in the USDT it gets", "lines('40210').find((l) => l.currency === 'USDT').dims.CUSTOMER", "CL-2201"],
          ["the seller's fee in the naira it gets", "lines('40210').find((l) => l.currency === 'NGN').dims.CUSTOMER", "CL-2207"],
          ["fees at the client's rate", "r.payload.buyer_fee_bps >= 0 && r.payload.seller_fee_bps >= 0", true],
        ],
      }),
      step("T1 Match with its trade date", "pro.order_match", "d0", { trade_ref: "PM-TB-3-{{runTag}}", trade_date: "{{d0}}", buyer_id: "CL-2201", seller_id: "CL-2207", base_asset: "USDT", base_amount: 200, quote_asset: "NGN", quote_rate: 1450 }, {
        checks: [
          ["kept on the journal", "!!r.payload.trade_date", true],
          ["executed on that day", "String(r.payload.executed_at).slice(0, 10) === r.payload.trade_date", true],
          ["the quote amount from the rate", "r.payload.quote_amount", 290000],
          ["in the memo", "!!memo('Trade date')", true],
        ],
      }),
      step("T1 Trade date in the future (refused)", "pro.order_match", "d0", { trade_ref: "PM-TB-4-{{runTag}}", trade_date: "2099-01-01", buyer_id: "CL-2201", seller_id: "CL-2207", base_asset: "USDT", base_amount: 200, quote_asset: "NGN", quote_rate: 1450 }, {
        expect: "failed",
        checks: [["in the future", "(r.errors || []).some((e) => /is in the future/.test(e))", true]],
      }),
      step("T1 Match against the OTC desk (the desk buys USDT 100)", "pro.order_match", "d0", { trade_ref: "PM-TB-2-{{runTag}}", buyer_id: "DESK", seller_id: "CL-2207", seller_name: "Lagoon Capital", base_asset: "USDT", base_amount: 100, quote_asset: "NGN", quote_amount: 145000, counterparty: "DESK" }, {
        checks: [
          ["the client's USDT leaves client money", "lines('10321')[0].dims.HOLDER", "CLIENT"],
          ["its naira comes into client money", "dr('10410')", 145000],
          ["the desk's own side is its OTC step's", "has('10310')", false],
          ["only the client pays a fee", "lines('40210').every((l) => l.dims.CUSTOMER === 'CL-2207')", true],
          ["asks for the OTC trade", "(r.warnings || []).some((w) => /otc_trade_id/.test(w))", true],
        ],
      }),
      step("T1 Credit-backed, client without the privilege (refused)", "pro.order_match", "d0", { trade_ref: "PM-CR-T1X-{{runTag}}", buyer_id: "{{pmNoCredit}}", seller_id: "CL-2207", base_asset: "USDT", base_amount: 100, quote_asset: "NGN", quote_amount: 145000, credit_side: "BUYER" }, {
        expect: "failed",
        checks: [["no credit privilege", "(r.errors || []).some((e) => /doesn't have the credit privilege/.test(e))", true]],
      }),
      step("T1 Credit-backed, over Atrium's USD 100,000 limit (refused)", "pro.order_match", "d0", { trade_ref: "PM-CR-T1Y-{{runTag}}", buyer_id: "CL-2290", seller_id: "CL-2207", base_asset: "USDT", base_amount: 101000, quote_asset: "NGN", quote_amount: 146450000, credit_side: "BUYER", counterparty: "ATRIUM" }, {
        expect: "failed",
        checks: [["over the limit", "(r.errors || []).some((e) => /over its USD [\\d,.]+ limit/.test(e))", true]],
      }),
      step("T1 Credit-backed: Atrium buys USDT 2,000 before funding", "pro.order_match", "d0", { trade_ref: "PM-CR-T1A-{{runTag}}", buyer_id: "CL-2290", seller_id: "CL-2207", base_asset: "USDT", base_amount: 2000, quote_asset: "NGN", quote_amount: 2900000, credit_side: "BUYER", counterparty: "ATRIUM" }, {
        save: { pmT1A: "document_no" },
        checks: [
          ["Dr 11710 the naira owed", "dr('11710')", 2900000],
          ["owed by Atrium", "lines('11710')[0].dims.CUSTOMER", "CL-2290"],
          ["the seller credited in full", "lines('21110').find((l) => l.currency === 'NGN').dims.CUSTOMER", "CL-2207"],
          ["due 48 hours later", "!!r.payload.due_at", true],
          ["Atrium pays no trading fee", "lines('40210').every((l) => l.dims.CUSTOMER !== 'CL-2290')", true],
        ],
      }),
      step("W3 Atrium withdraws the reserved USDT (refused)", "pro.stablecoin_withdrawal", "d0", { withdrawal_ref: "WDRES-{{rt}}", client_id: "CL-2290", client_name: "Atrium Markets", asset: "USDT", amount: 10000000 }, {
        expect: "failed",
        checks: [["the USDT is reserved", "(r.errors || []).some((e) => /reserved against credit-backed/.test(e))", true]],
      }),
      step("T4 Atrium pays (amount from the trade)", "pro.credit_trade_funded", "d1", { trade_ref: "PM-CR-T1A-{{runTag}}" }, { checks: [["Cr 11710 all that's open", "cr('11710')", 2900000], ["Atrium's", "r.payload.client_id", "CL-2290"], ["under the trade's document number (…-1T4)", "r.document_no === String(pm.collectionVariables.get('pmT1A')).replace(/-1T1$/, '-1T4')", true]] }),
      step("D1 Atrium deposits naira", "pro.ngn_deposit", "d0", { client_id: "CL-2290", client_name: "Atrium Markets", amount_ngn: 1000000 }, { checks: [["Cr 21110 NGN 1,000,000", "cr('21110')", 1000000]] }),
      step("T1 Credit-backed: Atrium buys USDT 500", "pro.order_match", "d0", { trade_ref: "PM-CR-T1C-{{runTag}}", trade_date: "{{d0}}", buyer_id: "CL-2290", seller_id: "CL-2207", base_asset: "USDT", base_amount: 500, quote_asset: "NGN", quote_rate: 1450, credit_side: "BUYER" }, { checks: [["Dr 11710 the naira owed", "dr('11710')", 725000]] }),
      step("T4 Atrium pays from its balance", "pro.credit_trade_funded", "d1", { trade_ref: "PM-CR-T1C-{{runTag}}", funded_from: "BALANCE" }, {
        checks: [
          ["Cr 11710 all that's open", "cr('11710')", 725000],
          ["off Atrium's naira balance", "lines('21110').find((l) => l.debit > 0).dims.CUSTOMER", "CL-2290"],
          ["Dr 21110 NGN", "dr('21110')", 725000],
          ["no money moves", "has('10410')", false],
        ],
      }),
      step("T1 Credit-backed: Atrium buys USDT 1,000, then doesn't pay", "pro.order_match", "d0", { trade_ref: "PM-CR-T1B-{{runTag}}", buyer_id: "CL-2290", seller_id: "CL-2207", base_asset: "USDT", base_amount: 1000, quote_asset: "NGN", quote_amount: 1450000, credit_side: "BUYER", counterparty: "ATRIUM" }),
      step("T5 Without execution_rate (refused)", "pro.credit_trade_closeout", "d2", { trade_ref: "PM-CR-T1B-{{runTag}}", counterparty_id: "CL-2201" }, {
        expect: "failed",
        checks: [["the rate is required", "(r.errors || []).some((e) => /execution_rate is required/.test(e))", true]],
      }),
      step("T5 Against the OTC desk (refused: a client takes the other side)", "pro.credit_trade_closeout", "d2", { trade_ref: "PM-CR-T1B-{{runTag}}", counterparty_id: "DESK", execution_rate: 1400 }, {
        expect: "failed",
        checks: [["a client, not the desk", "(r.errors || []).some((e) => /not the OTC desk/.test(e))", true]],
      }),
      step("T5 Replacement trade with Okafor at 1,400 (the naira weakened)", "pro.credit_trade_closeout", "d2", { trade_ref: "PM-CR-T1B-{{runTag}}", counterparty_id: "CL-2201", execution_rate: 1400 }, {
        checks: [
          ["Cr 11710 what's owed", "cr('11710')", 1450000],
          ["Okafor pays the naira owed", "lines('21110').find((l) => l.currency === 'NGN' && l.debit > 0).dims.CUSTOMER", "CL-2201"],
          ["Atrium's whole reserve to 21120", "lines('21120').find((l) => l.credit > 0).amount_fcy", 1000],
          ["Okafor gets USDT 1,450,000 ÷ 1,400", "lines('21110').find((l) => l.currency === 'USDT' && l.credit > 0 && l.dims.CUSTOMER === 'CL-2201').amount_fcy", 1035.71],
          ["Okafor's trading fee (40210)", "lines('40210').some((l) => l.credit > 0 && l.dims.CUSTOMER === 'CL-2201')", true],
          ["21120 nets to nothing", "Math.abs(dr('21120') - cr('21120')) < 0.01", true],
          ["the difference is a close-out loss (79040)", "dr('79040')", 35.71],
          ["1% default fee in USDT, at the rate (40270)", "cr('40270')", 10.36],
        ],
      }),
      // A seller on credit: its own trading fee on the match is reversed, so its reserve is whole
      step("T1 Credit-backed: Meridian sells USDT 500 before funding", "pro.order_match", "d0", { trade_ref: "PM-CR-T1D-{{runTag}}", trade_date: "{{d0}}", buyer_id: "CL-2207", seller_id: "CL-2291", base_asset: "USDT", base_amount: 500, quote_asset: "NGN", quote_rate: 1450, credit_side: "SELLER" }, {
        save: { pmT1D: "document_no" },
        checks: [["Dr 11710 the USDT owed", "dr('11710')", 500], ["Meridian's fee on the naira", "lines('40210').some((l) => l.dims.CUSTOMER === 'CL-2291')", true]],
      }),
      step("T5 Replacement trade with Atrium at the trade's rate", "pro.credit_trade_closeout", "d2", { trade_ref: "PM-CR-T1D-{{runTag}}", counterparty_id: "CL-2290", execution_rate: 1450 }, {
        checks: [
          ["Meridian's trading fee reversed", "lines('40210').some((l) => l.debit > 0 && l.dims.CUSTOMER === 'CL-2291')", true],
          ["its whole reserve to 21120", "lines('21120').find((l) => l.credit > 0).amount_fcy", 725000],
          ["Atrium sells the USDT", "lines('21110').find((l) => l.currency === 'USDT' && l.debit > 0).dims.CUSTOMER", "CL-2290"],
          ["Atrium pays no trading fee", "lines('40210').every((l) => l.dims.CUSTOMER !== 'CL-2290')", true],
          ["at the trade's rate: no gain or loss", "has('79040')", false],
          ["1% default fee in naira (40270)", "cr('40270')", 7250],
          ["under the trade's document number (…-1T5)", "r.document_no === String(pm.collectionVariables.get('pmT1D')).replace(/-1T1$/, '-1T5')", true],
        ],
      }),
    ],
  },
];

// ── cNGN ──────────────────────────────────────────────────────────────────────────────────────
const cngn = [
  {
    id: "N1",
    name: "N1 Mint and redeem",
    description: "Naira sent to mint cNGN through the portal (M1) and minted the next day (M2: the rate moved, realised FX); a same-day STRAILS mint at par; a redemption (M3 → M4) and a standalone gas payment (M5).",
    steps: [
      step("M1 Mint sent (PORTAL)", "cngn.mint_sent", "d0", { amount_ngn: 100000000, mint_ref: "PM-MINT-1-{{runTag}}", route: "PORTAL" }, { checks: [["Dr 11640", "dr('11640')", 100000000]] }),
      step("M2 Minted, next day", "cngn.minted", "d1", { amount_cngn: 100000000, mint_ref: "PM-MINT-1-{{runTag}}", tx_hash: "0x51be…02cd" }, { checks: [["Cr 11640", "cr('11640')", 100000000]] }),
      step("M1 Mint sent (STRAILS)", "cngn.mint_sent", "d1", { amount_ngn: 50000000, mint_ref: "PM-MINT-2-{{runTag}}", route: "STRAILS" }),
      step("M2 Minted, same day at par", "cngn.minted", "d1", { amount_cngn: 50000000, mint_ref: "PM-MINT-2-{{runTag}}", tx_hash: "0x77aa…19be" }, { checks: [["no realised FX", "has('79010')", false]] }),
      step("M3 Redemption sent", "cngn.redemption_sent", "d1", { amount_cngn: 40000000, redemption_ref: "PM-RDM-1-{{runTag}}", tx_hash: "0x9a40…77e1", gas_usd: 0.04 }, { checks: [["Dr 11650", "dr('11650')", 40000000]] }),
      step("M4 Naira received", "cngn.redemption_received", "d2", { amount_ngn: 40000000, redemption_ref: "PM-RDM-1-{{runTag}}" }, { checks: [["Cr 11650", "cr('11650')", 40000000]] }),
      step("M5 Gas", "cngn.gas", "d2", { gas_usd: 0.03, tx_hash: "0x4c12…a9f0", purpose: "Fee sweep to own-funds wallet" }, { checks: [["Dr 50140", "dr('50140')", 0.03]] }),
    ],
  },
  {
    id: "N2",
    name: "N2 Client deposit and withdrawal",
    description: "A client deposits cNGN 50,000,000 (2 bps fee moved CLIENT → OWN; 10,000,000 swept to the treasury wallet) and withdraws 20,000,000 with the gas recovered.",
    steps: [
      step("CD1–CD2 cNGN deposit", "cngn.client_deposit", "d0", { client_id: "CL-3104", client_name: "Kano Grains Ltd", amount_cngn: 50000000, treasury_amount: 10000000, sweep_gas_usd: 0.05 }, { checks: [["deposit fee cNGN 10,000 to 40430", "cr('40430')", 10000]] }),
      step("CD3 cNGN withdrawal, gas recovered", "cngn.client_withdrawal", "d1", { client_id: "CL-3104", client_name: "Kano Grains Ltd", amount_cngn: 20000000, gas_usd: 0.04, gas_recovered_cngn: 60 }),
    ],
  },
  {
    id: "N3",
    name: "N3 Vantage incentive",
    description: "Three daily accruals on the end-of-day cNGN balance (V2), then the weekly payment (V3) a little above the accrual: the difference trues up 40410.",
    steps: [
      step("V2 Accrual day 1", "cngn.vantage_accrual", "d0", { eod_balance_cngn: 150000000, client_balance_cngn: 50000000, days: 1 }),
      step("V2 Accrual day 2", "cngn.vantage_accrual", "d1", { eod_balance_cngn: 150000000, client_balance_cngn: 30000000, days: 1 }),
      step("V2 Accrual day 3", "cngn.vantage_accrual", "d2", { eod_balance_cngn: 110000000, client_balance_cngn: 30000000, days: 1 }),
      step("V3 Weekly payment, statement above the accrual", "cngn.vantage_payment", "d2", { week_ending: "{{d2}}", amount_cngn: 101200, statement_ref: "PM-VANTAGE-{{runTag}}", tx_hash: "0x7d03…c4b8" }, { checks: [["true-up on 40410", "has('40410')", true]] }),
    ],
  },
  {
    id: "N4",
    name: "N4 Polytope rebate",
    description: "The rebate accrues on each day's qualifying volume (PR1, 2 bps) and is paid in USDT, USDC and naira (PR2; the naira payment trues up 40420).",
    steps: [
      step("PR1 Accrual day 1", "cngn.polytope_accrual", "d0", { report_date: "{{d0}}", qualifying_volume_ngn: 500000000 }, { checks: [["Cr 40420 NGN 100,000", "cr('40420')", 100000]] }),
      step("PR1 Accrual day 2", "cngn.polytope_accrual", "d1", { report_date: "{{d1}}", qualifying_volume_ngn: 400000000 }),
      step("PR1 Accrual day 3", "cngn.polytope_accrual", "d2", { report_date: "{{d2}}", qualifying_volume_ngn: 300000000 }),
      step("PR2 Day 1 paid in USDT", "cngn.polytope_payment", "d2", { report_date: "{{d0}}", asset: "USDT", amount: 69.69, receivable_ngn: 100000 }),
      step("PR2 Day 2 paid in USDC", "cngn.polytope_payment", "d2", { report_date: "{{d1}}", asset: "USDC", amount: 55.75, receivable_ngn: 80000 }),
      step("PR2 Day 3 paid in naira, short", "cngn.polytope_payment", "d2", { report_date: "{{d2}}", asset: "NGN", amount: 59500, receivable_ngn: 60000 }, { checks: [["true-up on 40420", "dr('40420')", 500]] }),
    ],
  },
];


// ── Treasury ──────────────────────────────────────────────────────────────────────────────────
const treasury = [
  {
    id: "T1",
    name: "T1 Treasury: Open Standard fee, OUSD and Bridge rewards",
    description: "Stabyl Payments' treasury. Augustus month-end (previewed, with June 2027 figures): AU1 platform fee less the deposit tier's discount, AU2 interest at the Client Rate, AU3 the tier's transaction-fee discount, AU4 FBO account fees; a waived month's platform fee is refused. The Open Standard programme fee is accrued for the month (OS2, Dr 11610 / Cr 40310), trued up to the statement (OS4), received in OUSD into the rewards wallet (OS3, 10326) and swept to the DFNS treasury wallet (OS5, gas to 50140). USDC is converted to OUSD through Codex (OS6, the spread to 50135). Bridge's USDB rewards ended on 31 Oct 2026 (BR2): a December BR1 is refused, and October's is previewed. BR3 converts Bridge USDB to OUSD.",
    steps: [
      step("OS2 Open Standard fee accrued for the month", "treasury.os_fee_accrual", "d0", { period: "{{period}}", amount_usd: 500 }, { checks: [["Dr 11610 USD 500", "dr('11610')", 500], ["Cr 40310 USD 500", "cr('40310')", 500]] }),
      step("OS4 Statement true-up (USD 520 against 500 accrued)", "treasury.os_fee_trueup", "d1", { period: "{{period}}", statement_usd: 520, accrued_usd: 500 }, { checks: [["Dr 11610 USD 20", "dr('11610')", 20], ["Cr 40310 USD 20", "cr('40310')", 20]] }),
      step("OS3 Fee received in OUSD (rewards wallet)", "treasury.os_fee_received", "d1", { period: "{{period}}", ousd_received: 520, ousd_price: 1, accrued_usd: 520 }, { checks: [["Dr 10326 OUSD 520", "dr('10326')", 520], ["Cr 11610 USD 520", "cr('11610')", 520]] }),
      step("OS5 Rewards swept to the DFNS treasury wallet", "treasury.rewards_transfer", "d2", { amount_ousd: 520, to_account: "10323", gas_usd: 0.9 }, { checks: [["Cr 10326 OUSD 520", "cr('10326')", 520], ["Dr 10323 OUSD 520", "dr('10323')", 520], ["gas to 50140", "dr('50140')", 0.9]] }),
      step("OS6 USDC → OUSD through Codex", "treasury.ousd_conversion", "d2", { from_asset: "USDC", amount_sent: 1000.4, ousd_received: 1000, rail: "CODEX", gas_usd: 1.2, holder: "OWN" }, { checks: [["Dr 10323 OUSD 1,000", "dr('10323')", 1000], ["spread to 50135", "has('50135')", true]] }),
      step("BR1 Bridge USDB rewards in December: refused (ended 31 Oct, BR2)", "treasury.bridge_rewards", "d0", { period: "{{period}}", usdb_amount: 10, usdb_price: 1 }, { expect: "failed", checks: [["refused", "(r.errors || []).some((e) => /rewards ended/.test(e))", true]] }),
      call("BR1 Bridge USDB rewards for October (preview)", "POST", "/events/preview", {
        body: { event_type: "treasury.bridge_rewards", external_id: "PM-SC-T1-BR1-{{runTag}}", value_date: "2026-10-31", payload: { period: "2026-10", usdb_amount: 18250.4, usdb_price: 1 } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no, co) => (r.documents || []).filter((d) => !co || d.company === co).flatMap((d) => d.lines).filter((l) => l.account_no === no);
pm.test("no errors", () => pm.expect(errs).to.eql(""));
pm.test("Dr 10325 USDB / Cr 40320", () => { pm.expect(ln("10325").length).to.eql(1); pm.expect(ln("40320").length).to.eql(1); });`,
      }),
      step("BR3 Bridge USDB → OUSD", "treasury.bridge_usdb_to_ousd", "d2", { usdb_amount: 100, ousd_amount: 100, holder: "OWN" }, { checks: [["Cr 10325 USDB 100", "cr('10325')", 100], ["Dr 10325 OUSD 100", "dr('10325')", 100]] }),
      call("AU1 Augustus platform fee for June 2027 (preview): 50% tier discount", "POST", "/events/preview", {
        body: { event_type: "augustus.platform_fee", external_id: "PM-SC-T1-PLATFORM_FEE-{{runTag}}", value_date: "2027-06-30", payload: { period: "2027-06", fees_due_from: "2027-03", prior_avg_adb_usd: 6000000 } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no) => (r.documents || []).flatMap((d) => d.lines).filter((l) => l.account_no === no);
const sum = (no, side) => Math.round(ln(no).reduce((s, l) => s + Number(l[side] || 0), 0) * 100) / 100;
pm.test("no errors", () => pm.expect(errs).to.eql(""));
pm.test("Dr 61030 / Cr 10450 USD 15,000", () => { pm.expect(sum("61030", "debit")).to.eql(15000); pm.expect(sum("10450", "credit")).to.eql(15000); });`,
      }),
      call("AU2 Augustus interest for June 2027 (preview): 30% of EFFR, ACT/360", "POST", "/events/preview", {
        body: { event_type: "augustus.interest", external_id: "PM-SC-T1-INTEREST-{{runTag}}", value_date: "2027-06-30", payload: { period: "2027-06", effr_pct: 4.33, prior_avg_adb_usd: 6000000, adb_by_day: { "2027-06-01": 6000000 } } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no) => (r.documents || []).flatMap((d) => d.lines).filter((l) => l.account_no === no);
const sum = (no, side) => Math.round(ln(no).reduce((s, l) => s + Number(l[side] || 0), 0) * 100) / 100;
pm.test("no errors", () => pm.expect(errs).to.eql(""));
pm.test("Dr 10450 / Cr 40330 USD 6,495 (30 × 216.50)", () => { pm.expect(sum("40330", "credit")).to.eql(6495); pm.expect(sum("10450", "debit")).to.eql(6495); });`,
      }),
      call("AU3 Augustus transaction-fee discount for June 2027 (preview): 5% back", "POST", "/events/preview", {
        body: { event_type: "augustus.txn_fee_discount", external_id: "PM-SC-T1-TXN_FEE_DISCOUNT-{{runTag}}", value_date: "2027-06-30", payload: { period: "2027-06", prior_avg_adb_usd: 6000000, rail_fees_usd: 100, conversion_fees_usd: 300 } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no) => (r.documents || []).flatMap((d) => d.lines).filter((l) => l.account_no === no);
const sum = (no, side) => Math.round(ln(no).reduce((s, l) => s + Number(l[side] || 0), 0) * 100) / 100;
pm.test("no errors", () => pm.expect(errs).to.eql(""));
pm.test("Dr 10450 20 / Cr 50110 5 and 50130 15", () => { pm.expect(sum("10450", "debit")).to.eql(20); pm.expect(sum("50110", "credit")).to.eql(5); pm.expect(sum("50130", "credit")).to.eql(15); });`,
      }),
      call("AU4 Augustus FBO account fees for June 2027 (preview)", "POST", "/events/preview", {
        body: { event_type: "augustus.fbo_account_fees", external_id: "PM-SC-T1-FBO_ACCOUNT_FEES-{{runTag}}", value_date: "2027-06-30", payload: { period: "2027-06", accounts_opened: 10, accounts_open: 50 } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no) => (r.documents || []).flatMap((d) => d.lines).filter((l) => l.account_no === no);
const sum = (no, side) => Math.round(ln(no).reduce((s, l) => s + Number(l[side] || 0), 0) * 100) / 100;
pm.test("no errors", () => pm.expect(errs).to.eql(""));
pm.test("Dr 50110 USD 70 (10 × $2 + 50 × $1)", () => pm.expect(sum("50110", "debit")).to.eql(70));`,
      }),
      call("AU1 in a waived month: refused (nothing to post)", "POST", "/events/preview", {
        body: { event_type: "augustus.platform_fee", external_id: "PM-SC-T1-PLATFORM_FEE-{{runTag}}", value_date: "2027-06-30", payload: { period: "2027-04", fees_due_from: "2027-03" } },
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const errs = [].concat(r.errors || [], r.error ? [r.error.message] : []).join(" | ");
const ln = (no) => (r.documents || []).flatMap((d) => d.lines).filter((l) => l.account_no === no);
const sum = (no, side) => Math.round(ln(no).reduce((s, l) => s + Number(l[side] || 0), 0) * 100) / 100;
pm.test("refused: waived", () => pm.expect(errs).to.match(/waived/i));`,
      }),
      call("Augustus control", "GET", "/controls/run/otc.augustus?as_of={{d2}}", { script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
pm.test("10450 and 10451 rows", () => pm.expect((r.rows || []).map((x) => x.rec).filter(Boolean)).to.include.members(["AUGUSTUS:10450", "AUGUSTUS:10451"]));` }),
      call("Treasury control", "GET", "/controls/treasury?as_of={{d2}}", { script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));` }),
    ],
  },
];

// ── wrap-up ───────────────────────────────────────────────────────────────────────────────────
const wrapup = [
  {
    id: "TX",
    name: "TX Tax lines and the tax report",
    description: "Tax framework: every revenue line carries its company's default tax code (exempt or non-taxable until the advisors' matrix is signed off), and a GST/HST or VAT code carves the tax out of the tax-inclusive amount onto the tax account, so cash lines don't change. A fee in Stabyl Payments keyed CA-EXEMPT is tagged with no tax line; one left to 40120's default carries the code set on the Tax page (read in 00 Setup), whole fee booked either way; another keyed at CA-HST13 posts USD 100 to 40120 and USD 13 to 20150 Sales Tax Payable out of the 113 received; a Settyl payout fee keyed at NG-VAT7.5 (a manual journal line's tax_code) posts NGN 100,000 to 50110 and NGN 7,500 to 11960 VAT Input. (Settyl's only revenue accounts, 40510 and 40520, take intercompany recharges alone, so a third-party fee can't test output VAT there.) The tax report then shows them by code, Stabyl Payments' also in CAD.",
    steps: [
      step("MJ Stabyl Payments fee keyed CA-EXEMPT", "manual.journal", "d0", { company: "STABYL-PAY", product: "OTC", narration: "PM tax: exempt fee", lines: [{ account_no: "10220", debit: 50, currency: "USD", dims: { HOLDER: "OWN" } }, { account_no: "40120", credit: 50, currency: "USD", dims: { CORRIDOR: "NGN-USD", ROUTE: "A" }, tax_code: "CA-EXEMPT" }] }, { save: { txExemptDoc: "documents[0].document_no" }, checks: [["40120 tagged CA-EXEMPT", "lines('40120')[0].tax_code", "CA-EXEMPT"], ["Cr 40120 the whole fee", "crNet('40120')", 50], ["no tax line", "has('20150')", false]] }),
      step("MJ Stabyl Payments fee at 40120's default (Tax page)", "manual.journal", "d0", { company: "STABYL-PAY", product: "OTC", narration: "PM tax: fee at the default", lines: [{ account_no: "10220", debit: 50, currency: "USD", dims: { HOLDER: "OWN" } }, { account_no: "40120", credit: 50, currency: "USD", dims: { CORRIDOR: "NGN-USD", ROUTE: "A" } }] }, { checks: [["40120 tagged with its default", "(lines('40120')[0].tax_code || null) === (JSON.parse(pm.collectionVariables.get('taxDefaultsPay') || '{}')['40120'] || null)", true], ["the whole fee, tax included", "cr('40120')", 50], ["a tax line only if the default taxes it", "has('20150') === Number(lines('40120')[0].tax_fcy || 0) > 0", true], ["Dr 10220 unchanged 50", "dr('10220')", 50]] }),
      step("MJ Stabyl Payments fee at CA-HST13 (HST carved out)", "manual.journal", "d0", { company: "STABYL-PAY", product: "OTC", narration: "PM tax: HST-able fee", lines: [{ account_no: "10220", debit: 113, currency: "USD", dims: { HOLDER: "OWN" } }, { account_no: "40120", credit: 113, currency: "USD", dims: { CORRIDOR: "NGN-USD", ROUTE: "A" }, tax_code: "CA-HST13" }] }, { checks: [["Cr 40120 the base 100", "crNet('40120')", 100], ["Cr 20150 HST 13", "cr('20150')", 13], ["Dr 10220 unchanged 113", "dr('10220')", 113], ["base tagged CA-HST13", "lines('40120')[0].tax_code", "CA-HST13"], ["tax line tagged", "lines('20150')[0].tax_code", "CA-HST13"]] }),
      step("MJ Settyl payout fee at NG-VAT7.5 (input VAT carved out)", "manual.journal", "d0", { company: "SETTYL", product: "OTC", narration: "PM tax: payout fee with VAT", lines: [{ account_no: "50110", debit: 107500, currency: "NGN", dims: { CORRIDOR: "NGN-USD", ROUTE: "A", RAIL: "KONGAPAY" }, tax_code: "NG-VAT7.5" }, { account_no: "10131", credit: 107500, currency: "NGN", dims: { HOLDER: "OWN" } }] }, { checks: [["Dr 50110 the base 100,000", "drNet('50110')", 100000], ["Dr 11960 VAT input 7,500", "dr('11960')", 7500], ["Cr 10131 unchanged 107,500", "cr('10131')", 107500], ["tax line tagged", "lines('11960')[0].tax_code", "NG-VAT7.5"], ["nothing on intercompany accounts", "['40510', '40520', '13011', '13012'].some((a) => has(a))", false]] }),
      call("Tax report: Settyl", "GET", "/tax/report?company=SETTYL&from={{d0}}&to={{d0}}", {
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const t = pm.response.json();
const v = (t.codes || []).find((c) => c.code === "NG-VAT7.5");
pm.test("NG-VAT7.5 on the report", () => pm.expect(v, JSON.stringify(t.codes)).to.be.an("object"));
pm.test("input tax at least the 7,500 just posted", () => pm.expect(v.lcy.input_tax).to.be.at.least(7500));
pm.test("input tax is 7.5% of purchases", () => pm.expect(Math.abs(v.lcy.input_tax - v.lcy.purchases * 0.075)).to.be.below(0.01 * (t.lines || []).length + 0.01));`,
      }),
      call("Tax report: Stabyl Payments in CAD", "GET", "/tax/report?company=STABYL-PAY&from={{d0}}&to={{d0}}", {
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const t = pm.response.json();
pm.test("return currency CAD", () => pm.expect(t.return_currency).to.eql("CAD"));
// This run's CA-EXEMPT fee is on the report (the period's exempt total can net below it: other exempt lines may be reversals)
const exDoc = pm.collectionVariables.get("txExemptDoc");
pm.test("the CA-EXEMPT fee just posted is an exempt supply of 50", () => pm.expect((t.lines || []).some((l) => l.document_no === exDoc && l.tax_code === "CA-EXEMPT" && l.role === "supply" && Math.abs(Math.abs(l.amount) - 50) < 0.005), exDoc).to.be.true);
pm.test("CA-EXEMPT is listed as exempt", () => pm.expect(((t.codes || []).find((c) => c.code === "CA-EXEMPT") || {}).exempt).to.be.true);
const h = (t.codes || []).find((c) => c.code === "CA-HST13");
pm.test("CA-HST13 on the report", () => pm.expect(h, JSON.stringify(t.codes)).to.be.an("object"));
pm.test("HST at least the 13 just posted", () => pm.expect(h.lcy.output_tax).to.be.at.least(13));
pm.test("HST is 13% of taxable supplies", () => pm.expect(Math.abs(h.lcy.output_tax - h.lcy.supplies * 0.13)).to.be.below(0.01 * (t.lines || []).length + 0.01));
pm.test("HST has a CAD amount", () => pm.expect(h.cad && h.cad.output_tax).to.be.a("number"));
pm.test("every line has a CAD amount", () => (t.lines || []).forEach((l) => pm.expect(l.return_amount, l.document_no).to.be.a("number")));`,
      }),
    ],
  },
  {
    id: "W1",
    name: "W1 Intercompany settlement",
    description: "Settles in cash what is open between the companies (ic.settlement), from the posted balances of each partner's Due To – Stabyl Payments (13012; debit = owed by Stabyl Payments), less anything still waiting to post. Stabyl, Inc. ⇄ Stabyl Payments settles in either direction, in USD. Settyl ⇄ Stabyl Payments settles in NGN when Stabyl Payments owes Settyl (the C5 and P7 recharges). When Settyl's side is a credit, it is client naira Settyl holds for trades still open, which clears through the trades (A1, B1, C4, C2R) and is not paid across in cash: that is logged, not settled. The fee recharges kept apart on each partner's 13011 (KongaPay's payout fee from Settyl, Mercury's from Stabyl, Inc.) are paid by Stabyl Payments with balance RECHARGE.",
    steps: [
      call("Settyl's Due To / Due From – Stabyl Payments", "GET", "/balances?company=SETTYL", { script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));\n${"{{IC_DUE}}"}\nicDue("SETTYL");` }),
      call("Stabyl, Inc.'s Due To / Due From – Stabyl Payments", "GET", "/balances?company=STABYL-INC", { script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));\n${"{{IC_DUE}}"}\nicDue("STABYL-INC");` }),
      call("ICS Settle what is open (direct)", "POST", "/events/batch", {
        body: "{{icBatch}}",
        pre: `const due = ["SETTYL", "STABYL-INC"].flatMap((c) => [pm.collectionVariables.get("icDue_" + c), pm.collectionVariables.get("icRch_" + c)]).filter(Boolean).map((s) => JSON.parse(s));
const d2 = pm.collectionVariables.get("d2"), tag = pm.collectionVariables.get("runTag"), rt = pm.collectionVariables.get("rt"), period = pm.collectionVariables.get("period");
const events = due.map((x, i) => ({ event_type: "ic.settlement", external_id: "PM-SC-W1-ICS" + (i + 1) + "-" + tag, value_date: d2, payload: { partner: x.partner, payer: x.payer, balance: x.balance || "TRADE", [x.partner === "SETTYL" ? "amount_ngn" : "amount_usd"]: x.amount, period, bank_ref: "PM-IC" + (i + 1) + "-" + rt } }));
pm.collectionVariables.set("icCount", String(events.length));
pm.collectionVariables.set("icBatch", JSON.stringify({ direct: true, events }));
console.log("IC settlements", JSON.stringify(events));`,
        script: `pm.test("HTTP 207", () => pm.response.to.have.status(207));
const r = pm.response.json();
pm.test("every settlement posted", () => (r.results || []).forEach((x) => pm.expect(x.status, x.external_id + " " + JSON.stringify(x.errors || x.error || "")).to.eql("posted")));
if (!(r.results || []).length) console.log("Nothing open to settle between the companies");`,
      }),
    ],
  },
  {
    id: "W2",
    name: "W2 Bridge invoice cycle",
    description: "Bridge bills the month (period = d0's month), all dated the month's last day (dMonthEnd, which can be after the run's other dates): the minimum-fee accrual (BM), then an invoice keyed from the ledger — the month's accrued fees in one line plus the minimum's shortfall, so the minimum is billed and its accrual released — posted as BI (Dr 20120 / Cr 20110 AP, true-up to 50130), and paid from 10330 (BP). A month already invoiced is skipped, and BM when the month's minimum is already accrued, so the collection can run again.",
    steps: [
      call("Bridge ledger for the month", "GET", "/bridge/invoices/{{period}}/recon", {
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
const invoiced = (r.ledger?.invoice_journals || []).some((j) => !["rejected", "failed"].includes(j.status));
pm.collectionVariables.set("bridgeLedger", JSON.stringify({ fees_accrued: r.ledger?.fees_accrued || 0, minimum: r.minimum || 0 }));
if (invoiced) { console.log("Bridge " + r.period + " is already invoiced: W2 skipped"); pm.execution.setNextRequest("Client funds"); }
// One minimum accrual (BM) a month: when it is already in, the invoice re-measures it
else if ((r.ledger?.minimum_journals || []).some((j) => !["rejected", "failed"].includes(j.status))) { console.log("Bridge minimum for " + r.period + " already accrued: BM skipped"); pm.execution.setNextRequest("Key the invoice from the ledger"); }`,
      }),
      step("BM Minimum-fee accrual for the month", "otc.bridge_minimum_accrual", "dMonthEnd", { period: "{{period}}" }, { allowRecorded: true }),
      call("Key the invoice from the ledger", "POST", "/bridge/invoices", {
        body: "{{invoiceBody}}",
        pre: `// The month's fees as accrued, and the minimum's shortfall billed on its own line
const led = JSON.parse(pm.collectionVariables.get("bridgeLedger") || "{}");
const fees = Math.round(Number(led.fees_accrued || 0) * 100) / 100;
const minimum = Math.round(Number(led.minimum || 0) * 100) / 100;
const shortfall = Math.max(0, Math.round((minimum - fees) * 100) / 100);
const lines = [{ name: "Other usage and account fees", qty: 1, rate: fees, amount: fees }];
if (shortfall) lines.push({ name: "Monthly minimum", qty: 1, rate: shortfall, amount: shortfall });
const tag = pm.collectionVariables.get("rt");
pm.collectionVariables.set("invoiceNo", "PMINV" + tag);
pm.collectionVariables.set("invoiceBody", JSON.stringify({ invoice_no: "PMINV" + tag, period: pm.collectionVariables.get("period"), invoice_date: pm.collectionVariables.get("dMonthEnd"), total: Math.round((fees + shortfall) * 100) / 100, lines }));
console.log("invoice", pm.collectionVariables.get("invoiceBody"));`,
        script: `pm.test("HTTP 201", () => pm.response.to.have.status(201));`,
      }),
      call("BI Stage the invoice journal", "POST", "/bridge/invoices/{{invoiceNo}}/stage", {
        body: { value_date: "{{dMonthEnd}}", external_id: "PM-SC-W2-BI-{{runTag}}" },
        script: `pm.test("HTTP 201", () => pm.response.to.have.status(201));
const r = pm.response.json();
pm.test("staged", () => pm.expect(r.status, JSON.stringify(r.errors || "")).to.eql("draft"));
pm.collectionVariables.set("biJournal", r.id);`,
      }),
      call("BI Approve", "POST", "/journals/{{biJournal}}/approve", { script: `pm.test("approved", () => pm.expect(pm.response.json().status).to.eql("queued"));` }),
      call("BI Post to BC", "POST", "/journals/{{biJournal}}/post", {
        script: `const r = pm.response.json();
pm.test("BI posted", () => pm.expect(r.status, JSON.stringify(r.errors || r.bc?.response?.error || "")).to.eql("posted"));
const simulated = pm.variables.get("expectSimulated") === "true";
pm.test(simulated ? "simulated BC" : "live BC, not simulated", () => pm.expect(r.bc && r.bc.mode).to.eql(simulated ? "simulated" : "live"));
const lines = (r.documents || []).flatMap((d) => d.lines);
pm.test("20120 accruals cleared to 20110 AP", () => { pm.expect(lines.some((l) => l.account_no === "20120" && l.debit > 0)).to.be.true; pm.expect(lines.some((l) => l.account_no === "20110" && l.credit > 0)).to.be.true; });`,
      }),
      step("BP Invoice paid from 10330", "otc.bridge_invoice_paid", "dMonthEnd", { invoice_no: "{{invoiceNo}}" }, { checks: [["Dr 20110 AP", "dr('20110') > 0", true], ["Cr 10330", "cr('10330') > 0", true]] }),
    ],
  },
  {
    id: "W2b",
    name: "W2b Month-end revaluation (FX1)",
    description: "The console's revaluation (79020): every open foreign-currency balance marked to the day's closing rate, and the open FX forwards to 11910 / 79050, staged with its reversal on the next day. Both are approved and posted. A day already revalued keeps its journals; with nothing to revalue, or no closing rates for the day, the stage is refused (409) and the rest is skipped.",
    steps: [
      call("FX1 Lines to revalue", "GET", "/fx/revaluation?as_of={{d2}}", { script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
pm.test("a list of lines", () => pm.expect(r.lines).to.be.an("array"));
console.log("FX1", r.lines.length, "line(s) at", r.as_of || pm.collectionVariables.get("d2"));` }),
      call("FX1 Stage the revaluation and its reversal", "POST", "/fx/revaluation", {
        body: { as_of: "{{d2}}" },
        script: `const r = pm.response.json();
pm.collectionVariables.unset("fxRev"); pm.collectionVariables.unset("fxRevRev");
if (pm.response.code === 409) { console.log("FX1 not staged:", r.error && r.error.message); pm.test("refused for a reason", () => pm.expect(r.error.message).to.match(/Nothing to revalue|No daily rates/)); }
else {
  pm.test("HTTP 201", () => pm.response.to.have.status(201));
  pm.test("revaluation and reversal", () => { pm.expect(r.revaluation && r.revaluation.event_type).to.eql("fx.revaluation"); pm.expect(r.reversal.payload.reversal_of).to.eql(r.revaluation.id); });
  pm.test("the reversal undoes it", () => { const t = (j) => (j.documents || []).flatMap((d) => d.lines).filter((l) => l.account_no === "79020").reduce((s, l) => s + l.debit - l.credit, 0); pm.expect(t(r.revaluation) + t(r.reversal)).to.be.closeTo(0, 0.011); });
  // staged now (draft), or kept from an earlier run of the same day (posted): never failed
  for (const [k, j] of [["revaluation", r.revaluation], ["reversal", r.reversal]]) pm.test(k + " staged or already posted", () => pm.expect(["draft", "queued", "posted"], j.id + " " + JSON.stringify(j.errors || "")).to.include(j.status));
  if (r.revaluation.status === "draft") pm.collectionVariables.set("fxRev", r.revaluation.id);
  if (r.reversal.status === "draft") pm.collectionVariables.set("fxRevRev", r.reversal.id);
}`,
      }),
      call("FX1 Approve the revaluation", "POST", "/journals/{{fxRev}}/approve", {
        pre: `if (!pm.collectionVariables.get("fxRev")) pm.execution.skipRequest();`,
        script: `const r = pm.response.json();
pm.test("approved", () => pm.expect(r.status, JSON.stringify(r.errors || r.bc?.response?.error || r.error || "")).to.eql("queued"));`,
      }),
      call("FX1 Post the revaluation", "POST", "/journals/{{fxRev}}/post", {
        pre: `if (!pm.collectionVariables.get("fxRev")) pm.execution.skipRequest();`,
        script: `const r = pm.response.json();
pm.test("posted", () => pm.expect(r.status, JSON.stringify(r.errors || r.bc?.response?.error || r.error || "")).to.eql("posted"));`,
      }),
      call("FX1 Approve the reversal", "POST", "/journals/{{fxRevRev}}/approve", {
        pre: `if (!pm.collectionVariables.get("fxRevRev")) pm.execution.skipRequest();`,
        script: `const r = pm.response.json();
pm.test("approved", () => pm.expect(r.status, JSON.stringify(r.errors || r.bc?.response?.error || r.error || "")).to.eql("queued"));`,
      }),
      call("FX1 Post the reversal", "POST", "/journals/{{fxRevRev}}/post", {
        pre: `if (!pm.collectionVariables.get("fxRevRev")) pm.execution.skipRequest();`,
        script: `const r = pm.response.json();
pm.test("posted", () => pm.expect(r.status, JSON.stringify(r.errors || r.bc?.response?.error || r.error || "")).to.eql("posted"));`,
      }),
    ],
  },
  {
    id: "W3",
    name: "W3 Checks (read-only)",
    description: "The controls after the run. These change nothing.",
    steps: [
      call("Client funds", "GET", "/controls/client-funds", { script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));` }),
      call("cNGN control", "GET", "/controls/cngn?as_of={{d2}}", { script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));` }),
      call("OTC tracker: the run's trades", "GET", "/trade-tracker?q=PM-SC", { script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));` }),
      call("Pro tracker", "GET", "/pro-tracker", { script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));` }),
      call("Reconcile with BC", "GET", "/controls/bc-fx-reconciliation?as_of={{d2}}", {
        script: `pm.test("HTTP 200", () => pm.response.to.have.status(200));
const r = pm.response.json();
if (r.skipped) console.log("BC reconciliation skipped:", r.skipped);`,
      }),
    ],
  },
];

// ── Postman JSON ──────────────────────────────────────────────────────────────────────────────
const DATES = `// Dates for the run: all in the past (BC and the daily rates have them) and inside BC's allowed
// posting window. runDate (yyyy-mm-dd), if set, stands in for today: an environment value
// (--env-var runDate=2026-11-20) or the collection variable. pm.variables reads both; the
// collection's own runDate alone would miss --env-var. runFor keeps the day the dates were made
// for: switching environment (November ↔ December) starts a new run even without folder 00.
function initRun(force) {
  const base = pm.variables.get("runDate") || new Date().toISOString().slice(0, 10);
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(base)) throw new Error("runDate must be yyyy-mm-dd, not " + base);
  const changed = !!pm.collectionVariables.get("runTag") && pm.collectionVariables.get("runFor") !== base;
  if (!force && !changed && pm.collectionVariables.get("runTag")) return;
  console.log(changed && !force ? "runDate changed: new run as of" : "run as of", base);
  pm.collectionVariables.set("runFor", base);
  const day = (n) => new Date(Date.parse(base + "T00:00:00Z") - n * 86400000).toISOString().slice(0, 10);
  pm.collectionVariables.set("runTag", String(Date.now()));
  // rt: the run tag's last 8 digits, for references that become BC Document Nos (20 characters at most)
  pm.collectionVariables.set("rt", String(Date.now()).slice(-8));
  pm.collectionVariables.set("dLock", day(10));
  pm.collectionVariables.set("d0", day(3));
  pm.collectionVariables.set("d1", day(2));
  pm.collectionVariables.set("d2", day(1));
  pm.collectionVariables.set("period", day(3).slice(0, 7));
  // The period's last day: the Bridge minimum (BM) is a month-end accrual, and the invoice that
  // re-measures it (BI) and its payment (BP) follow it. It can be after runDate: BM, BI and BP are
  // USD in a USD company, so they need no daily rate, only BC's posting window.
  const p = day(3);
  pm.collectionVariables.set("dMonthEnd", new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)), 0)).toISOString().slice(0, 10));
}`;

const SHARED_TEST = `// A request that got no response (the connection dropped: ECONNRESET, a timeout) is sent once
// more, if that is safe: a GET, or POST /events, whose external_id makes the server answer the
// resend with 409 and the journal the first attempt staged; the step's checks then read that
// journal. "retrying" names the request being resent; the next request's pre-request clears it.
// A 500 from a state save that timed out (Supabase's statement timeout, or no answer from Supabase
// within the server's 30 s) stored nothing either, so it is resent the same way, after 5 s.
const noResponse = !pm.response || !pm.response.code;
let saveTimedOut = false;
if (!noResponse && pm.response.code === 500) {
  let msg = "";
  try { msg = String((pm.response.json().error || {}).message || ""); } catch (e) {}
  saveTimedOut = /statement timeout|TimeoutError|aborted due to timeout/i.test(msg);
}
const resendable = pm.request.method === "GET" || (pm.request.method === "POST" && /\\/events$/.test(pm.request.url.getPath()));
const resent = pm.collectionVariables.get("retrying") === pm.info.requestId;
if (noResponse || saveTimedOut) {
  if (resendable && !resent) {
    console.log(pm.info.requestName + (saveTimedOut ? ": the server's state save timed out (Supabase); sending it once more" : ": no response (the connection dropped); sending it once more"));
    pm.collectionVariables.set("retrying", pm.info.requestId);
    pm.collectionVariables.set("resendQueued", pm.info.requestId); // the request's own tests skip this attempt
    pm.execution.setNextRequest(pm.info.requestId);
  } else if (saveTimedOut) pm.test("the state was saved", () => pm.expect.fail("the server's state save timed out (Supabase) on " + pm.request.method + " " + pm.request.url.getPath() + (resent ? ", sent twice" : ", not resendable") + ": " + pm.response.json().error.message));
  else pm.test("a response came back", () => pm.expect.fail("no response from " + pm.request.method + " " + pm.request.url.getPath() + (resent ? ", sent twice" : "") + ": see the run's error for why"));
}
// Shared checks for every event posted direct (POST /events); a resend's 409 is checked by the step
else if (pm.request.method === "POST" && /\\/events$/.test(pm.request.url.getPath()) && !(resent && pm.response.code === 409)) {
  let ev = {};
  try { ev = JSON.parse(pm.variables.replaceIn(pm.request.body.raw)); } catch (e) {}
  const r = pm.response.json();
  // X-Scenario-Expect lists the statuses a step may end in (a BM with nothing to accrue is recorded)
  const allowed = (pm.request.headers.get("X-Scenario-Expect") || (ev.event_type === "otc.rate_agreed" ? "recorded" : "posted")).split(",");
  const expected = allowed.includes(r.status) ? r.status : allowed[0];
  pm.test("HTTP 201", () => pm.response.to.have.status(201));
  pm.test(ev.event_type + " " + allowed.join(" or "), () => pm.expect(r.status, JSON.stringify(r.errors || r.bc?.response?.error || "")).to.eql(expected));
  if (expected === "posted" && r.status === "posted") {
    const simulated = pm.variables.get("expectSimulated") === "true";
    pm.test(simulated ? "simulated BC" : "live BC, not simulated", () => pm.expect(r.bc && r.bc.mode).to.eql(simulated ? "simulated" : "live"));
    pm.test("BC G/L entry range for every document", () => (r.documents || []).forEach((d) => { const e = (r.bc.entries || []).find((x) => x.document_no === d.document_no); pm.expect(e, d.document_no).to.be.an("object"); pm.expect(e.gl_entry_to).to.be.at.least(e.gl_entry_from); }));
  }
  if ((r.warnings || []).length) console.log(ev.external_id, "warnings:", JSON.stringify(r.warnings));
}`;

const HELPERS_BODY = `const lines = (no, co) => (r.documents || []).filter((d) => !co || d.company === co).flatMap((d) => d.lines || []).filter((l) => l.account_no === no);
// A line's amount as the rule booked it: with the GST/HST or VAT its account's default tax code
// carved out of it added back (tax_fcy, in the line's currency), so the checks hold whatever the
// Tax page's default codes are. drNet / crNet: the amount left on the account after the carve-out.
const gross = (l) => Math.round((Math.abs(Number(l.amount_fcy ?? (l.debit || l.credit))) + Number(l.tax_fcy || 0)) * 100) / 100;
const net = (l) => Math.abs(Number(l.amount_fcy ?? (l.debit || l.credit)));
const sumOf = (ls, f) => Math.round(ls.reduce((s, l) => s + f(l), 0) * 100) / 100;
const dr = (no, co) => sumOf(lines(no, co).filter((l) => l.debit > 0), gross);
const cr = (no, co) => sumOf(lines(no, co).filter((l) => l.credit > 0), gross);
const drNet = (no, co) => sumOf(lines(no, co).filter((l) => l.debit > 0), net);
const crNet = (no, co) => sumOf(lines(no, co).filter((l) => l.credit > 0), net);
const has = (no) => lines(no).length > 0;
const memo = (text) => ((r.memo && r.memo.rows) || []).find((row) => String(row[0]).includes(text));`;
const HELPERS = `const r = pm.response.json();\n${HELPERS_BODY}`;

// W1: what a partner's 13012 (Due To – Stabyl Payments) says is open, posted and still to post
const IC_DUE = `function icDue(partner) {
  pm.collectionVariables.unset("icDue_" + partner);
  pm.collectionVariables.unset("icRch_" + partner);
  // Fee recharges (KongaPay from Settyl, Mercury from Stabyl, Inc.) sit on the partner's 13011, apart from the trade's 13012; only Stabyl Payments owes them
  const rc = pm.response.json().find((x) => x.account_no === "13011") || {};
  const rPosted = Number(rc.net || 0), rOpen = Math.round((rPosted + Number(rc.pending || 0)) * 100) / 100;
  const rAmount = Math.round(Math.min(rOpen, rPosted) * 100) / 100;
  if (rAmount >= 0.01) {
    pm.collectionVariables.set("icRch_" + partner, JSON.stringify({ partner, payer: "STABYL-PAY", amount: rAmount, balance: "RECHARGE" }));
    console.log(partner + ": STABYL-PAY pays recharges " + rAmount);
  } else console.log(partner + ": no fee recharge open (posted " + rPosted + ", with pending " + rOpen + ")");
  const a = pm.response.json().find((x) => x.account_no === "13012") || {};
  const posted = Number(a.net || 0), open = Math.round((posted + Number(a.pending || 0)) * 100) / 100; // debit = owed by Stabyl Payments
  const spOwes = open > 0;
  const amount = Math.round(Math.min(Math.abs(open), Math.abs(posted)) * 100) / 100;
  if (amount < 0.01 || Math.sign(open) !== Math.sign(posted)) return console.log(partner + ": nothing open to settle (posted " + posted + ", with pending " + open + ")");
  if (partner === "SETTYL" && !spOwes) return console.log("SETTYL: Settyl holds NGN " + amount + " of client naira for open trades; it clears through the trades, not in cash");
  pm.collectionVariables.set("icDue_" + partner, JSON.stringify({ partner, payer: spOwes ? "STABYL-PAY" : partner, amount }));
  console.log(partner + ": " + (spOwes ? "STABYL-PAY" : partner) + " pays " + amount);
}`;
const exec = (s) => s.split("\n");
const raw = (body) => (typeof body === "string" ? body : JSON.stringify(body, null, 2));
const jsonBody = (body) => ({ mode: "raw", raw: raw(body), options: { raw: { language: "json" } } });
const url = (p) => {
  const [pathPart, q] = p.split("?");
  return { raw: `{{baseUrl}}${p}`, host: ["{{baseUrl}}"], path: pathPart.split("/").filter(Boolean), ...(q ? { query: q.split("&").map((kv) => ({ key: kv.split("=")[0], value: kv.split("=").slice(1).join("=") })) } : {}) };
};
const savesCode = (save) => Object.entries(save).map(([k, p]) => `if (r && r.${p.split(".").join("?.")}) pm.collectionVariables.set(${JSON.stringify(k)}, r.${p});`).join("\n");
const checksCode = (checks) => checks.map(([label, actual, expected]) => `pm.test(${JSON.stringify(label)}, () => pm.expect(${actual}).to.eql(${JSON.stringify(expected)}));`).join("\n");

function eventItem(sc, s) {
  const code = s.ext || s.name.split(" ")[0].replace(/[^A-Za-z0-9]/g, "");
  const n = (sc.counter[code] = (sc.counter[code] || 0) + 1);
  const ext = `PM-SC-${sc.id}-${code}${n > 1 ? `-${n}` : ""}-{{runTag}}`;
  const body = { direct: true, event_type: s.event_type, external_id: ext, value_date: `{{${s.date}}}`, payload: s.payload };
  const tests = `function stepChecks(r) {
${[HELPERS_BODY, savesCode(s.save), checksCode(s.checks)].filter(Boolean).join("\n")}
}
if (!pm.response || !pm.response.code || pm.collectionVariables.get("resendQueued") === pm.info.requestId) {} // no response, or a timed-out save: the collection's test sends it once more
else if (pm.collectionVariables.get("retrying") === pm.info.requestId && pm.response.code === 409 && pm.response.json().error?.journal_id) {
  // the first attempt reached the server and only its response was lost: check the journal it staged
  const id = pm.response.json().error.journal_id;
  const allowed = (pm.request.headers.get("X-Scenario-Expect") || ${JSON.stringify(s.event_type === "otc.rate_agreed" ? "recorded" : "posted")}).split(",");
  console.log(pm.info.requestName + ": the lost attempt staged " + id + "; checking that journal");
  pm.sendRequest({ url: pm.variables.get("baseUrl") + "/journals/" + id, method: "GET", header: { Authorization: "Bearer " + pm.variables.get("apiKey") } }, (err, res) => {
    pm.test("journal " + id + " read back", () => { pm.expect(err).to.eql(null); pm.expect(res.code).to.eql(200); });
    if (err || res.code !== 200) return;
    const j = Object.assign(res.json(), { resent: true });
    pm.test(${JSON.stringify(s.event_type)} + " " + allowed.join(" or ") + " (first attempt)", () => pm.expect(allowed).to.include(j.status));
    stepChecks(j);
  });
} else stepChecks(pm.response.json());`;
  return {
    name: s.name,
    event: [{ listen: "test", script: { type: "text/javascript", exec: exec(tests) } }],
    request: { method: "POST", header: [{ key: "Content-Type", value: "application/json" }, ...(s.expect || s.allowRecorded ? [{ key: "X-Scenario-Expect", value: s.expect || "posted,recorded" }] : [])], body: jsonBody(body), url: url("/events"), description: s.expect === "failed" ? `${s.event_type} — refused at validation: nothing posts.` : `${s.event_type} — posts to Business Central.` },
  };
}
function callItem(s) {
  const events = [];
  if (s.pre) events.push({ listen: "prerequest", script: { type: "text/javascript", exec: exec(s.pre) } });
  const test = [s.script.replace("{{IC_DUE}}", IC_DUE), s.save && Object.keys(s.save).length ? `const r = pm.response.json();\n${savesCode(s.save)}` : "", s.checks.length ? `${HELPERS}\n${checksCode(s.checks)}` : ""].filter(Boolean).join("\n");
  // no response: the collection's test sends a GET once more, and fails anything else in one assertion
  events.push({ listen: "test", script: { type: "text/javascript", exec: exec(`if (pm.response && pm.response.code && pm.collectionVariables.get("resendQueued") !== pm.info.requestId) {\n${test}\n}`) } });
  return {
    name: s.name,
    event: events,
    request: { method: s.method, header: s.body ? [{ key: "Content-Type", value: "application/json" }] : [], ...(s.body ? { body: jsonBody(s.body) } : {}), url: url(s.url) },
  };
}
const folder = (sc) => {
  sc.counter = {};
  return { name: sc.name, description: sc.description, item: sc.steps.map((s) => (s.kind === "event" ? eventItem(sc, s) : callItem(s))) };
};

const setup = {
  name: "00 Setup",
  description: "Starts a run (new runTag and dates) and checks the key. The run stops here if the key can't post direct.",
  item: [
    {
      name: "Who am I (technical user, direct)",
      event: [
        { listen: "prerequest", script: { type: "text/javascript", exec: exec(`${DATES}\ninitRun(true);`) } },
        {
          listen: "test",
          script: {
            type: "text/javascript",
            exec: exec(`pm.test("HTTP 200", () => pm.response.to.have.status(200));
const me = pm.response.json();
const ok = (me.perms || []).includes("direct");
pm.test("can post direct", () => pm.expect(ok, "this key can't post direct: use the technical user's key").to.be.true);
if (!ok) pm.execution.setNextRequest(null);
console.log("run", pm.collectionVariables.get("runTag"), "dates", pm.collectionVariables.get("dLock"), pm.collectionVariables.get("d0"), pm.collectionVariables.get("d1"), pm.collectionVariables.get("d2"));`),
          },
        },
      ],
      request: { method: "GET", header: [], url: url("/auth/me") },
    },
    {
      name: "Default tax codes in force (Stabyl Payments)",
      event: [
        {
          listen: "test",
          script: {
            type: "text/javascript",
            exec: exec(`pm.test("HTTP 200", () => pm.response.to.have.status(200));
// The checks add carved-out tax back (gross), so they hold whatever the defaults are; TX checks a fee left to 40120's default against this
const map = Object.fromEntries((pm.response.json().accounts || []).map((a) => [a.account_no, a.tax_code]));
pm.collectionVariables.set("taxDefaultsPay", JSON.stringify(map));
pm.collectionVariables.set("taxRatesPay", JSON.stringify(Object.fromEntries((pm.response.json().codes || []).map((c) => [c.code, c.rate]))));
console.log("Stabyl Payments taxable defaults:", JSON.stringify(Object.fromEntries(Object.entries(map).filter(([, c]) => c && !/EXEMPT|NONTAX/.test(c)))));`),
          },
        },
      ],
      request: { method: "GET", header: [], url: url("/tax/defaults?company=STABYL-PAY") },
    },
  ],
};

const collection = {
  info: {
    name: "Stabyl trade scenarios – OTC, Stabyl Pro and cNGN → BC",
    schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    description: `Worked trades for every OTC, Stabyl Pro and cNGN flow the console posts, each step posted to Business Central with direct: true (staged, approved and posted in one call). Generated by postman/scripts/build-trade-scenarios.mjs: edit that, not this file.

Set up: select an environment with \`baseUrl\` and \`apiKey\` (the technical user's key, type secret). Without one, \`baseUrl\` is production (stacc.loyacc.com).

Run the whole collection in order (folder 00 starts a run: new external IDs, so it can be run again and again). Value dates are today − 10 (dLock), − 3 (d0), − 2 (d1) and − 1 (d2); set \`runDate\` (yyyy-mm-dd, e.g. \`--env-var runDate=2026-11-20\`) to run as of another day, with that day's rates already in the rate history (refresh them from that month). They must fall inside BC's allowed posting dates.

November and December: the environments "Stabyl – November (as of 2026-11-20)" and "Stabyl – December (as of 2026-12-20)" (postman/environments/november… and december…) set runDate, so each run posts on the 10th, 17th, 18th and 19th of its month. Pick one, paste the key as apiKey's current value, run the whole collection; then switch and run again. Switching environment starts a new run by itself. The November run needs November's closing rates in the rate history (Settings → Rates (rate history)).

Against a local server in simulated mode, set \`expectSimulated\` to true.

Folders 01–17 are OTC (NGN-USD unless named; the USD-NGN corridor is not included), P1–P7 Stabyl Pro, N1–N4 cNGN, W1 settles intercompany, W2 runs the month's Bridge invoice, W3 reads the controls.`,
  },
  auth: { type: "bearer", bearer: [{ key: "token", value: "{{apiKey}}", type: "string" }] },
  event: [
    { listen: "prerequest", script: { type: "text/javascript", exec: exec(`${DATES}\ninitRun(false);\npm.collectionVariables.unset("resendQueued");\nif (pm.collectionVariables.get("retrying") && pm.collectionVariables.get("retrying") !== pm.info.requestId) pm.collectionVariables.unset("retrying");\n// a resend waits 5 s, so a Supabase that is behind can catch up\nif (pm.collectionVariables.get("retrying") === pm.info.requestId) setTimeout(() => {}, 5000);`) } },
    { listen: "test", script: { type: "text/javascript", exec: exec(SHARED_TEST) } },
  ],
  variable: [
    { key: "baseUrl", value: "https://stacc.loyacc.com/api/v1" },
    { key: "runDate", value: "" },
    { key: "expectSimulated", value: "" },
    ...["runTag", "runFor", "rt", "dLock", "d0", "d1", "d2", "dMonthEnd", "period"].map((key) => ({ key, value: "" })),
  ],
  item: [setup, ...otc.map(folder), ...pro.map(folder), ...cngn.map(folder), ...treasury.map(folder), ...wrapup.map(folder)],
};

fs.writeFileSync(OUT, `${JSON.stringify(collection, null, 2)}\n`);
const count = collection.item.reduce((n, f) => n + f.item.length, 0);
console.log(`Wrote ${path.relative(process.cwd(), OUT)}: ${collection.item.length} folders, ${count} requests`);
