import { Link } from "@tanstack/react-router";
import { PRODUCT_LABELS } from "@/lib/products";
import { formatDate, formatMoney } from "@/lib/format";
import StatusPill from "@/components/StatusPill";

export default function PostingsTable({ rows, selectable = false, selected = [], onToggle, onToggleAll }) {
  const allChecked = selectable && rows.length > 0 && rows.every((r) => selected.includes(r.id));

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[720px] border-collapse text-sm">
        <thead>
          <tr className="border-y border-border bg-secondary/40 text-left">
            {selectable && (
              <th className="w-8 px-3 py-2.5">
                <input type="checkbox" checked={allChecked} onChange={() => onToggleAll?.(allChecked)} aria-label="Select all" className="accent-[hsl(158_52%_21%)]" />
              </th>
            )}
            <th className="th">Reference</th>
            <th className="th">Product line</th>
            <th className="th hidden xl:table-cell">Accounts</th>
            <th className="th text-right">Amount</th>
            <th className="th">Status</th>
            <th className="th hidden lg:table-cell">Document</th>
            <th className="th hidden text-right sm:table-cell">Value date</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className="border-b border-border/70 transition-colors last:border-0 hover:bg-secondary/30">
              {selectable && (
                <td className="px-3 py-3">
                  <input type="checkbox" checked={selected.includes(row.id)} onChange={() => onToggle?.(row.id)} aria-label={`Select ${row.reference}`} className="accent-[hsl(158_52%_21%)]" />
                </td>
              )}
              <td className="px-4 py-3 font-mono text-xs tracking-tight">
                <Link to="/transactions/$transactionId" params={{ transactionId: row.id }} className="transition-colors hover:text-primary">
                  {row.reference}
                </Link>
                <span className="mt-0.5 block text-[10px] text-muted-foreground">{row.id}</span>
              </td>
              <td className="px-4 py-3">
                <span className="text-foreground">
                  {row.step && <span className="mr-1.5 font-mono text-[10px] text-primary">{row.step}</span>}
                  {row.title}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {PRODUCT_LABELS[row.product] || row.product} · {row.counterparty}
                </span>
              </td>
              <td className="hidden px-4 py-3 xl:table-cell">
                <span className="font-mono text-[10.5px] leading-relaxed text-muted-foreground">
                  {(row.accounts || [...new Set((row.lines || []).map((line) => line.account_no))]).join(" / ") || "—"}
                </span>
              </td>
              <td className="px-4 py-3 text-right font-mono text-xs tabular">
                {formatMoney(row.amount, row.currency)}
                {row.currency !== "USD" && row.reporting_amount ? <span className="mt-0.5 block text-[10px] text-muted-foreground">≈ {formatMoney(row.reporting_amount, "USD")}</span> : null}
              </td>
              <td className="px-4 py-3">
                <StatusPill status={row.status} />
              </td>
              <td className="hidden px-4 py-3 font-mono text-[11px] text-muted-foreground lg:table-cell">{row.document_no || "—"}</td>
              <td className="hidden px-4 py-3 text-right text-xs text-muted-foreground sm:table-cell">{formatDate(row.transaction_date)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
