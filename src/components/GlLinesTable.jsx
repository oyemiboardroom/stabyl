import { formatMoney } from "@/lib/format";
import { lineTotals } from "@/lib/journal";
import DimChips from "@/components/DimChips";

export default function GlLinesTable({ lines = [], currency = "NGN", showDims = true }) {
  const { debits, credits } = lineTotals(lines);

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse text-[12.5px]">
        <thead>
          <tr className="border-y border-border bg-secondary/40 text-left">
            <th className="th">Account</th>
            <th className="th">Narration</th>
            <th className="th text-right">Source amount</th>
            <th className="th text-right">Debit ({currency})</th>
            <th className="th text-right">Credit ({currency})</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line, index) => (
            <tr key={`${line.account_no}-${index}`} className="border-b border-border/60 last:border-0">
              <td className="px-4 py-3 align-top">
                <span className="font-mono text-[11.5px]">{line.account_no || "—"}</span>
                <span className="mt-0.5 block text-[11.5px] text-muted-foreground">{line.account_name}</span>
              </td>
              <td className="px-4 py-3 align-top text-muted-foreground">
                {line.description}
                {line.ic_partner && <span className="ml-1.5 border tone-info px-1 py-[1px] font-mono text-[9px] uppercase">IC · {line.ic_partner}</span>}
                {line.auto && <span className="ml-1.5 border tone-warn px-1 py-[1px] font-mono text-[9px] uppercase">auto</span>}
                {showDims && <DimChips dims={line.dims} />}
              </td>
              <td className="px-4 py-3 text-right align-top font-mono text-[11.5px] tabular text-muted-foreground">
                {line.currency && line.currency !== currency ? (
                  <>
                    {formatMoney(line.amount_fcy, line.currency)}
                    <span className="mt-0.5 block text-[9.5px] uppercase tracking-[0.1em]">
                      {line.rate_source}
                      {line.rate_date ? ` ${line.rate_date}` : ""}
                      {line.exchange_rate ? ` @ ${line.exchange_rate}` : ""}
                    </span>
                    {line.effective_rate && line.effective_rate !== line.exchange_rate && (
                      <span className="block text-[9.5px] text-muted-foreground/70" title="Back-derived from the cent-rounded LCY amount; BC shows this as the line's currency factor">
                        eff. {line.effective_rate}
                      </span>
                    )}
                  </>
                ) : (
                  <span className="text-muted-foreground/50">LCY</span>
                )}
              </td>
              <td className="px-4 py-3 text-right align-top font-mono tabular">
                {Number(line.debit) ? formatMoney(line.debit, currency) : <span className="text-muted-foreground/50">—</span>}
              </td>
              <td className="px-4 py-3 text-right align-top font-mono tabular">
                {Number(line.credit) ? formatMoney(line.credit, currency) : <span className="text-muted-foreground/50">—</span>}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t border-border bg-secondary/30">
            <td className="px-4 py-2.5 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground" colSpan={3}>
              Totals
            </td>
            <td className="px-4 py-2.5 text-right font-mono font-medium tabular">{formatMoney(debits, currency)}</td>
            <td className="px-4 py-2.5 text-right font-mono font-medium tabular">{formatMoney(credits, currency)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
