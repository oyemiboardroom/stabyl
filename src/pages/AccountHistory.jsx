import { Link, useParams, useSearch } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useApi } from "@/lib/useApi";
import { formatDate, formatMoney } from "@/lib/format";
import StatusPill from "@/components/StatusPill";
import CategoryPill from "@/components/CategoryPill";
import DimChips from "@/components/DimChips";
import { Panel, Loading, ErrorNote } from "@/components/Panel";
import { COMPANY_TABS } from "@/pages/Ledger";

export default function AccountHistory() {
  const { accountNo } = useParams({ strict: false });
  const search = useSearch({ strict: false });
  const company = search.company || sessionStorage.getItem("stabyl.company") || "STABYL-PAY";
  const { data, error } = useApi(`/ledger/${company}/${accountNo}`);

  if (error) return <ErrorNote error={error} />;
  if (!data) return <Loading />;
  const lcy = data.company.lcy;
  const posted = data.rows.filter((r) => r.status === "posted");
  const closing = posted.length ? posted[0].running_balance : data.opening_balance;

  return (
    <div>
      <Link to="/ledger" className="inline-flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground hover:text-foreground">
        <ArrowLeft className="h-3 w-3" /> Balances
      </Link>
      <div className="mt-5 flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <CategoryPill category={data.account.category} />
            <span className="font-mono text-[11px] text-muted-foreground">{COMPANY_TABS.find((c) => c.value === company)?.label}</span>
          </div>
          <h1 className="mt-3 font-display text-[38px] leading-tight tracking-tight">
            <span className="font-mono text-[26px]">{data.account.no}</span> {data.account.name}
          </h1>
          <p className="mt-1 text-[12.5px] text-muted-foreground">
            Source currency: {data.account.currency || "any"} · mandatory dimensions: {data.account.dims.join(", ") || "PRODUCT on P&L only"}
          </p>
        </div>
        <div className="text-right">
          <p className="eyebrow">Posted balance (LCY)</p>
          <p className="mt-2 font-display text-[34px] tabular leading-none">
            {formatMoney(Math.abs(closing), lcy)} <span className="font-mono text-[12px] text-muted-foreground">{closing > 0 ? "Dr" : closing < 0 ? "Cr" : ""}</span>
          </p>
          <p className="mt-1 font-mono text-[10.5px] text-muted-foreground">opening {formatMoney(data.opening_balance, lcy)}</p>
        </div>
      </div>

      <Panel className="mt-8" eyebrow="Ledger entries" title={`${data.rows.length} lines (newest first)`}>
        {data.rows.length === 0 ? (
          <p className="px-5 py-12 text-center text-[12.5px] text-muted-foreground">No entries on this account yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-[12.5px]">
              <thead>
                <tr className="border-b border-border bg-secondary/40 text-left">
                  <th className="th">Date</th>
                  <th className="th">Reference</th>
                  <th className="th">Narration</th>
                  <th className="th">Status</th>
                  <th className="th text-right">Source</th>
                  <th className="th text-right">Debit</th>
                  <th className="th text-right">Credit</th>
                  <th className="th text-right">Running</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r, i) => (
                  <tr key={i} className="border-b border-border/60 align-top last:border-0">
                    <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">{formatDate(r.value_date)}</td>
                    <td className="px-4 py-3 font-mono text-[11px]">
                      <Link to="/transactions/$transactionId" params={{ transactionId: r.journal_id }} className="hover:text-primary">
                        {r.reference}
                      </Link>
                      <span className="block text-[10px] text-muted-foreground">
                        {r.step} · {r.document_no}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {r.description}
                      <DimChips dims={r.dims} />
                    </td>
                    <td className="px-4 py-3">
                      <StatusPill status={r.status} />
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-[11px] tabular text-muted-foreground">{r.currency !== lcy ? formatMoney(r.amount_fcy, r.currency) : "—"}</td>
                    <td className="px-4 py-3 text-right font-mono tabular">{r.debit ? formatMoney(r.debit, lcy) : ""}</td>
                    <td className="px-4 py-3 text-right font-mono tabular">{r.credit ? formatMoney(r.credit, lcy) : ""}</td>
                    <td className="px-4 py-3 text-right font-mono tabular">{r.running_balance == null ? <span className="text-muted-foreground/60">pending</span> : formatMoney(r.running_balance, lcy)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
