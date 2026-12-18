// Transaction matching: statement lines imported per account and matched one by one to the
// account's ledger lines. What stays unmatched becomes the reconciling items of that account's
// reconciliation (recon.js): ledger lines not on the statement are in transit, statement lines
// not in the ledger are not posted.
import { isDate, linesOf, near, num, r2, signed } from "./lib.js";

// Accounts reconciled line by line, with the statement each one's closing balance is keyed as
export const MATCHED_ACCOUNTS = [
  { company: "STABYL-PAY", account: "10330", currency: "USD", name: "Bridge balance", source: "BRIDGE", statement: { type: "BRIDGE_BALANCE" }, rec: "BRIDGE_BALANCE" },
  { company: "SETTYL", account: "10130", currency: "NGN", name: "KongaPay settlement a/c", source: "KONGAPAY", statement: { type: "KONGAPAY", account: "10130" }, rec: "KONGAPAY:10130" },
  { company: "SETTYL", account: "10131", currency: "NGN", name: "KongaPay manual settlement a/c", source: "KONGAPAY", statement: { type: "KONGAPAY", account: "10131" }, rec: "KONGAPAY:10131" },
  { company: "SETTYL", account: "10140", currency: "NGN", name: "Wema Bank – NGN collection", source: "WEMA", statement: { type: "BANK", account: "10140" }, rec: "BANK:10140" },
  { company: "SETTYL", account: "10141", currency: "NGN", name: "Providus Bank – NGN collection", source: "PROVIDUS", statement: { type: "BANK", account: "10141" }, rec: "BANK:10141" },
  { company: "STABYL-PAY", account: "10321", currency: "USDT", name: "DFNS wallets – USDT", source: null, statement: { type: "WALLET", account: "10321" }, rec: "WALLET:10321" },
  { company: "STABYL-PAY", account: "10322", currency: "USDC", name: "DFNS wallets – USDC", source: null, statement: { type: "WALLET", account: "10322" }, rec: "WALLET:10322" },
  { company: "STABYL-PAY", account: "10323", currency: "OUSD", name: "DFNS wallets – OUSD", source: null, statement: { type: "WALLET", account: "10323" }, rec: "WALLET:10323" },
  { company: "STABYL-PAY", account: "10340", currency: "USD", name: "Gas token wallets", source: null, statement: { type: "WALLET", account: "10340" }, rec: "WALLET:10340" },
];
export const matchedAccount = (company, account) => MATCHED_ACCOUNTS.find((m) => m.company === company && m.account === String(account));
export const matchedByRec = (rec) => MATCHED_ACCOUNTS.find((m) => m.rec === rec);

const fail = (status, message, extra) => Object.assign(new Error(message), { status, extra });
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
export const ledgerKey = (l) => `${l.journal_id}|${l.company}|${l.line_no}`;
const lineHash = (m, source, l) => [m.company, m.account, source, l.date, l.ref, r2(l.amount)].join("|");

function account(company, acct) {
  const m = matchedAccount(company, acct);
  if (!m) throw fail(404, `${company} ${acct} is not reconciled line by line (${MATCHED_ACCOUNTS.map((x) => `${x.company} ${x.account}`).join(", ")})`);
  return m;
}

/**
 * Import statement lines for one account. amount is signed: + into the account (a receipt or
 * deposit), − out of it. With opening and closing balances the import must prove itself:
 * opening + Σ lines = closing, or nothing is imported. The same line twice (source, date, ref,
 * amount) is refused.
 */
export function importLines(state, body, actor) {
  const b = body || {};
  const m = account(b.company, b.account);
  const source = String(b.source || m.source || "").trim().toUpperCase();
  if (!source) throw fail(400, "source is required: the wallet name or address");
  if (!Array.isArray(b.lines) || !b.lines.length) throw fail(400, "lines is required: [{ date, ref, description, amount }]");
  const lines = b.lines.map((l, i) => {
    const amount = r2(num(l.amount, NaN));
    if (!isDate(l.date)) throw fail(400, `line ${i + 1}: date must be YYYY-MM-DD`);
    if (!Number.isFinite(amount) || !amount) throw fail(400, `line ${i + 1}: amount must be a non-zero number (+ in, − out)`);
    return { date: l.date, ref: String(l.ref ?? "").trim(), description: String(l.description ?? "").trim().slice(0, 200), amount };
  });
  const total = r2(lines.reduce((s, l) => s + l.amount, 0));
  const opening = b.opening_balance === undefined || b.opening_balance === "" || b.opening_balance === null ? null : r2(num(b.opening_balance));
  const closing = b.closing_balance === undefined || b.closing_balance === "" || b.closing_balance === null ? null : r2(num(b.closing_balance));
  if (opening != null && closing != null && !near(opening + total, closing))
    throw fail(400, `Opening ${opening} + lines ${total} = ${r2(opening + total)}, not the closing ${closing}: lines are missing or a balance is wrong. Nothing was imported.`);
  const seen = new Set((state.statementLines || []).map((l) => lineHash(m, l.source, l)));
  const dups = lines.filter((l) => seen.has(lineHash(m, source, l)));
  if (dups.length) throw fail(409, `${dups.length} line(s) already imported (same date, ref and amount), e.g. ${dups[0].date} ${dups[0].ref} ${dups[0].amount}. Nothing was imported.`);
  const dates = lines.map((l) => l.date).sort();
  const periodFrom = isDate(b.period_from) ? b.period_from : dates[0];
  const periodTo = isDate(b.as_of) ? b.as_of : dates.at(-1);
  state.statementImports ||= [];
  state.statementLines ||= [];
  state.seq.statementImport = (state.seq.statementImport || 0) + 1;
  const imp = { id: `IMP-${String(state.seq.statementImport).padStart(5, "0")}`, company: m.company, account: m.account, source, period_from: periodFrom, period_to: periodTo, opening, closing, total, count: lines.length, proof: opening != null && closing != null, imported_by: actor, imported_at: new Date().toISOString() };
  state.statementImports.unshift(imp);
  for (const l of lines) {
    state.seq.statementLine = (state.seq.statementLine || 0) + 1;
    state.statementLines.push({ id: `SL-${String(state.seq.statementLine).padStart(6, "0")}`, import_id: imp.id, company: m.company, account: m.account, source, currency: m.currency, ...l });
  }
  return { import: imp, matched_account: m };
}

// Lines are reconciled from the first imported period: earlier ledger lines are taken as agreed
const fromDate = (state, m) => (state.statementImports || []).filter((i) => i.company === m.company && i.account === m.account).map((i) => i.period_from).sort()[0] || null;
const matchesOf = (state, m) => (state.matches || []).filter((x) => x.company === m.company && x.account === m.account);

/** Matched and unmatched lines on both sides, up to as_of. */
export function view(state, cx, m) {
  const from = fromDate(state, m);
  const ms = matchesOf(state, m);
  const doneS = new Set(ms.flatMap((x) => x.statement_line_ids));
  const doneL = new Set(ms.flatMap((x) => x.ledger_keys));
  const journals = new Map(cx.posted.map((j) => [j.id, j]));
  const statement = (state.statementLines || []).filter((l) => l.company === m.company && l.account === m.account && l.date <= cx.asOf).map((l) => ({ ...l, age_days: days(l.date, cx.asOf) }));
  const ledger = from
    ? linesOf(cx, m.company, (l) => l.account_no === m.account && l.value_date >= from).map((l) => {
        const j = journals.get(l.journal_id);
        return { key: ledgerKey(l), date: l.value_date, journal_id: l.journal_id, reference: j?.reference ?? j?.external_id ?? null, document_no: j?.document_no || null, trade_id: l.payload?.trade_id || null, event_type: l.event_type, step: j?.step || null, description: l.description, amount: r2(signed(l)), age_days: days(l.value_date, cx.asOf) };
      })
    : [];
  return {
    company: m.company,
    account: m.account,
    name: m.name,
    currency: m.currency,
    rec: m.rec,
    as_of: cx.asOf,
    from,
    imports: (state.statementImports || []).filter((i) => i.company === m.company && i.account === m.account),
    statement_lines: statement.length,
    ledger_lines: ledger.length,
    unmatched_statement: statement.filter((l) => !doneS.has(l.id)),
    unmatched_ledger: ledger.filter((l) => !doneL.has(l.key)),
    matches: ms.map((x) => ({ ...x, statement: statement.filter((l) => x.statement_line_ids.includes(l.id)), ledger: ledger.filter((l) => x.ledger_keys.includes(l.key)) })),
  };
}

function record(state, m, sIds, lKeys, rule, actor) {
  state.matches ||= [];
  state.seq.match = (state.seq.match || 0) + 1;
  const x = { id: `MT-${String(state.seq.match).padStart(6, "0")}`, company: m.company, account: m.account, statement_line_ids: sIds, ledger_keys: lKeys, rule, by: actor, at: new Date().toISOString() };
  state.matches.push(x);
  return x;
}

/**
 * Match what can be matched without a person, each rule needing one candidate only:
 * 1. reference: the statement ref is the journal's platform reference, document no. or trade ID,
 *    and the amount agrees with one of its lines, or with all its lines on the account together
 *    (a Bridge payout and its fee on one statement line);
 * 2. amount and date: the same amount within match_date_window_days, and no other line on
 *    either side that fits as well.
 */
export function autoMatch(state, cx, m, actor) {
  const v = view(state, cx, m);
  const journals = new Map(cx.posted.map((j) => [j.id, j]));
  const refsOf = (id) => {
    const j = journals.get(id);
    return j ? [j.reference, j.external_id, j.document_no, j.payload?.trade_id].filter(Boolean).map(String) : [];
  };
  const usedL = new Set();
  const usedS = new Set();
  const made = [];
  for (const s of v.unmatched_statement) {
    if (!s.ref) continue;
    const cands = v.unmatched_ledger.filter((l) => !usedL.has(l.key) && refsOf(l.journal_id).includes(s.ref));
    const single = cands.filter((l) => near(l.amount, s.amount));
    let pick = null;
    if (single.length === 1) pick = single;
    else if (!single.length) {
      const groups = new Map();
      for (const l of cands) groups.set(l.journal_id, [...(groups.get(l.journal_id) || []), l]);
      const fit = [...groups.values()].filter((g) => g.length > 1 && near(g.reduce((t, l) => t + l.amount, 0), s.amount));
      if (fit.length === 1) pick = fit[0];
    }
    if (!pick) continue;
    pick.forEach((l) => usedL.add(l.key));
    usedS.add(s.id);
    made.push(record(state, m, [s.id], pick.map((l) => l.key), "reference", actor));
  }
  const window = cx.settings.match_date_window_days;
  const restS = v.unmatched_statement.filter((s) => !usedS.has(s.id));
  const fits = (s, l) => !usedL.has(l.key) && near(l.amount, s.amount) && Math.abs(days(l.date, s.date)) <= window;
  for (const s of restS) {
    if (usedS.has(s.id)) continue;
    const cands = v.unmatched_ledger.filter((l) => fits(s, l));
    if (cands.length !== 1) continue;
    if (restS.some((o) => o.id !== s.id && !usedS.has(o.id) && fits(o, cands[0]))) continue; // ambiguous the other way
    usedL.add(cands[0].key);
    usedS.add(s.id);
    made.push(record(state, m, [s.id], [cands[0].key], "amount_date", actor));
  }
  return { matched: made.length, matches: made };
}

/** A person's match: any lines on each side, as long as they add up to the same amount. */
export function match(state, cx, m, { statement_line_ids = [], ledger_keys = [] } = {}, actor) {
  if (!statement_line_ids.length || !ledger_keys.length) throw fail(400, "Pick at least one statement line and one ledger line");
  const v = view(state, cx, m);
  const s = statement_line_ids.map((id) => v.unmatched_statement.find((l) => l.id === id) || fail(400, `${id} is not an unmatched statement line of ${m.company} ${m.account}`));
  const l = ledger_keys.map((k) => v.unmatched_ledger.find((x) => x.key === k) || fail(400, `${k} is not an unmatched ledger line of ${m.company} ${m.account}`));
  for (const x of [...s, ...l]) if (x instanceof Error) throw x;
  const st = r2(s.reduce((t, x) => t + x.amount, 0));
  const lt = r2(l.reduce((t, x) => t + x.amount, 0));
  if (!near(st, lt)) throw fail(400, `Statement lines total ${st}, ledger lines ${lt}: a match must add up. Leave the difference unmatched, or raise a reconciling item.`);
  return record(state, m, statement_line_ids, ledger_keys, "manual", actor);
}

export function unmatch(state, id) {
  const i = (state.matches || []).findIndex((x) => x.id === id);
  if (i < 0) throw fail(404, `Match ${id} not found`);
  const [x] = state.matches.splice(i, 1);
  return { id: x.id, unmatched: true };
}

/** Undo an import: its lines, any matches made with them and the closing balance it keyed. Saved runs keep their snapshot. */
export function deleteImport(state, id) {
  const imp = (state.statementImports || []).find((i) => i.id === id);
  if (!imp) throw fail(404, `Import ${id} not found`);
  const ids = new Set((state.statementLines || []).filter((l) => l.import_id === id).map((l) => l.id));
  const before = (state.matches || []).length;
  state.matches = (state.matches || []).filter((x) => !x.statement_line_ids.some((sid) => ids.has(sid)));
  state.statementLines = state.statementLines.filter((l) => l.import_id !== id);
  state.statementImports = state.statementImports.filter((i) => i.id !== id);
  const ref = `Closing balance from ${id}`;
  const stmts = (state.statements || []).filter((x) => x.reference === ref).map((x) => x.id);
  state.statements = (state.statements || []).filter((x) => x.reference !== ref);
  return { id, deleted: true, lines: ids.size, matches_removed: before - state.matches.length, statements_removed: stmts };
}

/** Unmatched lines as reconciling items (computed, not stored). */
export function generatedItems(state, cx, m) {
  const v = view(state, cx, m);
  return [
    ...v.unmatched_ledger.map((l) => ({ id: `L:${l.key}`, generated: true, category: "IN_TRANSIT", side: "ledger", amount: l.amount, reference: l.trade_id || l.reference || l.journal_id, reason: `${l.journal_id}${l.step ? ` (${l.step})` : ""} not on the statement yet`, raised_on: l.date, journal_id: l.journal_id })),
    ...v.unmatched_statement.map((s) => ({ id: `S:${s.id}`, generated: true, category: "NOT_POSTED", side: "statement", amount: s.amount, reference: s.ref || s.id, reason: `${s.description || "Statement line"} not posted`, raised_on: s.date, statement_line_id: s.id })),
  ];
}
