import { Link } from "@tanstack/react-router";
import { formatMoney } from "@/lib/format";
import CategoryPill from "@/components/CategoryPill";
import BalanceCheck from "@/components/BalanceCheck";

// The posted trial balance (GET /trial-balance), shown as a tab of the management accounts page.
// Current balances: opening balances plus every journal posted to Business Central so far.
export function TrialBalanceTable({ data, company }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[560px] border-collapse text-[12.5px]">
        <thead>
          <tr className="border-b border-border bg-secondary/40 text-left">
            <th className="th">Account</th>
            <th className="th hidden sm:table-cell">Category</th>
            <th className="th text-right">Debit</th>
            <th className="th text-right">Credit</th>
          </tr>
        </thead>
        <tbody>
          {data.rows.map((r) => (
            <tr key={r.account_no} className="border-b border-border/60 last:border-0">
              <td className="px-4 py-2.5">
                {company !== "GROUP" ? (
                  <Link to="/ledger/$accountNo" params={{ accountNo: r.account_no }} search={{ company }} className="hover:text-primary">
                    <span className="font-mono text-[11.5px]">{r.account_no}</span> <span className="text-muted-foreground">{r.name}</span>
                  </Link>
                ) : (
                  <>
                    <span className="font-mono text-[11.5px]">{r.account_no}</span> <span className="text-muted-foreground">{r.name}</span>
                  </>
                )}
              </td>
              <td className="hidden px-4 py-2.5 sm:table-cell">
                <CategoryPill category={r.category} />
              </td>
              <td className="px-4 py-2.5 text-right font-mono tabular">{r.debit ? formatMoney(r.debit, data.currency) : ""}</td>
              <td className="px-4 py-2.5 text-right font-mono tabular">{r.credit ? formatMoney(r.credit, data.currency) : ""}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t border-border bg-secondary/30">
            <td colSpan={2} className="px-4 py-2.5 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
              Totals
            </td>
            <td className="px-4 py-2.5 text-right font-mono font-medium tabular">{formatMoney(data.total_debit, data.currency)}</td>
            <td className="px-4 py-2.5 text-right font-mono font-medium tabular">{formatMoney(data.total_credit, data.currency)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

export function TrialBalanceSide({ data }) {
  return (
    <div className="space-y-4">
      <BalanceCheck title="Trial balance check" debits={data.total_debit} credits={data.total_credit} currency={data.currency} note={data.note} />
      {data.ic_eliminated_usd !== undefined && (
        <div className="rounded-lg border border-border bg-card p-5 text-[12px]">
          <p className="eyebrow">Intercompany elimination</p>
          <p className="mt-2 text-muted-foreground">
            Net intercompany (13011–13016) removed across companies: <span className="font-mono text-foreground">{formatMoney(data.ic_eliminated_usd, "USD")}</span>.
          </p>
          {data.ic_difference_usd ? (
            <p className={`mt-2 ${Math.abs(data.ic_difference_usd) <= 0.05 ? "text-muted-foreground" : "text-[hsl(32_60%_30%)]"}`}>
              {Math.abs(data.ic_difference_usd) <= 0.05
                ? `${formatMoney(data.ic_difference_usd, "USD")} left after elimination: cent rounding from translating each line.`
                : `${formatMoney(data.ic_difference_usd, "USD")} doesn't eliminate. It's shown as IC-DIFF: an exception to investigate (see the intercompany and FX residual controls), not a plug.`}
            </p>
          ) : (
            <p className="mt-2 text-muted-foreground">Eliminates fully: no difference.</p>
          )}
        </div>
      )}
    </div>
  );
}
