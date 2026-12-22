import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { CheckCheck, Send, XCircle, Plus, ChevronLeft, ChevronRight } from "lucide-react";
import { api } from "@/lib/api";
import { useMeta } from "@/lib/meta";
import { notify } from "@/lib/toast";
import { canPost } from "@/lib/products";
import { useAuth } from "@/lib/AuthContext";
import PostingsTable from "@/components/PostingsTable";
import EntryFilters, { EMPTY_FILTERS } from "@/components/EntryFilters";
import { Panel, PageHeader, Loading, ErrorNote } from "@/components/Panel";

const PAGE = 50;

export default function Transactions() {
  const meta = useMeta();
  const { can } = useAuth();
  const checker = can("check");
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState([]);
  const [busy, setBusy] = useState(false);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState({ total: 0, totals: { debits: 0, value: 0 } });

  const query = useMemo(() => {
    const q = new URLSearchParams();
    if (filters.search) q.set("q", filters.search);
    if (filters.product !== "all") q.set("product", filters.product);
    if (filters.status !== "all") q.set("status", filters.status);
    if (filters.accountNo !== "all") q.set("account", filters.accountNo);
    if (filters.dateFrom) q.set("from", filters.dateFrom);
    if (filters.dateTo) q.set("to", filters.dateTo);
    return q.toString();
  }, [filters]);

  // A new filter starts again from the first page
  useEffect(() => setOffset(0), [query]);

  async function load() {
    try {
      const res = await api(`/journals?${query}${query ? "&" : ""}view=summary&limit=${PAGE}&offset=${offset}`);
      setRows(res.data);
      setPage({ total: res.total, totals: res.totals });
      setError(null);
    } catch (e) {
      setError(e);
    }
  }

  useEffect(() => {
    const t = setTimeout(load, 180);
    return () => clearTimeout(t);
  }, [query, offset]);
  // Selection is per page
  useEffect(() => setSelected([]), [query, offset]);

  // Totals cover every journal matching the filters, not just this page
  const totals = page.totals;

  const chosen = (rows || []).filter((r) => selected.includes(r.id));
  const canApprove = chosen.filter((r) => r.status === "draft");
  const postable = chosen.filter(canPost);

  async function bulk(action, list) {
    setBusy(true);
    try {
      const res = await api("/journals/bulk", { method: "POST", body: { action, ids: list.map((r) => r.id) } });
      if (action === "approve") {
        // Approval first, complete; then the approved journals are posted as a separate request.
        // Any that fail to post stay approved (Ready to post) for Post to BC later.
        const approved = res.results.filter((r) => r.ok).map((r) => r.id);
        let post = null;
        if (approved.length) {
          try {
            post = await api("/journals/bulk", { method: "POST", body: { action: "post", ids: approved } });
          } catch (e) {
            post = { ok: 0, failed: approved.length, results: [{ ok: false, error: e.message }] };
          }
        }
        const postFailed = post ? post.failed + post.results.filter((r) => r.ok && r.status === "failed").length : 0;
        const posted = post ? post.results.filter((r) => r.ok && r.status === "posted").length : 0;
        const parts = [`${res.ok} approved`, approved.length ? `${posted} posted to Business Central` : null];
        if (res.failed) parts.push(`${res.failed} not approved: ${res.results.find((r) => !r.ok)?.error}`);
        if (postFailed) parts.push(`${postFailed} not posted (${post.results.find((r) => !r.ok)?.error || "Business Central rejected it"}): post again from Ready to post`);
        notify(parts.filter(Boolean).join(" · "), res.failed || postFailed ? "warn" : "ok");
      } else {
        const verb = action === "post" ? "sent to Business Central" : "rejected";
        notify(`${res.ok} journal(s) ${verb}${res.failed ? ` · ${res.failed} failed: ${res.results.find((r) => !r.ok)?.error}` : ""}`, res.failed ? "warn" : "ok");
      }
      setSelected([]);
      await load();
    } finally {
      setBusy(false);
    }
  }

  const quick = (status) => setFilters({ ...EMPTY_FILTERS, status });

  return (
    <div>
      <PageHeader
        eyebrow="Staging queue"
        title="Journals waiting on finance"
        description="Every platform event lands here as a staged journal. A checker approves it, then it is sent to Business Central. Failed journals show the validation or BC error and can be corrected and resubmitted."
        actions={
          <Link to="/new" className="btn btn-primary">
            <Plus className="h-3.5 w-3.5" /> New entry
          </Link>
        }
      />

      <div className="mb-4 flex flex-wrap gap-2">
        {[
          ["all", "All"],
          ["draft", "Needs approval"],
          ["queued", "Ready to post"],
          ["failed", "Failed"],
          ["posted", "Posted"],
        ].map(([s, label]) => (
          <button key={s} type="button" onClick={() => quick(s)} className={`btn ${filters.status === s ? "btn-primary" : "btn-ghost"}`}>
            {label}
          </button>
        ))}
      </div>

      <Panel
        bodyClassName=""
        title={null}
        action={null}
        eyebrow={null}
      >
        <div className="border-b border-border px-5 py-4">
          <EntryFilters filters={filters} accounts={meta?.accounts || []} onChange={setFilters} totals={totals} total={page.total} />
        </div>

        {checker && selected.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-border bg-secondary/40 px-5 py-2.5">
            <span className="mr-2 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">{selected.length} selected</span>
            <button type="button" disabled={busy || !canApprove.length} onClick={() => bulk("approve", canApprove)} className="btn btn-ghost">
              <CheckCheck className="h-3.5 w-3.5" /> Approve {canApprove.length || ""}
            </button>
            <button type="button" disabled={busy || !postable.length} onClick={() => bulk("post", postable)} className="btn btn-primary">
              <Send className="h-3.5 w-3.5" /> Post {postable.length || ""} to BC
            </button>
            <button type="button" disabled={busy} onClick={() => bulk("reject", chosen.filter((r) => ["draft", "queued", "failed"].includes(r.status)))} className="btn btn-danger">
              <XCircle className="h-3.5 w-3.5" /> Reject
            </button>
          </div>
        )}

        <ErrorNote error={error} />
        {rows ? (
          rows.length ? (
            <PostingsTable
              rows={rows}
              selectable={checker}
              selected={selected}
              onToggle={(id) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]))}
              onToggleAll={(all) => setSelected(all ? [] : rows.map((r) => r.id))}
            />
          ) : (
            <p className="px-5 py-12 text-center text-[12.5px] text-muted-foreground">No journals match these filters.</p>
          )
        ) : (
          <Loading />
        )}
        {page.total > PAGE && (
          <div className="flex items-center justify-between gap-3 border-t border-border px-5 py-3 text-[11.5px] text-muted-foreground">
            <span className="font-mono">
              {offset + 1}–{Math.min(offset + PAGE, page.total)} of {page.total}
            </span>
            <div className="flex gap-2">
              <button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} className="btn btn-ghost !py-1">
                <ChevronLeft className="h-3.5 w-3.5" /> Newer
              </button>
              <button type="button" disabled={offset + PAGE >= page.total} onClick={() => setOffset(offset + PAGE)} className="btn btn-ghost !py-1">
                Older <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
      </Panel>
    </div>
  );
}
