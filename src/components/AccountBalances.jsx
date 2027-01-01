import { Link } from "@tanstack/react-router";
import { formatMoney } from "@/lib/format";

export default function AccountBalances({ rows = [], currency = "USD", company }) {
  if (!rows.length) {
    return <p className="px-5 py-10 text-center text-body text-fg-secondary">No accounts on the chart yet.</p>;
  }

  return (
    <ul className="grid px-5 py-1 sm:grid-cols-2 sm:gap-x-8">
      {rows.map((row) => (
        <li key={row.account_no} className="border-b border-stroke-soft last:border-0">
          <Link
            to="/ledger/$accountNo"
            params={{ accountNo: row.account_no }}
            search={{ company }}
            className="flex items-baseline justify-between gap-4 py-2.5 transition-colors hover:text-fg-brand"
          >
            <span className="min-w-0 truncate">
              <span className="text-caption">{row.account_no}</span>
              <span className="ml-2 text-caption text-fg-secondary">{row.name}</span>
            </span>
            <span className="shrink-0 text-right">
              <span className="text-body tabular">{formatMoney(row.balance, currency)}</span>
              <span className="ml-1.5 text-caption text-fg-secondary">{row.side}</span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
