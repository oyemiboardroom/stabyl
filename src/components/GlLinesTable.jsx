import { formatMoney } from "@/lib/format";
import { lineTotals } from "@/lib/journal";
import DimChips from "@/components/DimChips";

export default function GlLinesTable({ lines = [], currency = "NGN", showDims = true }) {
  const { debits, credits } = lineTotals(lines);

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse text-body">
        <thead>
          <tr className="border-y border-stroke-mild bg-screen text-left">
            <th className="th">Account</th>
            <th className="th">Narration</th>
            <th className="th text-right">Source amount</th>
            <th className="th text-right">Debit ({currency})</th>
            <th className="th text-right">Credit ({currency})</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line, index) => (
            <tr key={`${line.account_no}-${index}`} className="border-b border-stroke-soft last:border-0">
              <td className="px-4 py-3 align-top">
                <span className="text-caption">{line.account_no || "—"}</span>
                <span className="mt-0.5 block text-caption text-fg-secondary">{line.account_name}</span>
              </td>
              <td className="px-4 py-3 align-top text-fg-secondary">
                {line.description}
                {line.ic_partner && <span className="tag ml-1.5 tone-info text-caption">IC · {line.ic_partner}</span>}
                {line.auto && <span className="tag ml-1.5 tone-warn text-caption">auto</span>}
                {showDims && <DimChips dims={line.dims} />}
              </td>
              <td className="px-4 py-3 text-right align-top text-caption tabular text-fg-secondary">
                {line.currency && line.currency !== currency ? (
                  <>
                    {formatMoney(line.amount_fcy, line.currency)}
                    <span className="mt-0.5 block text-caption">
                      {line.rate_source}
                      {line.rate_date ? ` ${line.rate_date}` : ""}
                      {line.exchange_rate ? ` @ ${line.exchange_rate}` : ""}
                    </span>
                    {line.effective_rate && line.effective_rate !== line.exchange_rate && (
                      <span className="block text-caption text-fg-tertiary" title="Back-derived from the cent-rounded LCY amount; BC shows this as the line's currency factor">
                        eff. {line.effective_rate}
                      </span>
                    )}
                  </>
                ) : (
                  <span className="text-fg-tertiary">LCY</span>
                )}
              </td>
              <td className="px-4 py-3 text-right align-top tabular">
                {Number(line.debit) ? formatMoney(line.debit, currency) : <span className="text-fg-tertiary">—</span>}
              </td>
              <td className="px-4 py-3 text-right align-top tabular">
                {Number(line.credit) ? formatMoney(line.credit, currency) : <span className="text-fg-tertiary">—</span>}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t border-stroke-mild bg-screen">
            <td className="px-4 py-2.5 text-caption text-fg-secondary" colSpan={3}>
              Totals
            </td>
            <td className="px-4 py-2.5 text-right font-medium tabular">{formatMoney(debits, currency)}</td>
            <td className="px-4 py-2.5 text-right font-medium tabular">{formatMoney(credits, currency)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
