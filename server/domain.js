// Shared master data: BC companies (MEM), chart of accounts, dimensions and rates.
// Account numbers follow the illustrative CoA in the OTC posting guide (section 3)
// plus the additions in the Treasury, cNGN, Stabyl Pro and Rebalancing tabs.

export const COMPANIES = [
  {
    id: "STABYL-PAY",
    dimCode: "STABYL-PAY", // COMPANY dimension value (Global Dimension 1)
    name: "Stabyl Payments Ltd",
    country: "Canada",
    lcy: "USD",
    role: "Principal to OTC clients; operates Stabyl Pro, DFNS wallets, Bridge, cNGN and treasury",
    bcCompanyId: "6f1d2c4a-0b6e-4f4c-9a41-5e2b7c0d9a11",
  },
  {
    id: "SETTYL",
    dimCode: "SETTYL", // COMPANY dimension value (Global Dimension 1)
    name: "Settyl Limited",
    country: "Nigeria",
    lcy: "NGN",
    role: "OTC naira collection and settlement agent; borrower of the NGN 2B KongaPay facility",
    bcCompanyId: "a3b7e9d2-4c1f-4e8a-b6d0-2f9c8e1a7b22",
  },
  {
    id: "STABYL-INC",
    dimCode: "STABYL-INC", // COMPANY dimension value (Global Dimension 1)
    name: "Stabyl, Inc.",
    country: "United States",
    lcy: "USD",
    role: "Parent; Mercury receipts (Route B-Inc) and shared-cost recharges",
    bcCompanyId: "c9e4a1f7-2d8b-4b3e-8f5a-7a1d6c3e4b33",
  },
];

export const companyById = (id) => COMPANIES.find((c) => c.id === id);

const SP = ["STABYL-PAY"];
const ST = ["SETTYL"];
const INC = ["STABYL-INC"];
const ALL = ["STABYL-PAY", "SETTYL", "STABYL-INC"];

// currency: fixed source currency of the G/L account (null = any currency allowed)
// dims: dimensions mandatory on this account regardless of product
const A = (no, name, companies, currency, dims = [], extra = {}) => ({ no, name, companies, currency, dims, ...extra });

export const ACCOUNTS = [
  // Banks, wallets and partner balances
  A("10130", "KongaPay Settlement a/c", ST, "NGN", ["HOLDER"], { purpose: "Client naira in; naira out to desk or LP" }),
  A("10131", "KongaPay Manual Settlement a/c", ST, "NGN", ["HOLDER"], { purpose: "Settyl own money: facility drawdowns, unremitted margin" }),
  // Settyl's own NGN collection accounts (the Blotter's NGN settlement accounts): client naira paid
  // here is swept to 10130 (C2S) before it funds a desk or LP leg
  A("10140", "Wema Bank – NGN collection", ST, "NGN", ["HOLDER"], { purpose: "Client naira in (Wema 0127645623); swept to 10130" }),
  A("10141", "Providus Bank – NGN collection", ST, "NGN", ["HOLDER"], { purpose: "Client naira in (Providus 5400721735); swept to 10130" }),
  A("10210", "Operating Bank – NGN", SP, "NGN", ["HOLDER"], { purpose: "Own funds; receives margin remitted by Settyl" }),
  A("10220", "Operating Bank – USD", SP, "USD", ["HOLDER"], { purpose: "Pays rail and payout fees" }),
  A("10310", "Desk Balance on Stabyl Pro – NGN", SP, "NGN", [], { purpose: "Desk naira on the exchange (Route A)" }),
  A("10321", "DFNS Hot / Treasury Wallets – USDT", SP, "USDT", ["HOLDER", "ASSET", "WALLET"]),
  A("10322", "DFNS Hot / Treasury Wallets – USDC", SP, "USDC", ["HOLDER", "ASSET", "WALLET"]),
  A("10323", "DFNS Hot / Treasury Wallets – OUSD", SP, "OUSD", ["HOLDER", "ASSET", "WALLET"]),
  A("10324", "DFNS Designated Wallets – cNGN (Base)", SP, "CNGN", ["HOLDER", "ASSET", "WALLET"]),
  // Held USDB until the switch on 31 Oct 2026 (Treasury guide BR3), OUSD since: ASSET tells them apart
  A("10325", "Bridge Wallets – OUSD (USDB until 31 Oct 2026)", SP, null, ["HOLDER", "ASSET"], { purpose: "Auto-registered with Open Standard by Bridge" }),
  A("10326", "Rewards Wallet – OUSD", SP, "OUSD", ["HOLDER", "ASSET"], { purpose: "Receives the Open Standard fee" }),
  A("10330", "Bridge Balance – USD", SP, "USD", ["HOLDER"]),
  A("10340", "Gas Token Wallets", SP, "USD", ["HOLDER"], { purpose: "Native gas tokens, carried at USD value" }),
  A("10350", "IFX – USD", SP, "USD", ["HOLDER"]),
  A("10410", "KongaPay Client Virtual Accounts – NGN", SP, "NGN", ["HOLDER"]),
  A("10411", "DFNS Revenue Wallet", SP, null, ["HOLDER", "ASSET"]),
  A("10440", "Multigate Virtual Accounts – GHS, XOF", SP, null, ["HOLDER", "ASSET"], { purpose: "GHS and XOF collections and payouts (in development)" }),
  A("10450", "Augustus FBO – USD", SP, "USD", ["HOLDER"], { purpose: "Stabyl Payments Limited FBO its clients (from Q1 2027)" }),
  A("10510", "Mercury – USD", INC, "USD", ["HOLDER"]),
  // Receivables
  A("11010", "Client Trade Receivable – NGN", SP, "NGN"),
  A("11011", "Client Trade Receivable – USD", SP, "USD", [], { purpose: "USDT off-ramp: what a client's USDT fell short of the destination + fee it owes (O2), until it pays the rest" }),
  A("11110", "Client Funds in Transit – KongaPay", ST, "NGN", ["HOLDER"], { purpose: "Client naira paid straight to KongaPay, until KongaPay credits 10130 (C2S)" }),
  A("11510", "LP Receivable – USD", SP, "USD", ["RAIL"]),
  A("11511", "LP Receivable – EUR", SP, "EUR", ["RAIL"], { purpose: "NGN-EUR: the EUR an LP owes once Settyl has paid it the naira (B1), until it pays the beneficiary (B2-direct)" }),
  A("11512", "LP Receivable – GBP", SP, "GBP", ["RAIL"], { purpose: "NGN-GBP: the GBP an LP owes once Settyl has paid it the naira (B1), until it pays the beneficiary (B2-direct)" }),
  A("11610", "Open Standard Fee Receivable", SP, "USD"),
  A("11620", "Vantage Incentive Receivable", SP, "CNGN"),
  A("11630", "Polytope Rebate Receivable", SP, null),
  A("11640", "cNGN Mint Receivable", SP, "NGN"),
  A("11650", "cNGN Redemption Receivable", SP, "NGN"),
  A("11710", "Credit Trade Receivable", SP, null, ["ASSET"]),
  A("11810", "Conversion Provider Receivable", SP, null, ["ASSET", "RAIL"]),
  A("11910", "FX Forward Contracts – Fair Value", SP, null, [], { purpose: "Month-end mark-to-market of open rate locks settling later than T+2 (not regular-way); reverses on the 1st" }),
  // Intercompany: 13010 totals one Due From and one Due To account per counterparty entity.
  // Each company holds the four accounts for its two counterparties (also used by MEM Intercompany Setup).
  A("13010", "Intercompany Current Accounts", ALL, null, [], { intercompany: true, type: "Total", totaling: "13011..13016" }),
  A("13011", "Due From – Stabyl Payments", ["SETTYL", "STABYL-INC"], null, [], { intercompany: true, counterparty: "STABYL-PAY", indentation: 1 }),
  A("13012", "Due To – Stabyl Payments", ["SETTYL", "STABYL-INC"], null, [], { intercompany: true, counterparty: "STABYL-PAY", indentation: 1, category: "liability" }),
  A("13013", "Due From – Settyl", ["STABYL-PAY", "STABYL-INC"], null, [], { intercompany: true, counterparty: "SETTYL", indentation: 1 }),
  A("13014", "Due To – Settyl", ["STABYL-PAY", "STABYL-INC"], null, [], { intercompany: true, counterparty: "SETTYL", indentation: 1, category: "liability" }),
  A("13015", "Due From – Stabyl, Inc.", ["STABYL-PAY", "SETTYL"], null, [], { intercompany: true, counterparty: "STABYL-INC", indentation: 1 }),
  A("13016", "Due To – Stabyl, Inc.", ["STABYL-PAY", "SETTYL"], null, [], { intercompany: true, counterparty: "STABYL-INC", indentation: 1, category: "liability" }),
  // Liabilities
  A("20110", "Accounts Payable – Trade", ALL, null),
  A("20130", "Agent Commissions Payable", SP, "NGN", ["AGENT"], { purpose: "OTC agent commission accrued at each conversion (C3), per agent, until the trade's commission is paid (AC)" }),
  A("20140", "Withholding Tax Payable", SP, "NGN", [], { purpose: "WHT deducted from agent commission (AC), until it is remitted to FIRS" }),
  A("20120", "Accrued Bridge Fees", SP, "USD", [], { purpose: "Bridge fees accrued per transaction and the monthly minimum, until Bridge's monthly invoice moves them to 20110" }),
  A("21010", "Customer Funds Payable – NGN", SP, "NGN"),
  A("21011", "Customer Funds Payable – USD", SP, null, ["ASSET"], { purpose: "No longer posted: the USD-NGN OTC corridor (C2 at Bridge, U1–U4) is retired; client USD comes in as a Stabyl Pro on-ramp (D6). Kept for history" }),
  A("21020", "Beneficiary Payout Payable – USD", SP, "USD"),
  A("21022", "Beneficiary Payout Payable – EUR", SP, "EUR", [], { purpose: "NGN-EUR: the EUR owed to the beneficiary from the conversion (C3) until the LP pays it (B2-direct)" }),
  A("21023", "Beneficiary Payout Payable – GBP", SP, "GBP", [], { purpose: "NGN-GBP: the GBP owed to the beneficiary from the conversion (C3) until the LP pays it (B2-direct)" }),
  A("21021", "Client Payout Payable – NGN", SP, "NGN", [], { purpose: "No longer posted: the USD-NGN OTC corridor (C2 at Bridge, U1–U4) is retired; client USD comes in as a Stabyl Pro on-ramp (D6). Kept for history" }),
  A("21110", "Client Balances Payable", SP, null, ["ASSET"]),
  A("21120", "Credit Close-out Clearing", SP, null, ["ASSET"], { purpose: "Stabyl Pro: a defaulted credit-backed order's reserve, netted against its replacement trade (T5); nets to nothing, the difference is the close-out gain or loss (79040)" }),
  A("21510", "LP Payable", SP, "USD", ["RAIL"]),
  A("25010", "Borrowings – KongaPay (related party)", ST, "NGN"),
  A("25020", "Accrued Interest – KongaPay", ST, "NGN"),
  // Equity
  A("30010", "Share Capital & Opening Balance Equity", ALL, null),
  // Revenue
  A("40110", "OTC FX Spread Revenue", SP, null),
  A("40120", "OTC Transaction Fee Revenue", SP, null),
  A("40130", "OTC Arbitrage Gain", SP, null, ["RAIL"], { purpose: "Route A re-routed to B: naira left after the desk's coin is sold on Stabyl Pro and the LP is paid (C3R)" }),
  A("40190", "OTC FX Execution Variance", SP, null, ["RAIL"], { contra: true }),
  A("40210", "Stabyl Pro Trading Fee Revenue", SP, null, ["COUNTERPARTY"]),
  A("40220", "Deposit Fee Revenue – GHS, XOF", SP, null),
  A("40230", "NGN Withdrawal Fee Revenue", SP, null),
  A("40240", "Withdrawal Charges Recovered", SP, null),
  A("40250", "Payout Fee Recovery", SP, null),
  A("40260", "On-ramp Developer Fee Revenue", SP, null, [], { purpose: "Developer fee kept from a client's USD paid into its Bridge virtual account (USD-NGN corridor, D6)" }),
  A("40270", "Credit Default Fee Revenue", SP, null, [], { purpose: "Stabyl Pro: the default fee charged when an unpaid credit-backed order is closed out at spot after its terms (T5)" }),
  A("40310", "Treasury Revenue – Open Standard Fee", SP, null, ["ASSET"]),
  A("40320", "Treasury Revenue – Bridge USDB Rewards", SP, null, ["ASSET"]),
  A("40410", "cNGN Revenue – Vantage Incentive", SP, null),
  A("40420", "cNGN Revenue – Polytope Rebate", SP, null),
  A("40430", "cNGN Revenue – Deposit Fee", SP, null),
  A("40510", "IC Settlement Service Income", ST, null),
  A("40520", "IC Cost-of-Funds Recharge Income", ST, null),
  A("40610", "Rebalancing Revenue – Withdrawal MTM Charge", SP, null),
  // Cost of sales
  A("50110", "Payout / Bank Rail Fees", ["STABYL-PAY", "SETTYL"], null, ["RAIL"]),
  A("50120", "LP Fees", SP, null, ["RAIL"]),
  A("50125", "Exchange Fees", SP, null),
  A("50130", "Off-ramp Fees", SP, null, ["RAIL"]),
  A("50135", "Stablecoin Conversion Spread", SP, null, ["RAIL", "ASSET"]),
  A("50140", "Network (Gas) Fees", SP, null, ["RAIL", "ASSET"]),
  A("50150", "IC Settlement Service Fee", SP, null),
  A("50310", "Open Standard Programme Fee", SP, null, [], { purpose: "Only if gross presentation is chosen (Treasury guide T2)" }),
  A("50160", "Cost of Funds – Desk Pre-funding", SP, null),
  A("50170", "Collection Fees", SP, null),
  A("50180", "Agent Commission", SP, null, [], { purpose: "OTC: commission to the agent a client was introduced by, accrued at each conversion (C3)" }),
  A("60110", "Credit Losses", SP, null),
  A("70110", "Interest Expense – Related Party", ST, null),
  A("79010", "Realized FX Gain or Loss", ALL, null),
  A("79020", "Unrealized FX Gain or Loss", ALL, null),
  A("79030", "FX Rounding", ALL, null),
  A("79040", "Gain / Loss on Credit Trade Close-outs", SP, null),
  A("79050", "FX Forward Gain or Loss", SP, null, [], { purpose: "Market move on a rate lock settling later than T+2: month-end MTM and the C3 split" }),
].map((a) => ({ type: "Posting", ...a, category: a.category || categoryOf(a.no) }));

export const isPostingAccount = (a) => a.type === "Posting";

// Intercompany current accounts by counterparty (Due From = they owe us, Due To = we owe them)
export const IC = {
  DUE_FROM: { "STABYL-PAY": "13011", SETTYL: "13013", "STABYL-INC": "13015" },
  DUE_TO: { "STABYL-PAY": "13012", SETTYL: "13014", "STABYL-INC": "13016" },
};

function categoryOf(no) {
  const d = no[0];
  if (d === "1") return "asset";
  if (d === "2") return "liability";
  if (d === "3") return "equity";
  if (d === "4") return "revenue";
  return "expense";
}

export const accountByNo = (no) => ACCOUNTS.find((a) => a.no === no);

// Accounts where ROUTE is mandatory when PRODUCT = OTC (OTC guide, section 3)
export const OTC_ROUTE_ACCOUNTS = ["40110", "40120", "40130", "40190", "50110", "50120", "50130", "50135", "50140", "50150", "50160", "50180"];
export const OTC_CORRIDOR_ACCOUNTS = ["21010", "21011", "21020", "21021", "21022", "21023", "11010", "11011"];

// Financial statement lines in BC: G/L Account Categories, from which BC generates the Balance
// Sheet, Income Statement, Cash Flow and Retained Earnings reports (bc:setup assigns them and
// regenerates the reports). `parent` is the standard BC category the line sits under (path of
// descriptions from the top level). `standard` lines are BC's own (Cash, Accounts Receivable, ...)
// and keep their place; the Stabyl lines are created and ordered right after `after`, or first
// under their parent. `cashFlow` places a balance sheet line in the cash flow statement. Every
// posting account is on exactly one line.
export const STATEMENT_LINES = [
  // Balance sheet: assets
  { parent: ["Assets", "Current Assets"], name: "Cash", standard: true, cashFlow: "cash", accounts: ["10130", "10131", "10140", "10141", "10210", "10220", "10510"] },
  { parent: ["Assets", "Current Assets"], name: "Exchange and Partner Balances", after: "Cash", cashFlow: "cash", accounts: ["10310", "10330", "10350", "10440"] },
  { parent: ["Assets", "Current Assets"], name: "Client Money Accounts", after: "Exchange and Partner Balances", cashFlow: "operating", accounts: ["10410", "10450"] },
  { parent: ["Assets", "Current Assets"], name: "Digital Assets (Stablecoins)", after: "Client Money Accounts", cashFlow: "operating", accounts: ["10321", "10322", "10323", "10324", "10325", "10326", "10340", "10411"] },
  { parent: ["Assets", "Current Assets"], name: "Accounts Receivable", standard: true, cashFlow: "operating", accounts: ["11010", "11011", "11110", "11510", "11511", "11512", "11610", "11620", "11630", "11640", "11650", "11710", "11810"] },
  { parent: ["Assets", "Current Assets"], name: "Derivative Assets", after: "Accounts Receivable", cashFlow: "operating", accounts: ["11910"] },
  { parent: ["Assets", "Current Assets"], name: "Intercompany Receivables", after: "Derivative Assets", cashFlow: "operating", accounts: ["13011", "13013", "13015"] },
  // Balance sheet: liabilities
  { parent: ["Liabilities"], name: "Current Liabilities", standard: true, cashFlow: "operating", accounts: ["20110", "20120", "20130", "20140", "21510", "25020"] },
  { parent: ["Liabilities"], name: "Client Funds Payable", after: "Current Liabilities", cashFlow: "operating", accounts: ["21010", "21011", "21020", "21021", "21022", "21023", "21110", "21120"] },
  { parent: ["Liabilities"], name: "Intercompany Payables", after: "Client Funds Payable", cashFlow: "operating", accounts: ["13012", "13014", "13016"] },
  { parent: ["Liabilities"], name: "Related-Party Borrowings", after: "Intercompany Payables", cashFlow: "financing", accounts: ["25010"] },
  // Balance sheet: equity (Retained Earnings picks up the unclosed income statement by itself)
  { parent: ["Equity"], name: "Common Stock", standard: true, accounts: ["30010"] },
  // Income statement: revenue
  { parent: ["Income"], name: "OTC Revenue", accounts: ["40110", "40120", "40130", "40190"] },
  { parent: ["Income"], name: "Stabyl Pro Trading Fees", after: "OTC Revenue", accounts: ["40210", "40270"] },
  { parent: ["Income"], name: "Deposit and Withdrawal Fees", after: "Stabyl Pro Trading Fees", accounts: ["40220", "40230", "40240", "40250", "40260"] },
  { parent: ["Income"], name: "Treasury Revenue", after: "Deposit and Withdrawal Fees", accounts: ["40310", "40320"] },
  { parent: ["Income"], name: "cNGN Revenue", after: "Treasury Revenue", accounts: ["40410", "40420", "40430"] },
  { parent: ["Income"], name: "Rebalancing Revenue", after: "cNGN Revenue", accounts: ["40610"] },
  { parent: ["Income"], name: "Intercompany Service Income", after: "Rebalancing Revenue", accounts: ["40510", "40520"] },
  // Income statement: cost of sales
  { parent: ["Cost of Goods Sold"], name: "Payment Rail and Liquidity Costs", accounts: ["50110", "50120", "50125", "50130", "50135", "50140", "50170"] },
  { parent: ["Cost of Goods Sold"], name: "Cost of Funds", after: "Payment Rail and Liquidity Costs", accounts: ["50160"] },
  { parent: ["Cost of Goods Sold"], name: "Intercompany Settlement Fees", after: "Cost of Funds", accounts: ["50150"] },
  { parent: ["Cost of Goods Sold"], name: "Programme Fees", after: "Intercompany Settlement Fees", accounts: ["50310"] },
  { parent: ["Cost of Goods Sold"], name: "Agent Commission", after: "Programme Fees", accounts: ["50180"] },
  // Income statement: operating and other expenses
  { parent: ["Expense"], name: "Bad Debt Expense", standard: true, accounts: ["60110"] },
  { parent: ["Expense"], name: "Interest Expense", standard: true, accounts: ["70110"] },
  { parent: ["Expense"], name: "Foreign Exchange Gains and Losses", after: "Other Income & Expenses", accounts: ["79010", "79020", "79030", "79050"] },
  { parent: ["Expense"], name: "Other Income & Expenses", standard: true, accounts: ["79040"] },
];

export const statementLineOf = (no) => STATEMENT_LINES.find((l) => l.accounts.includes(no));

export const COMPANY_DIM = "COMPANY"; // Global Dimension 1 in BC

export const DIMENSIONS = [
  { code: "COMPANY", name: "Company", global: 1, values: COMPANIES.map((c) => c.dimCode), mandatory: "Every line (Global Dimension 1, set from the posting company)" },
  { code: "PRODUCT", name: "Product", values: ["OTC", "TREASURY", "CNGN", "PRO", "REBALANCING"], mandatory: "All P&L accounts" },
  { code: "CORRIDOR", name: "Corridor", values: ["NGN-USD", "USD-NGN", "NGN-GBP", "NGN-EUR", "USDT-USD"], mandatory: "OTC P&L lines, 21010, 21011, 21020–21023, 11010, 11011" },
  { code: "ROUTE", name: "Route", values: ["A", "B-DIRECT", "B-VIA", "B-INC"], mandatory: "OTC: 40110, 40120, 40130, 40190, 50110–50160" },
  {
    code: "RAIL",
    name: "Rail / partner",
    values: ["BRIDGE", "OPENFX", "LEMFI", "CODEX", "CIRCLE", "IFX", "MERCURY", "AUGUSTUS", "KONGAPAY", "STABYLPRO", "DFNS", "OPENSTANDARD", "WRAPPEDCBDC", "VANTAGE", "POLYTOPE", "MULTIGATE", "LP01…LP99"],
    mandatory: "40130, 40190, 50110–50140, 11510–11512, 21510, 11810",
  },
  { code: "HOLDER", name: "Holder", values: ["CLIENT", "OWN"], mandatory: "Every bank and wallet line" },
  { code: "ASSET", name: "Asset", values: ["NGN", "USD", "USDT", "USDC", "OUSD", "USDB", "CNGN", "GHS", "XOF"], mandatory: "Wallets, 10440, 21110, 11710, 11810, 50135, 50140, 40310–40320" },
  // DFNS wallets: what sits in the hot wallet and what is swept on to the treasury wallet. A wallet
  // line a rule doesn't place is HOT (engine.js); a deposit's treasury_amount moves to TREASURY.
  { code: "WALLET", name: "DFNS wallet", values: ["HOT", "TREASURY"], mandatory: "DFNS wallets 10321–10324" },
  { code: "COUNTERPARTY", name: "Counterparty", values: ["EXTERNAL", "DESK", "ATRIUM", "LP"], mandatory: "40210" },
  { code: "TRIGGER", name: "Rebalancing trigger", values: ["WITHDRAWAL", "TOPUP", "MIX"], mandatory: "50135, 50140 when PRODUCT = REBALANCING" },
  { code: "CUSTOMER", name: "Customer", values: ["Customer ID"], mandatory: "Per-transaction mode only" },
  // OTC agents (introducers): one value per agent (AG-nnn), created in BC on first use, as CUSTOMER's are
  { code: "AGENT", name: "Agent", values: ["Agent ID"], mandatory: "20130" },
];

export function isValidDimValue(code, value) {
  if (value == null || value === "") return false;
  const dim = DIMENSIONS.find((d) => d.code === code);
  if (!dim) return true;
  if (code === "CUSTOMER") return true;
  if (code === "AGENT") return /^AG-\d{3,}$/.test(String(value));
  if (code === "RAIL") return dim.values.includes(value) || /^LP\d{2}$/.test(value);
  return dim.values.includes(value);
}

// Units of currency per 1 USD (BC daily exchange rates, single agreed source, D2)
export const DEFAULT_RATES = {
  USD: 1,
  NGN: 1435,
  CNGN: 1435,
  USDT: 1,
  USDC: 1,
  OUSD: 1,
  USDB: 1,
  GBP: 0.787,
  EUR: 0.952,
  CAD: 1.384,
  GHS: 15.2,
  XOF: 624.5,
};

// Treasury guide (Open Standard and Bridge rewards)
export const BRIDGE_REWARDS_END = "2026-10-31"; // BR2: no USDB rewards accrue after this date
export const OS_PAYMENT_DAYS = 30; // OS3: the fee is paid within 30 days of month-end
// OUSD wallet accounts and whether their wallets are registered with Open Standard (OS1). The portal's
// registered-wallet list is the source of truth; this is the ledger's side of the reconciliation.
export const OUSD_WALLETS = [
  { account: "10323", name: "DFNS hot / treasury wallets", registered: true },
  { account: "10325", name: "Bridge wallets", registered: true, note: "Auto-registered by Bridge" },
  { account: "10326", name: "Rewards wallet", registered: true },
];

export const WALLET_BY_ASSET = { USDT: "10321", USDC: "10322", OUSD: "10323", CNGN: "10324" };
// The DFNS wallet accounts that carry the WALLET dimension (hot or treasury)
export const DFNS_WALLETS = Object.values(WALLET_BY_ASSET);

// Stabyl Pro client-money accounts by asset (Pro guide §2, §8). The first is where a client
// deposit or a credit client's payment lands; all of them count in the client-funds control.
// 10325 holds client OUSD too (Treasury guide). 10440 holds GHS and XOF: its ASSET tells them apart.
export const CLIENT_MONEY_ACCOUNTS = {
  NGN: ["10410"],
  USD: ["10330", "10450"],
  USDT: ["10321"],
  USDC: ["10322"],
  OUSD: ["10323", "10325"],
  CNGN: ["10324"],
  GHS: ["10440"],
  XOF: ["10440"],
};

// OTC: where Settyl receives a client's naira (C2, P3 received_into). KONGAPAY, the settlement
// account, is the default and the only one payouts leave from; the others are swept into it (C2S).
// KONGAPAY_DIRECT: the client paid KongaPay's own account; Settyl holds a receivable from KongaPay
// (client money) until KongaPay credits 10130.
export const OTC_RECEIVING = {
  KONGAPAY: { account: "10130", label: "KongaPay settlement account" },
  WEMA: { account: "10140", label: "Wema Bank collection account" },
  PROVIDUS: { account: "10141", label: "Providus Bank collection account" },
  KONGAPAY_DIRECT: { account: "11110", label: "KongaPay's own account (in transit to Settyl)" },
};
// Settyl's client naira in all its places (HOLDER = CLIENT): what the client-funds control adds up
export const OTC_CLIENT_NAIRA_ACCOUNTS = Object.values(OTC_RECEIVING).map((r) => r.account);

// Credit-backed orders (T1, then T4 / T5): days a credit trade may stay unfunded before the
// control flags it. An assumption until the written credit policy is agreed (open decision P4).
export const CREDIT_TERMS_DAYS = 1;
