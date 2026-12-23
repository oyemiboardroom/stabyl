// Withdrawal balance checks, run when a withdrawal is previewed or staged.
//  - Client balance (blocks): what the withdrawal takes off the client's 21110 balance (the amount
//    plus any gas recovered or fee charged to it) can't exceed that balance. The balance is the Pro
//    portal's (TigerBeetle): one NGN balance (NGN + cNGN) and one USD balance (USD + USDT, USDC,
//    OUSD) per client, each coin at face value; GHS and XOF are their own.
//  - Hot wallet (warns): what leaves a DFNS hot wallet in the asset can't exceed what the ledger
//    has in it; short means move funds from the treasury wallet first (or a balance isn't recorded).
// Balances are the ledger's: posted and staged journals (not rejected), this one excluded.
// Opening balances carry no client or wallet split, so they don't count.
import { DFNS_WALLETS } from "./domain.js";

export const WITHDRAWALS = new Set(["pro.ngn_withdrawal", "pro.usd_withdrawal", "pro.stablecoin_withdrawal", "pro.multigate_payout", "cngn.client_withdrawal"]);

const COMPANY = "STABYL-PAY";
const CLIENT_BALANCES = "21110";
const signed = (l) => (l.debit > 0 ? 1 : -1) * Number(l.amount_fcy || 0);
const fmt = (n) => Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const linesOf = (documents) => documents.filter((d) => d.company === COMPANY).flatMap((d) => d.lines);
// The Pro portal balance an asset counts in
export const PORTAL_BALANCE = { NGN: "NGN", CNGN: "NGN", USD: "USD", USDT: "USD", USDC: "USD", OUSD: "USD", USDB: "USD" };
const portalOf = (asset) => PORTAL_BALANCE[asset] || asset;
const isHot = (l) => DFNS_WALLETS.includes(l.account_no) && (l.dims?.WALLET || "HOT") === "HOT";

// documents: this withdrawal's; ledger: the other live journals' documents (flattened list of document arrays);
// reserved: [{ customer, asset, amount, trade_ref }] held against open credit-backed orders (not withdrawable)
export function withdrawalChecks(eventType, documents, ledger, reserved = []) {
  const errors = [], warnings = [];
  if (!WITHDRAWALS.has(eventType)) return { errors, warnings };
  const mine = linesOf(documents);
  const others = ledger.flatMap(linesOf);

  // Client balance on 21110, by client and Pro portal balance (NGN, USD)
  const take = new Map();
  for (const l of mine.filter((l) => l.account_no === CLIENT_BALANCES)) {
    if (!l.dims?.CUSTOMER) {
      errors.push("Pick the client: a withdrawal draws on a client's balance on 21110");
      return { errors, warnings };
    }
    const k = `${l.dims.CUSTOMER}|${portalOf(l.dims.ASSET)}`;
    take.set(k, (take.get(k) || 0) + signed(l)); // a debit to 21110 is what the client gives up
  }
  for (const [k, amt] of take) {
    if (amt <= 0.005) continue;
    const [client, ccy] = k.split("|");
    const byAsset = {};
    for (const l of others) if (l.account_no === CLIENT_BALANCES && l.dims?.CUSTOMER === client && portalOf(l.dims?.ASSET) === ccy) byAsset[l.dims.ASSET] = (byAsset[l.dims.ASSET] || 0) - signed(l);
    const bal = Object.values(byAsset).reduce((s, v) => s + v, 0);
    const parts = Object.entries(byAsset).filter(([, v]) => Math.abs(v) > 0.005);
    const split = parts.length > 1 || (parts.length === 1 && parts[0][0] !== ccy) ? ` (${parts.map(([a, v]) => `${a} ${fmt(v)}`).join(" + ")})` : "";
    const held = reserved.filter((r) => r.customer === client && portalOf(r.asset) === ccy);
    const heldAmt = held.reduce((s, r) => s + Number(r.amount || 0), 0);
    const free = bal - heldAmt;
    const note = heldAmt > 0.005 ? `, of which ${held.map((r) => `${r.asset} ${fmt(r.amount)}`).join(" + ")} is reserved against credit-backed ${held.length > 1 ? "orders" : "order"} ${held.map((r) => r.trade_ref).join(", ")} until paid` : "";
    if (amt - free > 0.005)
      errors.push(`${client} has ${ccy} ${fmt(Math.max(bal, 0))}${split} on 21110 (posted and staged)${note}; this withdrawal takes ${ccy} ${fmt(amt)}: ${ccy} ${fmt(amt - Math.max(free, 0))} short`);
  }

  // Hot wallet, by account and asset (all holders: the gas recovered only moves client → own inside it)
  const out = new Map();
  for (const l of mine.filter(isHot)) {
    const k = `${l.account_no}|${l.dims?.ASSET || ""}`;
    out.set(k, (out.get(k) || 0) - signed(l));
  }
  for (const [k, amt] of out) {
    if (amt <= 0.005) continue;
    const [acct, asset] = k.split("|");
    const bal = others.filter((l) => isHot(l) && l.account_no === acct && (!asset || (l.dims?.ASSET || "") === asset)).reduce((s, l) => s + signed(l), 0);
    if (amt - bal > 0.005)
      warnings.push(`Hot wallet ${acct} has ${asset} ${fmt(Math.max(bal, 0))} (posted and staged); this withdrawal sends ${asset} ${fmt(amt)}: move ${asset} ${fmt(amt - Math.max(bal, 0))} from the treasury wallet first, or record what's missing`);
  }
  return { errors, warnings };
}

// Bridge float (warns): Stabyl's own USD at Bridge (10330, HOLDER = OWN, plus the opening balance)
// after a journal that takes it out: a Route A payout (A4–A5), a re-send (R2), the Bridge invoice
// paid (BP). 10330 also holds Pro clients' USD (HOLDER = CLIENT), so Bridge pays from the pool
// whatever the split: below zero means client money paid the difference. Conversion spreads and
// Bridge's fees drain the own balance; the trade margins that cover them stay in naira, so the
// float needs topping up from Operating Bank – USD (10220). minimum is the console's floor.
export const BRIDGE_FLOAT_ACCOUNT = "10330";
const isOwnBridge = (l) => l.account_no === BRIDGE_FLOAT_ACCOUNT && l.dims?.HOLDER === "OWN";
export function bridgeFloatCheck(documents, ledger, { opening = 0, minimum = 0 } = {}) {
  const warnings = [];
  const out = -linesOf(documents).filter(isOwnBridge).reduce((s, l) => s + signed(l), 0);
  if (out <= 0.005) return { warnings };
  const before = Math.round((Number(opening || 0) + ledger.flatMap(linesOf).filter(isOwnBridge).reduce((s, l) => s + signed(l), 0)) * 100) / 100;
  const after = Math.round((before - out) * 100) / 100;
  const floor = Number(minimum || 0);
  if (after < floor - 0.005) {
    const top = Math.round((floor - after) * 100) / 100;
    warnings.push(
      `Bridge float: Stabyl's own USD at Bridge (10330, HOLDER = OWN; posted and staged, with the opening balance) is USD ${fmt(before)}; this takes USD ${fmt(out)}, leaving USD ${fmt(after)}${floor > 0 ? `, below the USD ${fmt(floor)} minimum` : ""}. ${after < -0.005 ? "Client money at Bridge would pay the difference. " : ""}Move USD ${fmt(top)} from Operating Bank – USD (10220) to Bridge first`,
    );
  }
  return { warnings, before, after };
}
