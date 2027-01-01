import { Link, useParams, useSearch } from "@tanstack/react-router";
import { ArrowLeft } from "@/components/ui/icons";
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
      <Link to="/ledger" className="link text-caption">
        <ArrowLeft className="h-3 w-3" /> Balances
      </Link>
      <div className="mt-5 flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <CategoryPill category={data.account.category} />
            <span className="text-caption text-fg-secondary">{COMPANY_TABS.find((c) => c.value === company)?.label}</span>
          </div>
          <h1 className="mt-3 font-display text-title-h6 font-semibold sm:text-title-h5">
            <span className="text-fg-secondary">{data.account.no}</span> {data.account.name}
          </h1>
          <p className="mt-1 text-body text-fg-secondary">
            Source currency: {data.account.currency || "any"} · mandatory dimensions: {data.account.dims.join(", ") || "PRODUCT on P&L only"}
          </p>
        </div>
        <div className="text-right">
          <p className="eyebrow">Posted balance (LCY)</p>
          <p className="mt-2 font-display text-title-h6 font-semibold tabular">
            {formatMoney(Math.abs(closing), lcy)} <span className="text-caption text-fg-secondary">{closing > 0 ? "Dr" : closing < 0 ? "Cr" : ""}</span>
          </p>
          <p className="mt-1 text-caption text-fg-secondary">opening {formatMoney(data.opening_balance, lcy)}</p>
        </div>
      </div>

      <Panel className="mt-8" eyebrow="Ledger entries" title={`${data.rows.length} lines (newest first)`}>
        {data.rows.length === 0 ? (
          <p className="px-5 py-12 text-center text-body text-fg-secondary">No entries on this account yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-body">
              <thead>
                <tr className="border-b border-stroke-mild bg-screen text-left">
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
                  <tr key={i} className="border-b border-stroke-soft align-top last:border-0">
                    <td className="whitespace-nowrap px-4 py-3 text-fg-secondary">{formatDate(r.value_date)}</td>
                    <td className="px-4 py-3 text-caption">
                      <Link to="/transactions/$transactionId" params={{ transactionId: r.journal_id }} className="hover:text-fg-brand">
                        {r.reference}
                      </Link>
                      <span className="block text-caption text-fg-secondary">
                        {r.step} · {r.document_no}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-fg-secondary">
                      {r.description}
                      <DimChips dims={r.dims} />
                    </td>
                    <td className="px-4 py-3">
                      <StatusPill status={r.status} />
                    </td>
                    <td className="px-4 py-3 text-right text-caption tabular text-fg-secondary">{r.currency !== lcy ? formatMoney(r.amount_fcy, r.currency) : "—"}</td>
                    <td className="px-4 py-3 text-right tabular">{r.debit ? formatMoney(r.debit, lcy) : ""}</td>
                    <td className="px-4 py-3 text-right tabular">{r.credit ? formatMoney(r.credit, lcy) : ""}</td>
                    <td className="px-4 py-3 text-right tabular">{r.running_balance == null ? <span className="text-fg-tertiary">pending</span> : formatMoney(r.running_balance, lcy)}</td>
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
