// Reconciling items: why a statement and the ledger differ on a date, kept until the difference
// clears. A reconciliation then reads
//     statement + items on the ledger only − items on the statement only = ledger
// and whatever is left is unexplained. Items carry forward from the day they are raised until
// the day they are cleared. Accounts matched line by line (matching.js) also get one item per
// unmatched line, computed rather than stored.
import { isDate, near, num, r2 } from "./lib.js";
import { generatedItems, matchedByRec } from "./matching.js";

// Where each category's amount appears: "ledger" (in the books, not yet on the statement) or
// "statement" (on the statement, not yet in the books). null: either, so the side is given.
export const CATEGORIES = {
  IN_TRANSIT: { side: "ledger", label: "In transit: in the ledger, not on the statement yet" },
  NOT_POSTED: { side: "statement", label: "On the statement, not posted yet" },
  TIMING: { side: null, label: "Timing / cut-off" },
  EXTERNAL_ERROR: { side: "statement", label: "Counterparty's error, being chased" },
  UNDER_INVESTIGATION: { side: null, label: "Under investigation" },
};
// The reconciliations items can belong to
export const REC_KEY = /^(PLATFORM_UNCONVERTED|DESK_LEDGER|BRIDGE_BALANCE|PENDING_PAYOUTS:(BRIDGE|IFX|MERCURY|LP\d{2})|LP_STATEMENT:LP\d{2}|WALLET:103(21|22|23|40)|KONGAPAY:1013[01]|BANK:1014[01]|FACILITY:(principal|interest))$/;

const fail = (status, message) => Object.assign(new Error(message), { status });
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const isOpen = (i, asOf) => i.raised_on <= asOf && (!i.cleared_on || i.cleared_on > asOf);

/** Stored items open on as_of for one reconciliation, with their age. */
export function openItemsFor(cx, rec) {
  return (cx.state.reconItems || [])
    .filter((i) => i.rec === rec && isOpen(i, cx.asOf))
    .map((i) => ({ ...i, age_days: days(i.raised_on, cx.asOf), overdue: !!i.expected_clear && cx.asOf > i.expected_clear }));
}

/**
 * @param rec reconciliation key (REC_KEY)
 * @param ledger the ledger figure; statement the outside figure (null when none is keyed)
 * @returns { rec, statement, ledger, ledger_only, statement_only, adjusted_statement, unexplained, items, pass, alert }
 */
export function reconcile(cx, rec, { ledger, statement, tol = 0.01 }) {
  const manual = openItemsFor(cx, rec);
  const alertDays = cx.settings.recon_item_alert_days;
  const m = matchedByRec(rec);
  // An unmatched line a person has already explained (same side, reference and amount) counts once
  const covered = (g) => manual.some((i) => i.side === g.side && i.reference === g.reference && near(i.amount, g.amount));
  const generated = m ? generatedItems(cx.state, cx, m).filter((g) => !covered(g)).map((g) => ({ ...g, age_days: days(g.raised_on, cx.asOf) })) : [];
  const items = [...manual, ...generated].map((i) => ({ ...i, stale: i.age_days > alertDays && (i.generated || i.category === "UNDER_INVESTIGATION") }));
  const ledgerOnly = r2(items.filter((i) => i.side === "ledger").reduce((s, i) => s + i.amount, 0));
  const statementOnly = r2(items.filter((i) => i.side === "statement").reduce((s, i) => s + i.amount, 0));
  const adjusted = statement == null ? null : r2(statement + ledgerOnly - statementOnly);
  const unexplained = adjusted == null ? null : r2(ledger - adjusted);
  const late = items.filter((i) => i.overdue || i.stale);
  return {
    rec,
    statement,
    ledger: r2(ledger),
    ledger_only: ledgerOnly,
    statement_only: statementOnly,
    adjusted_statement: adjusted,
    unexplained,
    items,
    matched: !!m,
    pass: unexplained != null && Math.abs(unexplained) < tol,
    alert: late.length > 0,
    late: late.length,
  };
}

// ── Stored items ─────────────────────────────────────────────────────────────────────────────

export function addItem(state, body, actor) {
  const b = body || {};
  if (!REC_KEY.test(b.rec || "")) throw fail(400, "rec must name a reconciliation, e.g. BRIDGE_BALANCE, PENDING_PAYOUTS:IFX, LP_STATEMENT:LP01, WALLET:10321, KONGAPAY:10130, BANK:10140, FACILITY:principal");
  const cat = CATEGORIES[b.category];
  if (!cat) throw fail(400, `category must be one of ${Object.keys(CATEGORIES).join(", ")}`);
  const side = cat.side || b.side;
  if (!["ledger", "statement"].includes(side)) throw fail(400, `${b.category} needs side: ledger (in the books only) or statement (on the statement only)`);
  if (cat.side && b.side && b.side !== cat.side) throw fail(400, `${b.category} is always on the ${cat.side} side`);
  const amount = r2(num(b.amount, NaN));
  if (!Number.isFinite(amount) || !amount) throw fail(400, "amount must be a non-zero number, signed as it moves the balance");
  if (!isDate(b.raised_on)) throw fail(400, "raised_on is required (YYYY-MM-DD)");
  if (b.expected_clear !== undefined && b.expected_clear !== null && b.expected_clear !== "" && (!isDate(b.expected_clear) || b.expected_clear < b.raised_on)) throw fail(400, "expected_clear must be a date on or after raised_on");
  if (!String(b.reason || "").trim()) throw fail(400, "reason is required: what the difference is and who is dealing with it");
  state.reconItems ||= [];
  state.seq.reconItem = (state.seq.reconItem || 0) + 1;
  const item = {
    id: `RI-${String(state.seq.reconItem).padStart(5, "0")}`,
    rec: b.rec,
    category: b.category,
    side,
    amount,
    currency: b.currency || null,
    reference: String(b.reference || "").trim() || null,
    reason: String(b.reason).trim().slice(0, 300),
    raised_on: b.raised_on,
    expected_clear: b.expected_clear || null,
    cleared_on: null,
    cleared_by: null,
    cleared_note: null,
    cleared_journal_id: null,
    created_by: actor,
    created_at: new Date().toISOString(),
  };
  state.reconItems.unshift(item);
  return item;
}

export function clearItem(state, id, { actor, note, journal_id, cleared_on }) {
  const i = (state.reconItems || []).find((x) => x.id === id);
  if (!i) throw fail(404, `Reconciling item ${id} not found`);
  if (i.cleared_on) throw fail(409, `${id} was cleared on ${i.cleared_on} by ${i.cleared_by}`);
  const on = cleared_on || new Date().toISOString().slice(0, 10);
  if (!isDate(on) || on < i.raised_on) throw fail(400, "cleared_on must be a date on or after the day the item was raised");
  if (!String(note || "").trim() && !journal_id) throw fail(400, "Say how it cleared: a note, or the journal that cleared it");
  Object.assign(i, { cleared_on: on, cleared_by: actor, cleared_note: String(note || "").trim() || null, cleared_journal_id: journal_id || null });
  return i;
}

// An item a signed-off run relied on is evidence: it can be cleared, not deleted
export function deleteItem(state, id) {
  const i = (state.reconItems || []).find((x) => x.id === id);
  if (!i) throw fail(404, `Reconciling item ${id} not found`);
  if (i.cleared_on) throw fail(409, `${id} is cleared: it stays as evidence`);
  const used = (state.controlRuns || []).find((r) => r.signoff && r.results.some((c) => c.rows?.some((x) => x.recon?.items?.some((it) => it.id === id))));
  if (used) throw fail(409, `${id} is in ${used.id}, signed off by ${used.signoff.by}: clear it instead`);
  state.reconItems = state.reconItems.filter((x) => x.id !== id);
  return { id, deleted: true };
}

export function listItems(state, { rec, asOf, status } = {}) {
  return (state.reconItems || []).filter((i) => (!rec || i.rec === rec) && (!asOf || i.raised_on <= asOf) && (!status || (status === "open" ? (asOf ? isOpen(i, asOf) : !i.cleared_on) : !!i.cleared_on)));
}
