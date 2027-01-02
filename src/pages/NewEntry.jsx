import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { AlertTriangle, CheckCircle2, Send, Braces, ListChecks } from "@/components/ui/icons";
import { api } from "@/lib/api";
import { useMeta } from "@/lib/meta";
import { notify } from "@/lib/toast";
import { PRODUCTS, PRODUCT_LABELS, variantLabel } from "@/lib/products";
import GlLinesTable from "@/components/GlLinesTable";
import LinesEditor from "@/components/LinesEditor";
import JsonBlock from "@/components/JsonBlock";
import AmountInput from "@/components/AmountInput";
import { Panel, PageHeader, Tabs, Loading } from "@/components/Panel";
import { formatMoney } from "@/lib/format";

// Every value a field can take; a rule's own list (rules.js RULE_OPTIONS, served with the rule as
// options) narrows it to what that rule accepts
const ASSETS = ["NGN", "USD", "USDT", "USDC", "OUSD", "CNGN", "GHS", "XOF"];
const ENUMS = {
  route: ["A", "B-DIRECT", "B-VIA", "B-INC"],
  // Route A only; empty is BRIDGE (server: rules.js variantOf), so the list doesn't repeat it
  variant: ["BANK", "LP"],
  corridor: ["NGN-USD", "USD-NGN", "NGN-GBP", "NGN-EUR"],
  asset: ASSETS,
  from_asset: ASSETS,
  to_asset: ASSETS,
  sent_asset: ASSETS,
  received_asset: ASSETS,
  presentation: ["GROSS", "NET"],
  counterparty: ["EXTERNAL", "DESK", "ATRIUM", "LP"],
  trigger: ["WITHDRAWAL", "TOPUP", "MIX"],
  rail: ["BRIDGE", "OPENFX", "LEMFI", "CODEX", "CIRCLE", "IFX", "STABYLPRO", "LP01", "LP02", "AUGUSTUS"],
  lp_code: ["LP01", "LP02", "LP03"],
  reason: ["CANCELLED", "UNFILLED", "EXCESS"],
  payee: ["BENEFICIARY", "CLIENT"],
  // C2 / P3: where Settyl received the naira (server: domain.js OTC_RECEIVING); empty is KONGAPAY
  received_into: ["KONGAPAY", "WEMA", "PROVIDUS", "KONGAPAY_DIRECT"],
  // C2S: the receiving account swept into 10130
  from: ["WEMA", "PROVIDUS", "KONGAPAY_DIRECT"],
  // Bridge's rail for a payout or a virtual-account deposit (server: bridgeFees.js BRIDGE_RAILS)
  payment_rail: ["WIRE", "SWIFT", "ACH", "FEDNOW", "FPS"],
  source_asset: ["USDT", "USDC", "OUSD"],
  account: ["BRIDGE", "AUGUSTUS"],
  to_account: ["10323", "10325"],
  holder: ["CLIENT", "OWN"],
  // T4: where the client's payment comes from
  funded_from: ["EXTERNAL", "BALANCE"],
  credit_side: ["BUYER", "SELLER"],
};
// T4 / T5 settle a credit trade: the order is picked (from the Pro tracker's open credit trades), and
// the client, asset and amount come from it
const CREDIT_STEPS = ["pro.credit_trade_funded", "pro.credit_trade_closeout"];
// What picking an order sets (any of the tracker's T4 / T5 prefills), cleared before the next pick
const ORDER_KEYS = ["trade_ref", "client_id", "client_name", "asset", "amount", "counterparty_id", "counterparty_name", "execution_rate", "sold_amount", "reserved_asset", "credit_side", "reserved_left", "funded_from"];
// The form's rows for an order: picker and counterparty, then what's owed, the rate and what it costs
const orderLayout = (code, p) => {
  const first = code === "pro.credit_trade_closeout" ? ["trade_ref", "counterparty_id", "amount", "execution_rate", "sold_amount"] : ["trade_ref", "amount", "funded_from"];
  const out = Object.fromEntries(first.filter((k) => k in p).map((k) => [k, p[k]]));
  for (const k of Object.keys(p)) if (!(k in out)) out[k] = p[k];
  return out;
};
// Rules where the client starts a trade: picking one fills its default route and corridor
const STARTS_TRADE = ["otc.rate_agreed", "otc.client_deposit"];
// What a choice means, shown beside the code in the dropdown (the payload keeps the code)
const OPTION_LABELS = {
  account: { BRIDGE: "Bridge balance (10330)", AUGUSTUS: "Augustus FBO (10451)" },
  // D6: who converts the client's USD to a coin
  provider: { BRIDGE: "Bridge virtual account", AUGUSTUS: "Augustus FBO virtual account (USDC only)" },
  to_account: { 10323: "DFNS wallet – OUSD (10323)", 10325: "Bridge wallets – OUSD (10325)" },
  holder: { CLIENT: "Client funds", OWN: "Stabyl's own" },
  funded_from: { EXTERNAL: "New funds from outside (into client money)", BALANCE: "From the client's Stabyl Pro balance (21110)" },
  received_into: { KONGAPAY: "KongaPay (10130)", WEMA: "Wema (10140)", PROVIDUS: "Providus (10141)", KONGAPAY_DIRECT: "KongaPay direct (11110)" },
  from: { WEMA: "Wema (10140)", PROVIDUS: "Providus (10141)", KONGAPAY_DIRECT: "KongaPay direct (11110)" },
  payee: { BENEFICIARY: "The beneficiary", CLIENT: "The client" },
  payment_rail: { WIRE: "Wire", SWIFT: "SWIFT", ACH: "Next-day ACH", FEDNOW: "FedNow", FPS: "GBP Faster Payments", ACH_SAMEDAY: "Same-day ACH (Augustus)", FEDWIRE: "Fedwire (Augustus)", RTP: "RTP (Augustus)", ONCHAIN_USDC: "On-chain USDC (Augustus)", BOOK: "Book transfer (Augustus)" },
};
// D6: Bridge's virtual accounts take the deposit by FedNow (fixed); Augustus's FBO accounts take
// any of Schedule A's incoming rails
const D6_BRIDGE_RAIL = "FEDNOW";
const AUGUSTUS_RAILS = ["ACH", "ACH_SAMEDAY", "FEDWIRE", "RTP", "FEDNOW", "SWIFT", "ONCHAIN_USDC", "BOOK"];
const d6Provider = (p) => (String(p?.provider || "BRIDGE").toUpperCase() === "AUGUSTUS" ? "AUGUSTUS" : "BRIDGE");
// The rule's list for a field: an array, null for a free-text field, undefined for the full list
const optionsFor = (rule, key) => (rule?.options && key in rule.options ? rule.options[key] : undefined);
// A C3's rail follows its route (and route A's variant): who the desk deals with to settle it
// (README "Route A variants"; server: rules.js PAYOUT_LEG and checkVariant)
function c3Rails(p) {
  const lps = ENUMS.lp_code;
  if (p.route === "A") return { BANK: ["AUGUSTUS"], LP: lps }[String(p.variant || "").toUpperCase()] || ["BRIDGE", "STABYLPRO"];
  return { "B-DIRECT": lps, "B-VIA": ["IFX"], "B-INC": ["MERCURY"] }[p.route] || [];
}
// The list for a field, given what's filled in so far
// O2: the rail is the LP's code, asked only on variant LP
const fieldOptions = (rule, key, payload) => (key === "rail" && rule?.code === "otc.conversion_executed" ? c3Rails(payload) : key === "rail" && rule?.code === "otc.offramp_received" ? ENUMS.lp_code : optionsFor(rule, key));
// Settyl's account for each received_into, where a C2S finds the naira still to sweep
const RECEIVING_ACCOUNT = { KONGAPAY: "10130", WEMA: "10140", PROVIDUS: "10141", KONGAPAY_DIRECT: "11110" };
// Today's date in the user's time zone (toISOString would give UTC's date)
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
// Steps that settle a trade's naira link to the step that funded it (server: LINKS in service.js)
const LINKED = {
  "otc.conversion_executed": { multi: true, label: "C2 / P2", hint: "the client deposit(s) or pre-funding this trade converts; pick several for a batch" },
  // fromC3: fields the server takes from the linked C3 (service.js FROM_C3); shown, not typed
  "otc.desk_funded": { label: "C3", amountLabel: "NGN paid", hint: "the conversion whose naira funds the desk", fromC3: ["amount_ngn", "rate", "route", "corridor"], formula: "amount = the C3's NGN paid (USD owed × actual rate), at the actual rate" },
  "otc.lp_funded": { label: "C3", amountLabel: "NGN paid", hint: "the conversion whose naira pays the LP", fromC3: ["amount_ngn", "rate", "route", "corridor", "lp_code"], formula: "amount = the C3's NGN paid (USD owed × actual rate), at the actual rate; lp_code = the C3's rail" },
  "otc.margin_remitted": { label: "C3", amountLabel: "margin", hint: "the conversion whose margin is remitted", fromC3: ["amount_ngn", "corridor"], formula: "amount = the C3's margin (principal + fee − NGN paid)" },
  "otc.prefunded_client_paid": { label: "P2", hint: "the pre-funding this client payment settles" },
  // Route A arbitrage: A2X sells a route A fill's A2 coin; C3R pays a Route B LP from that naira
  "otc.desk_arbitrage_sale": { label: "C3", amountLabel: "coin sold", hint: "the route A conversion whose A2 coin the desk sells back for naira", fromC3: ["route", "corridor"], formula: "route A and the C3's corridor; asset and amount_sold default to the fill's A2" },
  "otc.conversion_rerouted": { label: "A2X", amountLabel: "desk NGN", hint: "the arbitrage sale whose naira pays the Route B LP", fromC3: ["usd_owed", "sale_rate", "proceeds_ngn", "corridor"], formula: "usd_owed = the fill's C3 (unchanged for the beneficiary); sale_rate and proceeds_ngn from the A2X", openAcct: () => "10310" },
  "otc.client_refund": { label: "C2", hint: "the client deposit whose open naira is refunded" },
  "otc.client_funds_swept": { multi: true, label: "C2 / P3", hint: "the deposit(s) received into Wema, Providus or KongaPay's own account that this sweep moves into 10130", openAcct: (s) => RECEIVING_ACCOUNT[s.received_into] },
};
const LINK_FIELDS = ["funding_journal_id", "funding_journal_ids"];
const linkedIds = (p) => [...(Array.isArray(p?.funding_journal_ids) ? p.funding_journal_ids : []), ...(p?.funding_journal_id ? [p.funding_journal_id] : [])];
const newExternalId = () => `DEMO-${Date.now().toString(36).toUpperCase()}`;
// C1, as on the Blotter: the amount is entered in the corridor's destination currency and the
// naira principal follows (server: rules.js principalFor / destCurrency, which stay authoritative)
const destCurrency = (corridor) => {
  const to = String(corridor || "NGN-USD").split("-")[1];
  return to && to !== "NGN" ? to : null;
};
const principalFor = (dest, rate) => Math.ceil(Number(dest) * Number(rate) * 100 - 1e-6) / 100;
const hasValue = (v) => v !== undefined && v !== null && v !== "";
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// D6 Bridge on-ramp: the USD field that sets developer_fee and amount_credited
const DEV_FEE_USD = { "pro.bridge_va_onramp": "usd_deposited" };
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
// D6: developer fee = bps of the USD deposited, amount credited = the rest (blank until there's a deposit)
function devFeeSplit(usdValue, bps) {
  const usd = Number(String(usdValue ?? "").replace(/[,\s]/g, ""));
  if (!(usd > 0)) return { developer_fee: "", amount_credited: "" };
  const developer_fee = round2((usd * bps) / 10000);
  return { developer_fee, amount_credited: round2(usd - developer_fee) };
}
// quoted_rate / actual_rate / client_rate are now quoted_buy_rate / actual_buy_rate /
// client_sell_rate: a journal stored before is
// corrected under the new names (the server renames them too: service.js renameRates)
const renameRates = (payload) => {
  const p = { ...(payload || {}) };
  for (const [old, now] of [["quoted_rate", "quoted_buy_rate"], ["actual_rate", "actual_buy_rate"], ["client_rate", "client_sell_rate"]]) {
    if (!(old in p)) continue;
    if (!hasValue(p[now])) p[now] = p[old];
    delete p[old];
  }
  return p;
};
// A trade picker row's key: the trade, or trade#fill for a step that repeats per fill
// Numeric payload fields that aren't amounts: no thousands separators
const NOT_AMOUNT = /rate|days|seq|pct|payments|bps/;
const rowKey = (r) => (r.fill ? `${r.trade_id}#${r.fill}` : r.trade_id);

// A new search (another step from the tracker, a correction, a plain New entry) starts afresh
export default function NewEntry() {
  const search = useSearch({ strict: false });
  return <NewEntryForm key={JSON.stringify(search)} search={search} />;
}

function NewEntryForm({ search }) {
  const navigate = useNavigate();
  const meta = useMeta();
  const devFeeBps = Number(meta?.otc_charges?.onrampDeveloperFeeBps ?? 15);
  const clientsRef = useRef(null);
  const [rules, setRules] = useState(null);
  const [mode, setMode] = useState("event");
  const [product, setProduct] = useState("OTC");
  const [code, setCode] = useState(search.rule || "otc.rate_agreed");
  // Opened from the OTC tracker: one step of one trade (rule + trade, and the fill or the
  // journals it is funded by). The step is fixed and the trade picked; nothing else is offered.
  const only = !!(search.rule && search.trade);
  const prefill = useRef(null);
  const [missed, setMissed] = useState(false); // the trade isn't open for this step
  const [externalId, setExternalId] = useState(newExternalId);
  const [valueDate, setValueDate] = useState(today);
  const [payload, setPayload] = useState({});
  const [jsonMode, setJsonMode] = useState(false);
  const [jsonText, setJsonText] = useState("{}");
  const [jsonError, setJsonError] = useState(null);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(null); // journal being corrected

  // manual journal state
  const [mjCompany, setMjCompany] = useState("STABYL-PAY");
  const [mjProduct, setMjProduct] = useState("OTC");
  const [mjNarration, setMjNarration] = useState("");
  const [mjDims, setMjDims] = useState({ CORRIDOR: "NGN-USD", ROUTE: "A", RAIL: "BRIDGE", HOLDER: "", ASSET: "" });
  const [mjLines, setMjLines] = useState([
    { account_no: "", account_name: "", description: "", debit: 0, credit: 0 },
    { account_no: "", account_name: "", description: "", debit: 0, credit: 0 },
  ]);

  useEffect(() => {
    api("/rules").then(setRules);
  }, []);

  // Load a journal for correction
  useEffect(() => {
    if (!search.from) return;
    api(`/journals/${search.from}`).then((j) => {
      setEditing(j);
      setExternalId(j.reference ?? j.external_id);
      setValueDate(j.value_date);
      if (j.event_type === "manual.journal") {
        setMode("manual");
        setMjCompany(j.payload.company);
        setMjProduct(j.payload.product || "OTC");
        setMjNarration(j.payload.narration || "");
        setMjDims({ CORRIDOR: "", ROUTE: "", RAIL: "", HOLDER: "", ASSET: "", ...(j.payload.lines?.[0]?.dims || {}) });
        setMjLines((j.payload.lines || []).map((l) => ({ account_no: l.account_no, account_name: "", description: l.description, debit: l.debit, credit: l.credit })));
      } else {
        setMode("event");
        setCode(j.event_type);
        setProduct(j.product);
        const p = renameRates(j.payload);
        setPayload(p);
        setJsonText(JSON.stringify(p, null, 2));
      }
    });
  }, [search.from]);

  const rule = rules?.find((r) => r.code === code);

  // When the rule changes (not while correcting), load its sample payload
  useEffect(() => {
    if (!rule) return;
    if (rule.product) setProduct(rule.product);
    if (editing) return;
    // Never start from the sample's trade ID: a new trade gets one assigned, a linked step
    // inherits its link's, and other per-trade steps pick an existing trade
    let sample = { ...rule.sample };
    for (const k of LINKED[rule.code]?.fromC3 || []) delete sample[k];
    // Dates start at today, never the sample's fixed date (e.g. C1's expected_settlement_date)
    if ("expected_settlement_date" in sample) sample.expected_settlement_date = today();
    if (rule.trade_step) {
      if (LINKED[rule.code]) delete sample.trade_id;
      else sample.trade_id = "";
    }
    // O2: the destination and fee are the O1's (the trade picked), never the sample's
    if (rule.code === "otc.offramp_received") for (const k of ["destination_amount", "fee_pct"]) delete sample[k];
    // The client is picked from the client list (or comes from the lock or link): never the sample's demo client
    for (const k of ["client_id", "client_name", "buyer_id", "buyer_name", "seller_id", "seller_name"]) if (k in sample) sample[k] = "";
    // T4 / T5: the order is picked; the sample's demo trade and its amounts don't carry over
    if (CREDIT_STEPS.includes(rule.code)) {
      for (const k of ["trade_ref", "asset", "amount", "counterparty_id", "execution_rate"]) if (k in sample) sample[k] = "";
      for (const k of ["reserved_asset", "credit_side", "reserved_left", "reversed_fee"]) delete sample[k]; // the order's, once picked
    }
    // Opened from the Pro tracker: the client, asset, trade ref and amount it knows, over the sample
    if (search.prefill && rule.code === search.rule) {
      let pre = search.prefill;
      if (typeof pre === "string") {
        try {
          pre = JSON.parse(pre);
        } catch {
          pre = null;
        }
      }
      if (pre && typeof pre === "object") {
        // The sample's own references belong to another movement: start them empty
        for (const k of ["trade_ref", "withdrawal_ref", "tx_hash", "va_reference", "agent_id"]) if (k in sample && !(k in pre)) sample[k] = "";
        Object.assign(sample, pre);
      }
    }
    // A match is entered on the day it happened: start on today
    if (rule?.code === "pro.order_match" && sample.trade_date === rule.sample?.trade_date) sample.trade_date = today();
    if (CREDIT_STEPS.includes(rule?.code)) sample = orderLayout(rule.code, sample);
    setPayload(sample);
    setJsonText(JSON.stringify(sample, null, 2));
  }, [rule?.code]);

  const companyAccounts = useMemo(
    () => (meta?.accounts || []).filter((a) => a.companies.includes(mjCompany) && a.type === "Posting").map((a) => ({ account_no: a.no, name: a.name, currency: a.currency })),
    [meta, mjCompany],
  );
  const lcy = meta?.companies.find((c) => c.id === mjCompany)?.lcy || "USD";

  const manualPayload = useMemo(() => {
    const dims = Object.fromEntries(Object.entries(mjDims).filter(([, v]) => v));
    return {
      company: mjCompany,
      product: mjProduct,
      narration: mjNarration,
      lines: mjLines
        .filter((l) => l.account_no)
        .map((l) => ({
          account_no: l.account_no,
          debit: Number(l.debit) || 0,
          credit: Number(l.credit) || 0,
          currency: companyAccounts.find((a) => a.account_no === l.account_no)?.currency || lcy,
          description: l.description || mjNarration,
          dims,
        })),
    };
  }, [mjCompany, mjProduct, mjNarration, mjDims, mjLines, companyAccounts, lcy]);

  const envelope =
    mode === "manual"
      ? { event_type: "manual.journal", external_id: externalId, value_date: valueDate, payload: manualPayload }
      : { event_type: code, external_id: externalId, value_date: valueDate, payload };

  // Live preview (dry run)
  const envKey = JSON.stringify(envelope);
  useEffect(() => {
    if (mode === "event" && !rule) return;
    const t = setTimeout(() => {
      api("/events/preview", { method: "POST", body: envelope })
        .then(setPreview)
        .catch((e) => setPreview({ valid: false, errors: [e.message], documents: [] }));
    }, 250);
    return () => clearTimeout(t);
  }, [envKey]);

  function setField(key, value) {
    setFields({ [key]: value });
  }

  // D6 through Bridge: the rail is FedNow, whatever the sample or an earlier Augustus pick said
  useEffect(() => {
    if (code === "pro.bridge_va_onramp" && d6Provider(payload) === "BRIDGE" && payload.payment_rail !== D6_BRIDGE_RAIL) setFields({ payment_rail: D6_BRIDGE_RAIL });
  }, [code, payload.provider, payload.payment_rail]);
  function setFields(patch) {
    const next = { ...payload, ...patch };
    // client_id typed in: take the name from the client list
    if ("client_id" in patch && !("client_name" in patch) && "client_name" in next) {
      const c = clientsRef.current?.find((x) => x.id === String(patch.client_id || "").trim());
      if (c) next.client_name = c.name;
    }
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
    // C1: the principal follows the destination amount
    if (code === "otc.rate_agreed") {
      if (!destCurrency(next.corridor)) delete next.destination_amount;
      else if (hasValue(next.destination_amount) && Number(next.client_sell_rate) > 0) next.principal_ngn = principalFor(next.destination_amount, next.client_sell_rate);
    }
    // D6 Bridge on-ramp: derived, not typed. The developer fee is the console's on-ramp
    // developer fee (bps) of the USD deposited; the coin credited is the rest.
    const usdKey = DEV_FEE_USD[code];
    if (usdKey) Object.assign(next, devFeeSplit(next[usdKey], devFeeBps));
    setPayload(next);
    setJsonText(JSON.stringify(next, null, 2));
  }

  // Funding link: which C2 / P2 / C3 this step settles
  const link = mode === "event" ? LINKED[code] : null;
  const [sources, setSources] = useState(null);
  useEffect(() => {
    setSources(null);
    if (!link) return;
    api(`/funding-sources?event_type=${code}`).then(setSources).catch(() => setSources([]));
  }, [code, !!link]);
  const picked = linkedIds(payload);
  // From the tracker: only this trade's own deposits / pre-funding (a C3) or its fill's C3 (A1, B1, C4)
  const wantSources = String(search.sources || "").split(",").filter(Boolean);
  const onlySources = only && wantSources.length && sources ? sources.filter((s) => wantSources.includes(s.id)) : sources;
  // A C3 on one rate-locked trade converts at the lock's client sell rate and quoted buy rate:
  // shown, not typed (the server refuses others)
  const pickedRows = picked.map((id) => sources?.find((s) => s.id === id)).filter(Boolean);
  // A C3 on pre-funding (P2): route, rail and actual_buy_rate are P2's; shown, not typed
  const p2Fixed = code === "otc.conversion_executed" && pickedRows.length && pickedRows.every((r) => r.step === "P2") ? pickedRows[0].p2_terms || null : null;
  const oneLock = code === "otc.conversion_executed" && pickedRows.length && pickedRows.every((r) => r.trade_id && r.trade_id === pickedRows[0].trade_id) ? pickedRows[0].lock : null;
  const lockRate = oneLock?.client_sell_rate ?? null;
  // A batch over several locked trades: each client at its own lock's rates (shown, not typed)
  const batchByTrade = code === "otc.conversion_executed" && !oneLock ? [...new Map(pickedRows.map((r) => [r.trade_id || r.id, r])).values()] : [];
  const batchLocks = batchByTrade.length > 1 && batchByTrade.every((r) => r.lock) ? batchByTrade : null;
  const legRates = (k) => (batchLocks && batchLocks.every((r) => r.lock[k]) ? batchLocks.map((r) => `${r.client_name || r.client_id || r.trade_id} ${r.lock[k]}`).join(" · ") : null);
  const lockQuote = oneLock?.quoted_buy_rate ?? null;
  // A later fill keeps fill 1's quoted buy rate: shown, not typed
  const fill1Quote = code === "otc.conversion_executed" && pickedRows.length && pickedRows[0].converted?.fills ? pickedRows[0].converted.quoted_buy_rate : null;

  function pickSources(ids, keepAmount = false) {
    const rows = ids.map((id) => sources?.find((s) => s.id === id)).filter(Boolean);
    const patch = link.multi ? { funding_journal_ids: ids, funding_journal_id: undefined } : { funding_journal_id: ids[0] || "", funding_journal_ids: undefined };
    const one = (k) => {
      const vals = [...new Set(rows.map((r) => r[k]).filter(Boolean))];
      return vals.length === 1 ? vals[0] : undefined;
    };
    patch.trade_id = undefined; // the server takes it from the link (a batch C3 gets a new one)
    for (const k of ["client_id", "client_name", "corridor"]) if (one(k) && k in payload) patch[k] = one(k);
    if (one("route") && "route" in payload) patch.route = one("route");
    if (code === "otc.conversion_executed" && rows.length) {
      patch.prefunded = rows[0].step === "P2";
      // Pre-funded: the C3 converts what P2 paid out, so P2's route, LP (rail) and rate are its own
      // (server: p2Terms); a route B fill carries no route A variant
      if (patch.prefunded && rows[0].p2_terms) Object.assign(patch, rows[0].p2_terms, isB(rows[0].p2_terms.route) && "variant" in payload ? { variant: "" } : {});
      // One trade (a deposit and its top-ups): take the lock's terms
      const lock = rows.length && rows.every((r) => r.trade_id && r.trade_id === rows[0].trade_id) ? rows[0].lock : null;
      // A batch over several trades, each with a lock: the sums of the locks (the server splits it by client)
      const byTrade = [...new Map(rows.map((r) => [r.trade_id || r.id, r])).values()];
      const batchLocks = byTrade.length > 1 && byTrade.every((r) => r.lock) ? byTrade.map((r) => r.lock) : null;
      const sum = (f) => batchLocks.reduce((t, l) => t + (Number(l[f]) || 0), 0);
      // The lock gives principal and client rate; an older lock may also carry a fee and quoted rate
      const has = (v) => v !== undefined && v !== null && v !== "";
      const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
      const oneTrade = rows.every((r) => (r.trade_id || r.id) === (rows[0].trade_id || rows[0].id));
      // What's left to convert: the lock less earlier fills, capped at the naira still open (C2)
      const open = r2(rows.reduce((t, r) => t + (r.open["21010"]?.ngn || 0), 0));
      const done = rows[0].converted || { principal_ngn: 0, fee_ngn: 0 }; // a deposit and its top-ups share their fills
      if (done.fills && done.quoted_buy_rate) patch.quoted_buy_rate = done.quoted_buy_rate; // a later fill keeps fill 1's quote
      if (lock) {
        const feeLeft = Math.max(0, r2((Number(lock.fee_ngn) || 0) - done.fee_ngn));
        const principalLeft = Math.max(0, r2(Number(lock.principal_ngn) - done.principal_ngn));
        const fee = patch.prefunded ? feeLeft : Math.min(feeLeft, open);
        const principal = patch.prefunded ? principalLeft : Math.max(0, Math.min(principalLeft, r2(open - fee)));
        Object.assign(patch, { principal_ngn: principal, fee_ngn: fee, client_sell_rate: lock.client_sell_rate, usd_owed: undefined, ...(lock.quoted_buy_rate && !done.fills ? { quoted_buy_rate: lock.quoted_buy_rate } : {}) });
      } else if (oneTrade && !batchLocks) {
        // No rate lock: the deposit's open naira (pre-funding: its amount), no fee
        Object.assign(patch, { principal_ngn: patch.prefunded ? r2(rows.reduce((t, r) => t + (Number(r.amount_ngn) || 0), 0)) : open, fee_ngn: 0, usd_owed: undefined });
      } else if (batchLocks)
        Object.assign(patch, {
          principal_ngn: sum("principal_ngn"),
          ...(batchLocks.every((l) => l.fee_ngn !== undefined && l.fee_ngn !== null && l.fee_ngn !== "") ? { fee_ngn: sum("fee_ngn") } : {}),
          usd_owed: Math.round(batchLocks.reduce((t, l) => t + Math.floor((Number(l.principal_ngn) / Number(l.client_sell_rate)) * 100) / 100, 0) * 100) / 100,
          // Each client converts at its own lock's rates: the server sets the batch's (their blend)
          client_sell_rate: undefined,
          ...(batchLocks.every((l) => l.quoted_buy_rate) ? { quoted_buy_rate: undefined } : {}),
        });
    }
    for (const k of link.fromC3 || []) patch[k] = undefined; // the server takes them from the C3
    if (code === "otc.margin_remitted" && rows[0]) {
      if (rows[0].prefunded) patch.prefunded = true;
      else patch.prefunded = undefined;
    }
    if (code === "otc.prefunded_client_paid" && rows[0]) patch.amount_ngn = rows[0].open["11010"]?.ngn ?? payload.amount_ngn;
    // C2S sweeps what's still open on the receiving account of the picked deposits
    if (code === "otc.client_funds_swept" && rows[0]) {
      patch.from = rows[0].received_into;
      patch.amount_ngn = Math.round(rows.reduce((t, r) => t + (r.open[RECEIVING_ACCOUNT[r.received_into]]?.ngn || 0), 0) * 100) / 100;
    }
    // C2R refunds what's still open on 21010, less any cancellation fee kept (the tracker's
    // Refund / Keep fee buttons send their own split: kept)
    if (code === "otc.client_refund" && rows[0] && !keepAmount) patch.amount_ngn = Math.max(0, Math.round(((rows[0].open["21010"]?.ngn ?? 0) - (Number(payload.cancellation_fee_ngn) || 0)) * 100) / 100);
    setFields(patch);
  }

  // Trade: a step that starts one (C1, C2, P2) gets a new ID or carries on an open rate lock;
  // other per-trade steps without a funding link pick an existing trade
  const tradeMode = mode !== "event" || !rule?.trade_step || editing ? null : link ? "linked" : code === "otc.rate_agreed" || code === "otc.offramp_agreed" ? "new" : rule.starts_trade ? "lock" : "existing";
  const [trades, setTrades] = useState(null);
  useEffect(() => {
    setTrades(null);
    if (tradeMode !== "lock" && tradeMode !== "existing") return;
    api(`/trades?event_type=${code}&value_date=${valueDate}`).then(setTrades).catch(() => setTrades({ rows: [] }));
  }, [code, tradeMode, valueDate]);
  // P5: the interest owed depends on the repayment date, so it follows the value date
  const repayDate = useRef(valueDate);
  useEffect(() => {
    if (code !== "otc.facility_repaid" || !trades?.rows || !payload.trade_id || repayDate.current === valueDate) return;
    const t = trades.rows.find((r) => r.trade_id === payload.trade_id);
    if (t?.interest_due_ngn != null) {
      repayDate.current = valueDate;
      setFields({ interest_ngn: t.interest_due_ngn });
    }
  }, [trades]);

  // Client: C1 / C2 pick from the client list; a rate lock or a funding link fixes it
  const CLIENT_KEYS = ["client_id", "client_name"];
  const hasClientFields = CLIENT_KEYS.some((k) => k in { ...(rule?.sample || {}), ...payload });
  const clientMode =
    mode !== "event" || !hasClientFields
      ? null
      : CREDIT_STEPS.includes(code)
        ? "order"
      : ["otc.rate_agreed", "otc.client_deposit"].includes(code)
        ? tradeMode === "lock" && payload.trade_id
          ? "locked"
          : "pick"
        : link
          ? "linked"
          : "pick";
  // Every client (inactive ones too: their names still fill in); the picker offers the active ones
  const [clients, setClients] = useState(null);
  useEffect(() => {
    if (mode !== "event" || !hasClientFields || clients) return;
    api("/clients?status=all").then(setClients).catch(() => setClients([]));
  }, [mode, hasClientFields]);
  clientsRef.current = clients;
  const activeClients = useMemo(() => clients?.filter((c) => c.status === "active") || null, [clients]);
  // A client ID typed in: its name comes from the client list (an unknown ID is a new client, named by hand)
  const knownClient = !clientMode && payload.client_id ? clients?.find((c) => c.id === String(payload.client_id).trim()) : null;
  // Keep the payload on what's shown: the list's client name, and D6's derived fee and credit
  // (a sample, a template or the console's fee rate arriving later can leave them behind)
  // T4 / T5: the open credit trades to pick from (the Pro tracker's)
  const [orders, setOrders] = useState(null);
  useEffect(() => {
    setOrders(null);
    if (mode !== "event" || !CREDIT_STEPS.includes(code)) return;
    api("/pro-tracker").then((d) => setOrders((d?.credit || []).filter((t) => t.trade_ref && t.open > 0.005 && t.actions?.some((a) => a.event_type === code)))).catch(() => setOrders([]));
  }, [mode, code]);
  function pickOrder(ref) {
    const o = orders?.find((t) => t.trade_ref === ref);
    const next = { ...payload };
    for (const k of ORDER_KEYS) if (k in next) next[k] = "";
    delete next.counterparty_name;
    for (const k of ["reserved_asset", "credit_side", "reserved_left"]) delete next[k];
    if (o) Object.assign(next, o.actions.find((a) => a.event_type === code).prefill);
    else next.trade_ref = ref;
    const laid = orderLayout(code, next);
    setPayload(laid);
    setJsonText(JSON.stringify(laid, null, 2));
  }
  const orderLabel = (t) => `${t.trade_ref} · ${t.client_name || t.client_id} · owes ${formatMoney(t.open, t.asset)}${t.due_at ? ` · due ${t.due_at.slice(0, 16).replace("T", " ")} UTC` : ""}${t.overdue ? " (overdue)" : ""}`;
  // T5 of a credit-backed order: a replacement trade of what's owed with another client at
  // execution_rate; sold_amount is what it costs in the reserved asset, paid to that client
  const t7Spot = code === "pro.credit_trade_closeout";
  const t7Seller = String(payload.credit_side || "").toLowerCase() === "seller";
  const t7Pair = t7Spot && payload.reserved_asset ? (t7Seller ? `${payload.reserved_asset} per ${payload.asset}` : `${payload.asset} per ${payload.reserved_asset}`) : "";
  const t7Sold = (() => {
    const amt = Number(payload.amount), rate = Number(payload.execution_rate);
    if (!t7Spot || !(amt > 0) || !(rate > 0)) return "";
    return r2(t7Seller ? amt * rate : amt / rate);
  })();
  const d6Split = DEV_FEE_USD[code] ? devFeeSplit(payload[DEV_FEE_USD[code]], devFeeBps) : null;
  const d6Stale = d6Split && (String(d6Split.developer_fee) !== String(payload.developer_fee ?? "") || String(d6Split.amount_credited) !== String(payload.amount_credited ?? ""));
  useEffect(() => {
    if (mode !== "event") return;
    const patch = {};
    if (knownClient && payload.client_name !== knownClient.name) patch.client_name = knownClient.name;
    if (d6Stale) Object.assign(patch, d6Split);
    if (t7Spot && String(payload.sold_amount ?? "") !== String(t7Sold)) patch.sold_amount = t7Sold;
    if (Object.keys(patch).length) setFields(patch);
  }, [mode, knownClient?.name, payload.client_name, d6Stale, t7Spot, t7Sold]);
  // T3: the amount starts at what's left to sweep in the asset (the client-funds surplus less the
  // sweeps already staged), refilled when the asset changes; it can be lowered, not raised past it
  const [sweepable, setSweepable] = useState(null);
  const sweepFilled = useRef(null);
  useEffect(() => {
    if (code !== "pro.fee_sweep" || mode !== "event") return;
    sweepFilled.current = editing ? String(payload.asset || "").toUpperCase() : null; // a correction keeps its amount
    api("/pro/sweepable").then(setSweepable).catch(() => setSweepable({}));
  }, [code, mode]);
  const sweepAsset = code === "pro.fee_sweep" ? String(payload.asset || "").toUpperCase() : "";
  const sweepLeft = sweepAsset && sweepable ? (sweepable[sweepAsset] ?? null) : null;
  useEffect(() => {
    if (!sweepAsset || !sweepable || sweepFilled.current === sweepAsset) return;
    sweepFilled.current = sweepAsset;
    setFields({ amount: sweepLeft ? sweepLeft.available : 0 });
  }, [sweepAsset, sweepable]);
  function pickClient(id) {
    const c = clients?.find((x) => x.id === id);
    if (!c) return setFields({ client_id: "", client_name: "" });
    const patch = { client_id: c.id, client_name: c.name };
    if (STARTS_TRADE.includes(code) && c.default_route && "route" in payload) patch.route = c.default_route;
    if (STARTS_TRADE.includes(code) && c.default_corridor && "corridor" in payload && (optionsFor(rule, "corridor") || [c.default_corridor]).includes(c.default_corridor)) patch.corridor = c.default_corridor;
    setFields(patch);
  }

  function pickTrade(key) {
    // A per-fill step's rows are keyed trade#fill (server: trades() perFill)
    const t = trades?.rows.find((r) => rowKey(r) === key);
    const tradeId = t?.trade_id ?? key.split("#")[0];
    const patch = { trade_id: tradeId };
    if (t?.fill) {
      patch.fill_seq = t.fill > 1 ? t.fill : undefined; // fill 1 carries no fill_seq
      // The fill's figures, where the step takes them: the USD it owes, the naira it paid the desk
      if ("usd_amount" in payload && t.usd_owed != null) patch.usd_amount = t.usd_owed;
      if (code === "otc.desk_purchase") Object.assign(patch, { amount_ngn: t.ngn_paid, amount_received: t.usd_owed, rate: undefined });
      if ("lp_code" in payload && /^LP\d+$/.test(t.rail || "")) patch.lp_code = t.rail;
      // Route A's coin steps send what the fill holds now (A2's coin, or the last swap's output);
      // what comes back starts at the same amount, to be corrected to what actually arrived
      const held = t.holding?.amount ?? t.usd_owed;
      const passOn = (sent, received) => Object.assign(patch, { [sent]: held, [received]: held });
      if (code === "otc.stablecoin_conversion" && t.next_swap) {
        Object.assign(patch, { from_asset: t.next_swap.from, to_asset: t.next_swap.to });
        passOn("amount_sent", "amount_received");
      }
      if (code === "otc.bridge_offramp") passOn("ousd_sent", "usd_received");
      // A GBP fill paid by Bridge: the GBP owed clears 21023 (gbp_amount); usd_amount is the USD
      // Bridge spends on it (its exchange charge is the gap), by Faster Payments unless changed
      if (code === "otc.bridge_payout" && t.corridor === "NGN-GBP") Object.assign(patch, { gbp_amount: t.usd_owed, usd_amount: t.holding?.amount ?? "", payment_rail: "FPS" });
      if (code === "otc.bank_offramp") passOn("usdc_sent", "usd_received");
      if (code === "otc.lp_stablecoin_sent") passOn("usdt_sent", "usd_credited");
    }
    if (t) {
      for (const k of ["client_id", "client_name", "corridor", "route"]) if (t[k] && k in payload) patch[k] = t[k];
      // O2: the USDT due on the off-ramp (O1's destination + fee)
      if (code === "otc.offramp_received" && t.offramp) patch.amount_received = t.offramp.topup ? t.offramp.short_open : t.offramp.due;
      // A top-up keeps the first receipt's variant and LP (server: resolveOfframp)
      if (code === "otc.offramp_received" && t.offramp?.topup) Object.assign(patch, { variant: t.offramp.variant || "", rail: t.offramp.rail || "" });
      // AC: the agent the trade owes (its only one, or the one already picked) and what's open
      if (code === "otc.agent_commission_paid" && t.agent_open?.length) {
        const a = t.agent_open.find((x) => x.agent_id === payload.agent_id) || (t.agent_open.length === 1 ? t.agent_open[0] : null);
        Object.assign(patch, a ? { agent_id: a.agent_id, amount_ngn: a.ngn } : { agent_id: "", amount_ngn: "" });
      }
      // C2: the client pays principal + fee agreed at the lock
      // C2: what's still due on the lock (principal + fee, less any earlier deposit)
      if (code === "otc.client_deposit" && t.lock?.principal_ngn) patch.amount_ngn = t.remaining ?? (Number(t.lock.principal_ngn) || 0) + (Number(t.lock.fee_ngn) || 0);
      // A top-up of a deposit without a rate lock: nothing is due, so the amount is entered
      else if (code === "otc.client_deposit" && t.deposits && t.due == null) patch.amount_ngn = "";
      // Pre-funding: P1 applies the facility naira the lock needs (its USD owed at the quoted buy
      // rate); P2 pays out what P1 applied, at that rate
      const quote = Number(t.lock?.quoted_buy_rate) || 0;
      const usdOwed = t.lock?.client_sell_rate ? Math.floor((Number(t.lock.principal_ngn) / Number(t.lock.client_sell_rate)) * 100 + 1e-6) / 100 : 0;
      if (code === "otc.facility_drawdown" && usdOwed && quote) patch.amount_ngn = Math.round(usdOwed * quote * 100) / 100;
      if (code === "otc.prefunded_funding") {
        if (t.facility_ngn != null) patch.amount_ngn = t.facility_ngn;
        if (quote) patch.rate = quote;
      }
      // After the payout: P6 accrues interest on the facility applied, from the day after the last
      // accrual (or the payout) to the value date; P4 moves what the client paid to own funds; P5
      // repays the facility applied and the interest accrued
      if (code === "otc.facility_interest" && t.facility_ngn != null) Object.assign(patch, { principal_ngn: t.facility_ngn, days: t.accrue_days });
      if (code === "otc.prefunded_released" && t.release_ngn != null) patch.amount_ngn = t.release_ngn;
      if (code === "otc.facility_repaid" && t.facility_ngn != null) Object.assign(patch, { amount_ngn: t.facility_ngn, interest_ngn: t.interest_due_ngn ?? t.interest_ngn });
    }
    setFields(patch);
  }

  // From the tracker: pick the step's funding link (a C3's deposits, an A1 / B1 / C4's C3) or its
  // trade (and fill) once the lists have loaded and the rule's sample is in place. Once only.
  const sampleReady = !!rule && Object.keys(payload).length > 0;
  useEffect(() => {
    if (!only || editing || !sampleReady || prefill.current === code) return;
    if (link) {
      if (!sources) return;
      const want = String(search.sources || "").split(",").filter(Boolean);
      const ids = want.filter((id) => sources.some((r) => r.id === id));
      prefill.current = code;
      const pre = typeof search.prefill === "string" ? (() => { try { return JSON.parse(search.prefill); } catch { return null; } })() : search.prefill;
      if (ids.length) pickSources(link.multi ? ids : ids.slice(0, 1), pre?.amount_ngn !== undefined);
      else setMissed(true);
      return;
    }
    if (tradeMode === "lock" || tradeMode === "existing") {
      if (!trades) return;
      const fill = Number(search.fill) || 1;
      const row = trades.rows.find((r) => r.trade_id === search.trade && (!r.fill || r.fill === fill));
      prefill.current = code;
      if (row) pickTrade(rowKey(row));
      else setMissed(true);
    }
  }, [only, sampleReady, sources, trades, code]);

  function onJson(text) {
    setJsonText(text);
    try {
      setPayload(JSON.parse(text));
      setJsonError(null);
    } catch (e) {
      setJsonError(e.message);
    }
  }

  async function submit() {
    setBusy(true);
    try {
      const j = editing
        ? await api(`/journals/${editing.id}/resubmit`, { method: "POST", body: { value_date: valueDate, payload: envelope.payload } })
        : await api("/events", { method: "POST", body: envelope });
      notify(j.status === "failed" ? `${j.id} staged with errors` : `${j.id} staged: waiting for a checker`, j.status === "failed" ? "warn" : "ok");
      // A new trade (a C1, or a C2 / P2 that starts one) goes to the OTC tracker, where its next
      // steps are; anything else to the journal staged
      if (!editing && rule?.starts_trade && !payload.trade_id) navigate({ to: "/trades" });
      else navigate({ to: "/transactions/$transactionId", params: { transactionId: j.id } });
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }

  // A per-fill step on a picked fill: its route, variant and corridor are the fill's (server:
  // resolveFillDims, resolveVariant), shown, not typed
  const fillRow = tradeMode === "existing" && payload.trade_id ? trades?.rows.find((r) => r.fill && r.trade_id === payload.trade_id && r.fill === (Number(payload.fill_seq) || 1)) : null;
  // O2: the off-ramp's terms from its O1 (the trade picked)
  const offTerms = code === "otc.offramp_received" && payload.trade_id ? trades?.rows.find((r) => r.trade_id === payload.trade_id)?.offramp || null : null;
  // O2 (not a top-up): fee_pct and destination_amount from the O1; less USDT than is due pays the
  // beneficiary pro rata (destination × received / due), the fee the rest
  const o2Terms = code === "otc.offramp_received" && offTerms && !offTerms.topup ? offTerms : null;
  // O2: the route A variant the USDT goes out by (BRIDGE, BANK = Augustus, LP); a top-up keeps the first receipt's
  const isO2 = code === "otc.offramp_received";
  // AC: the agents with commission open on the picked trade (server: trades() agent_open)
  const acOpen = code === "otc.agent_commission_paid" && payload.trade_id ? trades?.rows.find((r) => r.trade_id === payload.trade_id)?.agent_open || [] : [];
  const o2Fixed = isO2 && offTerms?.topup ? { variant: offTerms.variant || "BRIDGE", rail: offTerms.rail || "" } : null;
  const o2Dest = (() => {
    if (!o2Terms) return null;
    const recv = Number(payload.amount_received);
    return recv > 0 && recv < o2Terms.due - 0.005 ? r2((o2Terms.destination * recv) / o2Terms.due) : o2Terms.destination;
  })();
  useEffect(() => {
    if (mode !== "event" || !o2Terms) return;
    const patch = {};
    if (String(payload.destination_amount ?? "") !== String(o2Dest)) patch.destination_amount = o2Dest;
    if (String(payload.fee_pct ?? "") !== String(o2Terms.pct)) patch.fee_pct = o2Terms.pct;
    if (Object.keys(patch).length) setFields(patch);
  }, [mode, o2Terms?.due, o2Terms?.pct, o2Dest, payload.destination_amount, payload.fee_pct]);
  const FILL_DIMS = ["route", "variant", "corridor"];
  // A swap on a picked fill: the leg is the one the fill needs next (server: nextSwap), shown, not
  // picked; a correction (resubmit) can still change it
  const swapLocked = code === "otc.stablecoin_conversion" && !editing && !!fillRow?.next_swap && payload.from_asset === fillRow.next_swap.from && payload.to_asset === fillRow.next_swap.to;
  // C2 / P2 on an existing trade: the corridor is the trade's (its rate lock's, or its first
  // deposit's); shown, not typed (the server refuses another)
  const tradeRow = ["otc.client_deposit", "otc.prefunded_funding"].includes(code) && payload.trade_id ? trades?.rows.find((r) => r.trade_id === payload.trade_id) : null;
  const tradeCorr = tradeRow?.corridor ? { corridor: tradeRow.corridor, lock: !!tradeRow.lock } : null;

  // OTC route: picked as A or B, with B's sub-route (DIRECT / VIA / INC) in the variant slot
  const otcRoute = mode === "event" && rule?.product === "OTC";
  const hasVariantField = "variant" in { ...(rule?.sample || {}), ...payload };

  // C1: the destination currency of the lock's corridor, and whether the principal is derived
  const c1Dest = mode === "event" && code === "otc.rate_agreed" ? destCurrency(payload.corridor) : null;
  const c1Derived = !!c1Dest && hasValue(payload.destination_amount);

  // Every OTC event is offered: a later step picks its trade from the trade picker (the tracker
  // also opens this page on a step with its trade picked)
  const productRules = (rules || []).filter((r) => r.product === product);
  const curl = `curl -X POST ${window.location.origin}/api/v1/events \\
  -H "Authorization: Bearer $STABYL_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '${JSON.stringify(envelope)}'`;

  return (
    <div>
      <PageHeader
        eyebrow={editing ? `Correcting ${editing.id}` : "New entry"}
        title={editing ? "Correct and re-stage" : "Send an event to the GL"}
        description={
          editing
            ? "Fix the payload and re-stage it. The external ID stays the same, so the platform's idempotency key still holds."
            : "Choose a platform event, adjust the payload and watch the posting engine build the journal live. Staging does not post anything: a checker must approve it first."
        }
        actions={
          !editing && (
            <Tabs
              value={mode}
              onChange={setMode}
              options={[
                { value: "event", label: "Platform event" },
                { value: "manual", label: "Manual journal" },
              ]}
            />
          )
        }
      />

      <div className="grid gap-6 xl:grid-cols-[minmax(0,440px)_minmax(0,1fr)]">
        {/* ─── left: input ─── */}
        <div className="space-y-6">
          <Panel eyebrow="Envelope" title="Event header">
            <div className="grid gap-3 p-5 sm:grid-cols-2">
              <Field label="external_id (idempotency key)">
                <input value={externalId} onChange={(e) => setExternalId(e.target.value)} disabled={!!editing} className="field w-full" />
              </Field>
              <Field label="value_date (posting date)">
                <input type="date" value={valueDate} onChange={(e) => setValueDate(e.target.value)} className="field w-full" />
              </Field>
            </div>
          </Panel>

          {mode === "event" ? (
            <Panel
              eyebrow="Payload"
              title={rule ? rule.title : "Event"}
              action={
                <button type="button" onClick={() => setJsonMode((v) => !v)} className="btn btn-tertiary">
                  {jsonMode ? <ListChecks className="h-3.5 w-3.5" /> : <Braces className="h-3.5 w-3.5" />} {jsonMode ? "Form" : "JSON"}
                </button>
              }
            >
              <div className="space-y-4 p-5">
                {only && !editing && rule && (
                  <div className="flex items-start justify-between gap-3 rounded-sm border border-stroke-mild bg-screen p-3">
                    <div>
                      <p className="eyebrow">Next step from the OTC tracker</p>
                      <p className="mt-1 text-body font-medium">
                        {rule.step} · {rule.title}
                      </p>
                      <p className="mt-0.5 text-caption text-fg-secondary">
                        {search.trade}
                        {search.fill && Number(search.fill) > 1 && code !== "otc.conversion_executed" ? ` · fill ${search.fill}` : ""}
                      </p>
                      {missed && <p className="mt-1.5 text-caption text-negative-text">This trade has nothing open for this step any more: refresh the tracker.</p>}
                    </div>
                    <Link to="/trades" className="btn btn-tertiary shrink-0 !py-1 !text-caption">
                      Back to tracker
                    </Link>
                  </div>
                )}
                {!editing && !only && (
                  <>
                    <div className="flex flex-wrap gap-1.5">
                      {PRODUCTS.map((p) => (
                        <button
                          key={p.value}
                          type="button"
                          onClick={() => {
                            setProduct(p.value);
                            const first = p.value === "OTC" ? rules?.find((r) => r.code === "otc.rate_agreed") : rules?.find((r) => r.product === p.value);
                            if (first) setCode(first.code);
                          }}
                          className={`btn ${product === p.value ? "btn-primary" : "btn-tertiary"} !px-2.5 !py-1 !text-caption`}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                    <Field label="event_type">
                      <select value={code} onChange={(e) => setCode(e.target.value)} className="field w-full">
                        {productRules.map((r) => (
                          <option key={r.code} value={r.code}>
                            {r.step} · {r.title}
                          </option>
                        ))}
                      </select>
                    </Field>
                  </>
                )}
                {link && <FundingPicker link={link} sources={onlySources} picked={picked} onPick={pickSources} payload={payload} />}
                {mode === "event" && rule?.trade_step && !jsonMode && (
                  <TradePicker mode={tradeMode} trades={trades} value={payload.trade_id} fillSeq={payload.fill_seq} onPick={pickTrade} preview={preview} editing={!!editing} picked={picked.length > 0} fixed={only && !editing ? { trade: search.trade, fill: code === "otc.conversion_executed" ? null : Number(search.fill) || null, missed, hint: code === "otc.client_deposit" ? lockNote(trades?.rows.find((t) => t.trade_id === search.trade)) : null } : null} />
                )}
                {link?.fromC3 && !jsonMode && <FromC3 link={link} derived={picked.length ? preview?.derived : null} />}
                {clientMode && !jsonMode && <ClientPicker mode={clientMode} clients={activeClients} payload={payload} onPick={pickClient} required={STARTS_TRADE.includes(code) || CLIENT_KEYS.some((k) => rule?.required?.includes(k))} fillsDefaults={STARTS_TRADE.includes(code)} />}

                {!rules ? (
                  <Loading />
                ) : jsonMode ? (
                  <div>
                    <textarea value={jsonText} onChange={(e) => onJson(e.target.value)} spellCheck={false} rows={16} className="w-full rounded-sm border border-stroke-mild bg-screen p-3 text-caption leading-relaxed outline-none focus:border-stroke-focus" />
                    {jsonError && <p className="mt-1 text-caption text-negative-text">{jsonError}</p>}
                  </div>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    {Object.keys({ ...(rule?.sample || {}), ...payload }).filter((key) => !LINK_FIELDS.includes(key) && !(link && key === "prefunded") && !(rule?.trade_step && key === "trade_id") && !(clientMode && CLIENT_KEYS.includes(key)) && !(link?.fromC3 || []).includes(key) && !(code === "otc.rate_agreed" && key === "destination_amount" && !c1Dest) && !(code === "otc.desk_purchase" && key === "rate") && !(isO2 && key === "rail" && String(payload.variant || "").toUpperCase() !== "LP")).map((key) =>
                      code === "otc.agent_commission_paid" && key === "agent_id" ? (
                        <Field key={key} label="agent (commission open on the trade) *">
                          <select
                            value={payload.agent_id || ""}
                            onChange={(e) => {
                              const a = acOpen.find((x) => x.agent_id === e.target.value);
                              setFields({ agent_id: e.target.value, amount_ngn: a ? a.ngn : "" });
                            }}
                            className="field w-full"
                          >
                            <option value="">{acOpen.length ? "— pick the agent —" : payload.trade_id ? "No commission open on this trade" : "— pick the trade first —"}</option>
                            {acOpen.map((a) => (
                              <option key={a.agent_id} value={a.agent_id}>
                                {a.agent_id} · {a.agent_name} · NGN {Number(a.ngn).toLocaleString("en-US", { minimumFractionDigits: 2 })} open
                              </option>
                            ))}
                          </select>
                        </Field>
                      ) : code === "pro.order_match" && (key === "buyer_id" || key === "seller_id") ? (
                        <Field key={key} label={`${key === "buyer_id" ? "buyer" : "seller"} (client, or the OTC desk) *`}>
                          <select
                            value={payload[key] || ""}
                            onChange={(e) => {
                              const v = e.target.value;
                              const c = activeClients?.find((x) => x.id === v);
                              const side = key === "buyer_id" ? "buyer" : "seller";
                              setFields({ [key]: v, [`${side}_name`]: v === "DESK" ? "OTC desk" : c?.name || "" });
                            }}
                            className="field w-full"
                          >
                            <option value="">— pick —</option>
                            <option value="DESK">OTC desk (its side is its OTC step)</option>
                            {payload[key] && payload[key] !== "DESK" && !activeClients?.some((c) => c.id === payload[key]) && <option value={payload[key]}>{payload[key]}</option>}
                            {(activeClients || []).map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name} · {c.id}
                                {c.credit_enabled ? ` · credit up to ${formatMoney(Number(c.credit_limit_usd || 0), "USD")}` : ""}
                              </option>
                            ))}
                          </select>
                        </Field>
                      ) : CREDIT_STEPS.includes(code) && key === "trade_ref" ? (
                        <Field key={key} label="credit-backed order *">
                          {!orders ? (
                            <p className="field flex w-full items-center text-fg-secondary">Loading orders…</p>
                          ) : (
                            <select value={payload.trade_ref || ""} onChange={(e) => pickOrder(e.target.value)} className="field w-full">
                              <option value="">{orders.length ? "— pick the order —" : "— no open credit-backed orders —"}</option>
                              {payload.trade_ref && !orders.some((t) => t.trade_ref === payload.trade_ref) && <option value={payload.trade_ref}>{payload.trade_ref} (not open)</option>}
                              {orders.map((t) => (
                                <option key={t.trade_ref} value={t.trade_ref}>
                                  {orderLabel(t)}
                                </option>
                              ))}
                            </select>
                          )}
                        </Field>
                      ) : CREDIT_STEPS.includes(code) && key === "asset" ? null /* from the order: the amount shows it */ : CREDIT_STEPS.includes(code) && !t7Spot && key === "amount" ? (
                        <PayloadField key={key} name={key} label={`amount${payload.asset ? ` (${payload.asset})` : ""} *`} value={payload[key]} sample={1} onChange={(v) => setField(key, v)} />
                      ) : t7Spot && ["spot_rate", "reserved_asset", "credit_side", "reserved_left", "reversed_fee", "fee_counterparty", "counterparty_name", "counterparty_fee", "counterparty_fee_bps", "counterparty_fee_counterparty", "owed_lcy"].includes(key) ? null /* from the trade and the counterparty (server) */ : t7Spot && key === "counterparty_id" ? (
                        <Field key={key} label={`counterparty (client that ${t7Seller ? "sells" : "pays"} the ${payload.asset || "asset"} owed) *`}>
                          <select value={payload[key] || ""} onChange={(e) => setFields({ [key]: e.target.value, counterparty_name: activeClients?.find((x) => x.id === e.target.value)?.name || "" })} className="field w-full">
                            <option value="">— pick —</option>
                            {payload[key] && !activeClients?.some((c) => c.id === payload[key]) && <option value={payload[key]}>{payload[key]}</option>}
                            {(activeClients || [])
                              .filter((c) => c.id !== payload.client_id)
                              .map((c) => (
                                <option key={c.id} value={c.id}>
                                  {c.name} · {c.id}
                                  {c.pro_role === "ATRIUM" ? " · Atrium (no trading fee)" : ""}
                                </option>
                              ))}
                          </select>
                        </Field>
                      ) : t7Spot && key === "amount" ? (
                        <Field key={key} label="amount (owed, from the T1)">
                          <p className="field flex w-full items-center justify-end bg-screen tabular">{hasValue(payload.amount) ? formatMoney(Number(payload.amount), payload.asset) : "—"}</p>
                        </Field>
                      ) : t7Spot && key === "execution_rate" ? (
                        <PayloadField key={key} name={key} label={`execution_rate${t7Pair ? ` (${t7Pair})` : ""} *`} value={payload[key]} sample={1} onChange={(v) => setField(key, v)} />
                      ) : t7Spot && key === "sold_amount" ? (
                        <Field key={key} label={`sold_amount (${payload.reserved_asset} paid to the counterparty)`}>
                          <p className="field flex w-full items-center justify-end bg-screen tabular">{hasValue(t7Sold) ? formatMoney(Number(t7Sold), payload.reserved_asset) : "—"}</p>
                        </Field>
                      ) : code === "pro.order_match" && (key === "buyer_name" || key === "seller_name") ? null /* the picker shows the name and sets it */ : code === "pro.order_match" && key === "counterparty" ? null /* from the two sides (server) */ : code === "pro.order_match" && key === "quote_amount" ? null /* derived: base_amount × quote_rate, in the preview */ : code === "pro.order_match" && key === "quote_rate" ? (
                        <PayloadField key={key} name={key} label={`quote_rate (per ${payload.base_asset || "base"}) *`} value={payload[key]} sample={rule?.sample?.[key]} onChange={(v) => setField(key, v)} />
                      ) : code === "pro.bridge_va_onramp" && key === "payment_rail" ? (
                        d6Provider(payload) === "BRIDGE" ? (
                          <Field key={key} label="payment_rail (Bridge virtual account: FedNow)">
                            <p className="field flex w-full items-center bg-screen">{OPTION_LABELS.payment_rail.FEDNOW} · {D6_BRIDGE_RAIL}</p>
                          </Field>
                        ) : (
                          <PayloadField key={key} name={key} label="payment_rail (Augustus incoming rail; Fedwire if none)" value={payload[key]} options={AUGUSTUS_RAILS} noneLabel="— Fedwire (default) —" onChange={(v) => setField(key, v)} />
                        )
                      ) : key === "client_name" && knownClient ? (
                        <Field key={key} label="client_name (from the client list)">
                          <p className="field flex w-full items-center bg-screen">{knownClient.name}</p>
                        </Field>
                      ) : DEV_FEE_USD[code] && (key === "developer_fee" || key === "amount_credited") ? (
                        <Field key={key} label={key === "developer_fee" ? `developer_fee (${devFeeBps} bps of ${DEV_FEE_USD[code]})` : `amount_credited (${DEV_FEE_USD[code]} − developer_fee)`}>
                          <p className="field flex w-full items-center justify-end bg-screen tabular">{hasValue(payload[key]) ? formatMoney(Number(payload[key]), payload.asset || "USD") : "—"}</p>
                        </Field>
                      ) : key === "amount_received" && code === "otc.offramp_received" ? (
                        <PayloadField key={key} name={key} label={!offTerms ? "amount_received (USDT) *" : offTerms.topup ? `amount_received (USDT top-up; ${formatMoney(offTerms.short_open, "USD")} short) *` : `amount_received (USDT; due ${formatMoney(offTerms.due, "USD").replace("$", "")} = ${formatMoney(offTerms.destination, "USD")} + fee ${formatMoney(offTerms.fee, "USD")}) *`} value={payload[key]} sample={0} onChange={(v) => setField(key, v)} />
                      ) : code === "otc.offramp_received" && (key === "destination_amount" || key === "fee_pct") && (o2Terms || offTerms?.topup) ? (
                        offTerms?.topup ? null /* a top-up clears the shortfall: the terms don't apply */ : key === "fee_pct" ? (
                          <Field key={key} label="fee_pct (from the O1)">
                            <p className="field flex w-full items-center justify-end bg-screen tabular">{o2Terms.pct}%</p>
                          </Field>
                        ) : (
                          <Field key={key} label={o2Dest < o2Terms.destination - 0.005 ? `destination_amount (USD, pro rata of ${formatMoney(o2Terms.destination, "USD")})` : "destination_amount (USD, from the O1)"}>
                            <p className="field flex w-full items-center justify-end bg-screen tabular">{formatMoney(o2Dest, "USD")}</p>
                          </Field>
                        )
                      ) : key === "amount" && sweepAsset && sweepable ? (
                        <PayloadField key={key} name={key} label={`amount (left to sweep: ${sweepAsset} ${formatMoney(sweepLeft?.available ?? 0, sweepAsset)}${sweepLeft?.staged ? `, after ${formatMoney(sweepLeft.staged, sweepAsset)} staged` : ""}; empty sweeps it all)`} value={payload[key]} sample={0} onChange={(v) => setField(key, v)} />
                      ) : key === "destination_amount" && c1Dest ? (
                        <PayloadField key={key} name={key} label={`destination_amount (${c1Dest}) *`} value={payload[key]} sample={rule?.sample?.[key]} onChange={(v) => setField(key, v)} />
                      ) : key === "principal_ngn" && c1Derived ? (
                        <Field key={key} label={`principal_ngn (${c1Dest} × client rate)`}>
                          <p className="field flex w-full items-center justify-end bg-screen tabular">{hasValue(payload.principal_ngn) ? formatMoney(Number(payload.principal_ngn), "NGN") : "—"}</p>
                        </Field>
                      ) : fillRow && FILL_DIMS.includes(key) ? (
                        <Field key={key} label={`${key} (from fill ${fillRow.fill})`}>
                          <p className="field flex w-full items-center bg-screen">{(key === "variant" ? fillRow.variant : key === "route" ? fillRow.route : fillRow.corridor) || "—"}</p>
                        </Field>
                      ) : swapLocked && (key === "from_asset" || key === "to_asset") ? (
                        <Field key={key} label={key === "from_asset" ? `from_asset (the fill holds ${fillRow.next_swap.from})` : `to_asset (the next leg, ${fillRow.next_swap.from} → ${fillRow.next_swap.to})`}>
                          <p className="field flex w-full items-center bg-screen">{key === "from_asset" ? fillRow.next_swap.from : fillRow.next_swap.to}</p>
                        </Field>
                      ) : p2Fixed && (["route", "rail", "actual_buy_rate"].includes(key) || (key === "variant" && isB(p2Fixed.route))) && (key === "variant" || p2Fixed[key] != null) ? (
                        <Field key={key} label={key === "variant" ? "variant (route B, from the pre-funding, P2)" : `${key} (from the pre-funding, P2)`}>
                          <p className="field flex w-full items-center bg-screen">{key === "route" ? (isB(p2Fixed.route) ? "B" : p2Fixed.route) : key === "variant" ? p2Fixed.route.slice(2) : String(p2Fixed[key])}</p>
                        </Field>
                      ) : otcRoute && key === "route" ? (
                        <RouteFields key={key} payload={payload} hasVariant={hasVariantField} setFields={setFields} allowed={optionsFor(rule, "route")} />
                      ) : o2Fixed && (key === "variant" || key === "rail") ? (
                        <Field key={key} label={`${key === "rail" ? "LP (rail)" : "variant"} (from the first receipt)`}>
                          <p className="field flex w-full items-center bg-screen">{key === "variant" ? variantLabel(o2Fixed.variant) : o2Fixed.rail}</p>
                        </Field>
                      ) : isO2 && key === "variant" ? (
                        <VariantField key={key} payload={{ ...payload, route: "A" }} setFields={(f) => setFields({ ...f, ...(String(f.variant || "").toUpperCase() !== "LP" ? { rail: "" } : {}) })} allowed={optionsFor(rule, "variant")} routes={["A"]} />
                      ) : otcRoute && key === "variant" ? (
                        <VariantField key={key} payload={payload} setFields={setFields} allowed={optionsFor(rule, "variant")} routes={optionsFor(rule, "route")} />
                      ) : key === "corridor" && tradeCorr ? (
                        <Field key={key} label={`corridor (from ${tradeCorr.lock ? "the rate lock, C1" : "the first deposit"})`}>
                          <p className="field flex w-full items-center bg-screen">{tradeCorr.corridor}</p>
                        </Field>
                      ) : key === "corridor" && code === "otc.conversion_executed" && payload.corridor && new Set(pickedRows.map((r) => r.corridor).filter(Boolean)).size === 1 ? (
                        <Field key={key} label="corridor (from the deposit)">
                          <p className="field flex w-full items-center bg-screen">{payload.corridor}</p>
                        </Field>
                      ) : (key === "client_sell_rate" || key === "quoted_buy_rate") && legRates(key) ? (
                        <Field key={key} label={`${key} (each client's rate lock, C1)`}>
                          <p className="field flex w-full items-center bg-screen text-caption tabular">{legRates(key)}</p>
                        </Field>
                      ) : key === "client_sell_rate" && lockRate ? (
                        <Field key={key} label="client_sell_rate (from the rate lock, C1)">
                          <p className="field flex w-full items-center justify-end bg-screen tabular">{lockRate}</p>
                        </Field>
                      ) : key === "quoted_buy_rate" && fill1Quote ? (
                        <Field key={key} label={`quoted_buy_rate (from fill 1, fill ${(pickedRows[0].converted.fills || 0) + 1} keeps it)`}>
                          <p className="field flex w-full items-center justify-end bg-screen tabular">{fill1Quote}</p>
                        </Field>
                      ) : key === "quoted_buy_rate" && lockQuote ? (
                        <Field key={key} label="quoted_buy_rate (from the rate lock, C1)">
                          <p className="field flex w-full items-center justify-end bg-screen tabular">{lockQuote}</p>
                        </Field>
                      ) : (
                        <PayloadField key={key} name={key} value={payload[key]} sample={rule?.sample?.[key]} options={fieldOptions(rule, key, payload)} required={rule?.required?.includes(key) || (code === "otc.rate_agreed" && key === "principal_ngn" && !c1Dest) || (code === "otc.client_deposit" && key === "amount_ngn") || (isO2 && key === "rail")} onChange={(v) => setField(key, v)} />
                      ),
                    )}
                  </div>
                )}
              </div>
            </Panel>
          ) : (
            <Panel eyebrow="Manual journal" title="Finance-keyed entry">
              <div className="grid gap-3 p-5 sm:grid-cols-2">
                <Field label="Company">
                  <select value={mjCompany} onChange={(e) => setMjCompany(e.target.value)} className="field w-full">
                    {(meta?.companies || []).map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.lcy})
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="PRODUCT">
                  <select value={mjProduct} onChange={(e) => setMjProduct(e.target.value)} className="field w-full">
                    {PRODUCTS.map((p) => (
                      <option key={p.value} value={p.value}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <div className="sm:col-span-2">
                  <Field label="Narration">
                    <input value={mjNarration} onChange={(e) => setMjNarration(e.target.value)} placeholder="e.g. Bridge minimum-fee accrual" className="field w-full" />
                  </Field>
                </div>
                {Object.keys(mjDims).map((k) => (
                  <Field key={k} label={`${k} (all lines)`}>
                    <input value={mjDims[k]} onChange={(e) => setMjDims({ ...mjDims, [k]: e.target.value.toUpperCase() })} className="field w-full" />
                  </Field>
                ))}
              </div>
              <div className="border-t border-stroke-mild">
                <LinesEditor lines={mjLines} accounts={companyAccounts} currency={lcy} onChange={setMjLines} />
                <p className="px-4 pb-4 text-caption text-fg-secondary">Amounts are in each account's source currency (LCY where it has none). The engine translates at the BC daily rate.</p>
              </div>
            </Panel>
          )}

          <JsonBlock title="Same request with curl" value={curl} maxHeight={200} />
        </div>

        {/* ─── right: live preview ─── */}
        <div className="space-y-6">
          <Panel
            eyebrow="Live preview · POST /api/v1/events/preview"
            title="What will be staged"
            action={
              preview &&
              (preview.valid ? (
                <span className="tag tone-ok text-caption">
                  <CheckCircle2 className="h-3 w-3" /> Valid · balanced
                </span>
              ) : (
                <span className="tag tone-bad text-caption">
                  <AlertTriangle className="h-3 w-3" /> {preview.errors.length} error(s)
                </span>
              ))
            }
          >
            {!preview ? (
              <Loading label="Building" />
            ) : (
              <div>
                {preview.errors.length > 0 && (
                  <ul className="m-4 list-disc space-y-1 rounded-sm border tone-bad py-3 pl-8 pr-4 text-caption">
                    {preview.errors.map((e) => (
                      <li key={e}>{e}</li>
                    ))}
                  </ul>
                )}
                {preview.warnings?.map((w) => (
                  <p key={w} className="mx-4 mt-3 rounded-sm border tone-warn px-3 py-2 text-caption">
                    {w}
                  </p>
                ))}
                {preview.memo && (
                  <dl className="mx-4 mt-4 grid gap-x-6 rounded-sm border border-stroke-mild bg-screen px-4 py-2 sm:grid-cols-2">
                    {preview.memo.rows.map(([k, v, ccy]) => (
                      <div key={k} className="flex justify-between gap-3 py-1 text-caption">
                        <dt className="text-fg-secondary">{k}</dt>
                        <dd className="tabular">{typeof v === "number" ? formatMoney(v, ccy) : v}</dd>
                      </div>
                    ))}
                  </dl>
                )}
                {preview.valid && preview.memo_only && (
                  <p className="mx-4 mt-3 rounded-sm border tone-info px-3 py-2 text-caption">Memo only: no G/L entry in any company. It is recorded so open locked quotes can be reported at month-end.</p>
                )}
                {preview.documents.map((d) => (
                  <div key={d.company} className="mt-4 border-t border-stroke-mild first:border-t-0">
                    <div className="flex items-baseline justify-between px-4 py-3">
                      <p className="text-body font-medium">
                        {d.company_name} <span className="text-caption text-fg-secondary">LCY {d.lcy}</span>
                      </p>
                      <span className="text-caption text-fg-secondary">{d.document_no}</span>
                    </div>
                    <GlLinesTable lines={d.lines} currency={d.lcy} />
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <div className="flex flex-wrap items-center justify-end gap-3">
            <span className="text-caption text-fg-secondary">{preview?.intercompany ? "Posts in two companies as one MEM intercompany journal. " : ""}Invalid events are still staged as Failed, so nothing is lost.</span>
            {link && !picked.length && <span className="text-caption text-negative-text">Pick the {link.label} this step settles.</span>}
            {clientMode === "pick" && !payload.client_id && <span className="text-caption text-negative-text">Pick the client.</span>}
            {tradeMode === "existing" && !payload.trade_id && <span className="text-caption text-negative-text">Pick the trade this step belongs to.</span>}
            <button
              type="button"
              disabled={busy || (mode === "event" && !rule) || !!jsonError || (!!link && !picked.length) || (tradeMode === "existing" && !payload.trade_id) || (clientMode === "pick" && !payload.client_id)}
              onClick={submit}
              className="btn btn-primary !px-4 !py-2"
            >
              <Send className="h-3.5 w-3.5" /> {editing ? "Re-stage journal" : "Stage to GL"}
            </button>
          </div>

          {mode === "event" && rule && (
            <p className="text-right text-caption text-fg-secondary">
              {PRODUCT_LABELS[rule.product]} · guide step {rule.step} · entities {rule.entities.join(", ")}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

// "Funded by": the C2 / P2 (for C3) or C3 (for A1, B1, C4) or P2 (for P3) this step settles.
// The server relieves the naira at that lot's own carrying rate.
function FundingPicker({ link, sources, picked, onPick, payload }) {
  const openAcct = link.label === "C2 / P2" || link.label === "C2" ? "21010" : link.label === "P2" ? "11010" : "13013";
  const describe = (s) => {
    const open = s.open[link.openAcct ? link.openAcct(s) : openAcct];
    // A C3 is one fill: its own Document No., route and what this step takes from it (the
    // trade's 13013 is shared by all its fills, so it isn't shown per fill)
    if (s.step === "C3")
      return [
        s.id,
        s.document_no || s.trade_id,
        `fill ${s.fill || 1}`,
        `route ${s.route || "?"}`,
        s.client_name || s.client_id,
        s.value_date,
        s.step_amount_ngn != null ? `${link.amountLabel || "amount"} ${formatMoney(s.step_amount_ngn, "NGN")}` : null,
        s.status === "posted" ? null : s.status,
      ]
        .filter(Boolean)
        .join(" · ");
    return [
      s.id,
      s.step,
      s.trade_id || s.document_no,
      s.client_name || s.client_id,
      s.value_date,
      s.step === "P2" && link.multi ? "pre-funded" : open ? `open ${link.openAcct ? link.openAcct(s) : openAcct} ${formatMoney(open.ngn, "NGN")}${open.book_rate ? ` @ ${open.book_rate.toFixed(2)}` : ""}` : null,
      s.status === "posted" ? null : s.status,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const stale = picked.filter((id) => !sources?.some((s) => s.id === id)); // e.g. the link of a journal being corrected
  const head = (
    <span>
      Funded by ({link.label}) <span className="text-negative-text">*</span>
    </span>
  );
  if (!sources) return <Loading label="Loading open trades" />;
  if (!link.multi) {
    return (
      <div className="rounded-sm border border-stroke-mild bg-screen p-3">
        <Field label={head}>
          <select value={picked[0] || ""} onChange={(e) => onPick(e.target.value ? [e.target.value] : [])} className="field w-full">
            <option value="">{sources.length ? `— pick the ${link.label} —` : `No open ${link.label}: stage it first`}</option>
            {stale.map((id) => (
              <option key={id} value={id}>
                {id} (current link)
              </option>
            ))}
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {describe(s)}
              </option>
            ))}
          </select>
        </Field>
        <p className="mt-1.5 text-caption text-fg-secondary">Pick {link.hint}. Its naira is relieved at that trade's own rate. You can stage now; it can be approved once the {link.label} is posted.</p>
        {link.label === "C3" && sources.find((s) => s.id === picked[0]) && <Prefunded yes={sources.find((s) => s.id === picked[0]).prefunded} />}
      </div>
    );
  }
  const rows = picked.map((id) => sources.find((s) => s.id === id)).filter(Boolean);
  const kind = rows[0]?.step;
  const openTotal = rows.reduce((t, s) => t + (s.open["21010"]?.ngn || 0), 0);
  const needed = (Number(payload.principal_ngn) || 0) + (Number(payload.fee_ngn) || 0);
  const toggle = (id) => onPick(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  return (
    <div className="rounded-sm border border-stroke-mild bg-screen p-3">
      <span className="mb-1 block text-caption text-fg-secondary">{head}</span>
      {!sources.length && !stale.length ? (
        <p className="text-caption text-negative-text">No open client deposit (C2) or pre-funding (P2): stage it first.</p>
      ) : (
        <ul className="max-h-56 space-y-1 overflow-auto">
          {stale.map((id) => (
            <li key={id} className="flex items-center gap-2 text-caption">
              <input type="checkbox" checked onChange={() => toggle(id)} /> <span className="tabular">{id}</span> (current link)
            </li>
          ))}
          {sources.map((s) => {
            const blocked = kind && kind !== s.step && !picked.includes(s.id);
            return (
              <li key={s.id}>
                <label className={`flex items-start gap-2 text-caption ${blocked ? "opacity-40" : ""}`}>
                  <input type="checkbox" className="mt-0.5" checked={picked.includes(s.id)} disabled={blocked} onChange={() => toggle(s.id)} />
                  <span className="tabular">{describe(s)}</span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      <p className="mt-1.5 text-caption text-fg-secondary">
        Pick {link.hint}. Deposits and pre-funding can't be mixed. A staged deposit can be picked; the C3 can be approved once it's posted.
        {new Set(rows.map((r) => r.trade_id || r.id)).size > 1 && ` Batch of ${new Set(rows.map((r) => r.trade_id || r.id)).size} trades: it gets its own trade ID and posts client money and revenue by client (CUSTOMER), so each trade still reconciles.`}
        {kind === "C2" && (
          <>
            {" "}
            Selected open: <span className="tabular">{formatMoney(openTotal, "NGN")}</span> · principal + fee: <span className={` ${needed - openTotal > 0.005 ? "text-negative-text" : ""}`}>{formatMoney(needed, "NGN")}</span>
          </>
        )}
      </p>
      {kind === "C2" && openTotal - needed > 0.005 && (
        <p className="mt-1.5 rounded-sm border tone-warn px-2 py-1.5 text-caption">
          <span className="tabular">{formatMoney(openTotal - needed, "NGN")}</span> stays open on 21010 as the client's money, for a later C3 or a refund.
        </p>
      )}
      {kind && <Prefunded yes={kind === "P2"} />}
    </div>
  );
}

// Trade ID: never typed. New trades get STB-<Unix timestamp> when staged (its steps post as STB-<stamp>-1C1, -1C2…); C2 / P2 can
// carry on an open rate lock (C1); linked steps inherit the link's; other steps pick a trade.
function TradePicker({ mode, trades, value, fillSeq, onPick, preview, editing, picked, fixed }) {
  const assigned = preview?.assigned_trade_id;
  const shown = preview?.payload?.trade_id;
  const label = <span>Trade ID{mode === "existing" && <span className="text-negative-text"> *</span>}</span>;
  const note = (text) => <p className="mt-1.5 text-caption text-fg-secondary">{text}</p>;
  const Id = ({ id }) => <b className="font-medium text-fg-primary">{id}</b>;
  const box = (children) => <div className="rounded-sm border border-stroke-mild bg-screen p-3">{children}</div>;

  // Opened from the OTC tracker on this trade's next step: the trade is set, not picked
  if (fixed)
    return box(
      <>
        <Field label="Trade ID">
          <p className="text-caption">
            {fixed.trade}
            {fixed.fill > 1 ? <span className="text-fg-secondary"> · fill {fixed.fill}</span> : null}
          </p>
        </Field>
        {note(fixed.missed ? "This trade has nothing open for this step any more." : fixed.hint || "From the OTC tracker: this step is entered for this trade.")}
      </>,
    );
  if (editing || !mode)
    return box(
      <>
        <Field label="Trade ID">
          <p className="text-caption">{value || "—"}</p>
        </Field>
        {note("Kept from the journal being corrected.")}
      </>,
    );
  if (mode === "linked")
    return box(
      <>
        <Field label="Trade ID">
          <p className="text-caption">{picked ? shown || "—" : "from the link"}</p>
        </Field>
        {note(assigned ? <>Several trades converted together: this batch gets a new trade ID (<Id id={assigned} />) when staged, and its later steps link to it.</> : "Taken from the step it's funded by, so every step of the trade shares one ID.")}
      </>,
    );
  if (mode === "new")
    return box(
      <>
        <Field label="Trade ID">
          <p className="text-caption">{assigned || shown || "assigned on staging"}</p>
        </Field>
        {note("Assigned when staged: STB-<Unix timestamp>, which every step of the trade posts under (STB-<stamp>-1C1, -1C2…). The preview shows the ID it will get.")}
      </>,
    );
  if (!trades) return <Loading label="Loading trades" />;
  // A per-fill row names its fill: route, the naira it converted and the USD it owes
  const describe = (t) =>
    t.fill
      ? [
          t.trade_id,
          t.client_name || t.client_id,
          `fill ${t.fill}${t.fills > 1 ? ` of ${t.fills}` : ""}`,
          [t.route, t.variant && t.variant !== "BRIDGE" ? t.variant : null, t.rail].filter(Boolean).join(" · "),
          t.fill_ngn != null ? `${formatMoney(t.fill_ngn, "NGN")} converted` : "USDT off-ramp",
          `${formatMoney(t.usd_owed, "USD")} owed`,
          t.next_swap ? `next swap ${t.next_swap.from}→${t.next_swap.to}` : null,
          t.holding ? `holds ${formatMoney(t.holding.amount, "USD").replace("$", "")} ${t.holding.asset}` : null,
          t.steps.map((s) => s.step).join(" "),
        ]
          .filter(Boolean)
          .join(" · ")
      : [
      t.trade_id,
      t.client_name || t.client_id,
      t.lock?.principal_ngn
          ? `${formatMoney(Number(t.lock.principal_ngn) + (Number(t.lock.fee_ngn) || 0), "NGN")} @ ${t.lock.client_sell_rate}`
          : null,
      t.deposits ? (t.due == null ? `${formatMoney(t.paid, t.deposit_currency || "NGN")} deposited, no rate lock` : `short ${formatMoney(t.remaining, t.deposit_currency || "NGN")}`) : null,
      t.offramp
        ? t.offramp.topup
            ? `${formatMoney(t.offramp.short_open, "USD")} short`
            : `${formatMoney(t.offramp.destination, "USD")} to ${t.offramp.beneficiary || "the beneficiary"} · USDT ${formatMoney(t.offramp.due, "USD").replace("$", "")} due (fee ${t.offramp.pct}%)`
        : null,
      t.steps.map((s) => s.step).join(" "),
    ]
      .filter(Boolean)
      .join(" · ");
  const perFill = trades.rows.some((t) => t.fill);
  const current = value && perFill ? `${value}#${Number(fillSeq) || 1}` : value;
  const known = trades.rows.some((t) => rowKey(t) === current);
  return box(
    <>
      <Field label={label}>
        <select value={mode === "lock" && !value ? "" : current || ""} onChange={(e) => onPick(e.target.value)} className="field w-full">
          {mode === "lock" ? <option value="">New trade (ID assigned on staging)</option> : <option value="">{trades.rows.length ? "— pick the trade —" : "No open trades: stage its first step"}</option>}
          {value && !known && <option value={current}>{perFill ? `${value} · fill ${Number(fillSeq) || 1}` : value}</option>}
          {trades.rows.map((t) => (
            <option key={rowKey(t)} value={rowKey(t)}>
              {mode === "lock" ? (t.lock ? "Rate lock · " : "Top-up · ") : ""}
              {describe(t)}
            </option>
          ))}
        </select>
      </Field>
      {mode === "lock"
        ? note(value ? lockNote(trades.rows.find((t) => t.trade_id === value)) : <>A new trade gets <Id id={assigned || trades.next_trade_id} /> (its steps post as that ID + step, e.g. -1C2). Or pick an open rate lock (C1) to carry on its trade.</>)
        : note(perFill ? "Each fill that still needs this step and whose route it fits: a trade split across routes lists only the fills on this step's route. Picking one fills in that fill's amounts." : "Trades with no such step yet. Steps of one trade share its ID, so BC can show the whole trade with one filter.")}
    </>,
  );
}

// Client: picked from the client list (C1, a C2 starting a new trade), or fixed by the rate lock
// or the funding link and shown read-only
function ClientPicker({ mode, clients, payload, onPick, required, fillsDefaults }) {
  const box = (children) => <div className="rounded-sm border border-stroke-mild bg-screen p-3">{children}</div>;
  const readOnly = (from) =>
    box(
      <>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="client_id">
            <p className="text-caption">{payload.client_id || "—"}</p>
          </Field>
          <Field label="client_name">
            <p className="text-body">{payload.client_name || "—"}</p>
          </Field>
        </div>
        <p className="mt-1.5 text-caption text-fg-secondary">{from}</p>
      </>,
    );
  if (mode === "locked") return readOnly("From the rate lock (C1): a deposit on a locked trade is for the lock's client.");
  if (mode === "linked") return readOnly(payload.client_id ? "From the step it's funded by." : "Filled in from the funding link.");
  if (mode === "order") return readOnly(payload.client_id ? "The order's client." : "Pick the order below: its client fills in.");
  if (!clients) return <Loading label="Loading clients" />;
  const current = payload.client_id && !clients.some((c) => c.id === payload.client_id) ? payload.client_id : null;
  return box(
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label={
            <span>
              client_name {required && <span className="text-negative-text">*</span>}
            </span>
          }
        >
          <select value={payload.client_id || ""} onChange={(e) => onPick(e.target.value)} className="field w-full">
            <option value="">{clients.length ? (required ? "— pick the client —" : "— no client —") : "No active clients: add one"}</option>
            {current && <option value={current}>{payload.client_name || current} · {current} (not active)</option>}
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} · {c.id}
              </option>
            ))}
          </select>
        </Field>
        <Field label="client_id">
          <p className="py-2 text-caption">{payload.client_id || "—"}</p>
        </Field>
      </div>
      <p className="mt-1.5 text-caption text-fg-secondary">
        {fillsDefaults ? "Picking a client fills its default route and corridor. " : "From the client list. "}
        <Link to="/clients" className="text-fg-brand underline-offset-2 hover:underline">
          Manage clients
        </Link>
      </p>
    </>,
  );
}

// A1 / B1 / C4: what the server takes from the linked C3, read-only
function FromC3({ link, derived }) {
  return (
    <div className="rounded-sm border border-stroke-mild bg-screen p-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {link.fromC3.map((k) => (
          <Field key={k} label={k}>
            <p className={`text-body ${typeof derived?.[k] === "number" ? " tabular" : ""}`}>
              {derived?.[k] === undefined ? "—" : typeof derived[k] === "number" && k === "amount_ngn" ? formatMoney(derived[k], "NGN") : String(derived[k])}
            </p>
          </Field>
        ))}
      </div>
      <p className="mt-1.5 text-caption text-fg-secondary">{derived ? `From the C3: ${link.formula}.` : "Filled in from the C3 once it's picked."}</p>
    </div>
  );
}

// What a C2 on a picked lock is: the first deposit, or a top-up of a short one
function lockNote(t) {
  const cur = t?.deposit_currency || "NGN";
  if (!t?.deposits) return "Carries on the rate lock (C1): same trade ID and client. The amount is the lock's principal + fee.";
  if (t.due == null) return `Top-up ${String.fromCharCode(65 + t.deposits)}: ${formatMoney(t.paid, cur)} is already deposited on this trade. It has no rate lock, so nothing is due: enter the amount received.`;
  const letter = String.fromCharCode(65 + t.deposits);
  return `Top-up ${letter}: ${formatMoney(t.paid, cur)} of ${formatMoney(t.due, cur)} is already deposited on this trade, so the amount is the ${formatMoney(t.remaining, cur)} still due.`;
}

// prefunded follows the link (a P2 source): shown, not edited
function Prefunded({ yes }) {
  return (
    <p className="mt-1.5 text-caption text-fg-secondary">
      Pre-funded: <b className="font-medium text-fg-primary">{yes ? "yes" : "no"}</b> (from the link{yes ? ": 11010 Client Trade Receivable instead of 21010" : ""})
    </p>
  );
}

// OTC routes are picked in two parts: A or B, then B's sub-route. The payload keeps the full route
// (A, B-DIRECT, B-VIA, B-INC): it is the ROUTE dimension in BC. Route A's variants (BRIDGE, BANK,
// LP) and B's sub-routes share the variant slot; a rule with no variant field gets B's beside route.
const B_ROUTES = ["DIRECT", "VIA", "INC"];
const isB = (r) => String(r || "").startsWith("B-");
function RouteFields({ payload, hasVariant, setFields, allowed }) {
  const route = payload.route || "";
  const top = isB(route) ? "B" : route;
  // The rule's routes (all four when it has no list): A, B, or both; B's sub-routes it takes
  const routes = allowed || ["A", "B-DIRECT", "B-VIA", "B-INC"];
  const bRoutes = routes.filter(isB);
  const pick = (v) => {
    if (v === "B") return setFields({ route: isB(route) && routes.includes(route) ? route : bRoutes[0], ...("variant" in payload ? { variant: undefined } : {}) });
    setFields({ route: v });
  };
  const known = ["", "A", "B"].includes(top);
  return (
    <>
      <Field label="route">
        <select value={top} onChange={(e) => pick(e.target.value)} className="field w-full">
          <option value="">— none —</option>
          {routes.includes("A") && <option value="A">A</option>}
          {bRoutes.length > 0 && <option value="B">B</option>}
          {!known && <option value={top}>{top}</option>}
        </select>
      </Field>
      {!hasVariant && isB(route) && <BSubRoute route={route} setFields={setFields} subs={bRoutes} />}
    </>
  );
}
function BSubRoute({ route, setFields, label = "route B via", subs }) {
  const list = subs?.length ? subs.map((r) => r.slice(2)) : B_ROUTES;
  return (
    <Field label={label}>
      <select value={route.slice(2)} onChange={(e) => setFields({ route: `B-${e.target.value}` })} className="field w-full">
        {[...new Set([...list, route.slice(2)])].filter(Boolean).map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </select>
    </Field>
  );
}
function VariantField({ payload, setFields, allowed, routes }) {
  if (isB(payload.route)) return <BSubRoute route={payload.route} setFields={setFields} label="variant (route B)" subs={(routes || []).filter(isB)} />;
  const value = payload.variant || "";
  // Route A's variants this rule takes; BRIDGE is the empty default
  const variants = allowed || ["BRIDGE", "BANK", "LP"];
  const others = variants.filter((v) => v !== "BRIDGE");
  return (
    <Field label="variant">
      <select value={value} onChange={(e) => setFields({ variant: e.target.value })} className="field w-full" disabled={payload.route !== "A"}>
        {/* Route A: empty is BRIDGE (server: rules.js variantOf) */}
        {(payload.route !== "A" || variants.includes("BRIDGE")) && <option value="">{payload.route === "A" ? "BRIDGE (default)" : "— pick a route first —"}</option>}
        {payload.route === "A" &&
          [...new Set([...others, ...(value ? [value] : [])])].map((v) => (
            <option key={v} value={v}>
              {variantLabel(v) /* BANK: Augustus, off-ramp into the DDA (10450) and payout from it */}
            </option>
          ))}
      </select>
    </Field>
  );
}

function Field({ label, children }) {
  return (
    <label className="block">
      <span className="mb-1 block text-caption text-fg-secondary">{label}</span>
      {children}
    </label>
  );
}

function PayloadField({ name, label: labelOverride, value, sample, required, onChange, noneLabel = "— none —", options }) {
  const label = labelOverride || `${name}${required ? " *" : ""}`;
  const kind = typeof (sample ?? value);
  const list = options === null ? null : options || ENUMS[name];
  if (list) {
    // A value typed in another case ("Augustus") is the list's value
    const shown = value == null || value === "" ? "" : list.find((v) => String(v).toUpperCase() === String(value).toUpperCase()) ?? value;
    const labels = OPTION_LABELS[name] || {};
    return (
      <Field label={label}>
        <select value={shown} onChange={(e) => onChange(e.target.value)} className="field w-full">
          <option value="">{noneLabel}</option>
          {[...new Set([...list, ...(shown ? [shown] : [])])].map((v) => (
            <option key={v} value={v}>
              {labels[v] ? `${labels[v]} · ${v}` : list.includes(v) ? v : `${v} (not an option here)`}
            </option>
          ))}
        </select>
      </Field>
    );
  }
  // Dates (expected_settlement_date, …): a calendar picker; the payload keeps YYYY-MM-DD
  if (/_date$/.test(name)) {
    return (
      <Field label={label}>
        <input type="date" value={value ?? ""} onChange={(e) => onChange(e.target.value)} className="field w-full" />
      </Field>
    );
  }
  if (kind === "boolean") {
    return (
      <Field label={label}>
        <select value={String(value ?? false)} onChange={(e) => onChange(e.target.value === "true")} className="field w-full">
          <option value="false">false</option>
          <option value="true">true</option>
        </select>
      </Field>
    );
  }
  if (kind === "object") {
    return (
      <div className="sm:col-span-2">
        <Field label={`${label} (JSON: use JSON mode to edit)`}>
          <pre className="max-h-40 overflow-auto rounded-sm border border-stroke-mild bg-screen p-2 code text-caption">{JSON.stringify(value, null, 2)}</pre>
        </Field>
      </div>
    );
  }
  // Amounts get thousands separators; rates, day counts, percentages and sequence numbers don't
  if (kind === "number" && !NOT_AMOUNT.test(name)) {
    return (
      <Field label={label}>
        <AmountInput value={value} signed onChange={(v) => onChange(v === "" || v === "-" || v.endsWith(".") || isNaN(Number(v)) ? v : Number(v))} className="field w-full" />
      </Field>
    );
  }
  return (
    <Field label={label}>
      <input
        value={value ?? ""}
        inputMode={kind === "number" ? "decimal" : undefined}
        onChange={(e) => {
          const v = e.target.value;
          onChange(kind === "number" ? (v === "" || v.endsWith(".") || isNaN(Number(v)) ? v : Number(v)) : v);
        }}
        className={`field w-full ${kind === "number" ? "text-right  tabular" : ""}`}
      />
    </Field>
  );
}
