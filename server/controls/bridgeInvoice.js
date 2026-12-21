// Bridge's monthly invoice, reconciled (the br2 workpaper in the console):
// - the transaction history, imported from Bridge's CSV export and tagged with the invoice lines
//   each transaction drives (bridgeFees.js)
// - the invoice, keyed as printed
// - per line: invoice qty / volume vs the history, and the amount billed vs the order form
// - the ledger: fees accrued to 20120 for the month, the minimum-fee accrual (BM), the invoice
//   journal (BI) and Bridge's debit of it (BP)
// Works on a state object passed in, like the other controls.
import { BRIDGE_FEE_SCHEDULE, bridgeMinimumFor, normaliseBridgeRow, normaliseInvoice, parseCsv, reconcileBridgeInvoice } from "../bridgeFees.js";
import { linesOf, monthEnd, monthOf, previousMonth, r2, result, row } from "./lib.js";

const SP = "STABYL-PAY";
export const BRIDGE_EVENTS = { BI: "otc.bridge_invoice", BP: "otc.bridge_invoice_paid", BM: "otc.bridge_minimum_accrual" };
const fail = (status, message) => Object.assign(new Error(message), { status });
const isPeriod = (p) => /^\d{4}-\d{2}$/.test(String(p || ""));
export const scheduleOf = (state) => {
  const s = state.settings?.otcCharges?.bridgeFeeSchedule;
  return Array.isArray(s) && s.length ? s : BRIDGE_FEE_SCHEDULE;
};

// ── Transaction history ──
/** Import Bridge's transaction history: { csv } (the export as text) or { rows: [...] }. A transaction imported again replaces the earlier copy. */
export function importActivity(state, body, actor) {
  const raw = typeof body?.csv === "string" && body.csv.trim() ? parseCsv(body.csv) : Array.isArray(body?.rows) ? body.rows : null;
  if (!raw) throw fail(400, "Send csv (Bridge's transaction-history export) or rows: [...]");
  if (!raw.length) throw fail(400, "No transactions in the import");
  let rows;
  try {
    rows = raw.map((r, i) => normaliseBridgeRow(r, i));
  } catch (e) {
    throw fail(400, e.message);
  }
  state.bridgeActivity ||= [];
  state.seq.bridgeImport = (state.seq.bridgeImport || 0) + 1;
  const importId = `BRI-${String(state.seq.bridgeImport).padStart(5, "0")}`;
  const ids = new Set(rows.map((r) => r.id));
  const replaced = state.bridgeActivity.filter((r) => ids.has(r.id)).length;
  const at = new Date().toISOString();
  state.bridgeActivity = [...state.bridgeActivity.filter((r) => !ids.has(r.id)), ...rows.map((r) => ({ ...r, import_id: importId, imported_by: actor, imported_at: at }))];
  state.bridgeActivity.sort((a, b) => b.date.localeCompare(a.date) || String(b.id).localeCompare(String(a.id)));
  const periods = [...new Set(rows.map((r) => r.period))].sort();
  return { id: importId, imported: rows.length, replaced, periods, by_bucket: countBy(rows, "bucket"), by_count_line: countBy(rows.filter((r) => r.count_line), "count_line") };
}
const countBy = (rows, k) => rows.reduce((m, r) => ({ ...m, [r[k]]: (m[r[k]] || 0) + 1 }), {});

export function listActivity(state, { period } = {}) {
  if (period && !isPeriod(period)) throw fail(400, "period must be YYYY-MM");
  const rows = (state.bridgeActivity || []).filter((r) => !period || r.period === period);
  const periods = [...new Set((state.bridgeActivity || []).map((r) => r.period))].sort().reverse();
  return { periods, total: rows.length, data: rows };
}

export function deleteActivity(state, { period } = {}) {
  if (!isPeriod(period)) throw fail(400, "period (YYYY-MM) is required: the month's transactions are removed");
  const before = (state.bridgeActivity || []).length;
  state.bridgeActivity = (state.bridgeActivity || []).filter((r) => r.period !== period);
  return { period, deleted: before - state.bridgeActivity.length };
}

// ── Invoices ──
/** Key an invoice as printed. A second invoice for the same month replaces the first (a corrected invoice). */
export function addInvoice(state, body, actor) {
  let inv;
  try {
    inv = normaliseInvoice(body);
  } catch (e) {
    throw fail(400, e.message);
  }
  state.bridgeInvoices ||= [];
  const replaced = state.bridgeInvoices.filter((i) => i.period === inv.period || i.invoice_no === inv.invoice_no).map((i) => i.invoice_no);
  const saved = { ...inv, entered_by: actor, entered_at: new Date().toISOString() };
  state.bridgeInvoices = [saved, ...state.bridgeInvoices.filter((i) => i.period !== inv.period && i.invoice_no !== inv.invoice_no)].sort((a, b) => b.period.localeCompare(a.period));
  return { ...saved, replaced };
}
export const listInvoices = (state) => ({ data: state.bridgeInvoices || [] });
export const invoiceFor = (state, period) => (state.bridgeInvoices || []).find((i) => i.period === period) || null;
export function deleteInvoice(state, invoiceNo) {
  const before = (state.bridgeInvoices || []).length;
  state.bridgeInvoices = (state.bridgeInvoices || []).filter((i) => i.invoice_no !== invoiceNo);
  if (state.bridgeInvoices.length === before) throw fail(404, `Bridge invoice ${invoiceNo} not found`);
  return { invoice_no: invoiceNo, deleted: true };
}

// ── The ledger side ──
// A journal's month for Bridge fees: BI and BM carry the billing month; anything else its value date
const periodOf = (j) => ([BRIDGE_EVENTS.BI, BRIDGE_EVENTS.BM].includes(j.event_type) ? j.payload?.period : String(j.value_date || "").slice(0, 7));
const net20120 = (j) => r2((j.documents || []).filter((d) => d.company === SP).flatMap((d) => d.lines || []).filter((l) => l.account_no === "20120").reduce((s, l) => s + (l.credit - l.debit), 0));

/**
 * The month's Bridge fees in a set of journals (staged, queued and posted ones for staging; posted
 * ones for the control): fees accrued by transactions, the minimum accrued (BM), the invoice (BI),
 * its payment (BP), and what is still open on 20120 for the month.
 */
export function bridgeLedger(journals, period) {
  const js = journals.filter((j) => periodOf(j) === period || (j.event_type === BRIDGE_EVENTS.BP && j.payload?.period === period));
  const fees = js.filter((j) => !Object.values(BRIDGE_EVENTS).includes(j.event_type));
  const bm = js.filter((j) => j.event_type === BRIDGE_EVENTS.BM);
  const bi = js.filter((j) => j.event_type === BRIDGE_EVENTS.BI);
  const feesAccrued = r2(fees.reduce((s, j) => s + net20120(j), 0));
  const minimumAccrued = r2(bm.reduce((s, j) => s + net20120(j), 0));
  return {
    period,
    fees_accrued: feesAccrued,
    minimum_accrued: minimumAccrued,
    open_20120: r2([...fees, ...bm, ...bi].reduce((s, j) => s + net20120(j), 0)),
    transactions: fees.filter((j) => net20120(j)).map((j) => ({ journal_id: j.id, event_type: j.event_type, step: j.step, value_date: j.value_date, status: j.status, accrued: net20120(j) })),
    minimum_journals: bm.map((j) => ({ journal_id: j.id, status: j.status, value_date: j.value_date, accrued: net20120(j) })),
    invoice_journals: bi.map((j) => ({ journal_id: j.id, status: j.status, value_date: j.value_date, invoice_no: j.payload?.invoice_no, total: j.payload?.total ?? null, net_20120: net20120(j) })),
  };
}

/** The month's reconciliation: invoice vs history vs order form, and the ledger. */
export function view(state, cx, period) {
  if (!isPeriod(period)) throw fail(400, "period must be YYYY-MM");
  const schedule = scheduleOf(state);
  const invoice = invoiceFor(state, period);
  const activity = (state.bridgeActivity || []).filter((r) => r.period === period);
  const rec = invoice ? reconcileBridgeInvoice({ invoice, activity, schedule }) : { period, invoice_no: null, minimum: bridgeMinimumFor(period, schedule), lines: [], variances: [], transactions: { total: activity.length } };
  const ledger = bridgeLedger(cx.posted, period);
  const paid = cx.posted.filter((j) => j.event_type === BRIDGE_EVENTS.BP && (j.payload?.invoice_no === invoice?.invoice_no || j.payload?.period === period));
  // What the ledger should hold for the month once the invoice is in: the minimum's shortfall
  const shortfall = r2(Math.max(0, rec.minimum - (invoice ? invoice.total : ledger.fees_accrued)));
  return {
    ...rec,
    invoice,
    activity_count: activity.length,
    ledger: { ...ledger, paid: paid.map((j) => ({ journal_id: j.id, value_date: j.value_date, amount: j.payload?.amount_usd })), expected_minimum_accrual: shortfall, true_up: invoice ? r2(invoice.total - ledger.fees_accrued) : null },
  };
}

// ── The monthly control ──
export function control(cx, def, { period } = {}) {
  const p = period || (cx.asOf === monthEnd(monthOf(cx.asOf)) ? monthOf(cx.asOf) : previousMonth(monthOf(cx.asOf)));
  const v = view(cx.state, cx, p);
  const due = addDays(monthEnd(p), 10); // Bridge issues the invoice within about a week of month end
  const late = cx.asOf > due;
  const bi = v.ledger.invoice_journals.find((j) => j.status === "posted");
  const disputes = v.variances.filter((x) => x.direction === "DISPUTE");
  // A BI staged or approved but not posted yet: waiting for a checker, not missing
  const pending = (cx.state.journals || []).find((j) => j.event_type === BRIDGE_EVENTS.BI && j.payload?.period === p && ["draft", "queued"].includes(j.status));
  // Before BI the minimum is measured against the fees accrued (BM's basis); after it, against the invoice
  const minimumHeld = bi ? v.ledger.open_20120 : v.ledger.minimum_accrued;
  const minimumDue = bi ? v.ledger.expected_minimum_accrual : r2(Math.max(0, v.minimum - v.ledger.fees_accrued));
  const rows = [
    row({ label: `Bridge transaction history for ${p}`, pass: v.activity_count > 0 || !late, status: v.activity_count ? undefined : late ? undefined : "info", explain: v.activity_count ? `${v.activity_count} transactions imported` : "Not imported: import Bridge's transaction-history export (Statements → Bridge invoices)" }),
    row({ label: `Bridge invoice for ${p}`, ledger: v.ledger.fees_accrued, external: v.invoice?.total ?? null, external_label: v.invoice?.invoice_no || "Invoice", currency: "USD", account: "20120", pass: !!v.invoice || !late, status: v.invoice || late ? undefined : "info", explain: v.invoice ? `Accrued ${v.ledger.fees_accrued.toFixed(2)}; invoiced ${v.invoice.total.toFixed(2)}: true-up ${r2(v.invoice.total - v.ledger.fees_accrued).toFixed(2)} at BI` : `Not keyed yet${late ? ` (due by ${due})` : ""}` }),
    row({ label: "Invoice vs order form and history", currency: "USD", ledger: v.invoice ? v.expected_fees : null, external: v.invoice?.total ?? null, external_label: "Billed", pass: !disputes.length, status: !disputes.length && v.variances.length ? "alert" : undefined, explain: disputes.length ? `Raise ${r2(disputes.reduce((s, x) => s + x.amount, 0)).toFixed(2)} with Bridge: ${disputes.map((x) => x.line).join(", ")}` : v.variances.length ? `Billed below the order form (${v.variances.filter((x) => x.category !== "MINIMUM").length} line(s)) or the minimum not billed: Bridge may catch up` : v.invoice ? "Agrees" : "No invoice", items: v.variances }),
    row({ label: `Invoice posted (BI): 20120 → 20110 for ${p}`, account: "20110", pass: !!bi || !v.invoice || (!!pending && !late), status: !bi && pending && !late ? "info" : undefined, explain: bi ? `${bi.journal_id} posted` : pending ? `${pending.id} ${pending.status === "draft" ? "staged, waiting for a checker" : "approved, waiting to post"}` : v.invoice ? `Stage the invoice journal: POST /api/v1/bridge/invoices/${v.invoice.invoice_no}/stage` : "No invoice yet", items: v.ledger.invoice_journals }),
    row({
      label: `Monthly minimum ${v.minimum.toFixed(2)}: shortfall accrued`,
      account: "20120",
      currency: "USD",
      ledger: minimumHeld,
      external: minimumDue,
      external_label: bi ? "Shortfall vs invoice" : "Shortfall vs fees accrued",
      pass: Math.abs(r2(minimumHeld - minimumDue)) < cx.settings.usd_tolerance || cx.asOf < monthEnd(p),
      explain: !minimumDue
        ? "Fees at or above the minimum"
        : Math.abs(r2(minimumHeld - minimumDue)) < cx.settings.usd_tolerance
          ? `Shortfall ${minimumDue.toFixed(2)} accrued${bi ? "" : " (BI re-measures it against the invoice)"}`
          : `Fees ${(bi ? v.invoice.total : v.ledger.fees_accrued).toFixed(2)} below the minimum: accrue the shortfall of ${minimumDue.toFixed(2)} (BM at month end; BI re-measures it)`,
      items: v.ledger.minimum_journals,
    }),
  ];
  return result(def, cx, rows, { period: p, dispute_total: v.dispute_total ?? 0 });
}
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
