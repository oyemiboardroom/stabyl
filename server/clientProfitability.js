// Client profitability: each client's contribution to profit for a period, per company (in its LCY)
// or for the group (USD at the closing rate, intercompany recharges eliminated, as the management
// accounts do). Built from the same posted journals as the income statement, so the clients plus
// "not attributed" add up to its net income.
//
// A P&L line belongs to a client by, in order: its CUSTOMER dimension; the journal's client_id;
// the client of the journal's trade (trade_id, from the trade's C1 / C2); the journal it settles
// (funding_journal_id(s)); or a payout split across clients by their USD share. What's left is
// shared income and cost (Bridge's minimum fee, cNGN incentives, facility interest, intercompany
// service fees, manual journals): shown as one line, not spread over clients.
import { accountByNo, COMPANIES, companyById, IC_RECHARGE_VAT, MANAGEMENT_STATEMENT_LINES as STATEMENT_LINES, IC_RECHARGE_ACCOUNTS } from "./domain.js";

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const IC_PNL = IC_RECHARGE_ACCOUNTS; // intercompany recharge income and cost (domain.js)
const lineOf = new Map(STATEMENT_LINES.flatMap((l) => l.accounts.map((a) => [a, l])));
// revenue: Income lines; direct: cost of sales; other: expenses (FX, credit losses, interest)
const RECHARGE_VAT = IC_RECHARGE_VAT.no; // the group's irrecoverable VAT on a recharge, as the management view
const kindOf = (no) => ({ Income: "revenue", "Cost of Goods Sold": "direct", Expense: "other" })[lineOf.get(no)?.parent?.[0]] || null;

export function clientProfitability(state, { company = "STABYL-PAY", from, to, inLedger = () => true } = {}) {
  const group = company === "GROUP";
  const c = group ? null : companyById(company);
  if (!group && !c) throw Object.assign(new Error(`Unknown company ${company}`), { status: 404 });
  if (!DATE.test(from || "") || !DATE.test(to || "")) throw Object.assign(new Error("from and to are dates (YYYY-MM-DD)"), { status: 400 });
  if (from > to) throw Object.assign(new Error("from is after to"), { status: 400 });
  const companies = group ? COMPANIES.map((x) => x.id) : [c.id];
  const rate = (lcy) => (group ? state.rates?.[lcy] || 1 : 1);
  const journals = (state.journals || []).filter((j) => j.status !== "rejected" && inLedger(j));

  // Who a journal is for, without looking at its lines
  const tradeClient = {};
  for (const j of journals) {
    const p = j.payload || {};
    if (p.trade_id && p.client_id && !tradeClient[p.trade_id]) tradeClient[p.trade_id] = String(p.client_id).trim();
  }
  const byId = new Map(journals.map((j) => [j.id, j]));
  const clientsOf = (j, depth = 0) => {
    const p = j.payload || {};
    if (p.client_id) return [[String(p.client_id).trim(), 1]];
    if (p.trade_id && tradeClient[p.trade_id]) return [[tradeClient[p.trade_id], 1]];
    const split = (p.payout_split || []).filter((s) => s.client_id && Number(s.usd) > 0);
    if (split.length) {
      const total = split.reduce((s, x) => s + Number(x.usd), 0);
      return split.map((s) => [String(s.client_id).trim(), Number(s.usd) / total]);
    }
    if (depth < 3) {
      const links = [p.funding_journal_id, ...(p.funding_journal_ids || [])].filter(Boolean).map((id) => byId.get(id)).filter(Boolean);
      const found = links.flatMap((l) => clientsOf(l, depth + 1));
      if (found.length) {
        const share = new Map();
        for (const [id, w] of found) share.set(id, (share.get(id) || 0) + w / links.length);
        return [...share];
      }
    }
    return [];
  };

  const rows = new Map(); // client id (or "") -> totals
  const row = (id) => {
    if (!rows.has(id)) rows.set(id, { client_id: id || null, revenue: 0, direct: 0, other: 0, by_line: {}, trades: new Set(), journals: new Set() });
    return rows.get(id);
  };
  let unposted = 0;
  const byAccount = {}; // account -> profit, for totals rounded as the management view rounds them
  for (const j of journals) {
    if (j.value_date < from || j.value_date > to) continue;
    if (j.status !== "posted") {
      if (["draft", "queued"].includes(j.status)) unposted++;
      continue;
    }
    const icJournal = group && j.documents.some((d) => d.lines.some((l) => accountByNo(l.account_no)?.intercompany));
    const owners = clientsOf(j);
    for (const d of j.documents) {
      if (!companies.includes(d.company)) continue;
      const lcy = companyById(d.company).lcy;
      for (const l of d.lines) {
        let account = l.account_no;
        let profit = (l.credit - l.debit) / rate(lcy); // income positive, cost negative
        // As the management view: an intercompany line held in another currency than its company's
        // LCY is translated from its currency amount at the closing rate, and the rest (with any
        // revaluation of it) is unrealised FX, 79020
        const isIc = !!accountByNo(account)?.intercompany || (icJournal && IC_PNL.includes(account));
        const reval = j.event_type === "fx.revaluation";
        if (group && isIc && (reval ? !!accountByNo(account)?.intercompany : l.currency && l.currency !== lcy && state.rates?.[l.currency])) {
          const atClosing = reval ? 0 : (Math.sign(l.credit - l.debit) * Math.abs(Number(l.amount_fcy) || 0)) / rate(l.currency);
          profit -= atClosing;
          account = "79020";
        }
        else if (icJournal && IC_PNL.includes(account)) {
          // An eliminated recharge leaves only the VAT carved out of it: the group's cost, on the
          // irrecoverable VAT line (as the management view)
          const tax = l.tax_base ? Number(l.tax_lcy) || 0 : 0;
          if (!tax) continue;
          profit = -((l.credit > 0 ? 1 : -1) * tax) / rate(lcy);
          account = RECHARGE_VAT;
        }
        const kind = kindOf(account);
        if (!kind) continue;
        byAccount[account] = (byAccount[account] || 0) + profit;
        const split = l.dims?.CUSTOMER ? [[l.dims.CUSTOMER, 1]] : owners.length ? owners : [["", 1]];
        for (const [id, w] of split) {
          const r = row(id);
          r[kind] += profit * w;
          const name = lineOf.get(account).name;
          r.by_line[name] = (r.by_line[name] || 0) + profit * w;
          if (id && j.payload?.trade_id) r.trades.add(j.payload.trade_id);
          r.journals.add(j.id);
        }
      }
    }
  }

  const names = new Map((state.clients || []).map((x) => [x.id, x.name]));
  const out = [...rows.values()].map((r) => {
    const contribution = r2(r.revenue + r.direct + r.other);
    return {
      client_id: r.client_id,
      client_name: r.client_id ? names.get(r.client_id) || r.client_id : "Not attributed to a client",
      revenue: r2(r.revenue),
      direct_costs: r2(r.direct),
      gross_profit: r2(r.revenue + r.direct),
      other: r2(r.other),
      contribution,
      margin_pct: r.revenue > 0 ? r2((contribution / r.revenue) * 100) : null,
      trades: r.trades.size,
      journals: r.journals.size,
      by_line: Object.fromEntries(Object.entries(r.by_line).map(([k, v]) => [k, r2(v)]).filter(([, v]) => v)),
    };
  });
  const clients = out.filter((r) => r.client_id).sort((a, b) => b.contribution - a.contribution);
  const unattributed = out.find((r) => !r.client_id) || null;
  // Totals per account rounded to the cent, then added up, as the income statement does, so net
  // income matches it to the cent
  const kindTotal = (kinds) => r2(Object.entries(byAccount).filter(([no]) => kinds.includes(kindOf(no))).reduce((s, [, v]) => s + r2(v), 0));
  const tot = (f) => r2(f({ revenue: kindTotal(["revenue"]), direct: kindTotal(["direct"]), other: kindTotal(["other"]) }));
  return {
    company: group ? "GROUP" : c.id,
    company_name: group ? "Stabyl group · management view (USD, closing rate)" : c.name,
    currency: group ? "USD" : c.lcy,
    from,
    to,
    clients,
    unattributed,
    totals: { revenue: tot((r) => r.revenue), direct_costs: tot((r) => r.direct), gross_profit: tot((r) => r.revenue + r.direct), other: tot((r) => r.other), net_income: tot((r) => r.revenue + r.direct + r.other) },
    attributed_share_pct: (() => {
      const all = out.reduce((s, r) => s + Math.abs(r.revenue) + Math.abs(r.direct_costs) + Math.abs(r.other), 0);
      const un = unattributed ? Math.abs(unattributed.revenue) + Math.abs(unattributed.direct_costs) + Math.abs(unattributed.other) : 0;
      return all ? r2(((all - un) / all) * 100) : null;
    })(),
    unposted_journals: unposted,
  };
}
