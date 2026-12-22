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

// documents: this withdrawal's; ledger: the other live journals' documents (flattened list of document arrays)
export function withdrawalChecks(eventType, documents, ledger) {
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
    if (amt - bal > 0.005)
      errors.push(`${client} has ${ccy} ${fmt(Math.max(bal, 0))}${split} on 21110 (posted and staged); this withdrawal takes ${ccy} ${fmt(amt)}: ${ccy} ${fmt(amt - Math.max(bal, 0))} short`);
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
