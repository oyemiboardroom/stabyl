import { Link } from "@tanstack/react-router";
import { formatMoney } from "@/lib/format";

export default function AccountBalances({ rows = [], currency = "USD", company }) {
  if (!rows.length) {
    return <p className="px-5 py-10 text-center text-[12.5px] text-muted-foreground">No accounts on the chart yet.</p>;
  }

  return (
    <ul className="grid px-5 py-1 sm:grid-cols-2 sm:gap-x-8">
      {rows.map((row) => (
        <li key={row.account_no} className="border-b border-border/60 last:border-0">
          <Link
            to="/ledger/$accountNo"
            params={{ accountNo: row.account_no }}
            search={{ company }}
            className="flex items-baseline justify-between gap-4 py-2.5 transition-colors hover:text-primary"
          >
            <span className="min-w-0 truncate">
              <span className="font-mono text-[11.5px] tracking-tight">{row.account_no}</span>
              <span className="ml-2 text-[12px] text-muted-foreground">{row.name}</span>
            </span>
            <span className="shrink-0 text-right">
              <span className="font-mono text-[12.5px] tabular">{formatMoney(row.balance, currency)}</span>
              <span className="ml-1.5 font-mono text-[9.5px] uppercase tracking-[0.12em] text-muted-foreground">{row.side}</span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
