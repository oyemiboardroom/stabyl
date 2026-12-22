import { useState } from "react";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { ArrowLeft, CheckCheck, Pencil, Send, XCircle, AlertTriangle, Info } from "lucide-react";
import { api } from "@/lib/api";
import { useApi } from "@/lib/useApi";
import { notify } from "@/lib/toast";
import { useAuth } from "@/lib/AuthContext";
import { formatDate, formatDateTime, formatMoney } from "@/lib/format";
import { PRODUCT_LABELS, canPost } from "@/lib/products";
import StatusPill from "@/components/StatusPill";
import GlLinesTable from "@/components/GlLinesTable";
import BalanceCheck from "@/components/BalanceCheck";
import JsonBlock from "@/components/JsonBlock";
import { Panel, Loading, ErrorNote, Tabs } from "@/components/Panel";

export default function TransactionDetail() {
  const { transactionId } = useParams({ strict: false });
  const navigate = useNavigate();
  const { user, can } = useAuth();
  const { data: j, error, reload } = useApi(`/journals/${transactionId}`);
  const bcReq = useApi(j ? `/journals/${transactionId}/bc-request` : null);
  const bcLog = useApi(j?.bc?.request_id ? `/bc/log/${j.bc.request_id}` : null);
  const LINKABLE = ["otc.client_deposit", "otc.prefunded_funding", "otc.conversion_executed", "otc.desk_funded", "otc.lp_funded", "otc.margin_remitted", "otc.prefunded_client_paid", "otc.client_refund"];
  const funding = useApi(j && LINKABLE.includes(j.event_type) ? `/journals/${transactionId}/funding` : null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState("request");

  if (error) return <ErrorNote error={error} />;
  if (!j) return <Loading />;

  async function act(action, body) {
    setBusy(true);
    try {
      const res = await api(`/journals/${j.id}/${action}`, { method: "POST", body });
      if (action === "approve") {
        // The approval is complete and saved; posting follows as its own step. If it fails the
        // journal stays approved, and Post to Business Central stays here to try again later.
        try {
          const posted = await api(`/journals/${j.id}/post`, { method: "POST" });
          if (posted.status === "posted") notify(`${j.id}: approved and posted to Business Central`);
          else notify(`${j.id} approved, but Business Central rejected it`, "bad");
        } catch (e) {
          notify(`${j.id} approved, but posting to Business Central failed: ${e.message}. Post it again from here.`, "bad");
        }
      } else if (action === "post" && res.status === "failed") notify(`Business Central rejected ${j.id}`, "bad");
      else notify(`${j.id}: ${action === "post" ? "posted to Business Central" : "rejected"}`);
      await reload();
      bcReq.reload();
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }

  const checker = can("check");
  const selfApproval = j.status === "draft" && j.submitted_by === user.id && !can("direct");
  const envelope = { event_type: j.event_type, external_id: j.reference ?? j.external_id, value_date: j.value_date, payload: j.payload };

  return (
    <div>
      <Link to="/transactions" className="inline-flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground hover:text-foreground">
        <ArrowLeft className="h-3 w-3" /> Staging queue
      </Link>

      <div className="mt-5 flex flex-wrap items-start justify-between gap-5">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <StatusPill status={j.status} />
            {j.step && <span className="border border-primary/25 bg-primary/5 px-2 py-[3px] font-mono text-[10px] uppercase tracking-[0.12em] text-primary">Guide step {j.step}</span>}
            {j.intercompany && <span className="border tone-info px-2 py-[3px] font-mono text-[10px] uppercase tracking-[0.12em]">MEM intercompany</span>}
          </div>
          <h1 className="mt-3 font-display text-[36px] leading-tight tracking-tight">{j.title}</h1>
          <p className="mt-1.5 font-mono text-[12px] text-muted-foreground">
            {j.external_id}{j.reference && j.reference !== j.external_id ? ` · ref ${j.reference}` : ""} · {j.id} · {j.event_type}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {checker && j.status === "draft" && (
            <button type="button" disabled={busy || selfApproval} onClick={() => act("approve")} className="btn btn-primary" title={selfApproval ? "Maker-checker: another checker must approve it" : ""}>
              <CheckCheck className="h-3.5 w-3.5" /> Approve
            </button>
          )}
          {checker && canPost(j) && (
            <button type="button" disabled={busy} onClick={() => act("post")} className="btn btn-primary">
              <Send className="h-3.5 w-3.5" /> Post to Business Central
            </button>
          )}
          {/* resubmitting assigns new document numbers: not safe while BC may hold the originals */}
          {can("make") && ["failed", "draft", "rejected"].includes(j.status) && !["bc_transport", "bc_partial"].includes(j.failure_stage) && (
            <button type="button" onClick={() => navigate({ to: "/new", search: { from: j.id } })} className="btn btn-ghost">
              <Pencil className="h-3.5 w-3.5" /> Correct & resubmit
            </button>
          )}
          {checker && ["draft", "queued", "failed"].includes(j.status) && (
            <button type="button" disabled={busy} onClick={() => act("reject", { reason: `Rejected by ${user.full_name}` })} className="btn btn-danger">
              <XCircle className="h-3.5 w-3.5" /> Reject
            </button>
          )}
        </div>
      </div>

      {selfApproval && (
        <p className="mt-4 rounded-sm border tone-warn px-4 py-2.5 text-[12px]">
          You submitted this journal, so maker-checker blocks you from approving it: another checker must approve it.
        </p>
      )}

      <div className="mt-6 grid grid-cols-2 divide-x divide-y divide-border overflow-hidden rounded-lg border border-border bg-card md:grid-cols-5 md:divide-y-0">
        <Fact k="Product" v={PRODUCT_LABELS[j.product] || j.product || "—"} />
        <Fact k="Value / posting date" v={formatDate(j.value_date)} />
        <Fact k="Document No." v={j.document_no || "—"} mono />
        <Fact k="Headline amount" v={formatMoney(j.amount, j.currency)} sub={j.reporting_amount && j.currency !== "USD" ? `≈ ${formatMoney(j.reporting_amount, "USD")}` : null} mono />
        <Fact k="Counterparty" v={j.counterparty || "—"} />
      </div>

      {funding.data && (funding.data.funded_by.length > 0 || funding.data.linked.length > 0 || Object.keys(funding.data.open).length > 0) && <FundingLinks f={funding.data} />}

      {j.errors?.length > 0 && (
        <div className="mt-6 rounded-lg border tone-bad px-5 py-4">
          <p className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.16em]">
            <AlertTriangle className="h-3.5 w-3.5" /> {{ business_central: "Rejected by Business Central", bc_partial: "Partly posted in Business Central: post again to finish", bc_transport: "Connection to Business Central failed: post again to retry" }[j.failure_stage] || "Failed validation, nothing sent to BC"}
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-[12.5px]">
            {j.errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      )}
      {j.warnings?.length > 0 && (
        <div className="mt-3 rounded-lg border tone-warn px-5 py-3 text-[12px]">
          {j.warnings.map((w) => (
            <p key={w} className="flex items-center gap-2">
              <Info className="h-3.5 w-3.5 shrink-0" /> {w}
            </p>
          ))}
        </div>
      )}

      {j.memo && (
        <Panel eyebrow="Computed by the rule" title={j.memo.title} className="mt-6">
          <dl className="grid gap-x-8 px-5 py-3 sm:grid-cols-2">
            {j.memo.rows.map(([k, v, ccy]) => (
              <div key={k} className="flex items-baseline justify-between gap-4 border-b border-border/60 py-2 last:border-0">
                <dt className="text-[12px] text-muted-foreground">{k}</dt>
                <dd className="font-mono text-[12px] tabular">{typeof v === "number" ? formatMoney(v, ccy) : v}</dd>
              </div>
            ))}
          </dl>
        </Panel>
      )}

      <div className="mt-6 space-y-6">
        {j.documents.map((d) => (
          <div key={d.company} className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_280px]">
            <Panel eyebrow={`BC company · LCY ${d.lcy}`} title={d.company_name} action={<span className="font-mono text-[11px] text-muted-foreground">{d.document_no}</span>}>
              <GlLinesTable lines={d.lines} currency={d.lcy} />
            </Panel>
            <div className="space-y-4">
              <BalanceCheck debits={d.totals.debit} credits={d.totals.credit} currency={d.lcy} note={`${d.lines.length} lines · posted per company in LCY; source amounts keep their currency for revaluation.`} />
              {j.bc?.entries?.find((e) => e.company === d.company) && (
                <div className="rounded-lg border tone-ok p-4 text-[12px]">
                  <p className="eyebrow !text-current">Business Central</p>
                  {(() => {
                    const e = j.bc.entries.find((x) => x.company === d.company);
                    return (
                      <p className="mt-2 font-mono">
                        G/L entries {e.gl_entry_from}–{e.gl_entry_to}
                      </p>
                    );
                  })()}
                </div>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <Panel
          eyebrow="Integration"
          title="Business Central call"
          action={
            <Tabs
              value={tab}
              onChange={setTab}
              options={[
                { value: "request", label: "$batch request" },
                { value: "response", label: "Response" },
                { value: "event", label: "Event received" },
              ]}
            />
          }
        >
          <div className="p-4">
            {tab === "request" && (bcReq.data ? <JsonBlock title={`${bcReq.data.method} ${bcReq.data.url}`} value={bcReq.data} maxHeight={460} /> : <Loading />)}
            {tab === "response" &&
              (bcLog.data ? (
                <JsonBlock title={`${bcLog.data.id} · HTTP ${bcLog.data.status} · ${bcLog.data.duration_ms} ms`} value={bcLog.data.response} />
              ) : (
                <p className="py-8 text-center text-[12.5px] text-muted-foreground">Not sent to Business Central yet. Approve, then post.</p>
              ))}
            {tab === "event" && <JsonBlock title="POST /api/v1/events" value={envelope} />}
            <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
              Lines go to a custom API page (<span className="font-mono">api/stabyl/posting/v1.0</span>) because the standard v2.0 journalLines entity carries no currency code or factor. Every line in a document shares an atomicity group, so a document posts in full or not at all.
            </p>
          </div>
        </Panel>

        <Panel eyebrow="Audit trail" title="History">
          <ol className="space-y-0 px-5 py-4">
            {j.history.map((h, i) => (
              <li key={i} className="relative border-l border-border pb-4 pl-4 last:pb-0">
                <span className={`absolute -left-[4.5px] top-1 h-2 w-2 rounded-full ${h.action.includes("fail") || h.action.includes("reject") ? "bg-destructive" : h.action === "posted" ? "bg-primary" : "bg-muted-foreground/50"}`} />
                <p className="text-[12px] tracking-tight">
                  <span className="font-medium capitalize">{h.action.replaceAll("_", " ")}</span> <span className="text-muted-foreground">· {h.by}</span>
                </p>
                <p className="font-mono text-[10px] text-muted-foreground">{formatDateTime(h.at)}</p>
                {h.note && <p className="mt-0.5 text-[11.5px] text-muted-foreground">{h.note}</p>}
              </li>
            ))}
          </ol>
        </Panel>
      </div>
    </div>
  );
}

// The trade's funding chain: what this journal settles, what settles it, and what's still open in its lot
function FundingLinks({ f }) {
  const chip = (x) => (
    <Link key={x.id} to="/transactions/$transactionId" params={{ transactionId: x.id }} className="inline-flex items-center gap-1.5 rounded-sm border border-border bg-background px-2 py-1 font-mono text-[11px] hover:border-primary">
      {x.step} · {x.id} <span className="text-muted-foreground">{x.status}</span>
    </Link>
  );
  const open = Object.entries(f.open);
  return (
    <div className="mt-6 grid gap-4 rounded-lg border border-border bg-card px-5 py-4 md:grid-cols-3">
      <div>
        <p className="eyebrow">Funded by</p>
        <div className="mt-2 flex flex-wrap gap-1.5">{f.funded_by.length ? f.funded_by.map(chip) : <span className="text-[12px] text-muted-foreground">—</span>}</div>
        {(f.auto || f.backfilled) && <p className="mt-1.5 text-[10.5px] text-muted-foreground">{f.backfilled ? "Linked after posting (backfill); amounts unchanged" : "Matched by trade_id"}</p>}
      </div>
      <div>
        <p className="eyebrow">Linked steps</p>
        <div className="mt-2 flex flex-wrap gap-1.5">{f.linked.length ? f.linked.map(chip) : <span className="text-[12px] text-muted-foreground">—</span>}</div>
        {f.batched_into && (
          <p className="mt-1.5 text-[10.5px] text-muted-foreground">
            Batched into <span className="font-mono text-foreground">{f.batched_into.trade_id}</span> ({f.batched_into.id}): later steps run under the batch's trade ID; this trade's client money and revenue carry its CUSTOMER.
          </p>
        )}
      </div>
      <div>
        <p className="eyebrow">Open in this trade's lot</p>
        {open.length ? (
          <dl className="mt-2 space-y-1 text-[11.5px]">
            {open.map(([acct, o]) => (
              <div key={acct} className="flex justify-between gap-3 font-mono">
                <dt>{acct}</dt>
                <dd className="tabular">
                  {formatMoney(o.ngn, "NGN")} · {formatMoney(o.usd, "USD")}
                  {o.book_rate ? ` @ ${o.book_rate.toFixed(2)}` : ""}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="mt-2 text-[12px] text-muted-foreground">Nothing open: settled in NGN and USD</p>
        )}
      </div>
    </div>
  );
}

function Fact({ k, v, sub, mono }) {
  return (
    <div className="px-5 py-4">
      <p className="eyebrow">{k}</p>
      <p className={`mt-2 truncate text-[13px] tracking-tight ${mono ? "font-mono text-[12px]" : ""}`}>{v}</p>
      {sub && <p className="mt-0.5 font-mono text-[10.5px] text-muted-foreground">{sub}</p>}
    </div>
  );
}
