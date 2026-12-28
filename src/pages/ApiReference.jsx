import { useState } from "react";
import { Send } from "lucide-react";
import { rawRequest, api } from "@/lib/api";
import { useApi } from "@/lib/useApi";
import { formatDateTime } from "@/lib/format";
import JsonBlock from "@/components/JsonBlock";
import { Panel, PageHeader, Loading } from "@/components/Panel";

const ENDPOINTS = [
  ["POST", "/api/v1/events", "Stage one platform event. 201 with the journal (status draft, or failed with errors). 409 if external_id was already received."],
  ["POST", "/api/v1/events/batch", "Stage up to 500 events. 207 with a result per event."],
  ["POST", "/api/v1/events/preview", "Dry run: build and validate the journal without storing it."],
  ["POST", "/api/v1/trades/{trade_id}/arbitrage", "Route A arbitrage after A2: { fill?, amount_sold?, proceeds_ngn?, sale_rate? (with no amount_sold: sell only the coin the LP needs at this NGN-per-coin price, rounded up; the rest stays on the desk), lp_rate, route: B-DIRECT | B-VIA | B-INC, lp_code, value_date?, external_id?, direct? } stages the arbitrage sale (A2X) and the re-route C3 (C3R) together; if the C3R fails, both are rejected (422). ?dry_run=true returns the figures: usd_owed, ngn_to_lp, ngn_left, gain_usd."],
  ["GET", "/api/v1/journals", "Staging queue. Filters: status, product, q, account, company, from, to, limit."],
  ["GET", "/api/v1/journals/{id}", "One journal (by JRN id or external_id) with documents, lines, errors and history."],
  ["GET", "/api/v1/journals/{id}/bc-request", "The exact OData $batch request that will be sent to Business Central."],
  ["POST", "/api/v1/journals/{id}/approve", "Checker approval: draft → queued. Maker-checker enforced on X-Actor."],
  ["POST", "/api/v1/journals/{id}/post", "Send a queued journal to Business Central: posted, or failed with the BC error."],
  ["POST", "/api/v1/journals/{id}/reject", "Reject with { reason }."],
  ["POST", "/api/v1/journals/{id}/resubmit", "Correct a failed or staged journal: { value_date?, payload } re-runs the rules."],
  ["POST", "/api/v1/journals/bulk", "{ action: approve | post | reject, ids: [...] }"],
  ["GET", "/api/v1/rules", "Posting-rule catalog with sample payloads and the accounts each rule touches."],
  ["GET", "/api/v1/meta", "Companies, chart of accounts, dimensions, rates, BC settings."],
  ["GET", "/api/v1/balances?company=", "Account balances in LCY (posted + pending)."],
  ["GET", "/api/v1/ledger/{company}/{account}", "Account history with running balance."],
  ["GET", "/api/v1/trial-balance?company=&as_of=", "Trial balance per company, or GROUP for the consolidated view. as_of (YYYY-MM-DD) counts only journals with a value date on or before it; leave it out for every posted journal."],
  ["GET", "/api/v1/management-accounts?company=&from=&to=", "Income statement, balance sheet and cash flow per company (its LCY), or GROUP (USD, intercompany eliminated). Dates YYYY-MM-DD; default year to date."],
  ["GET", "/api/v1/tax/defaults?company=", "The default tax code of each revenue and expense account in one company (the code a line carries when its rule doesn't set one): built_in (the engine's), tax_code (in force), source (built-in, or setting when changed on the Tax page), the company's codes, and the history of changes."],
  ["PUT", "/api/v1/tax/defaults", "Change default tax codes (settings permission): { company, changes: [{ account_no, tax_code }], note }. tax_code is one of the company's GST/HST, VAT or exempt codes, or null for no default; reset: true in place of tax_code goes back to the built-in one. WHT codes can't be defaults. Applies to journals built after the change. Returns the new defaults and changed (the accounts whose code moved)."],
  ["GET", "/api/v1/tax/report?company=&from=&to=", "Tax by tax code for one company (STABYL-PAY, SETTYL, STABYL-INC): taxable and exempt supplies with output tax, purchases with input tax, WHT deducted and suffered, in LCY (and CAD for Stabyl Payments, at each line's posting-date rate), plus every tax-tagged line. Dates YYYY-MM-DD; default year to date."],
  ["GET", "/api/v1/controls/tax-reconciliation?month=YYYY-MM", "Live mode, month-end: the console's tax lines against BC per company and tax code. GST/HST and VAT against BC's tax entries (base and tax, by document), WHT against BC's net change on the WHT accounts."],
  ["GET", "/api/v1/controls/client-funds", "Daily client-funds tests: OTC naira, and Stabyl Pro by asset (client-money accounts vs 21110, with open credit trades and any overdrawn own balance shown). credit: open credit trades (11710) by customer and asset, oldest first, overdue after the credit terms."],
  ["GET", "/api/v1/controls/intercompany", "Each company pair agrees on what it owes the other, per currency; journals posted in one company only, with their age."],
  ["GET", "/api/v1/controls/fx-residuals", "Foreign-currency accounts that are zero in currency but not in LCY (realised FX not recognised), and open balances to revalue."],
  ["GET", "/api/v1/controls/bc-fx-reconciliation?as_of=YYYY-MM-DD", "Live mode, after the month-end revaluation is posted: BC's LCY and currency balances on every foreign-currency account against this ledger's, and any BC Exch. Rate Adjustment entries (which must not exist on Stabyl accounts)."],
  ["GET", "/api/v1/controls/locked-quotes", "Open C1 rate locks with no executed C3 (OTC guide §10, D3). Locks settling later than T+2 are flagged as not regular-way (FX forwards), with mtm_usd: the mark-to-market since the lock day, booked at month-end to 11910 / 79050. ?as_of=YYYY-MM-DD"],
  ["GET", "/api/v1/controls/treasury", "Treasury guide §7: Open Standard accrual vs receipt by period (paid within 30 days of month-end), OUSD wallet registration, TREASURY conversion spread and gas by partner, and the Bridge USDB cut-off. ?as_of=YYYY-MM-DD"],
  ["GET", "/api/v1/controls/cngn", "cNGN guide §9: 10324 by holder, client cNGN (10324 CLIENT vs 21110), mint and redemption receivables open over one business day, Vantage incentive by week (accrued vs 9% × balance ÷ 365 vs paid), Polytope rebate open past T+5, deposit fee vs 2 bps × deposits, and CNGN gas. ?as_of=YYYY-MM-DD"],
  ["GET", "/api/v1/controls", "OTC daily controls (OTC guide §13): the 14 controls, their tests and pass conditions."],
  ["GET", "/api/v1/controls/group/{group}?as_of=", "Results for otc-daily, otc-monthly or otc: the saved run for that date, or computed now (saved: false)."],
  ["POST", "/api/v1/controls/group/{group}/run", "Run the group for { as_of } and save the results. 201 with the run (CTL-…)."],
  ["GET", "/api/v1/controls/run/{id}?as_of=", "One control, computed now (e.g. otc.payout_liability)."],
  ["GET", "/api/v1/controls/runs?group=&as_of=", "Saved runs, newest first, with who ran and signed them off."],
  ["POST", "/api/v1/controls/runs/{id}/signoff", "Sign off a saved run with { note }. Someone other than the person who ran it; a note is required when there are exceptions."],
  ["GET", "/api/v1/settings/otc-charges", "OTC charges the rules use unless a payload sends its own: KongaPay payout fee schedule, KongaPay recharge markup, P7 cost-of-funds markup, C5 monthly service fee. PUT to change."],
  ["GET", "/api/v1/controls/settings", "Thresholds: tolerances, execution-variance alert (bps), route-margin targets, payout ageing days, Bridge fee schedule. PUT to change."],
  ["GET", "/api/v1/statements?as_of=&type=", "Outside balances keyed in for the controls."],
  ["GET", "/api/v1/statements/needed?as_of=", "Which statements the day's reconciliations need, and which are keyed."],
  ["POST", "/api/v1/statements", "{ type, as_of, source, balance, items?: [{ ref, amount }], account? (WALLET), interest? (FACILITY) }. Replaces any statement for the same source and date."],
  ["DELETE", "/api/v1/statements/{id}", "Delete a keyed statement."],
  ["GET", "/api/v1/recon-items?rec=&as_of=&status=open|cleared", "Reconciling items: why a statement and the ledger differ. Open from raised_on until cleared, so they carry forward."],
  ["POST", "/api/v1/recon-items", "{ rec, category (IN_TRANSIT, NOT_POSTED, TIMING, EXTERNAL_ERROR, UNDER_INVESTIGATION), side (ledger | statement), amount, reference, reason, raised_on, expected_clear? }"],
  ["POST", "/api/v1/recon-items/{id}/clear", "{ note | journal_id, cleared_on? }. A cleared item stays as evidence."],
  ["DELETE", "/api/v1/recon-items/{id}", "Only an uncleared item no signed-off run relied on."],
  ["GET", "/api/v1/matching/accounts", "Accounts reconciled line by line: Bridge 10330, KongaPay 10130 and 10131, wallets 10321–10323 and 10340."],
  ["POST", "/api/v1/statement-lines/import", "{ company, account, source?, as_of?, opening_balance?, closing_balance?, lines: [{ date, ref, description, amount (+ in, − out) }] }. Opening + lines must equal closing; duplicates are refused; the closing balance is keyed as the day's statement."],
  ["GET", "/api/v1/matching/{company}/{account}?as_of=", "Unmatched statement and ledger lines, and the matches made."],
  ["POST", "/api/v1/matching/{company}/{account}/auto", "Match by reference, then by amount and date (one candidate only)."],
  ["POST", "/api/v1/matches", "{ company, account, statement_line_ids, ledger_keys }: a manual match; both sides must add up."],
  ["DELETE", "/api/v1/matches/{id}", "Undo a match."],
  ["DELETE", "/api/v1/statement-imports/{id}", "Undo an import: its lines, matches made with them and the closing balance it keyed."],
  ["GET", "/api/v1/bc/log", "Simulated Business Central request log."],
  ["POST", "/api/v1/admin/reset", "Re-seed the demo data."],
  ["POST", "/api/v1/admin/clear", "Empty the console (journals, statements, runs, items, openings); keeps clients, rates and settings."],
];

const EXAMPLE = {
  event_type: "otc.conversion_executed",
  external_id: "TRD-20261209-0101",
  value_date: "2026-12-09",
  payload: { trade_id: "TRD-20261209-0101", client_id: "CL-1042", principal_ngn: 15000000, fee_ngn: 7500, client_sell_rate: 1451, quoted_buy_rate: 1431, actual_buy_rate: 1434, route: "B-DIRECT", rail: "LP01", corridor: "NGN-USD" },
};

export default function ApiReference() {
  const origin = window.location.origin;
  const [method, setMethod] = useState("POST");
  const [path, setPath] = useState("/api/v1/events/preview");
  const [body, setBody] = useState(JSON.stringify(EXAMPLE, null, 2));
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const log = useApi("/bc/log?limit=25");
  const [logItem, setLogItem] = useState(null);

  async function send() {
    setBusy(true);
    try {
      setResult(await rawRequest(method, path, body));
      log.reload();
    } finally {
      setBusy(false);
    }
  }

  const load = (m, p, b) => {
    setMethod(m);
    setPath(p);
    setBody(b ? JSON.stringify(b, null, 2) : "");
    setResult(null);
  };

  return (
    <div>
      <PageHeader
        eyebrow="Posting API · demo"
        title="Staging API for the Stabyl event engine"
        description="The Stabyl platform posts accounting events here. Each one is staged as a balanced, dimensioned journal per BC company, approved by finance, then sent to Business Central. In production the last hop calls the BC API with an Entra ID client-credentials token; in this demo it is simulated."
      />

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="space-y-6">
          <Panel eyebrow="Conventions" title="Authentication and envelope">
            <div className="space-y-4 p-5 text-[12.5px] leading-relaxed">
              <p>
                Base URL <span className="font-mono">{origin}/api/v1</span>. A platform calls it as the technical user: send <span className="font-mono">Authorization: Bearer stb_tech_…</span> (its API key, issued by an admin under Users) on every call; the journals it stages show it as their maker. With <span className="font-mono">"direct": true</span> in the body (or <span className="font-mono">?direct=true</span>) an event is staged, approved by the technical user and posted to Business Central in one call; without it, a checker approves. The try-it panel below calls the API as you.
              </p>
              <p>
                <b>external_id</b> is the platform's transaction or batch ID. It is the idempotency key and becomes BC's External Document No., so bank, Bridge and wallet reconciliations can auto-match. The journal keeps it as <b>reference</b>. For per-transaction OTC steps sent with a <b>trade_id</b>, the journal's <b>external_id</b> and BC's Document No. become STB-&lt;stamp&gt;-&lt;fill&gt;&lt;step&gt; (e.g. STB-1765843200-1A3A), where the stamp is the trade ID: a new trade's first step (C1, or C2 / P2 without a lock) sent without a trade_id gets trade ID STB-&lt;Unix timestamp&gt; (e.g. STB-1765843200), and every step posts under it, so one filter in BC (STB-1765843200-*) shows the whole trade. Every other document gets a stamp of its own. <b>value_date</b> becomes the BC posting date.
              </p>
              <p>Lifecycle: <span className="font-mono">draft (staged) → queued (approved) → posted</span>, or <span className="font-mono">failed</span> (validation or BC) and <span className="font-mono">rejected</span>.</p>
              <JsonBlock title="POST /api/v1/events" value={EXAMPLE} />
              <JsonBlock
                title="curl"
                value={`curl -X POST ${origin}/api/v1/events \\\n  -H "Authorization: Bearer $STABYL_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(EXAMPLE)}'`}
              />
            </div>
          </Panel>

          <Panel eyebrow={`${ENDPOINTS.length} routes`} title="Endpoints">
            <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[12px]">
              <tbody>
                {ENDPOINTS.map(([m, p, d]) => (
                  <tr key={m + p} className="border-b border-border/60 align-top last:border-0">
                    <td className="w-14 px-4 py-2.5">
                      <span className={`border px-1.5 py-[1px] font-mono text-[9.5px] ${m === "GET" ? "tone-info" : "tone-ok"}`}>{m}</span>
                    </td>
                    <td className="px-2 py-2.5">
                      <button type="button" onClick={() => load(m, p.replace("{id}", "TRD-20261209-0007").replace("{company}", "STABYL-PAY").replace("{account}", "21010").replace("company=", "company=STABYL-PAY"), m === "POST" && p.includes("events") ? EXAMPLE : undefined)} className="text-left font-mono text-[11.5px] hover:text-primary">
                        {p}
                      </button>
                      <p className="mt-0.5 text-[11.5px] text-muted-foreground">{d}</p>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </Panel>
        </div>

        <div className="space-y-6">
          <Panel eyebrow="Try it" title="Request console">
            <div className="space-y-3 p-4">
              <div className="flex gap-2">
                <select value={method} onChange={(e) => setMethod(e.target.value)} className="field w-24 font-mono">
                  <option>GET</option>
                  <option>POST</option>
                  <option>PUT</option>
                </select>
                <input value={path} onChange={(e) => setPath(e.target.value)} className="field min-w-0 flex-1 font-mono" />
              </div>
              {method !== "GET" && <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={12} spellCheck={false} className="w-full rounded-sm border border-input bg-background p-3 font-mono text-[11px] outline-none focus:border-primary" />}
              <button type="button" onClick={send} disabled={busy} className="btn btn-primary w-full">
                <Send className="h-3.5 w-3.5" /> Send
              </button>
              {result && <JsonBlock title={`HTTP ${result.status} · ${result.ms} ms`} value={result.data} maxHeight={420} />}
            </div>
          </Panel>

          <Panel eyebrow="Simulated" title="Business Central request log">
            {!log.data ? (
              <Loading />
            ) : (
              <ul className="max-h-[420px] divide-y divide-border overflow-auto">
                {log.data.data.map((b) => (
                  <li key={b.id}>
                    <button type="button" onClick={async () => setLogItem(await api(`/bc/log/${b.id}`))} className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-secondary/40">
                      <span>
                        <span className="font-mono text-[11px]">{b.id}</span> <span className="text-[11px] text-muted-foreground">· {b.journal_id} · {b.lines} lines</span>
                        <span className="block font-mono text-[10px] text-muted-foreground">{formatDateTime(b.at)}</span>
                      </span>
                      <span className={`border px-1.5 py-[1px] font-mono text-[10px] ${b.ok ? "tone-ok" : "tone-bad"}`}>{b.status}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          {logItem && (
            <div className="space-y-3">
              <JsonBlock title={`${logItem.id} request`} value={logItem.request} />
              <JsonBlock title={`${logItem.id} response · HTTP ${logItem.status}`} value={logItem.response} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
