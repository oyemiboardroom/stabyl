import { useMemo, useState } from "react";
import AmountInput from "@/components/AmountInput";
import { useSearch } from "@tanstack/react-router";
import { Link2, Upload, Wand2 } from "lucide-react";
import { useApi } from "@/lib/useApi";
import { api } from "@/lib/api";
import { notify } from "@/lib/toast";
import { formatDateTime, formatNumber } from "@/lib/format";
import { Panel, PageHeader, Loading, ErrorNote } from "@/components/Panel";
import { StatusBadge } from "@/components/ControlRow";

const today = () => new Date().toISOString().slice(0, 10);
const fmt = (n) => formatNumber(n, 2);

export default function Matching() {
  const search = useSearch({ strict: false });
  const accounts = useApi("/matching/accounts");
  const [asOf, setAsOf] = useState(search?.as_of || today());
  const [pick, setPick] = useState(null);
  const acct = pick || accounts.data?.find((a) => a.rec === search?.rec) || accounts.data?.[0];
  const view = useApi(acct ? `/matching/${acct.company}/${acct.account}?as_of=${asOf}` : null);
  const [selS, setSelS] = useState([]);
  const [selL, setSelL] = useState([]);
  const v = view.data;
  const sumOf = (rows, ids, key) => rows.filter((r) => ids.includes(r[key])).reduce((t, r) => t + r.amount, 0);
  const sS = v ? sumOf(v.unmatched_statement, selS, "id") : 0;
  const sL = v ? sumOf(v.unmatched_ledger, selL, "key") : 0;
  const reload = () => (setSelS([]), setSelL([]), view.reload());

  async function call(fn, ok) {
    try {
      const r = await fn();
      notify(ok(r));
      reload();
    } catch (e) {
      notify(e.message, "bad");
    }
  }
  const auto = () => call(() => api(`/matching/${acct.company}/${acct.account}/auto`, { method: "POST", body: { as_of: asOf } }), (r) => `${r.matched} line(s) matched`);
  const match = () => call(() => api("/matches", { method: "POST", body: { company: acct.company, account: acct.account, as_of: asOf, statement_line_ids: selS, ledger_keys: selL } }), (r) => `${r.id} matched`);
  const unmatch = (id) => call(() => api(`/matches/${id}`, { method: "DELETE" }), () => `${id} undone`);
  const toggle = (set, id) => set((xs) => (xs.includes(id) ? xs.filter((x) => x !== id) : [...xs, id]));

  return (
    <div>
      <PageHeader
        eyebrow="Reconciliation · line by line"
        title="Transaction matching"
        description="Import the account's statement lines, match them to the ledger, and whatever stays unmatched becomes a reconciling item on the OTC controls: ledger lines not on the statement are in transit, statement lines not in the ledger are not posted."
        actions={
          <>
            <label className="block">
              <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">Account</span>
              <select value={acct ? `${acct.company}|${acct.account}` : ""} onChange={(e) => (setPick(accounts.data.find((a) => `${a.company}|${a.account}` === e.target.value)), setSelS([]), setSelL([]))} className="field">
                {(accounts.data || []).map((a) => (
                  <option key={`${a.company}|${a.account}`} value={`${a.company}|${a.account}`}>
                    {a.company} {a.account} · {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">As of</span>
              <input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} className="field" />
            </label>
            <button type="button" onClick={auto} disabled={!acct} className="btn btn-ghost">
              <Wand2 className="h-3.5 w-3.5" /> Auto-match
            </button>
          </>
        }
      />
      <ErrorNote error={view.error} />
      {!v ? (
        <Loading />
      ) : (
        <div className="space-y-6">
          <p className="font-mono text-[11px] text-muted-foreground">
            {v.from ? `Reconciled line by line from ${v.from}` : "No statement lines imported yet: the control reconciles the balance only"} · {v.statement_lines} statement line(s), {v.ledger_lines} ledger line(s), {v.matches.length} match(es)
          </p>

          <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-5 py-3">
            <span className="font-mono text-[11px] tabular">
              statement {fmt(sS)} · ledger {fmt(sL)} · difference <span className={Math.abs(sS - sL) < 0.01 ? "text-primary" : "text-destructive"}>{fmt(sS - sL)}</span>
            </span>
            <button type="button" onClick={match} disabled={!selS.length || !selL.length || Math.abs(sS - sL) >= 0.01} className="btn btn-primary">
              <Link2 className="h-3.5 w-3.5" /> Match selected
            </button>
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            <Panel eyebrow={`${v.unmatched_statement.length} unmatched`} title="Statement lines: not posted yet" bodyClassName="divide-y divide-border">
              {v.unmatched_statement.map((l) => (
                <LineRow key={l.id} on={selS.includes(l.id)} onClick={() => toggle(setSelS, l.id)} date={l.date} title={l.ref || l.id} sub={l.description} amount={l.amount} age={l.age_days} />
              ))}
              {!v.unmatched_statement.length && <p className="px-5 py-4 text-[12px] text-muted-foreground">All matched.</p>}
            </Panel>
            <Panel eyebrow={`${v.unmatched_ledger.length} unmatched`} title="Ledger lines: not on the statement yet" bodyClassName="divide-y divide-border">
              {v.unmatched_ledger.map((l) => (
                <LineRow key={l.key} on={selL.includes(l.key)} onClick={() => toggle(setSelL, l.key)} date={l.date} title={`${l.journal_id}${l.step ? ` · ${l.step}` : ""}`} sub={[l.reference, l.trade_id, l.description].filter(Boolean).join(" · ")} amount={l.amount} age={l.age_days} />
              ))}
              {!v.unmatched_ledger.length && <p className="px-5 py-4 text-[12px] text-muted-foreground">All matched.</p>}
            </Panel>
          </div>

          <Panel eyebrow={`${v.matches.length}`} title="Matches" bodyClassName="divide-y divide-border">
            {v.matches.map((m) => (
              <div key={m.id} className="flex items-start justify-between gap-3 px-5 py-2.5 text-[11.5px]">
                <div>
                  <p className="font-mono">
                    {m.id} · {m.rule} · {m.by}, {formatDateTime(m.at)}
                  </p>
                  <p className="mt-0.5 text-muted-foreground">
                    {m.statement.map((l) => `${l.ref || l.id} ${fmt(l.amount)}`).join(" + ")} ⇄ {m.ledger.map((l) => `${l.journal_id} ${fmt(l.amount)}`).join(" + ")}
                  </p>
                </div>
                <button type="button" onClick={() => unmatch(m.id)} className="font-mono text-[9.5px] uppercase tracking-[0.14em] text-primary">
                  Unmatch
                </button>
              </div>
            ))}
            {!v.matches.length && <p className="px-5 py-4 text-[12px] text-muted-foreground">Nothing matched yet.</p>}
          </Panel>

          <Importer acct={acct} asOf={asOf} imports={v.imports} onDone={reload} />
        </div>
      )}
    </div>
  );
}

function LineRow({ on, onClick, date, title, sub, amount, age }) {
  return (
    <button type="button" onClick={onClick} className={`flex w-full items-start justify-between gap-3 px-5 py-2.5 text-left ${on ? "bg-primary/10" : "hover:bg-secondary/40"}`}>
      <span>
        <span className="font-mono text-[11px]">
          {date} · {title}
        </span>
        <span className="block text-[10.5px] text-muted-foreground">{sub}</span>
      </span>
      <span className="text-right font-mono text-[11px] tabular">
        {fmt(amount)}
        {age > 0 && <span className="block text-[9.5px] text-muted-foreground">{age}d</span>}
      </span>
    </button>
  );
}

// ── CSV import with a column mapper ──
const splitRow = (line, d) => {
  const out = [];
  let cur = "", q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === d && !q) (out.push(cur.trim()), (cur = ""));
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
};
// Dates: YYYY-MM-DD, or NN/NN/YYYY read day first (DMY) or month first (MDY). Impossible dates come back null.
const realDate = (y, m, d) => {
  const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === iso ? iso : null;
};
const SLASH = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/;
const toDate = (s, order) => {
  const t = String(s || "").trim();
  const iso = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return realDate(iso[1], iso[2], iso[3]);
  const m = t.match(SLASH);
  if (!m) return null;
  return order === "MDY" ? realDate(m[3], m[1], m[2]) : realDate(m[3], m[2], m[1]);
};
/** Day or month first, from the file itself: a first part above 12 means day first, a second part above 12 month first. */
const guessOrder = (values) => {
  for (const v of values) {
    const m = String(v || "").trim().match(SLASH);
    if (m && Number(m[1]) > 12) return "DMY";
    if (m && Number(m[2]) > 12) return "MDY";
  }
  return null;
};
const toNum = (s) => {
  const t = String(s || "").replace(/[^0-9.()-]/g, "");
  if (!t) return 0;
  return /^\(.*\)$/.test(t) ? -Number(t.replace(/[()]/g, "")) : Number(t);
};

function Importer({ acct, asOf, imports, onDone }) {
  const [text, setText] = useState("");
  const [cols, setCols] = useState({ date: "", ref: "", description: "", amount: "", debit: "", credit: "" });
  const [source, setSource] = useState("");
  const [opening, setOpening] = useState("");
  const [closing, setClosing] = useState("");
  const [order, setOrder] = useState("auto");
  const [flip, setFlip] = useState(false);
  const parsed = useMemo(() => {
    const rows = text.split(/\r?\n/).filter((l) => l.trim());
    if (rows.length < 2) return null;
    const d = [",", ";", "\t"].sort((a, b) => rows[0].split(b).length - rows[0].split(a).length)[0];
    const header = splitRow(rows[0], d);
    return { header, rows: rows.slice(1).map((r) => splitRow(r, d)) };
  }, [text]);
  const col = (r, k) => (cols[k] === "" ? "" : r[Number(cols[k])]);
  const guessed = parsed && cols.date !== "" ? guessOrder(parsed.rows.map((r) => col(r, "date"))) : null;
  const dateOrder = order === "auto" ? guessed || "DMY" : order;
  const read = parsed
    ? parsed.rows
        .map((r, i) => ({ row: i + 2, raw: col(r, "date"), date: toDate(col(r, "date"), dateOrder), ref: col(r, "ref"), description: col(r, "description"), amount: (flip ? -1 : 1) * (cols.amount !== "" ? toNum(col(r, "amount")) : toNum(col(r, "credit")) - toNum(col(r, "debit"))) }))
        .filter((l) => l.amount)
    : [];
  const badDates = read.filter((l) => !l.date);
  const lines = read.filter((l) => l.date).map(({ date, ref, description, amount }) => ({ date, ref, description, amount }));
  const total = lines.reduce((t, l) => t + l.amount, 0);
  const proof = opening !== "" && closing !== "" ? Math.abs(Number(opening) + total - Number(closing)) < 0.01 : null;
  // The balances show which way round the file is: opening − lines = closing means money out is shown as +
  const reversed = proof === false && total !== 0 && Math.abs(Number(opening) - total - Number(closing)) < 0.01;
  const wallet = acct?.statement?.type === "WALLET";

  async function removeImport(i) {
    if (!window.confirm(`Remove ${i.id}? Its ${i.count} line(s), any matches made with them and the closing balance it keyed are removed.`)) return;
    try {
      const r = await api(`/statement-imports/${i.id}`, { method: "DELETE" });
      notify(`${r.id} removed: ${r.lines} line(s)${r.matches_removed ? `, ${r.matches_removed} match(es)` : ""}`);
      onDone();
    } catch (e) {
      notify(e.message, "bad");
    }
  }

  async function submit() {
    try {
      const r = await api("/statement-lines/import", { method: "POST", body: { company: acct.company, account: acct.account, source: source || undefined, as_of: asOf, opening_balance: opening === "" ? undefined : Number(opening), closing_balance: closing === "" ? undefined : Number(closing), lines } });
      notify(`${r.id}: ${r.count} line(s) imported${r.statement ? `, closing balance keyed as ${r.statement.id}` : ""}`);
      setText("");
      onDone();
    } catch (e) {
      notify(e.message, "bad");
    }
  }

  return (
    <Panel eyebrow={`${acct?.company} ${acct?.account}`} title="Import statement lines (CSV)">
      <div className="grid gap-4 px-5 py-4 text-[12px] lg:grid-cols-2">
        <div className="space-y-2">
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={8} className="field w-full font-mono text-[11px]" placeholder={"Paste the CSV export, header row first\nDate,Reference,Narration,Amount\n09/12/2026,KPAY-STL-882417,Client deposit,20010000"} />
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {wallet && <input value={source} onChange={(e) => setSource(e.target.value)} placeholder="Wallet name / address" className="field col-span-full" />}
            <AmountInput value={opening} onChange={setOpening} signed placeholder="Opening balance" className="field" />
            <AmountInput value={closing} onChange={setClosing} signed placeholder="Closing balance" className="field" />
            <span className="self-center">{proof == null ? <span className="text-muted-foreground">No proof without both</span> : <StatusBadge status={proof ? "pass" : "fail"} label={proof ? "Adds up" : "Doesn't add up"} />}</span>
            {reversed && (
              <p className="col-span-full text-[11px] text-destructive">
                Signs look reversed: opening − lines = closing, so this file shows money out as +.{" "}
                <button type="button" onClick={() => setFlip((f) => !f)} className="underline">
                  {flip ? "Untick" : "Tick"} Flip signs
                </button>
              </p>
            )}
          </div>
        </div>
        <div className="space-y-2">
          {parsed ? (
            <>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {Object.keys(cols).map((k) => (
                  <label key={k} className="block">
                    <span className="mb-0.5 block font-mono text-[9px] uppercase tracking-[0.14em] text-muted-foreground">{k}</span>
                    <select value={cols[k]} onChange={(e) => setCols((c) => ({ ...c, [k]: e.target.value }))} className="field w-full">
                      <option value="">—</option>
                      {parsed.header.map((h, i) => (
                        <option key={i} value={i}>{h || `col ${i + 1}`}</option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
              <label className="block">
                <span className="mb-0.5 block font-mono text-[9px] uppercase tracking-[0.14em] text-muted-foreground">Date order</span>
                <select value={order} onChange={(e) => setOrder(e.target.value)} className="field w-full">
                  <option value="auto">Auto ({guessed ? (guessed === "MDY" ? "month first" : "day first") : "can't tell: day first"})</option>
                  <option value="DMY">Day first: 13/12/2026</option>
                  <option value="MDY">Month first: 12/13/2026</option>
                </select>
              </label>
              <label className="flex items-center gap-2 text-[11px]">
                <input type="checkbox" checked={flip} onChange={(e) => setFlip(e.target.checked)} />
                Flip signs: only if the file shows money out as + (the balances tell you)
              </label>
              <p className="text-[10.5px] text-muted-foreground">Amount: + into the account, − out. Or map debit and credit columns instead (credit − debit). Dates as YYYY-MM-DD, or NN/NN/YYYY in the order above.</p>
              {badDates.length > 0 && (
                <p className="text-[11px] text-destructive">
                  {badDates.length} line(s) have no valid date, e.g. row {badDates[0].row}: "{badDates[0].raw}". Map the date column or change the date order.
                </p>
              )}
              <p className="font-mono text-[11px] tabular">
                {lines.length} line(s) read · total {fmt(total)}
              </p>
              <div className="max-h-40 overflow-auto font-mono text-[10.5px]">
                {lines.slice(0, 8).map((l, i) => (
                  <p key={i}>
                    {l.date} · {l.ref} · {fmt(l.amount)}
                  </p>
                ))}
              </div>
              <button type="button" onClick={submit} disabled={!lines.length || proof === false || badDates.length > 0} className="btn btn-primary">
                <Upload className="h-3.5 w-3.5" /> Import {lines.length} line(s)
              </button>
            </>
          ) : (
            <p className="text-muted-foreground">Paste a CSV to map its columns.</p>
          )}
          {imports?.length > 0 && (
            <div className="border-t border-border pt-2 text-[10.5px] text-muted-foreground">
              {imports.slice(0, 5).map((i) => (
                <p key={i.id}>
                  {i.id} · {i.period_from} → {i.period_to} · {i.count} lines · {i.proof ? "proved" : "no proof"} · {i.imported_by} ·{" "}
                  <button type="button" onClick={() => removeImport(i)} className="underline hover:text-foreground">
                    Remove
                  </button>
                </p>
              ))}
            </div>
          )}
        </div>
      </div>
    </Panel>
  );
}
