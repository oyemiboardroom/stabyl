import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, ArrowRight } from "@/components/ui/icons";
import { useApi } from "@/lib/useApi";
import { api } from "@/lib/api";
import { notify } from "@/lib/toast";
import { formatDate, formatMoney } from "@/lib/format";
import { COMPANY_SHORT } from "@/lib/products";
import { useAuth } from "@/lib/AuthContext";
import { Panel, Loading, ErrorNote } from "@/components/Panel";

const STATUS = { draft: "staged, awaiting a checker", queued: "approved, ready to post", posted: "posted to BC", failed: "failed", rejected: "rejected" };

// Opening balances of each company's banks and wallets as at the opening date, and the OB journal
// that carries them into Business Central (GET /openings, POST /openings/journal)
export default function OpeningBalances({ onChange }) {
  const { data, error, reload } = useApi("/openings");
  const { can } = useAuth();
  const [busy, setBusy] = useState(false);
  const [date, setDate] = useState("");

  async function run(fn, done) {
    setBusy(true);
    try {
      const r = await fn();
      notify(done(r));
      reload();
      onChange?.();
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }
  const stage = () => run(() => api("/openings/journal", { method: "POST" }), (j) => `${j.id} staged: a checker approves and posts it`);
  const moveDate = () => run(() => api("/openings/date", { method: "PUT", body: { date } }), (r) => `Opening date set to ${formatDate(r.as_of)}`);

  if (error) return <Panel eyebrow="Banks and wallets" title="Opening balances"><ErrorNote error={error} /></Panel>;
  if (!data) return <Panel eyebrow="Banks and wallets" title="Opening balances"><Loading /></Panel>;

  const rows = data.accounts.filter((a) => a.opening_lcy);
  const byCompany = Object.keys(COMPANY_SHORT).map((c) => ({ company: c, rows: rows.filter((r) => r.company === c) })).filter((g) => g.rows.length);
  const last = data.journals[data.journals.length - 1];

  return (
    <Panel
      eyebrow={`Banks and wallets · as at ${formatDate(data.as_of)}`}
      title="Opening balances"
      action={<Link to="/ledger" className="link text-caption">Edit on Ledger →</Link>}
    >
      {byCompany.length ? (
        <div className="divide-y divide-stroke-soft">
          {byCompany.map((g) => (
            <div key={g.company} className="px-5 py-3">
              <p className="text-caption text-fg-secondary">{COMPANY_SHORT[g.company]} · LCY {g.rows[0].lcy}</p>
              <ul className="mt-1 grid sm:grid-cols-2 sm:gap-x-8">
                {g.rows.map((r) => (
                  <li key={r.account_no} className="flex items-baseline justify-between gap-4 border-b border-stroke-soft py-2 last:border-0">
                    <span className="min-w-0 truncate">
                      <span className="text-caption">{r.account_no}</span>
                      <span className="ml-2 text-caption text-fg-secondary">{r.name}</span>
                    </span>
                    <span className="shrink-0 text-right">
                      <span className="text-body tabular">{formatMoney(r.opening_fcy, r.currency)}</span>
                      {r.currency !== r.lcy && <span className="ml-1.5 text-caption tabular text-fg-secondary">{formatMoney(r.opening_lcy, r.lcy)}</span>}
                      <span className={`ml-2 text-caption ${Math.abs(r.unposted_lcy) >= 0.005 ? "text-warning-text" : "text-positive-text"}`}>
                        {Math.abs(r.unposted_lcy) >= 0.005 ? (r.posted_lcy ? "part in BC" : "not in BC") : "in BC"}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <p className="px-5 py-8 text-center text-body text-fg-secondary">No opening balances yet. Enter them on Ledger, in each company's currency.</p>
      )}

      <div className="space-y-3 border-t border-stroke-soft px-5 py-4">
        {data.journals_before > 0 && (
          <p className="flex items-start gap-2 text-caption text-warning-text">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            {data.journals_before} journal{data.journals_before === 1 ? " is" : "s are"} dated before {formatDate(data.as_of)}. The opening balances should be the balances at the start of that day, so those journals' amounts shouldn't be in them too.
          </p>
        )}
        {!data.rate_date && rows.some((r) => r.currency !== r.lcy) && (
          <p className="text-caption text-warning-text">No rate history on or before {formatDate(data.as_of)}: foreign-currency amounts use today's rates.</p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-caption text-fg-secondary">
            {data.live ? (
              <>
                <Link to="/transactions/$transactionId" params={{ transactionId: data.live.id }} className="link">{data.live.id}</Link> is {STATUS[data.live.status]}.
              </>
            ) : data.to_post ? (
              `${data.to_post} account${data.to_post === 1 ? "" : "s"} not in BC yet: stage one journal per company, dated ${formatDate(data.as_of)}, against 30010.`
            ) : last ? (
              <>
                All in BC: <Link to="/transactions/$transactionId" params={{ transactionId: last.id }} className="link">{last.id}</Link> {STATUS[last.status]}.
              </>
            ) : (
              "Nothing to post."
            )}
          </p>
          {can("make") && !data.live && data.to_post > 0 && (
            <button type="button" onClick={stage} disabled={busy} className="btn btn-primary">
              Stage opening journal <ArrowRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        {can("settings") && !data.live && !data.journals.some((j) => j.status === "posted") && (
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="opening-date" className="text-caption text-fg-secondary">Opening date</label>
            <input id="opening-date" type="date" className="field w-auto" value={date || data.as_of} onChange={(e) => setDate(e.target.value)} />
            <button type="button" onClick={moveDate} disabled={busy || !date || date === data.as_of} className="btn btn-tertiary">Set date</button>
          </div>
        )}
      </div>
    </Panel>
  );
}
