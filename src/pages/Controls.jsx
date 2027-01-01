import { useState } from "react";
import AmountInput from "@/components/AmountInput";
import { Link } from "@tanstack/react-router";
import { ChevronDown, ChevronRight, Play } from "@/components/ui/icons";
import { useApi } from "@/lib/useApi";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/AuthContext";
import { notify } from "@/lib/toast";
import { formatDateTime, formatMoney, formatNumber } from "@/lib/format";
import { Panel, PageHeader, Loading, ErrorNote, Tabs } from "@/components/Panel";
import { StatusBadge } from "@/components/ControlRow";

const today = () => new Date().toISOString().slice(0, 10);
const money = (v, ccy) => (v == null ? "—" : ccy && ccy.length === 3 && ccy !== "BPS" ? formatMoney(v, ccy) : `${formatNumber(v, 2)} ${ccy || ""}`.trim());

export default function Controls() {
  const [asOf, setAsOf] = useState(today());
  const [group, setGroup] = useState("otc-daily");
  const run = useApi(`/controls/group/${group}?as_of=${asOf}`);
  const runs = useApi(`/controls/runs?group=${group}`);
  const [busy, setBusy] = useState(false);

  async function saveRun() {
    setBusy(true);
    try {
      const r = await api(`/controls/group/${group}/run`, { method: "POST", body: { as_of: asOf } });
      notify(`${r.id} saved: ${r.passed} of ${r.total} controls pass`);
      run.reload();
      runs.reload();
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }

  const d = run.data;
  return (
    <div>
      <PageHeader
        eyebrow="OTC guide §13 · Daily controls and reconciliations"
        title="OTC controls"
        description="Each control compares the ledger to its source: Settyl's and Stabyl Payments' books, the trade steps, and the outside balances keyed in on the Statements page. Run and save the day's results, then a second person signs them off."
        actions={
          <>
            <label className="block">
              <span className="mb-1 block text-caption text-fg-secondary">As of</span>
              <input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} className="field" />
            </label>
            <Link to="/statements" search={{ as_of: asOf }} className="btn btn-tertiary">
              Statements
            </Link>
            <button type="button" onClick={saveRun} disabled={busy} className="btn btn-primary">
              <Play className="h-3.5 w-3.5" /> Run and save
            </button>
          </>
        }
      />

      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <Tabs value={group} onChange={setGroup} options={[{ value: "otc-daily", label: "Daily" }, { value: "otc-monthly", label: "Monthly" }]} />
        {d && (
          <p className="text-caption tabular text-fg-secondary">
            {d.passed} / {d.total} pass · {d.saved ? `saved ${d.id} by ${d.run_by}, ${formatDateTime(d.run_at)}` : "not saved: computed now"}
          </p>
        )}
      </div>

      <ErrorNote error={run.error} />
      {!d && !run.error && <Loading />}

      {d && (
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_320px]">
          <div className="space-y-4">
            {d.results.map((r) => (
              <ControlPanel key={r.id} r={r} asOf={asOf} onChange={() => run.reload()} />
            ))}
          </div>
          <div className="space-y-6">
            <SignOff run={d} onDone={() => (run.reload(), runs.reload())} />
            <Panel eyebrow="History" title="Saved runs" bodyClassName="divide-y divide-stroke-soft">
              {!runs.data ? (
                <Loading />
              ) : !runs.data.data.length ? (
                <p className="px-5 py-4 text-caption text-fg-secondary">No saved runs yet.</p>
              ) : (
                runs.data.data.slice(0, 20).map((x) => (
                  <button key={x.id} type="button" onClick={() => setAsOf(x.as_of)} className="block w-full px-5 py-3 text-left hover:bg-neutral">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-caption">{x.as_of}</span>
                      <StatusBadge status={x.passed === x.total ? "pass" : "fail"} label={`${x.passed}/${x.total}`} />
                    </div>
                    <p className="mt-1 text-caption text-fg-secondary">
                      {x.id} · run by {x.run_by} · {x.signoff ? `signed off by ${x.signoff.by}` : "awaiting sign-off"}
                    </p>
                  </button>
                ))
              )}
            </Panel>
          </div>
        </div>
      )}
    </div>
  );
}

function SignOff({ run, onDone }) {
  const { user } = useAuth();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const exceptions = run.results.reduce((s, r) => s + (r.exceptions || 0), 0);
  async function sign() {
    setBusy(true);
    try {
      await api(`/controls/runs/${run.id}/signoff`, { method: "POST", body: { note } });
      notify(`${run.id} signed off`);
      setNote("");
      onDone();
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Panel eyebrow="Review" title="Sign-off">
      <div className="space-y-3 px-5 py-4 text-caption">
        {!run.saved ? (
          <p className="text-fg-secondary">Save the run first: sign-off is recorded against a saved run.</p>
        ) : run.signoff ? (
          <>
            <p>
              Signed off by <b>{run.signoff.by}</b>, {formatDateTime(run.signoff.at)}
            </p>
            {run.signoff.note && <p className="text-fg-secondary">“{run.signoff.note}”</p>}
          </>
        ) : (
          <>
            <p className="text-fg-secondary">
              {exceptions ? `${exceptions} exception(s): say what was done about them.` : "No exceptions."} Run by {run.run_by}
              {run.run_by === user?.id ? " (you): someone else signs off." : "."}
            </p>
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} className="field w-full" placeholder="Review note" />
            <button type="button" onClick={sign} disabled={busy} className="btn btn-primary w-full justify-center">
              Sign off {run.id}
            </button>
          </>
        )}
      </div>
    </Panel>
  );
}

function ControlPanel({ r, asOf, onChange }) {
  const [open, setOpen] = useState(r.status !== "pass");
  return (
    <section className="overflow-hidden rounded-lg border border-stroke-mild bg-elevated">
      <button type="button" onClick={() => setOpen(!open)} className="flex w-full items-start justify-between gap-3 px-5 py-4 text-left">
        <div className="flex items-start gap-2">
          {open ? <ChevronDown className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
          <div>
            <p className="text-body font-medium">{r.name}</p>
            <p className="mt-0.5 text-caption text-fg-secondary">{r.test}</p>
            <p className="mt-0.5 text-caption text-fg-secondary">Pass: {r.pass_condition}</p>
          </div>
        </div>
        <StatusBadge status={r.status} label={r.status === "pass" ? "Pass" : r.exceptions ? `${r.exceptions} exception${r.exceptions > 1 ? "s" : ""}` : undefined} />
      </button>
      {open && (
        <div className="divide-y divide-stroke-soft border-t border-stroke-mild">
          {r.error && <p className="px-5 py-3 text-caption text-negative-text">{r.error}</p>}
          {r.note && <p className="px-5 py-2 text-caption text-fg-secondary">{r.note}</p>}
          {r.period && <p className="px-5 py-2 text-caption text-fg-secondary">Period {r.period} · close {r.close_date}</p>}
          {!r.rows.length && <p className="px-5 py-3 text-caption text-fg-secondary">Nothing to check for this date.</p>}
          {r.rows.map((x, i) => (
            <RowView key={i} x={x} asOf={asOf} onChange={onChange} />
          ))}
          {r.breakdown && (
            <div className="px-5 py-3">
              <p className="mb-1 text-caption text-fg-secondary">10131 breakdown</p>
              {r.breakdown.map((b) => (
                <p key={b.label} className="flex justify-between text-caption tabular">
                  <span className="font-sans">{b.label}</span>
                  {formatMoney(b.amount, "NGN")}
                </p>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

const BACKING = { naira: "naira at Settyl", desk: "desk naira", stablecoin: "stablecoin", cash: "USD at the rail", lp: "owed by the LP" };
// Payout coverage: each open payout, what backs it and where, the shortest first
function Coverage({ rows }) {
  const sorted = [...rows].sort((a, b) => b.short_bps - a.short_bps);
  return (
    <div className="mt-2 overflow-x-auto">
      <table className="w-full min-w-[560px] text-caption tabular">
        <thead className="text-fg-secondary">
          <tr>
            <th className="py-1 pr-2 text-left font-normal">Trade</th>
            <th className="py-1 pr-2 text-left font-normal">Backed by</th>
            <th className="py-1 pr-2 text-right font-normal">Owed</th>
            <th className="py-1 pr-2 text-right font-normal">Backing</th>
            <th className="py-1 text-right font-normal">Short</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((t) => (
            <tr key={t.trade_id} className="border-t border-stroke-soft align-top">
              <td className="py-1 pr-2">
                {t.trade_id}
                <span className="block text-fg-secondary">{[t.client, t.source].filter(Boolean).join(" · ")}</span>
              </td>
              <td className="py-1 pr-2 text-fg-secondary">{Object.entries(t.parts).map(([k, v]) => `${BACKING[k] || k} ${money(v, t.currency)}`).join(" · ") || "nothing"}</td>
              <td className="py-1 pr-2 text-right">{money(t.open, t.currency)}</td>
              <td className="py-1 pr-2 text-right">{money(t.backing, t.currency)}</td>
              <td className={`py-1 text-right ${t.over_limit ? "text-warning-text" : ""}`}>{t.short ? `${money(t.short, t.currency)} · ${t.short_bps} bps` : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RowView({ x, asOf, onChange }) {
  const [show, setShow] = useState(false);
  const status = x.pass === false ? "fail" : x.status === "alert" ? "alert" : x.pass === true ? "pass" : "info";
  const items = x.items || [];
  const m = x.match;
  return (
    <div className="px-5 py-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-body">{x.label}</span>
        <StatusBadge status={status} />
      </div>
      <p className="mt-1 text-caption tabular text-fg-secondary">
        {x.ledger != null && <>ledger {money(x.ledger, x.currency)}</>}
        {x.external !== undefined && (
          <>
            {" "}
            · {x.external_label || "external"} {money(x.external, x.currency)}
          </>
        )}
        {x.difference ? <> · difference {money(x.difference, x.currency)}</> : null}
        {x.bps != null && <> · {x.bps} bps</>}
        {x.volume_usd != null && <> · volume {formatMoney(x.volume_usd, "USD")}</>}
        {x.target_bps != null && <> · target {x.target_bps} bps</>}
      </p>
      {x.explain && <p className={`mt-1 text-caption ${status === "fail" || status === "alert" ? "text-warning-text" : "text-fg-secondary"}`}>{x.explain}</p>}
      {x.recon && <Workpaper x={x} asOf={asOf} onChange={onChange} />}
      {x.components && (
        <p className="mt-1 text-caption text-fg-secondary">
          spread {formatMoney(x.components.spread_40110)} · fee {formatMoney(x.components.fee_40120)}{x.components.arbitrage_40130 ? <> · arbitrage {formatMoney(x.components.arbitrage_40130)}</> : null} · variance {formatMoney(x.components.variance_40190)} · costs {formatMoney(x.components.costs_50110_50160)}{x.components.agent_commission_50180 ? <> · agent commission {formatMoney(x.components.agent_commission_50180)}</> : null}
          {x.bridge_minimum_shortfall ? <><br />Bridge minimum shortfall {formatMoney(x.bridge_minimum_shortfall)} (not in the bps) · margin after it {formatMoney(x.margin_after_commitments)}{x.bps_after_commitments != null ? <> · {x.bps_after_commitments} bps</> : null}</> : null}
        </p>
      )}
      {x.wallets?.length > 0 && <p className="mt-1 text-caption text-fg-secondary">{x.wallets.map((w) => `${w.source} ${formatNumber(w.balance, 2)}`).join(" · ")}</p>}
      {x.by_wallet && <p className="mt-1 text-caption text-fg-secondary">Ledger: hot {formatNumber(x.by_wallet.HOT, 2)} · treasury {formatNumber(x.by_wallet.TREASURY, 2)}</p>}
      {m && !m.clean && (
        <p className="mt-1 text-caption text-warning-text">
          {m.different.map((d) => `${d.ref}: ledger ${d.ledger} vs ${d.statement}`).concat(m.ledger_only.map((d) => `${d.ref}: ledger only`), m.statement_only.map((d) => `${d.ref}: statement only`)).join(" · ")}
        </p>
      )}
      {x.coverage?.length > 0 && (
        <button type="button" onClick={() => setShow(!show)} className="mt-1.5 text-caption text-fg-brand">
          {show ? "Hide" : "Show"} {x.coverage.length} trade{x.coverage.length > 1 ? "s" : ""}
        </button>
      )}
      {show && x.coverage?.length > 0 && <Coverage rows={x.coverage} />}
      {items.length > 0 && (
        <button type="button" onClick={() => setShow(!show)} className="mt-1.5 text-caption text-fg-brand">
          {show ? "Hide" : "Show"} {items.length} item{items.length > 1 ? "s" : ""}
        </button>
      )}
      {show && items.length > 0 && (
        <div className="mt-2 overflow-x-auto">
        <table className="w-full text-caption tabular max-sm:block">
          <tbody className="max-sm:block">
            {items.map((it, i) => (
              <tr key={i} className="border-t border-stroke-soft max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto_auto] max-sm:gap-x-2">
                <td className="py-1 pr-2">{it.key || it.ref || it.trade_id || it.journal_id}</td>
                <td className="py-1 pr-2 text-fg-secondary max-sm:col-span-full max-sm:row-start-2 max-sm:pt-0">{[it.value_date, it.client_name || it.customer || it.client, it.source || it.route, it.status, it.event_type].filter(Boolean).join(" · ")}</td>
                <td className="py-1 text-right">{it.open ?? it.amount ?? it.outstanding ?? it.charged ?? ""}</td>
                <td className="py-1 pl-2">
                  {it.journal_id && (
                    <Link to="/transactions/$transactionId" params={{ transactionId: it.journal_id }} className="text-fg-brand">
                      {it.journal_id}
                    </Link>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
    </div>
  );
}

const CATS = {
  IN_TRANSIT: ["ledger", "In transit"],
  NOT_POSTED: ["statement", "Not posted"],
  TIMING: [null, "Timing"],
  EXTERNAL_ERROR: ["statement", "Counterparty error"],
  UNDER_INVESTIGATION: [null, "Under investigation"],
};

// statement + items in the ledger only − items on the statement only = ledger
function Workpaper({ x, asOf, onChange }) {
  const rc = x.recon;
  const [adding, setAdding] = useState(null);
  const ccy = x.currency;
  const live = rc.statement != null;
  async function clear(it) {
    const note = window.prompt(`How did ${it.id} clear? (note, or the journal ID that cleared it)`);
    if (!note) return;
    try {
      await api(`/recon-items/${it.id}/clear`, { method: "POST", body: /^JRN-\d+$/.test(note.trim()) ? { journal_id: note.trim(), cleared_on: asOf } : { note, cleared_on: asOf } });
      notify(`${it.id} cleared`);
      onChange();
    } catch (e) {
      notify(e.message, "bad");
    }
  }
  return (
    <div className="mt-2 rounded-sm border border-stroke-soft bg-screen px-3 py-2">
      {live && (
        <table className="w-full text-caption tabular">
          <tbody>
            <tr><td>Statement</td><td className="text-right">{money(rc.statement, ccy)}</td></tr>
            <tr className="text-fg-secondary"><td>+ in the ledger, not on the statement</td><td className="text-right">{money(rc.ledger_only, ccy)}</td></tr>
            <tr className="text-fg-secondary"><td>− on the statement, not in the ledger</td><td className="text-right">{money(rc.statement_only, ccy)}</td></tr>
            <tr className="border-t border-stroke-soft"><td>Adjusted statement</td><td className="text-right">{money(rc.adjusted_statement, ccy)}</td></tr>
            <tr><td>Ledger</td><td className="text-right">{money(rc.ledger, ccy)}</td></tr>
            <tr className={rc.unexplained ? "text-negative-text" : "text-fg-brand"}><td>Unexplained</td><td className="text-right">{money(rc.unexplained, ccy)}</td></tr>
          </tbody>
        </table>
      )}
      {rc.items.length > 0 && (
        <div className="mt-2 overflow-x-auto">
        <table className="w-full text-caption tabular max-sm:block">
          <tbody className="max-sm:block">
            {rc.items.map((it) => (
              <tr key={it.id} className="border-t border-stroke-soft align-top max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto_auto] max-sm:gap-x-2">
                <td className="py-1 pr-2">
                  {it.generated ? "unmatched" : it.id}
                  {(it.overdue || it.stale) && <span className="ml-1 text-warning-text">{it.overdue ? "overdue" : "old"}</span>}
                </td>
                <td className="py-1 pr-2 font-sans text-fg-secondary max-sm:col-span-full max-sm:row-start-2 max-sm:pt-0">
                  {CATS[it.category]?.[1] || it.category} · {it.reference || ""} · {it.reason} · {it.age_days}d{it.expected_clear ? ` · clears by ${it.expected_clear}` : ""}
                </td>
                <td className="py-1 text-right">{money(it.amount, ccy)}</td>
                <td className="py-1 pl-2 text-right">
                  {it.generated ? (
                    <Link to="/matching" search={{ rec: x.rec, as_of: asOf }} className="text-fg-brand">match</Link>
                  ) : (
                    <button type="button" onClick={() => clear(it)} className="text-fg-brand">clear</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
      {(x.suggested_items || []).map((sg, i) => (
        <p key={i} className="mt-1 flex items-center justify-between gap-2 text-caption">
          <span className="text-warning-text">{sg.reason} ({money(sg.amount, ccy)})</span>
          <button type="button" onClick={() => setAdding(sg)} className="text-caption text-fg-brand">raise</button>
        </p>
      ))}
      {adding ? (
        <ItemForm rec={x.rec} ccy={ccy} asOf={asOf} initial={adding} onDone={() => (setAdding(null), onChange())} onCancel={() => setAdding(null)} />
      ) : (
        live && (
          <button type="button" onClick={() => setAdding({})} className="mt-1.5 text-caption text-fg-brand">
            + Reconciling item
          </button>
        )
      )}
    </div>
  );
}

function ItemForm({ rec, ccy, asOf, initial, onDone, onCancel }) {
  const [f, setF] = useState({ category: "TIMING", side: "ledger", amount: "", reference: "", reason: "", expected_clear: "", ...initial });
  const set = (k) => (e) => setF((v) => ({ ...v, [k]: e.target.value }));
  const fixed = CATS[f.category]?.[0];
  async function save(e) {
    e.preventDefault();
    try {
      const it = await api("/recon-items", { method: "POST", body: { rec, currency: ccy, raised_on: asOf, ...f, side: fixed || f.side, amount: Number(f.amount), expected_clear: f.expected_clear || undefined } });
      notify(`${it.id} raised`);
      onDone();
    } catch (err) {
      notify(err.message, "bad");
    }
  }
  return (
    <form onSubmit={save} className="mt-2 grid gap-2 text-caption sm:grid-cols-2">
      <select value={f.category} onChange={set("category")} className="field">
        {Object.entries(CATS).map(([k, [, l]]) => (
          <option key={k} value={k}>{l}</option>
        ))}
      </select>
      <select value={fixed || f.side} onChange={set("side")} disabled={!!fixed} className="field">
        <option value="ledger">In the ledger only</option>
        <option value="statement">On the statement only</option>
      </select>
      <AmountInput value={f.amount} onChange={(v) => setF((x) => ({ ...x, amount: v }))} signed placeholder={`Amount (${ccy}), signed`} className="field" />
      <input value={f.reference} onChange={set("reference")} placeholder="Reference (trade / journal / statement)" className="field" />
      <input value={f.reason} onChange={set("reason")} placeholder="Reason and who is dealing with it" className="field sm:col-span-2" />
      <label className="flex flex-wrap items-center gap-2 sm:col-span-2 text-fg-secondary">
        Expected to clear by <input type="date" value={f.expected_clear} onChange={set("expected_clear")} className="field" />
      </label>
      <div className="flex gap-2 sm:col-span-2">
        <button type="submit" className="btn btn-primary">Raise for {asOf}</button>
        <button type="button" onClick={onCancel} className="btn btn-tertiary">Cancel</button>
      </div>
    </form>
  );
}
