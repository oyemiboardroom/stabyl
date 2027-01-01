import { formatMoney } from "@/lib/format";

export default function ProductMix({ rows }) {
  const max = Math.max(...rows.map((r) => r.count), 1);

  return (
    <div className="space-y-5">
      {rows.map((row) => (
        <div key={row.label}>
          <div className="flex items-baseline justify-between gap-4">
            <span className="text-body">{row.label}</span>
            <span className="text-caption tabular text-fg-secondary">
              {row.count} · {formatMoney(row.value, row.currency)}
            </span>
          </div>
          <div className="mt-2 h-[3px] w-full overflow-hidden bg-surface">
            <div className="h-full bg-brand-blue" style={{ width: `${Math.round((row.count / max) * 100)}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}
