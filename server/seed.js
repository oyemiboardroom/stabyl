// Demo scenario: the worked examples from the posting guides, in every workflow state.
import * as store from "./store.js";
import * as svc from "./service.js";
import { BRIDGE_ACTIVITY_2026_10_11, BRIDGE_INVOICE_NOV_2026, BRIDGE_INVOICE_OCT_2026 } from "./fixtures/bridge-2026-10-11.js";

const PLATFORM = "stabyl-platform";
const CHECKER = "tunde.bakare";
const MAKER = "ada.okonkwo";

const EVENTS = [
  // OTC – Route B-direct, the guide's per-transaction example (fully settled)
  ["otc.client_deposit", "KPAY-STL-881201", "2026-12-07", { trade_id: "TRD-20261207-0042", client_id: "CL-1042", client_name: "Adeyemi Imports Ltd", amount_ngn: 10005000, corridor: "NGN-USD" }, "post"],
  ["otc.conversion_executed", "TRD-20261207-0042", "2026-12-07", { trade_id: "TRD-20261207-0042", client_id: "CL-1042", client_name: "Adeyemi Imports Ltd", principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01", corridor: "NGN-USD" }, "post"],
  ["otc.lp_funded", "KPAY-STL-881214", "2026-12-07", { trade_id: "TRD-20261207-0042", amount_ngn: 9896549.25, usd_due: 6896.55, rate: 1435, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" }, "post"],
  ["otc.lp_confirmed", "LP01-CONF-20261207-0042", "2026-12-07", { trade_id: "TRD-20261207-0042", usd_amount: 6896.55, lp_fee_usd: 5, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" }, "post"],
  ["otc.margin_remitted", "KPAY-STL-881230", "2026-12-07", { amount_ngn: 108450.75, corridor: "NGN-USD", trade_id: "TRD-20261207-0042" }, "post"],
  // Adeyemi came through an agent (AG-001, 10% of spread + fee): the C3 accrued NGN 14,293.35 to 20130; paid net of 5% WHT (AC: NGN 13,578.68 paid, 714.67 to 20140)
  ["otc.agent_commission_paid", "KPAY-PO-AGT-881240", "2026-12-08", { trade_id: "TRD-20261207-0042", agent_id: "AG-001" }, "post"],
  // OTC – Route A, the guide's daily batch figures (part-way through settlement)
  ["otc.client_deposit", "KPAY-STL-882004", "2026-12-08", { trade_id: "TRD-20261208-0051", client_id: "CL-1077", client_name: "Kanem Agro Exports", amount_ngn: 50025000, corridor: "NGN-USD" }, "post"],
  ["otc.conversion_executed", "TRD-20261208-0051", "2026-12-08", { trade_id: "TRD-20261208-0051", client_id: "CL-1077", client_name: "Kanem Agro Exports", principal_ngn: 50000000, fee_ngn: 25000, usd_owed: 34482.76, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "A", rail: "STABYLPRO", corridor: "NGN-USD" }, "post"],
  ["otc.desk_funded", "KPAY-STL-882011", "2026-12-08", { amount_ngn: 49482760.6, rate: 1435, corridor: "NGN-USD", route: "A", trade_id: "TRD-20261208-0051" }, "post"],
  ["otc.desk_purchase", "PRO-DESK-FILL-55120", "2026-12-08", { trade_id: "TRD-20261208-0051", amount_ngn: 49482760.6, asset: "USDT", amount_received: 34482.76, rate: 1435, corridor: "NGN-USD", route: "A" }, "post"],
  // A2b: a third-party maker filled the desk's order; its 5 bps exchange fee is Stabyl Pro revenue
  ["otc.desk_maker_fee", "PRO-MAKER-FEE-55120", "2026-12-08", { trade_id: "TRD-20261208-0051", order_ref: "PRO-DESK-FILL-55120", maker_id: "CL-2207", asset: "NGN", fee_amount: 24741.38, counterparty: "EXTERNAL" }, "post"],
  ["otc.stablecoin_conversion", "CODEX-SWAP-90311", "2026-12-08", { trade_id: "TRD-20261208-0051", from_asset: "USDT", to_asset: "USDC", amount_sent: 34482.76, amount_received: 34479.31, gas_usd: 1.2, rail: "CODEX", route: "A", corridor: "NGN-USD" }, "approve"],
  ["otc.stablecoin_conversion", "CONV-USDC-OUSD-1180", "2026-12-08", { trade_id: "TRD-20261208-0051", from_asset: "USDC", to_asset: "OUSD", amount_sent: 34479.31, amount_received: 34479.31, gas_usd: 0.85, rail: "OPENFX", route: "A", corridor: "NGN-USD" }, "stage"],
  ["otc.bridge_offramp", "BRIDGE-OFR-20261208-77", "2026-12-08", { trade_id: "TRD-20261208-0051", ousd_sent: 34479.31, usd_received: 34479.31, gas_usd: 0.9, route: "A", corridor: "NGN-USD" }, "stage"],
  ["otc.bridge_payout", "BRIDGE-PO-20261208-77", "2026-12-08", { trade_id: "TRD-20261208-0051", usd_amount: 34482.76, swift: true, payments: 1, beneficiary: "Guangzhou Agri Machinery", route: "A", corridor: "NGN-USD" }, "stage"],
  ["otc.margin_remitted", "KPAY-STL-882030", "2026-12-08", { amount_ngn: 542239.4, corridor: "NGN-USD", trade_id: "TRD-20261208-0051" }, "stage"],
  // OTC – Route A arbitrage: after A2 the desk sells the USDT back on Stabyl Pro at 1460 (A2X) and the
  // fill is re-routed to LP01 at 1440 (C3R) for the same USD 6,896.55; NGN 137,931 is left on 10310
  // (40130 gain USD 94.47). LP01 has confirmed the payout (B2-direct); the margin (C4) is staged.
  ["otc.client_deposit", "KPAY-STL-882510", "2026-12-10", { trade_id: "TRD-20261210-0071", client_id: "CL-1042", client_name: "Adeyemi Imports Ltd", amount_ngn: 10005000, corridor: "NGN-USD" }, "post"],
  ["otc.conversion_executed", "TRD-20261210-0071", "2026-12-10", { trade_id: "TRD-20261210-0071", client_id: "CL-1042", client_name: "Adeyemi Imports Ltd", principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "A", rail: "STABYLPRO", corridor: "NGN-USD" }, "post"],
  ["otc.desk_funded", "KPAY-STL-882514", "2026-12-10", { trade_id: "TRD-20261210-0071", corridor: "NGN-USD" }, "post"],
  ["otc.desk_purchase", "PRO-DESK-FILL-55301", "2026-12-10", { trade_id: "TRD-20261210-0071", amount_ngn: 9896549.25, asset: "USDT", amount_received: 6896.55, corridor: "NGN-USD", route: "A" }, "post"],
  ["otc.desk_arbitrage_sale", "PRO-DESK-SELL-55302", "2026-12-10", { trade_id: "TRD-20261210-0071", asset: "USDT", amount_sold: 6896.55, proceeds_ngn: 10068963 }, "post"],
  ["otc.conversion_rerouted", "TRD-20261210-0071-RR", "2026-12-10", { trade_id: "TRD-20261210-0071", route: "B-DIRECT", lp_code: "LP01", lp_rate: 1440 }, "post"],
  ["otc.lp_confirmed", "LP01-CONF-20261210-0071", "2026-12-10", { trade_id: "TRD-20261210-0071", usd_amount: 6896.55 }, "post"],
  ["otc.margin_remitted", "KPAY-STL-882530", "2026-12-10", { trade_id: "TRD-20261210-0071", corridor: "NGN-USD" }, "stage"],
  // OTC – a Route A fill at A2, the coin still on the desk: the tracker offers A3 or Arbitrage
  ["otc.client_deposit", "KPAY-STL-882540", "2026-12-10", { trade_id: "TRD-20261210-0072", client_id: "CL-1077", client_name: "Kanem Agro Exports", amount_ngn: 20010000, corridor: "NGN-USD" }, "post"],
  ["otc.conversion_executed", "TRD-20261210-0072", "2026-12-10", { trade_id: "TRD-20261210-0072", client_id: "CL-1077", client_name: "Kanem Agro Exports", principal_ngn: 20000000, fee_ngn: 10000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "A", rail: "STABYLPRO", corridor: "NGN-USD" }, "post"],
  ["otc.desk_funded", "KPAY-STL-882544", "2026-12-10", { trade_id: "TRD-20261210-0072", corridor: "NGN-USD" }, "post"],
  ["otc.desk_purchase", "PRO-DESK-FILL-55310", "2026-12-10", { trade_id: "TRD-20261210-0072", amount_ngn: 19793098.5, asset: "USDT", amount_received: 13793.1, corridor: "NGN-USD", route: "A" }, "post"],
  // OTC – today's new inflow, open until its own ticket settles
  ["otc.client_deposit", "KPAY-STL-882417", "2026-12-09", { trade_id: "TRD-20261209-0007", client_id: "CL-1090", client_name: "Benue Pharma Ltd", amount_ngn: 20010000, corridor: "NGN-USD" }, "post"],
  // OTC – Route B-via: the LP pays IFX, Stabyl Payments pays out from IFX (payout staged). Ogun came through
  // AG-002 (NGN 0.50 per USD): the C3 accrues NGN 2,413.79, not yet paid, so the tracker offers Pay Kano Brokers (AC)
  ["otc.rate_agreed", "BLT-LOCK-20261209-0031", "2026-12-09", { trade_id: "TRD-20261209-0031", client_id: "CL-1112", client_name: "Ogun Textiles Ltd", principal_ngn: 7000000, fee_ngn: 3500, client_sell_rate: 1450, quoted_buy_rate: 1430, expected_settlement_date: "2026-12-09", route: "B-VIA", corridor: "NGN-USD" }, "record"],
  ["otc.client_deposit", "KPAY-STL-882420", "2026-12-09", { trade_id: "TRD-20261209-0031", client_id: "CL-1112", client_name: "Ogun Textiles Ltd", amount_ngn: 7003500, corridor: "NGN-USD" }, "post"],
  ["otc.conversion_executed", "TRD-20261209-0031", "2026-12-09", { trade_id: "TRD-20261209-0031", client_id: "CL-1112", client_name: "Ogun Textiles Ltd", principal_ngn: 7000000, fee_ngn: 3500, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-VIA", rail: "LP02", corridor: "NGN-USD" }, "post"],
  ["otc.lp_funded", "KPAY-STL-882433", "2026-12-09", { trade_id: "TRD-20261209-0031", amount_ngn: 6927577.3, usd_due: 4827.58, rate: 1435, lp_code: "LP02", route: "B-VIA", corridor: "NGN-USD" }, "post"],
  ["otc.ifx_received", "IFX-RCPT-20261209-0031", "2026-12-09", { usd_amount: 4827.58, lp_code: "LP02", route: "B-VIA", corridor: "NGN-USD", trade_id: "TRD-20261209-0031" }, "post"],
  ["otc.margin_remitted", "KPAY-STL-882440", "2026-12-09", { amount_ngn: 75922.7, corridor: "NGN-USD", trade_id: "TRD-20261209-0031" }, "post"],
  ["otc.ifx_payout", "IFX-PO-20261209-0031", "2026-12-09", { usd_amount: 4827.58, ifx_fee_usd: 15, beneficiary: "Ningbo Textile Machinery", route: "B-VIA", corridor: "NGN-USD", trade_id: "TRD-20261209-0031" }, "stage"],
  // OTC – Route B-Inc: the LP pays Mercury (Stabyl, Inc.); payout through intercompany approved, waiting to post
  ["otc.client_deposit", "KPAY-STL-882451", "2026-12-09", { trade_id: "TRD-20261209-0038", client_id: "CL-1120", client_name: "Enugu Medical Supplies", amount_ngn: 5002500, corridor: "NGN-USD" }, "post"],
  ["otc.conversion_executed", "TRD-20261209-0038", "2026-12-09", { trade_id: "TRD-20261209-0038", client_id: "CL-1120", client_name: "Enugu Medical Supplies", principal_ngn: 5000000, fee_ngn: 2500, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-INC", rail: "LP03", corridor: "NGN-USD" }, "post"],
  ["otc.lp_funded", "KPAY-STL-882460", "2026-12-09", { trade_id: "TRD-20261209-0038", amount_ngn: 4948267.45, usd_due: 3448.27, rate: 1435, lp_code: "LP03", route: "B-INC", corridor: "NGN-USD" }, "post"],
  ["otc.mercury_received", "MERC-RCPT-20261209-0038", "2026-12-09", { usd_amount: 3448.27, lp_code: "LP03", route: "B-INC", corridor: "NGN-USD", trade_id: "TRD-20261209-0038" }, "post"],
  ["otc.margin_remitted", "KPAY-STL-882466", "2026-12-09", { amount_ngn: 54232.55, corridor: "NGN-USD", trade_id: "TRD-20261209-0038" }, "post"],
  ["otc.mercury_payout", "MERC-PO-20261209-0038", "2026-12-09", { usd_amount: 3448.27, mercury_fee_usd: 5, beneficiary: "Medline Industries LP", route: "B-INC", corridor: "NGN-USD", trade_id: "TRD-20261209-0038" }, "approve"],
  // OTC – a rate locked today that settles in 7 days: not regular-way, listed in open locked quotes (D3)
  ["otc.rate_agreed", "BLT-LOCK-20261209-0063", "2026-12-09", { trade_id: "TRD-20261209-0063", client_id: "CL-1131", client_name: "Kaduna Agro Processing", principal_ngn: 15000000, fee_ngn: 7500, client_sell_rate: 1448, quoted_buy_rate: 1429, expected_settlement_date: "2026-12-16", route: "A", corridor: "NGN-USD" }, "record"],
  // OTC – rejected by validation: the Blotter sent no route (gap D12)
  ["otc.conversion_executed", "TRD-20261209-0007", "2026-12-09", { trade_id: "TRD-20261209-0007", client_id: "CL-1090", client_name: "Benue Pharma Ltd", principal_ngn: 20000000, fee_ngn: 10000, client_sell_rate: 1452, quoted_buy_rate: 1433, actual_buy_rate: 1436, rail: "LP02", corridor: "NGN-USD" }, "stage"],
  // OTC – pre-funded trade (section 8): rate locked, Settyl pays the LP from the facility on 8 Dec,
  // the client pays on 9 Dec, the facility is repaid and the month's interest recharged (staged)
  ["otc.rate_agreed", "BLT-LOCK-20261208-0060", "2026-12-08", { trade_id: "TRD-20261208-0060", client_id: "CL-1101", client_name: "Delta Cocoa Exporters", principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, expected_settlement_date: "2026-12-09", route: "B-DIRECT", corridor: "NGN-USD" }, "record"],
  // The NGN 2B facility is on 25010 since its disbursement (P0); P1 earmarks part of it for the trade
  ["otc.facility_disbursed", "KPAY-FAC-DISB-001", "2026-11-01", { amount_ngn: 2000000000, facility_ref: "KPAY/ICL/2026/001", disbursed_on: "2026-11-01" }, "post"],
  ["otc.facility_drawdown", "KPAY-FAC-0019", "2026-12-08", { amount_ngn: 9896549.25, facility_ref: "KPAY/ICL/2026/001", trade_id: "TRD-20261208-0060" }, "record"],
  ["otc.prefunded_funding", "KPAY-MAN-881990", "2026-12-08", { amount_ngn: 9896549.25, rate: 1435, route: "B-DIRECT", lp_code: "LP01", usd_due: 6896.55, corridor: "NGN-USD", trade_id: "TRD-20261208-0060" }, "post"],
  ["otc.conversion_executed", "TRD-20261208-0060", "2026-12-08", { trade_id: "TRD-20261208-0060", client_id: "CL-1101", client_name: "Delta Cocoa Exporters", principal_ngn: 10000000, fee_ngn: 5000, client_sell_rate: 1450, quoted_buy_rate: 1430, actual_buy_rate: 1435, route: "B-DIRECT", rail: "LP01", corridor: "NGN-USD", prefunded: true }, "post"],
  ["otc.lp_confirmed", "LP01-CONF-20261208-0060", "2026-12-08", { trade_id: "TRD-20261208-0060", usd_amount: 6896.55, lp_fee_usd: 5, lp_code: "LP01", route: "B-DIRECT", corridor: "NGN-USD" }, "post"],
  ["otc.facility_interest", "KPAY-FAC-INT-20261208", "2026-12-08", { trade_id: "TRD-20261208-0060", principal_ngn: 9896549.25, rate_pa: 0.27, days: 1, corridor: "NGN-USD" }, "post"],
  ["otc.prefunded_client_paid", "KPAY-STL-882402", "2026-12-09", { client_id: "CL-1101", client_name: "Delta Cocoa Exporters", amount_ngn: 10005000, corridor: "NGN-USD", trade_id: "TRD-20261208-0060" }, "post"],
  ["otc.prefunded_released", "KPAY-MAN-882405", "2026-12-09", { amount_ngn: 10005000, client_id: "CL-1101", trade_id: "TRD-20261208-0060" }, "post"],
  ["otc.margin_remitted", "KPAY-MAN-882408", "2026-12-09", { amount_ngn: 108450.75, corridor: "NGN-USD", trade_id: "TRD-20261208-0060", prefunded: true }, "post"],
  ["otc.facility_repaid", "KPAY-FAC-RPY-0019", "2026-12-09", { amount_ngn: 9896549.25, interest_ngn: 7320.74, facility_ref: "KPAY/ICL/2026/001" }, "post"],
  ["otc.cost_of_funds_recharge", "SETTYL-COF-2026-12", "2026-12-09", { period: "2026-12", interest_ngn: 7320.74, route: "B-DIRECT", corridor: "NGN-USD" }, "stage"],
  // OTC – USDT off-ramp through Augustus (route A variant BANK): Delta Cocoa sends USDT, it's converted to USDC,
  // off-ramped at Augustus and paid to the beneficiary in USD (payout staged)
  ["otc.offramp_agreed", "BLT-OFR-20261211-0081", "2026-12-11", { trade_id: "TRD-20261211-0081", client_id: "CL-1101", client_name: "Delta Cocoa Exporters", destination_amount: 49855, fee_pct: 0.24, beneficiary: "LOTUSMONT LIMITED", expected_settlement_date: "2026-12-11" }, "record"],
  ["otc.offramp_received", "DFNS-OFR-0x4be1c2a9", "2026-12-11", { trade_id: "TRD-20261211-0081", amount_received: 49974.65, tx_hash: "0x4be1…c2a9", variant: "BANK" }, "post"],
  ["otc.stablecoin_conversion", "CODEX-OFR-20261211-0081", "2026-12-11", { trade_id: "TRD-20261211-0081", from_asset: "USDT", to_asset: "USDC", amount_sent: 49974.65, amount_received: 49974.65, gas_usd: 1.2, rail: "CODEX", route: "A", corridor: "USDT-USD" }, "post"],
  ["otc.bank_offramp", "AUG-OFR-20261211-0081", "2026-12-11", { trade_id: "TRD-20261211-0081", usdc_sent: 49974.65, usd_received: 49974.65, gas_usd: 0.4, route: "A", variant: "BANK", corridor: "USDT-USD" }, "post"],
  ["otc.bank_payout", "AUG-PO-20261211-0081", "2026-12-11", { trade_id: "TRD-20261211-0081", usd_amount: 49855, payment_rail: "FEDWIRE", beneficiary: "LOTUSMONT LIMITED", route: "A", variant: "BANK", corridor: "USDT-USD" }, "stage"],
  // OTC – Settyl's November settlement service fee (D10), split by route
  ["otc.settlement_service_fee", "SETTYL-SVC-2026-11", "2026-11-30", { period: "2026-11", amount_ngn: 1250000, allocations: [{ route: "A", corridor: "NGN-USD", amount_ngn: 750000 }, { route: "B-DIRECT", corridor: "NGN-USD", amount_ngn: 500000 }] }, "post"],
  // Stabyl Pro
  ["pro.ngn_deposit", "KPAY-VA-551002", "2026-12-08", { client_id: "CL-2201", client_name: "Okafor Ventures", amount_ngn: 25000000 }, "post"],
  ["pro.stablecoin_deposit", "DFNS-DEP-0x9f3ca71e", "2026-12-08", { client_id: "CL-2207", client_name: "Lagoon Capital", asset: "USDT", amount: 150000, sweep_gas_usd: 0.6, tx_hash: "0x9f3c…a71e" }, "post"],
  ["pro.trading_fee", "TB-FEES-20261208-NGN", "2026-12-08", { trade_date: "2026-12-08", asset: "NGN", fee_amount: 9800, counterparty: "EXTERNAL", trades: 214 }, "post"],
  ["pro.trading_fee", "TB-FEES-20261208-USDT", "2026-12-08", { trade_date: "2026-12-08", asset: "USDT", fee_amount: 42.5, counterparty: "EXTERNAL", trades: 37 }, "post"],
  ["pro.ngn_withdrawal", "KPAY-PO-771340", "2026-12-08", { client_id: "CL-2201", client_name: "Okafor Ventures", amount_ngn: 1000000, stabyl_fee_ngn: 100, presentation: "GROSS" }, "post"],
  ["pro.stablecoin_withdrawal", "WD-77120", "2026-12-08", { withdrawal_ref: "WD-77120", client_id: "CL-2207", client_name: "Lagoon Capital", asset: "USDT", amount: 100000, mtm_charge: 50, network_fee: 1.5, gas_usd: 1.1 }, "post"],
  ["pro.fee_sweep", "TB-SWEEP-20261208-NGN", "2026-12-08", { asset: "NGN", amount: 34641.38 }, "approve"],
  // Stabyl Pro – USD in and out through Bridge (D2, W2); Bridge's fee accrued to 20120, not recovered from the client (P7 open)
  ["pro.usd_deposit", "BRIDGE-DEP-30311", "2026-12-09", { client_id: "CL-2214", client_name: "Harbor Freight Imports", amount_usd: 50000, account: "BRIDGE" }, "post"],
  ["pro.usd_withdrawal", "WD-USD-40118", "2026-12-10", { withdrawal_ref: "WD-USD-40118", client_id: "CL-2214", client_name: "Harbor Freight Imports", amount_usd: 20000, payment_rail: "WIRE" }, "post"],
  // USD-NGN corridor: USD into the client's Bridge virtual account, on-ramped to USDC with Stabyl's 0.15% developer fee (D6)
  ["pro.bridge_va_onramp", "BRIDGE-VA-ONR-120301", "2026-12-03", { client_id: "CL-2230", client_name: "Swift Harbour Logistics", usd_deposited: 20000, asset: "USDC", amount_credited: 19970, developer_fee: 30, payment_rail: "FEDNOW", va_reference: "VA-ONR-120301" }, "post"],
  // Stabyl Pro – credit-backed orders (T1): Atrium buys USDT on credit and pays the next day (T4); Meridian sells USDC on credit, defaults and is closed out with a replacement trade (T5)
  ["pro.order_match", "TB-MATCH-88213", "2026-12-09", { trade_ref: "PRO-CR-88213", buyer_id: "CL-2290", buyer_name: "Atrium Markets", seller_id: "CL-2201", seller_name: "Okafor Ventures", base_asset: "USDT", base_amount: 10000, quote_asset: "NGN", quote_rate: 1500, credit_side: "BUYER", executed_at: "2026-12-09T10:00:00.000Z" }, "post"],
  ["pro.credit_trade_funded", "KPAY-VA-551190", "2026-12-10", { trade_ref: "PRO-CR-88213", amount: 15000000, funded_from: "EXTERNAL" }, "post"],
  ["pro.order_match", "TB-MATCH-88240", "2026-12-09", { trade_ref: "PRO-CR-88240", buyer_id: "CL-2207", buyer_name: "Lagoon Capital", seller_id: "CL-2291", seller_name: "Meridian Liquidity", base_asset: "USDC", base_amount: 20000, quote_asset: "NGN", quote_rate: 1450, credit_side: "SELLER", executed_at: "2026-12-09T11:00:00.000Z" }, "post"],
  // Stabyl Pro order book (T1): a match between two clients' balances; then Atrium buys USDT on credit
  // (credit-backed, due 48 hours later), unpaid and past its terms: the tracker offers T4 or the T5 close-out
  ["pro.order_match", "TB-MATCH-551201", "2026-12-10", { trade_ref: "PRO-TB-551201", buyer_id: "CL-2201", buyer_name: "Okafor Ventures", seller_id: "CL-2207", seller_name: "Lagoon Capital", base_asset: "USDT", base_amount: 5000, quote_asset: "NGN", quote_amount: 7250000, counterparty: "EXTERNAL", executed_at: "2026-12-10T10:14:00.000Z" }, "post"],
  ["pro.order_match", "TB-MATCH-551388", "2026-12-21", { trade_ref: "PRO-CR-88301", buyer_id: "CL-2290", buyer_name: "Atrium Markets", seller_id: "CL-2207", seller_name: "Lagoon Capital", base_asset: "USDT", base_amount: 10000, quote_asset: "NGN", quote_amount: 14500000, counterparty: "ATRIUM", credit_side: "BUYER", executed_at: "2026-12-21T09:30:00.000Z" }, "post"],
  ["pro.credit_trade_closeout", "PRO-CR-88240-CO", "2026-12-11", { trade_ref: "PRO-CR-88240", counterparty_id: "CL-2201", execution_rate: 1455 }, "post"],
  // Treasury – Bridge USDB rewards to the cut-off, then the switch to OUSD (BR1, BR3). Illustrative figures.
  ["treasury.bridge_rewards", "BRIDGE-RWD-2026-10", "2026-10-31", { period: "2026-10", usdb_amount: 18250.4, usdb_price: 1.0 }, "post"],
  ["treasury.bridge_usdb_to_ousd", "BRIDGE-USDB-OUSD-SW", "2026-10-31", { usdb_amount: 18250.4, ousd_amount: 18250.4, holder: "OWN" }, "post"],
  // Treasury – the guide's October example: accrue $34,000, statement says $34,120, paid 9 Nov, moved to treasury
  ["treasury.os_fee_accrual", "OS-ACCR-2026-10", "2026-10-31", { period: "2026-10", amount_usd: 34000 }, "post"],
  ["treasury.os_fee_trueup", "OS-STMT-2026-10", "2026-11-09", { period: "2026-10", statement_usd: 34120, accrued_usd: 34000 }, "post"],
  ["treasury.os_fee_received", "OS-PAY-2026-10", "2026-11-09", { period: "2026-10", ousd_received: 34120, ousd_price: 1.0, accrued_usd: 34120 }, "post"],
  ["treasury.rewards_transfer", "OS-SWEEP-2026-10", "2026-11-10", { amount_ousd: 34120, to_account: "10323", gas_usd: 0.9 }, "post"],
  // Treasury – November accrued, paid 9 Dec with a true-up at receipt (staged)
  ["treasury.os_fee_accrual", "OS-ACCR-2026-11", "2026-11-30", { period: "2026-11", amount_usd: 34000 }, "post"],
  ["treasury.os_fee_received", "OS-PAY-2026-11", "2026-12-09", { period: "2026-11", ousd_received: 34120, ousd_price: 1.0, accrued_usd: 34000 }, "stage"],
  // A late September accrual that BC rejects (outside the allowed posting dates)
  ["treasury.os_fee_accrual", "OS-ACCR-2026-09-LATE", "2026-09-30", { period: "2026-09", amount_usd: 1250 }, "post"],
  // Treasury – USDC moved into OUSD to earn the fee (OS6)
  ["treasury.ousd_conversion", "CODEX-OUSD-7710", "2026-12-02", { from_asset: "USDC", amount_sent: 100040, ousd_received: 100000, rail: "CODEX", gas_usd: 1.2, holder: "OWN" }, "post"],
  // cNGN
  ["cngn.mint_sent", "WCBDC-MINT-3381", "2026-12-04", { amount_ngn: 100000000, mint_ref: "WCBDC-MINT-3381" }, "post"],
  ["cngn.minted", "WCBDC-MINT-3381-ISSUE", "2026-12-05", { amount_cngn: 100000000, mint_ref: "WCBDC-MINT-3381", tx_hash: "0x51be…02cd" }, "post"],
  ["cngn.client_deposit", "DFNS-CNGN-DEP-2231", "2026-12-06", { client_id: "CL-3104", client_name: "Kano Grains Ltd", amount_cngn: 50000000, sweep_gas_usd: 0.05 }, "post"],
  ["cngn.vantage_accrual", "VANTAGE-ACCR-20261208", "2026-12-08", { eod_balance_cngn: 150000000, rate_pa: 0.09, days: 1 }, "post"],
  ["cngn.polytope_accrual", "POLYTOPE-20261207", "2026-12-07", { report_date: "2026-12-07", qualifying_volume_ngn: 500000000, bps: 2 }, "post"],
  ["cngn.polytope_payment", "POLYTOPE-PAY-20261207", "2026-12-09", { report_date: "2026-12-07", asset: "USDT", amount: 69.69 }, "post"],
  ["cngn.vantage_accrual", "VANTAGE-ACCR-20261209", "2026-12-09", { eod_balance_cngn: 150000000, client_balance_cngn: 50000000, rate_pa: 0.09, days: 1 }, "post"],
  ["cngn.vantage_accrual", "VANTAGE-ACCR-20261210", "2026-12-10", { eod_balance_cngn: 110000000, client_balance_cngn: 30000000, rate_pa: 0.09, days: 1 }, "post"],
  ["cngn.client_withdrawal", "DFNS-CNGN-WD-0917", "2026-12-10", { client_id: "CL-3104", client_name: "Kano Grains Ltd", amount_cngn: 20000000, gas_usd: 0.04, gas_recovered_cngn: 60 }, "post"],
  ["cngn.redemption_sent", "WCBDC-RDM-1207", "2026-12-10", { amount_cngn: 40000000, redemption_ref: "WCBDC-RDM-1207", tx_hash: "0x9a40…77e1", gas_usd: 0.04 }, "post"],
  ["cngn.redemption_received", "WCBDC-RDM-1207-NGN", "2026-12-11", { amount_ngn: 40000000, redemption_ref: "WCBDC-RDM-1207" }, "post"],
  ["cngn.vantage_payment", "VANTAGE-WK-2026-50", "2026-12-11", { week_ending: "2026-12-11", amount_cngn: 101095.89, statement_ref: "VANTAGE-WK-2026-50" }, "stage"],
  ["cngn.polytope_accrual", "POLYTOPE-20261208", "2026-12-08", { report_date: "2026-12-08", qualifying_volume_ngn: 500000000, bps: 2 }, "approve"],
  // Rebalancing for WD-77120
  ["rebalancing.release", "CODEX-RB-5521", "2026-12-08", { withdrawal_ref: "WD-77120", asset: "USDC", amount: 100040, rail: "CODEX", gas_usd: 1.4, trigger: "WITHDRAWAL" }, "post"],
  ["rebalancing.settle", "CODEX-RB-5521-S", "2026-12-08", { withdrawal_ref: "WD-77120", sent_asset: "USDC", amount_sent: 100040, received_asset: "USDT", amount_received: 100000, rail: "CODEX", trigger: "WITHDRAWAL", gas_usd: 1.6 }, "post"],
];

const OPENINGS = {
  "STABYL-PAY": { 10220: 120000, 10210: 34843.21, 10322: 400000, 10323: 600000, 10330: 250000, 10340: 5000, 30010: -1409843.21 },
  SETTYL: { 10131: 15000000, 30010: -15000000 },
  "STABYL-INC": { 10510: 500000, 30010: -500000 },
};

const CREDIT_CLIENTS = [
  { id: "CL-2290", name: "Atrium Markets", credit_enabled: true, credit_limit_usd: 50000, pro_role: "ATRIUM" }, // Stabyl's market maker: no trading fee
  { id: "CL-2291", name: "Meridian Liquidity", credit_enabled: true, credit_limit_usd: 25000 },
];
// OTC agents (commission accrues at C3, paid per trade at AC net of WHT) and the clients they introduced
const AGENTS = [
  { id: "AG-001", name: "Ade Introductions", basis: "PERCENT", rate: 10, email: "ade@adeintro.example", phone: "+234 803 555 0101", bank_details: "GTBank 0123456789" },
  { id: "AG-002", name: "Kano Brokers", basis: "PER_USD", rate: 0.5, email: null, phone: "+234 806 555 0144", bank_details: "Access 0987654321" },
];
const AGENT_CLIENTS = [
  { id: "CL-1042", name: "Adeyemi Imports Ltd", agent_id: "AG-001" },
  { id: "CL-1112", name: "Ogun Textiles Ltd", agent_id: "AG-002" },
];
export function seed() {
  // Rates are market data, not demo data: a reset keeps the fetched history so the seeded
  // journals translate at their value dates' rates.
  const prev = store.get();
  const kept = prev?.rateHistory ? { rates: prev.rates, rateHistory: prev.rateHistory, rateHistoryMeta: prev.rateHistoryMeta, ratesSource: prev.ratesSource } : {};
  // Sign-in accounts aren't demo data either
  if (prev?.users) Object.assign(kept, { users: prev.users, auth: prev.auth });
  const state = store.set({ ...store.emptyState(), ...kept });
  for (const [company, rows] of Object.entries(OPENINGS)) for (const [acct, amt] of Object.entries(rows)) state.openings[company][acct] = amt;
  // Stabyl Pro clients with the credit privilege (credit-backed orders need it, up to the limit)
  for (const c of CREDIT_CLIENTS) state.clients.push({ status: "active", default_route: null, default_corridor: null, email: null, phone: null, trading_fee_bps: null, pro_role: "EXTERNAL", ...c, created_at: "2026-12-01T08:00:00.000Z", created_by: "seed", history: [{ at: "2026-12-01T08:00:00.000Z", action: "created", by: "seed", note: "Credit client (seed)" }] });
  state.agents = AGENTS.map((a) => ({ status: "active", ...a, created_at: "2026-12-01T08:00:00.000Z", created_by: "seed", history: [{ at: "2026-12-01T08:00:00.000Z", action: "created", by: "seed", note: "Agent (seed)" }] }));
  state.seq.agent = AGENTS.length;
  for (const c of AGENT_CLIENTS) state.clients.push({ status: "active", default_route: null, default_corridor: null, email: null, phone: null, trading_fee_bps: null, pro_role: "EXTERNAL", ...c, created_at: "2026-12-01T08:00:00.000Z", created_by: "seed", history: [{ at: "2026-12-01T08:00:00.000Z", action: "created", by: "seed", note: `Introduced by ${c.agent_id} (seed)` }] });
  state.seq.client = Math.max(state.seq.client || 0, ...[...CREDIT_CLIENTS, ...AGENT_CLIENTS].map((c) => Number(c.id.slice(3))));

  let minute = 0;
  const stamp = (date) => {
    minute += 3;
    const h = 8 + Math.floor(minute / 60);
    return `${date}T${String(h).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00.000Z`;
  };

  for (const [event_type, external_id, value_date, payload, action] of EVENTS) {
    const j = svc.submit({ event_type, external_id, value_date, payload }, PLATFORM, { source: "seed" });
    if (j.status === "draft" && (action === "approve" || action === "post")) svc.approve(j.id, CHECKER);
    if (j.status === "queued" && action === "post") svc.postSimulated(j.id, CHECKER);
    const day = value_date < "2026-12-01" ? "2026-12-01" : value_date;
    for (const h of j.history) h.at = stamp(day);
    j.submitted_at = j.history[0].at;
    if (j.approved_at) j.approved_at = j.history.find((h) => h.action === "approved")?.at || j.approved_at;
    if (j.posted_at) j.posted_at = j.history.find((h) => h.action === "posted")?.at || j.posted_at;
    const log = state.bcLog.find((b) => b.journal_id === j.id);
    if (log) log.at = j.history.at(-1).at;
  }

  seedBridgeInvoices();

  // A finance-keyed manual journal waiting for a checker: October's transactions Bridge didn't bill
  // (the 13 Oct SWIFT and one FedNow), accrued in case Bridge catches up
  svc.submit({ event_type: "manual.journal", external_id: "MJ-2026-12-001", value_date: "2026-12-09", payload: {
    company: "STABYL-PAY",
    product: "OTC",
    narration: "Bridge Oct 2026 fees not yet billed (INV23477: SWIFT 1, FedNow 1)",
    lines: [
      { account_no: "50130", debit: 20.5, credit: 0, currency: "USD", description: "Bridge SWIFT 1 × $20 + FedNow 1 × $0.50 not billed", dims: { PRODUCT: "OTC", ROUTE: "A", CORRIDOR: "NGN-USD", RAIL: "BRIDGE" } },
      { account_no: "20120", debit: 0, credit: 20.5, currency: "USD", description: "Accrued Bridge fees", dims: {} },
    ],
  } }, MAKER, { source: "console" });

  seedStatements(state);
  svc.applyPolicySettings("seed");
  store.save();
  return state;
}

// Bridge's October and November: the transaction history and both invoices keyed, so the invoice
// reconciliation shows the br2 variances. October is closed (minimum accrued, invoice posted and
// debited from 10330); November's minimum is accrued and its invoice is staged for a checker.
function seedBridgeInvoices() {
  svc.importBridgeActivity({ rows: BRIDGE_ACTIVITY_2026_10_11 }, MAKER);
  svc.addBridgeInvoice(BRIDGE_INVOICE_OCT_2026, MAKER);
  svc.addBridgeInvoice(BRIDGE_INVOICE_NOV_2026, MAKER);
  const run = (j, action) => {
    if (j.status === "draft" && (action === "approve" || action === "post")) svc.approve(j.id, CHECKER);
    if (j.status === "queued" && action === "post") svc.postSimulated(j.id, CHECKER);
    return j;
  };
  run(svc.submit({ event_type: "otc.bridge_minimum_accrual", external_id: "BRIDGE-MIN-2026-10", value_date: "2026-10-31", payload: { period: "2026-10" } }, MAKER, { source: "seed" }), "post");
  run(svc.stageBridgeInvoice(BRIDGE_INVOICE_OCT_2026.invoice_no, {}, MAKER, { source: "seed" }), "post");
  run(svc.submit({ event_type: "otc.bridge_invoice_paid", external_id: BRIDGE_INVOICE_OCT_2026.invoice_no, value_date: "2026-11-30", payload: { invoice_no: BRIDGE_INVOICE_OCT_2026.invoice_no } }, MAKER, { source: "seed" }), "post");
  run(svc.submit({ event_type: "otc.bridge_minimum_accrual", external_id: "BRIDGE-MIN-2026-11", value_date: "2026-11-30", payload: { period: "2026-11" } }, MAKER, { source: "seed" }), "post");
  run(svc.stageBridgeInvoice(BRIDGE_INVOICE_NOV_2026.invoice_no, {}, MAKER, { source: "seed" }), "stage");
}

// Outside balances for today, as ops would key them: agreeing with the ledger except two breaks,
// so the reconciliations show both outcomes. IFX has paid the B-via payout the ledger still shows
// as staged; one gas wallet is 2.15 below the ledger (gas not posted).
function seedStatements(state) {
  const asOf = new Date().toISOString().slice(0, 10);
  const { results } = svc.controlGroup("otc-daily", asOf);
  const r = (id) => results.find((x) => x.id === id);
  const key = (body) => svc.addStatement({ as_of: asOf, ...body }, MAKER);
  key({ type: "PLATFORM_UNCONVERTED", source: "PLATFORM", balance: r("otc.client_funds").figures.stabyl_21010, reference: "Platform unconverted deposits report" });
  for (const x of r("otc.payout_liability").rows.slice(1)) {
    const source = x.label.split(" ")[0];
    const items = source === "IFX" ? [] : x.items.map((i) => ({ ref: i.key, amount: i.open }));
    key({ type: "PENDING_PAYOUTS", source, balance: source === "IFX" ? 0 : x.ledger, items, reference: `${source} pending payouts` });
  }
  for (const x of r("otc.lp").rows) key({ type: "LP_STATEMENT", source: x.label, balance: x.ledger, items: x.items, reference: `${x.label} daily confirmation` });
  for (const x of r("otc.desk_wallets").rows) {
    if (x.account === "10310") key({ type: "DESK_LEDGER", source: "STABYLPRO", balance: x.ledger });
    else key({ type: "WALLET", account: x.account, source: x.account === "10340" ? "GAS-HOT-01" : `DFNS-TREASURY-${x.currency}`, balance: x.account === "10340" ? Math.round((x.ledger - 2.15) * 100) / 100 : x.ledger });
  }
  key({ type: "BRIDGE_BALANCE", source: "BRIDGE", balance: r("otc.bridge").rows[0].ledger });
  const fac = r("otc.facility").rows;
  key({ type: "FACILITY", source: "KONGAPAY", balance: fac[0].ledger, interest: fac[1].ledger, reference: "KPAY/ICL/2026/001" });

  // IFX paid the B-via payout the ledger still has staged: a timing item until it posts
  const ifx = r("otc.payout_liability").rows.find((x) => x.label.startsWith("IFX"));
  for (const i of ifx?.items || [])
    svc.addReconItem({ rec: "PENDING_PAYOUTS:IFX", category: "TIMING", side: "ledger", amount: i.open, reference: i.key, reason: "Paid by IFX; our payout (B2-via) is staged, waiting for a checker", raised_on: asOf, expected_clear: nextBusinessDay(asOf) }, MAKER);

  seedStatementLines(asOf);
}

const nextBusinessDay = (d) => {
  let t = Date.parse(`${d}T00:00:00Z`);
  do t += 86400000;
  while ([0, 6].includes(new Date(t).getUTCDay()));
  return new Date(t).toISOString().slice(0, 10);
};

// Statement lines as Bridge and KongaPay would export them, built from the posted ledger so they
// match, with two differences: Bridge has debited its November invoice, whose journals are still
// waiting for a checker (NOT_POSTED), and
// KongaPay's last client deposit reached the ledger before the statement (IN_TRANSIT).
function seedStatementLines(asOf) {
  const posted = (company, account) =>
    svc
      .accountHistory(company, account)
      .rows.filter((x) => x.status === "posted")
      .reverse()
      .map((x) => ({ ...x, amount: Math.round((x.debit > 0 ? 1 : -1) * x.amount_fcy * 100) / 100 }));
  const opening = (company, account, from, rows) => {
    const o = svc.accountHistory(company, account).opening_balance || 0;
    return Math.round((o + rows.filter((x) => x.value_date < from).reduce((s, x) => s + x.amount, 0)) * 100) / 100;
  };
  const sum = (ls) => Math.round(ls.reduce((s, l) => s + l.amount, 0) * 100) / 100;
  const load = (company, account, lines, rows) => {
    if (!lines.length) return;
    const from = lines.map((l) => l.date).sort()[0];
    const open = opening(company, account, from, rows);
    svc.importStatementLines({ company, account, as_of: asOf, period_from: from, opening_balance: open, closing_balance: Math.round((open + sum(lines)) * 100) / 100, lines }, MAKER);
    svc.autoMatch(company, account, asOf, MAKER);
  };

  // Bridge: one statement line per transaction (fees come on the monthly invoice, debited in one line)
  const bridge = posted("STABYL-PAY", "10330");
  const byJournal = new Map();
  for (const x of bridge) byJournal.set(x.journal_id, { date: x.value_date, ref: x.reference, description: x.description, amount: Math.round(((byJournal.get(x.journal_id)?.amount || 0) + x.amount) * 100) / 100 });
  const bridgeLines = [...byJournal.values()].filter((l) => l.amount);
  if (bridgeLines.length) bridgeLines.push({ date: "2026-12-04", ref: BRIDGE_INVOICE_NOV_2026.invoice_no, description: `Bridge invoice ${BRIDGE_INVOICE_NOV_2026.invoice_no} debited`, amount: -BRIDGE_INVOICE_NOV_2026.total });
  load("STABYL-PAY", "10330", bridgeLines, bridge);

  // KongaPay settlement (10130) and manual settlement (10131): one line per posting
  for (const account of ["10130", "10131"]) {
    const rows = posted("SETTYL", account);
    let lines = rows.map((x) => ({ date: x.value_date, ref: x.reference, description: x.description, amount: x.amount }));
    if (account === "10130") {
      const last = [...lines].reverse().find((l) => l.amount > 0);
      lines = lines.filter((l) => l !== last);
    }
    load("SETTYL", account, lines, rows);
  }
}
