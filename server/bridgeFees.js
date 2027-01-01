// Bridge's fees as the order form charges them, and the reconciliation of Bridge's monthly invoice
// against the transaction history. Pure: no state, so the postings (rules.js), the controls and
// the self-test all use the same figures.
//
// What the invoices (INV23477 Oct 2026, INV25757 Nov 2026) show about how Bridge bills:
// - Fees are invoiced monthly in arrears, never taken out of a transaction (destination amount =
//   source amount, developer fee 0), and Bridge debits the invoice from Stabyl's USD balance.
// - Orchestration is a % of volume, but volume with Open USD (OUSD) on either side is credited back
//   in full ("Open USD – Discounted Token Orchestration Volume Credit"). Route A payouts are OUSD,
//   so they pay only their rail fee.
// - Each payout rail has a flat fee; SWIFT also has a % of volume; virtual-account (VA) deposits
//   have a % of volume and a FedNow fee; a returned wire costs $50.
// - The order form sets a monthly minimum the invoices haven't billed (yet).

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100 + 0;
const num = (v, d = 0) => (v === undefined || v === null || v === "" ? d : Number(v));

// Payout and deposit rails Bridge charges a flat fee on (FPS: UK Faster Payments)
export const BRIDGE_RAILS = ["WIRE", "SWIFT", "ACH", "FEDNOW", "FPS"];

/**
 * The order form, by the date each amendment took effect. An entry changes only the terms it
 * names; the others carry forward from the entry before. Rates are in basis points (bps) of USD.
 * - 27 Mar 2026: orchestration 0.075%, VA 0.10% of deposits + $2 per account a month, user-named
 *   payouts $1 per account a month, minimum $8,000 for 6 months (or until SWIFT is live)
 * - 27 Sep 2026: minimum $12,500 (the 6 months ran out)
 * - 13 Oct 2026: orchestration 0.05%; SWIFT 0.05% + $20 a payment; minimum $20,000
 * - 20 Oct 2026: GBP exchange 0.25% over mid-market (taken out of the transaction, not invoiced)
 * On-ramps (USD into a virtual account, converted to a coin): USDC / USDT pay the orchestration rate;
 * OUSD pays ousdOnrampBps (0.5%) capped at ousdOnrampCapUsd ($0.01) a deposit.
 * Rail fees (wire $10, ACH / FedNow / Faster Payments $0.50, wire return $50) and the compliance
 * fees are third-party fees passed through at cost, as invoiced.
 */
export const BRIDGE_FEE_SCHEDULE = [
  {
    from: "2026-03-27",
    note: "Order form amendment of 27 Mar 2026",
    orchestrationBps: 7.5,
    ousdCredit: true,
    swiftBps: 0,
    swiftFlatUsd: 0,
    railFlatUsd: { WIRE: 10, SWIFT: 0, ACH: 0.5, FEDNOW: 0.5, FPS: 0.5 },
    returnFlatUsd: 50,
    vaDepositBps: 10,
    ousdOnrampBps: 50,
    ousdOnrampCapUsd: 0.01,
    gbpFxBps: 0,
    monthlyMinimumUsd: 8000,
    accountFeesUsd: { VA_ACCOUNT: 2, UNP: 1, BUSINESS_COMPLIANCE: 10, INDIVIDUAL_COMPLIANCE: 3 },
  },
  { from: "2026-09-27", note: "Minimum after the first 6 months of the 27 Mar amendment", monthlyMinimumUsd: 12500 },
  { from: "2026-10-13", note: "Order form amendment of 13 Oct 2026 (SWIFT orchestration)", orchestrationBps: 5, swiftBps: 5, swiftFlatUsd: 20, monthlyMinimumUsd: 20000 },
  { from: "2026-10-20", note: "Order form amendment of 20 Oct 2026 (GBP exchange, IBAN accounts)", gbpFxBps: 25 },
];

/** A dated schedule in date order (`fallback` when it is empty). */
export const sortedSchedule = (schedule, fallback) => [...(Array.isArray(schedule) && schedule.length ? schedule : fallback)].sort((a, b) => String(a.from).localeCompare(String(b.from)));
const sorted = (schedule) => sortedSchedule(schedule, BRIDGE_FEE_SCHEDULE);

/**
 * The terms of a dated schedule in force on a date: every entry from on or before it, merged in
 * order (the first entry for an earlier date). Objects merge key by key; arrays and values replace.
 */
export function termsOn(date, schedule, fallback) {
  const rows = sortedSchedule(schedule, fallback);
  const upto = rows.filter((e) => String(e.from) <= String(date));
  const merged = {};
  for (const e of upto.length ? upto : rows.slice(0, 1))
    for (const [k, v] of Object.entries(e)) merged[k] = v && typeof v === "object" && !Array.isArray(v) ? { ...(merged[k] || {}), ...v } : v;
  return merged;
}
/** The Bridge order form's terms in force on a date. */
export const bridgeTermsOn = (date, schedule) => termsOn(date, schedule, BRIDGE_FEE_SCHEDULE);

/** OUSD on-ramp orchestration under terms `t`: ousdOnrampBps of the deposit, capped at ousdOnrampCapUsd (defaults 0.5% and $0.01, for a schedule saved before they existed). */
export const ousdOnrampTerms = (t) => ({ bps: num(t?.ousdOnrampBps ?? 50), cap: num(t?.ousdOnrampCapUsd ?? 0.01) });
export const ousdOnrampOrchestration = (t, usd) => {
  const { bps, cap } = ousdOnrampTerms(t);
  return Math.min(r2((num(usd) * bps) / 10000), r2(cap));
};

/** Each entry with the terms in force from its date (the console shows and edits these). */
export const bridgeScheduleResolved = (schedule) => sorted(schedule).map((e) => ({ ...bridgeTermsOn(e.from, schedule), from: e.from, note: e.note || "" }));

/**
 * What Bridge charges on one transaction under the order form.
 * kind: PAYOUT (an off-ramp paid out on `rail`), RETURN (a payout that came back), VA_DEPOSIT (USD into
 * a virtual account, converted to a stablecoin unless `orchestrated` is false).
 * sourceAsset: what the payout is paid from (OUSD is credited its orchestration fee in full); on a
 * VA_DEPOSIT, the coin it is on-ramped to (OUSD: ousdOnrampBps capped at ousdOnrampCapUsd).
 * orchestrated: false for a transaction with no conversion (USD paid out of a USD balance).
 * @returns {{ total, orchestration, swift_volume, va_volume, rail, parts: [label, amount][], terms_from }}
 */
export function bridgeFeeFor(date, { kind = "PAYOUT", rail = "WIRE", usd = 0, sourceAsset = "OUSD", payments = 1, orchestrated = true } = {}, schedule) {
  const t = bridgeTermsOn(date, schedule);
  const amount = num(usd);
  const n = Math.max(1, num(payments, 1));
  const R = String(rail || "WIRE").toUpperCase();
  if (!["PAYOUT", "RETURN", "VA_DEPOSIT"].includes(kind)) throw new Error(`Bridge fee kind must be PAYOUT, RETURN or VA_DEPOSIT, not ${kind}`);
  if (kind !== "RETURN" && !BRIDGE_RAILS.includes(R)) throw new Error(`payment_rail must be ${BRIDGE_RAILS.join(", ")}, not ${rail}`);
  const bps = (b) => r2((amount * num(b)) / 10000);
  const parts = [];
  let orchestration = 0, swiftVolume = 0, vaVolume = 0, railFee = 0, ousdCredit = 0;
  const { bps: ousdBps, cap: ousdCap } = ousdOnrampTerms(t);
  const ousdOnramp = kind === "VA_DEPOSIT" && String(sourceAsset || "").toUpperCase() === "OUSD";
  const orchRate = ousdOnramp ? `${ousdBps / 100}%, capped at USD ${ousdCap}` : `${num(t.orchestrationBps) / 100}%`;
  if (kind === "RETURN") railFee = r2(num(t.returnFlatUsd) * n);
  else {
    const credited = t.ousdCredit !== false && String(sourceAsset || "").toUpperCase() === "OUSD";
    if (kind === "VA_DEPOSIT") {
      vaVolume = bps(t.vaDepositBps);
      orchestration = !orchestrated ? 0 : ousdOnramp ? ousdOnrampOrchestration(t, amount) : bps(t.orchestrationBps);
    } else {
      orchestration = !orchestrated ? 0 : bps(t.orchestrationBps);
      // From OUSD: Bridge bills the fee and credits it back in full on the invoice's "Open USD –
      // Discounted Token Orchestration Volume Credit" line. Both are kept, so the journal reads as
      // the invoice does; the fee nets to nothing.
      if (credited && orchestration) ousdCredit = -orchestration;
    }
    if (R === "SWIFT") swiftVolume = bps(t.swiftBps);
    railFee = r2((R === "SWIFT" ? num(t.swiftFlatUsd) : num(t.railFlatUsd?.[R])) * n);
  }
  if (orchestration) parts.push([`Orchestration ${orchRate}`, orchestration]);
  if (ousdCredit) parts.push([`Open USD discount −${orchRate}`, ousdCredit]);
  if (vaVolume) parts.push([`Virtual account volume ${num(t.vaDepositBps) / 100}%`, vaVolume]);
  if (swiftVolume) parts.push([`SWIFT volume ${num(t.swiftBps) / 100}%`, swiftVolume]);
  if (railFee) parts.push([kind === "RETURN" ? "Wire return" : `${R} fee${n > 1 ? ` × ${n}` : ""}`, railFee]);
  // Each part as the invoice line Bridge bills it on (the names the invoice reconciliation tags the
  // history with), so each accrues on its own 20120 line
  const pct = (b) => `${num(b) / 100}%`;
  const items = [
    orchestration && { key: "ORCH", invoice_line: "Orchestration Volume Fee %", rate: orchRate, amount: orchestration },
    ousdCredit && { key: "ORCH_CREDIT", invoice_line: "Open USD – Discounted Token Orchestration Volume Credit", rate: orchRate, amount: ousdCredit },
    vaVolume && { key: "VA_VOLUME", invoice_line: VOLUME_TAG.VA_VOLUME, rate: pct(t.vaDepositBps), amount: vaVolume },
    swiftVolume && { key: "SWIFT_VOLUME", invoice_line: VOLUME_TAG.SWIFT_VOLUME, rate: pct(t.swiftBps), amount: swiftVolume },
    railFee && (kind === "RETURN" ? { key: "WIRE_RETURN", invoice_line: COUNT_TAG.WIRE_RETURN, rate: n > 1 ? `× ${n}` : null, amount: railFee } : { key: R, invoice_line: COUNT_TAG[R] || `${R} fee`, rate: n > 1 ? `× ${n}` : null, amount: railFee }),
  ].filter(Boolean);
  // total and orchestration are net of the OUSD credit (what Bridge is owed); the gross fee and the
  // credit are kept apart for the journal's lines
  const orchNet = r2(orchestration + ousdCredit);
  return { total: r2(orchNet + swiftVolume + vaVolume + railFee), orchestration: orchNet, orchestration_gross: orchestration, orchestration_credit: ousdCredit, swift_volume: swiftVolume, va_volume: vaVolume, rail: railFee, parts, items, terms_from: t.from };
}

const daysIn = (period) => {
  const [y, m] = String(period).split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
/** The month's minimum, pro-rated by day across the amendments in force during it (Oct 2026: 12 days at $12,500, 19 at $20,000). */
export function bridgeMinimumFor(period, schedule) {
  if (!/^\d{4}-\d{2}$/.test(String(period || ""))) throw new Error("period must be YYYY-MM");
  const days = daysIn(period);
  let total = 0;
  for (let d = 1; d <= days; d++) total += num(bridgeTermsOn(`${period}-${String(d).padStart(2, "0")}`, schedule).monthlyMinimumUsd) / days;
  return r2(total);
}

// ── Transaction history ──────────────────────────────────────────────────────────────────────
const MONTHS = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
/** YYYY-MM-DD from Bridge's export (30-Nov-2026, 2026-11-30, 2026-11-30T12:00:00Z or 11/30/2026). */
export function bridgeDate(v) {
  const s = String(v || "").trim();
  let m;
  if ((m = /^(\d{4}-\d{2}-\d{2})/.exec(s))) return m[1];
  if ((m = /^(\d{1,2})[- ]([A-Za-z]{3})[a-z]*[- ](\d{4})$/.exec(s)) && MONTHS[m[2].toLowerCase()]) return `${m[3]}-${MONTHS[m[2].toLowerCase()]}-${m[1].padStart(2, "0")}`;
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return null;
}
const blank = (v) => (v === undefined || v === null || ["", "--", "-"].includes(String(v).trim()) ? null : String(v).trim());
const amountOf = (v) => {
  const s = blank(v);
  if (s === null) return 0;
  const n = Number(s.replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? n : NaN;
};

// Column names in Bridge's CSV export, the snake_case the API takes, and Bridge's own API field names
const FIELDS = {
  id: ["Transaction ID", "transaction_id", "id"],
  date: ["Txn date", "Created at", "Date", "txn_date", "date", "created_at"],
  customer: ["Customer name", "customer_name", "customer"],
  type: ["Type", "type"],
  product: ["Product", "product"],
  status: ["Status", "status", "state"],
  source_currency: ["Source currency", "source_currency"],
  source_rail: ["Source rail", "source_rail", "source_payment_rail"],
  source_amount: ["Source amount", "source_amount", "amount"],
  destination_currency: ["Destination currency", "destination_currency"],
  destination_rail: ["Destination rail", "destination_rail", "destination_payment_rail"],
  destination_amount: ["Destination amount", "destination_amount"],
  developer_fee: ["Developer fee", "developer_fee"],
};
const pickField = (row, names) => {
  for (const n of names) if (row[n] !== undefined) return row[n];
  const lower = Object.fromEntries(Object.entries(row).map(([k, v]) => [k.trim().toLowerCase(), v]));
  for (const n of names) if (lower[n.toLowerCase()] !== undefined) return lower[n.toLowerCase()];
  return undefined;
};

/**
 * One row of Bridge's transaction history, normalised and tagged with the invoice lines it drives
 * (the br2 fee map) and its orchestration bucket:
 * - count_line: the per-transaction fee (Wire Fee, Wire Returns, SWIFT Fee, Next Day ACH Fee,
 *   GBP Faster Payments, FedNow fee for a VA deposit)
 * - volume_line: the % fee (SWIFT Volume Fee, Virtual Account Volume Fee)
 * - bucket (under the contract): EXCLUDED (returns, wallet-to-wallet moves of one coin, USDB,
 *   USD to USD), OUSD_ONRAMP (USD into a virtual account converted to OUSD: 0.5% capped at $0.01),
 *   DISCOUNTED (OUSD on either side otherwise: credited in full), STANDARD (billed)
 * - billed_bucket: how Bridge bills it. OUSD paid out in another fiat currency (GBP) has been
 *   billed as STANDARD although the order form credits OUSD volume: a classification variance.
 */
// Rail spellings in exports and the API (ach_push, ach_same_day, fps, …) to one name
const railName = (v) => {
  const x = (blank(v) || "").toLowerCase().replace(/[\s-]+/g, "_");
  return /^ach/.test(x) ? "ach" : ["fps", "faster_payment", "faster_payments", "uk_faster_payments"].includes(x) ? "faster_payments" : x;
};
export function normaliseBridgeRow(raw, i = 0) {
  const get = (k) => pickField(raw || {}, FIELDS[k]);
  const r = {
    id: blank(get("id")) || `ROW-${String(i + 1).padStart(4, "0")}`,
    date: bridgeDate(get("date")),
    customer: blank(get("customer")),
    type: blank(get("type")) || "",
    product: blank(get("product")) || "",
    status: (blank(get("status")) || "").toLowerCase(),
    source_currency: (blank(get("source_currency")) || "").toUpperCase(),
    source_rail: (blank(get("source_rail")) || "").toLowerCase(),
    source_amount: amountOf(get("source_amount")),
    destination_currency: (blank(get("destination_currency")) || "").toUpperCase(),
    destination_rail: railName(get("destination_rail")),
    destination_amount: amountOf(get("destination_amount")),
    developer_fee: amountOf(get("developer_fee")),
  };
  if (!r.date) throw new Error(`Row ${i + 1} (${r.id}): no transaction date`);
  for (const k of ["source_amount", "destination_amount", "developer_fee"]) if (!Number.isFinite(r[k])) throw new Error(`Row ${i + 1} (${r.id}): ${k} is not a number`);
  return { ...r, ...tagBridgeRow(r) };
}

const FIAT = new Set(["USD", "GBP", "EUR"]);
export function tagBridgeRow(r) {
  const va = /virtual account/i.test(r.product) || /on-?ramp/i.test(r.type);
  const returned = r.status === "undeliverable" || r.status === "returned";
  const rail = r.destination_rail;
  const count_line = returned
    ? "Wire Returns"
    : va
      ? "FedNow fee"
      : rail === "wire"
        ? "Wire Fee"
        : rail === "swift"
          ? "SWIFT Fee"
          : rail === "ach"
            ? "Next Day ACH Fee"
            : rail === "faster_payments"
              ? "GBP Faster Payments"
              : null;
  const volume_line = returned ? null : va ? "Virtual Account Volume Fee" : rail === "swift" ? "SWIFT Volume Fee" : null;
  const s = r.source_currency, d = r.destination_currency;
  // An OUSD on-ramp (USD into a virtual account, converted to OUSD) has its own orchestration terms:
  // 0.5% capped at $0.01 a deposit (ousdOnrampBps, ousdOnrampCapUsd). Its billed_bucket assumes
  // Bridge bills it in the Orchestration Volume Fee line unless the invoice has its own line for it.
  const excluded = returned || r.status === "failed" || (s && s === d) || s === "USDB" || d === "USDB";
  const bucket = excluded ? "EXCLUDED" : va && d === "OUSD" ? "OUSD_ONRAMP" : s === "OUSD" || d === "OUSD" ? "DISCOUNTED" : "STANDARD";
  const billed_bucket = bucket === "OUSD_ONRAMP" || (bucket === "DISCOUNTED" && s === "OUSD" && FIAT.has(d) && d !== "USD") ? "STANDARD" : bucket;
  // Volume is what was sent (an OUSD → GBP payout is billed on its USD amount)
  const volume = r2(r.source_amount || r.destination_amount);
  return { period: String(r.date).slice(0, 7), va, returned, count_line, volume_line, bucket, billed_bucket, volume };
}

/** A small RFC 4180 CSV parser: quoted fields, commas and newlines inside quotes, "" for a quote. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  const s = String(text || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push(field), (field = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field), rows.push(row), (row = []), (field = "");
    } else field += c;
  }
  if (field !== "" || row.length) row.push(field), rows.push(row);
  const [head, ...body] = rows.filter((r) => r.some((x) => String(x).trim() !== ""));
  if (!head) return [];
  return body.map((r) => Object.fromEntries(head.map((h, i) => [String(h).trim(), r[i] ?? ""])));
}

// ── Invoice ──────────────────────────────────────────────────────────────────────────────────
// Invoice line names as Bridge prints them → a key. Order matters (VA volume before VA account,
// the OUSD credit before orchestration).
const LINE_KEYS = [
  [/minimum/i, "MINIMUM"],
  [/wire return/i, "WIRE_RETURN"],
  [/^wire fee/i, "WIRE"],
  [/ach/i, "ACH"],
  [/^gas/i, "GAS"],
  [/business compliance/i, "BUSINESS_COMPLIANCE"],
  [/individual compliance/i, "INDIVIDUAL_COMPLIANCE"],
  [/user named payout/i, "UNP"],
  [/virtual account volume/i, "VA_VOLUME"],
  [/virtual account fee/i, "VA_ACCOUNT"],
  [/ousd.*on-?ramp|on-?ramp.*ousd/i, "ORCH_OUSD_ONRAMP"],
  [/discounted token|orchestration volume credit|open usd/i, "ORCH_CREDIT"],
  [/orchestration/i, "ORCH"],
  [/swift volume/i, "SWIFT_VOLUME"],
  [/swift/i, "SWIFT"],
  [/fednow/i, "FEDNOW"],
  [/faster payments/i, "FPS"],
];
export const invoiceLineKey = (name) => LINE_KEYS.find(([re]) => re.test(String(name || "")))?.[1] || "OTHER";
// The transaction-history tag each count / volume line is checked against
const COUNT_TAG = { WIRE: "Wire Fee", WIRE_RETURN: "Wire Returns", ACH: "Next Day ACH Fee", SWIFT: "SWIFT Fee", FEDNOW: "FedNow fee", FPS: "GBP Faster Payments" };
const VOLUME_TAG = { SWIFT_VOLUME: "SWIFT Volume Fee", VA_VOLUME: "Virtual Account Volume Fee" };
const ACCOUNT_FEE = { VA_ACCOUNT: "VA_ACCOUNT", UNP: "UNP", BUSINESS_COMPLIANCE: "BUSINESS_COMPLIANCE", INDIVIDUAL_COMPLIANCE: "INDIVIDUAL_COMPLIANCE" };

/** An invoice as keyed or imported: { invoice_no, period, lines: [{ name, qty, rate, amount }], total }. Checks its arithmetic. */
export function normaliseInvoice(b) {
  const invoice_no = String(b?.invoice_no || "").trim();
  if (!invoice_no) throw new Error("invoice_no is required");
  const period = String(b?.period || "").trim();
  if (!/^\d{4}-\d{2}$/.test(period)) throw new Error("period must be YYYY-MM (the billing month)");
  if (!Array.isArray(b?.lines) || !b.lines.length) throw new Error("lines are required: [{ name, qty, rate, amount }]");
  const lines = b.lines.map((l, i) => {
    const name = String(l?.name || "").trim();
    if (!name) throw new Error(`line ${i + 1} needs a name`);
    const amount = r2(num(l.amount));
    if (!Number.isFinite(amount)) throw new Error(`line ${i + 1} (${name}): amount is not a number`);
    return { name, key: invoiceLineKey(name), qty: num(l.qty), rate: num(l.rate), amount };
  });
  const sum = r2(lines.reduce((s, l) => s + l.amount, 0));
  const total = b.total === undefined || b.total === null || b.total === "" ? sum : r2(num(b.total));
  if (Math.abs(total - sum) > 0.01) throw new Error(`lines add up to ${sum.toFixed(2)}, not the total ${total.toFixed(2)}`);
  return { invoice_no, period, lines, total, invoice_date: b.invoice_date || null, due_date: b.due_date || null };
}

const fmt = (n) => Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * Reconcile one month's invoice with that month's transaction history, as the br2 workpaper does,
 * then price both under the order form.
 * For each invoice line: invoice qty / volume vs the history (Bridge's own bucketing), and the
 * amount billed vs the amount the order form gives. Variances:
 * - COUNT: Bridge billed more or fewer transactions than the history shows
 * - RATE: billed at a rate other than the contract's on the transaction's date
 * - CLASSIFICATION: OUSD volume billed as Standard (no OUSD credit)
 * - MINIMUM: the month's minimum vs what was billed
 * direction: DISPUTE (overbilled: raise with Bridge) or IN_FAVOUR (underbilled: Bridge may catch up).
 */
export function reconcileBridgeInvoice({ invoice, activity = [], schedule, tol = 0.01 } = {}) {
  const inv = invoice ? normaliseInvoice(invoice) : null;
  const period = inv?.period;
  const rows = activity.filter((r) => !period || r.period === period);
  const byKey = new Map();
  for (const l of inv?.lines || []) {
    const x = byKey.get(l.key) || { name: l.name, key: l.key, qty: 0, amount: 0, rate: l.rate };
    x.qty = r2(x.qty + l.qty);
    x.amount = r2(x.amount + l.amount);
    byKey.set(l.key, x);
  }
  const lines = [];
  const variances = [];
  const vary = (category, line, amount, explain) => {
    if (Math.abs(amount) < tol) return;
    variances.push({ category, line, amount: r2(amount), direction: amount > 0 ? "DISPUTE" : "IN_FAVOUR", explain });
  };
  const flatOn = (key, r) => {
    const t = bridgeTermsOn(r.date, schedule);
    return key === "SWIFT" ? num(t.swiftFlatUsd) : key === "WIRE_RETURN" ? num(t.returnFlatUsd) : num(t.railFlatUsd?.[{ WIRE: "WIRE", ACH: "ACH", FEDNOW: "FEDNOW", FPS: "FPS" }[key]]);
  };

  // Count lines: one fee per transaction
  for (const [key, tag] of Object.entries(COUNT_TAG)) {
    const hist = rows.filter((r) => r.count_line === tag);
    const billed = byKey.get(key);
    if (!hist.length && !billed) continue;
    const expected = r2(hist.reduce((s, r) => s + flatOn(key, r), 0));
    const qtyDiff = r2((billed?.qty || 0) - hist.length);
    const amountDiff = r2((billed?.amount || 0) - expected);
    lines.push({ key, name: billed?.name || tag, basis: "Count", invoice_qty: billed?.qty || 0, schedule_qty: hist.length, qty_difference: qtyDiff, billed: billed?.amount || 0, expected, difference: amountDiff, transactions: hist.map((r) => r.id) });
    if (qtyDiff) vary("COUNT", tag, amountDiff, `${tag}: ${billed?.qty || 0} billed, ${hist.length} in the history${qtyDiff < 0 ? " (Bridge may bill the rest later)" : ""}`);
    else vary("RATE", tag, amountDiff, `${tag}: ${fmt(billed?.amount || 0)} billed, ${fmt(expected)} under the order form`);
  }

  // Volume lines: % of the volume on that rail / product
  for (const [key, tag] of Object.entries(VOLUME_TAG)) {
    const hist = rows.filter((r) => r.volume_line === tag);
    const billed = byKey.get(key);
    if (!hist.length && !billed) continue;
    const volume = r2(hist.reduce((s, r) => s + r.volume, 0));
    const bpsKey = key === "SWIFT_VOLUME" ? "swiftBps" : "vaDepositBps";
    const expected = r2(hist.reduce((s, r) => s + (r.volume * num(bridgeTermsOn(r.date, schedule)[bpsKey])) / 10000, 0));
    const amountDiff = r2((billed?.amount || 0) - expected);
    lines.push({ key, name: billed?.name || tag, basis: "Volume", invoice_qty: billed?.qty || 0, schedule_qty: volume, qty_difference: r2((billed?.qty || 0) - volume), billed: billed?.amount || 0, expected, difference: amountDiff, billed_rate: billed?.rate ?? null });
    if (Math.abs(r2((billed?.qty || 0) - volume)) > tol) vary("COUNT", tag, amountDiff, `${tag}: volume ${fmt(billed?.qty || 0)} billed, ${fmt(volume)} in the history`);
    else vary("RATE", tag, amountDiff, `${tag}: billed ${fmt(billed?.amount || 0)}${billed?.rate ? ` at ${billed.rate}%` : ""}, ${fmt(expected)} under the order form on each transaction's date`);
  }

  // OUSD on-ramps: 0.5% of each deposit capped at $0.01 (ousdOnrampBps, ousdOnrampCapUsd on its
  // date). Billed on its own invoice line, it is checked here; billed inside Orchestration Volume
  // Fee %, its capped fee goes into the orchestration expected below and any excess is a
  // classification variance.
  const onramps = rows.filter((r) => r.bucket === "OUSD_ONRAMP");
  const onrampFee = (r) => ousdOnrampOrchestration(bridgeTermsOn(r.date, schedule), r.volume);
  const onrampExpected = r2(onramps.reduce((s, r) => s + onrampFee(r), 0));
  const onrampLine = byKey.get("ORCH_OUSD_ONRAMP");
  if (onrampLine || onramps.length) {
    const onrampVol = r2(onramps.reduce((s, r) => s + r.volume, 0));
    if (onrampLine) {
      const qtyDiff = r2(onrampLine.qty - onramps.length);
      const amountDiff = r2(onrampLine.amount - onrampExpected);
      lines.push({ key: "ORCH_OUSD_ONRAMP", name: onrampLine.name, basis: "Count", invoice_qty: onrampLine.qty, schedule_qty: onramps.length, qty_difference: qtyDiff, billed: onrampLine.amount, expected: onrampExpected, difference: amountDiff, transactions: onramps.map((r) => r.id) });
      if (qtyDiff) vary("COUNT", onrampLine.name, amountDiff, `${onrampLine.name}: ${onrampLine.qty} billed, ${onramps.length} OUSD on-ramp(s) in the history${qtyDiff < 0 ? " (Bridge may bill the rest later)" : ""}`);
      else vary("RATE", onrampLine.name, amountDiff, `${onrampLine.name}: ${fmt(onrampLine.amount)} billed, ${fmt(onrampExpected)} under the order form (0.5% of each deposit, capped at $0.01)`);
    } else
      lines.push({ key: "ORCH_OUSD_ONRAMP", name: "OUSD on-ramp orchestration (in Orchestration Volume Fee %)", basis: "Count", invoice_qty: undefined, schedule_qty: onramps.length, qty_difference: null, billed: null, expected: onrampExpected, difference: null, volume: onrampVol, in_orchestration: true, transactions: onramps.map((r) => r.id) });
  }
  // With its own invoice line, an OUSD on-ramp is not in the orchestration volume
  const inOrch = (r) => !(onrampLine && r.bucket === "OUSD_ONRAMP");

  // Orchestration: gross volume less the OUSD credit, at the contract rate on each date
  const orch = byKey.get("ORCH"), credit = byKey.get("ORCH_CREDIT");
  const billedStd = rows.filter((r) => r.billed_bucket === "STANDARD" && inOrch(r));
  const billedOnramp = billedStd.filter((r) => r.bucket === "OUSD_ONRAMP");
  const billedStdOther = billedStd.filter((r) => r.bucket !== "OUSD_ONRAMP");
  const billedDisc = rows.filter((r) => r.billed_bucket === "DISCOUNTED");
  const contractStd = rows.filter((r) => r.bucket === "STANDARD");
  const misclassified = rows.filter((r) => r.billed_bucket === "STANDARD" && r.bucket === "DISCOUNTED");
  if (orch || credit || billedStd.length || billedDisc.length) {
    const gross = r2([...billedStd, ...billedDisc].reduce((s, r) => s + r.volume, 0));
    const disc = r2(billedDisc.reduce((s, r) => s + r.volume, 0));
    const billedNet = r2((orch?.amount || 0) + (credit?.amount || 0));
    // The contract: Standard volume at the rate on each date, plus OUSD on-ramps billed in this line at their capped fee
    const expected = r2(contractStd.reduce((s, r) => s + (r.volume * num(bridgeTermsOn(r.date, schedule).orchestrationBps)) / 10000, 0) + (onrampLine ? 0 : onrampExpected));
    lines.push({ key: "ORCH", name: orch?.name || "Orchestration Volume Fee %", basis: "Volume", invoice_qty: orch?.qty || 0, schedule_qty: gross, qty_difference: r2((orch?.qty || 0) - gross), billed: orch?.amount || 0, expected: null, difference: null, billed_rate: orch?.rate ?? null });
    lines.push({ key: "ORCH_CREDIT", name: credit?.name || "Open USD – Discounted Token Orchestration Volume Credit", basis: "Volume", invoice_qty: credit?.qty || 0, schedule_qty: -disc, qty_difference: r2((credit?.qty || 0) + disc), billed: credit?.amount || 0, expected: null, difference: null });
    const netVol = r2((orch?.qty || 0) + (credit?.qty || 0));
    lines.push({ key: "ORCH_NET", name: "Net billable orchestration", basis: "Volume", invoice_qty: netVol, schedule_qty: r2(gross - disc), qty_difference: r2(netVol - (gross - disc)), billed: billedNet, expected, difference: r2(billedNet - expected), billed_rate: orch?.rate ?? null });
    const total = r2(billedNet - expected);
    // Rate: the Standard volume billed × (billed rate − contract rate on its date); the rest is OUSD volume billed as Standard
    const billedBps = num(orch?.rate) * 100; // invoice rate is a % (0.075)
    const rateVar = orch ? r2(billedStdOther.reduce((s, r) => s + (r.volume * (billedBps - num(bridgeTermsOn(r.date, schedule).orchestrationBps))) / 10000, 0)) : 0;
    vary("RATE", "Orchestration", rateVar, `Orchestration billed at ${num(orch?.rate)}% on ${fmt(r2(billedStdOther.reduce((s, r) => s + r.volume, 0)))} of Standard volume; the order form's rate from 13 Oct 2026 is 0.05%`);
    // OUSD on-ramps billed in this line at its rate rather than 0.5% capped at $0.01 each
    const onrampVar = orch && billedOnramp.length ? r2(billedOnramp.reduce((s, r) => s + (r.volume * billedBps) / 10000 - onrampFee(r), 0)) : 0;
    if (billedOnramp.length)
      vary("CLASSIFICATION", "OUSD on-ramp orchestration", onrampVar, `${billedOnramp.length} OUSD on-ramp(s) (${fmt(r2(billedOnramp.reduce((s, r) => s + r.volume, 0)))}) billed in Orchestration Volume Fee % at ${num(orch?.rate)}%; the order form charges 0.5% capped at $0.01 a deposit (${fmt(r2(billedOnramp.reduce((s, r) => s + onrampFee(r), 0)))})`);
    const rest = r2(total - rateVar - onrampVar);
    if (misclassified.length)
      vary("CLASSIFICATION", "Orchestration", rest, `${misclassified.length} OUSD-funded payout(s) in ${[...new Set(misclassified.map((r) => r.destination_currency))].join(", ")} (${fmt(r2(misclassified.reduce((s, r) => s + r.volume, 0)))}) billed as Standard, without the OUSD credit`);
    // A few cents left is Bridge rounding each line, not a volume difference
    else if (Math.abs(rest) >= 0.05) vary("COUNT", "Orchestration", rest, "Orchestration volume differs from the history");
  }

  // Account fees: qty × the contract's monthly fee (no history to count them against)
  const endTerms = bridgeTermsOn(period ? `${period}-28` : "9999-12-31", schedule);
  for (const key of Object.keys(ACCOUNT_FEE)) {
    const billed = byKey.get(key);
    if (!billed) continue;
    const expected = r2(billed.qty * num(endTerms.accountFeesUsd?.[ACCOUNT_FEE[key]]));
    lines.push({ key, name: billed.name, basis: "Account", invoice_qty: billed.qty, schedule_qty: null, qty_difference: null, billed: billed.amount, expected, difference: r2(billed.amount - expected) });
    vary("RATE", billed.name, r2(billed.amount - expected), `${billed.name}: ${billed.qty} at ${fmt(billed.rate)} billed; order form ${fmt(num(endTerms.accountFeesUsd?.[ACCOUNT_FEE[key]]))}`);
  }
  for (const key of ["GAS", "OTHER"]) {
    const billed = byKey.get(key);
    if (billed) lines.push({ key, name: billed.name, basis: key === "GAS" ? "Usage (at cost)" : "Not on the order form", invoice_qty: billed.qty, schedule_qty: null, qty_difference: null, billed: billed.amount, expected: billed.amount, difference: 0 });
  }

  // The monthly minimum
  const minimum = period ? bridgeMinimumFor(period, schedule) : 0;
  const billedMinimum = byKey.get("MINIMUM")?.amount || 0;
  const billedFees = r2((inv?.total || 0) - billedMinimum);
  const shortfall = r2(Math.max(0, minimum - billedFees));
  if (period && shortfall > tol && billedMinimum + tol < shortfall)
    variances.push({ category: "MINIMUM", line: "Monthly minimum", amount: r2(billedMinimum - shortfall), direction: "IN_FAVOUR", explain: `Fees billed ${fmt(billedFees)} against a minimum of ${fmt(minimum)} for ${period}: shortfall ${fmt(shortfall)} not billed${billedMinimum ? ` (only ${fmt(billedMinimum)})` : ""}. Accrued as a contractual liability until Bridge waives it` });
  const expectedFees = r2(lines.filter((l) => !["ORCH", "ORCH_CREDIT"].includes(l.key) && !l.in_orchestration).reduce((s, l) => s + num(l.expected), 0));
  return {
    period,
    invoice_no: inv?.invoice_no || null,
    invoice_total: inv?.total ?? null,
    expected_fees: expectedFees,
    minimum,
    minimum_billed: billedMinimum,
    minimum_shortfall: shortfall,
    lines,
    variances,
    dispute_total: r2(variances.filter((v) => v.direction === "DISPUTE").reduce((s, v) => s + v.amount, 0)),
    in_favour_total: r2(variances.filter((v) => v.direction === "IN_FAVOUR" && v.category !== "MINIMUM").reduce((s, v) => s + v.amount, 0)),
    transactions: { total: rows.length, excluded: rows.filter((r) => r.bucket === "EXCLUDED").length, discounted: rows.filter((r) => r.bucket === "DISCOUNTED").length, standard: rows.filter((r) => r.bucket === "STANDARD").length, ousd_onramp: onramps.map((r) => r.id), misclassified: misclassified.map((r) => r.id) },
  };
}
