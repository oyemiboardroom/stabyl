import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Check, Pencil, X } from "lucide-react";
import { formatMoney } from "@/lib/format";
import CategoryPill from "@/components/CategoryPill";

export default function BalanceRow({ row, onSave, currency = "USD", company }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(String(row.opening_balance ?? 0));
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    await onSave(row.account_no, Number(value) || 0);
    setBusy(false);
    setEditing(false);
  }

  return (
    <tr className="border-b border-border/60 last:border-0">
      <td className="px-4 py-3">
        <span className="font-mono text-[11.5px] tracking-tight">{row.account_no}</span>
        <span className="mt-0.5 block text-[12px] text-muted-foreground">
          {row.name}
          {row.currency && row.currency !== currency ? <span className="ml-1.5 font-mono text-[9.5px] uppercase text-primary">{row.currency}</span> : null}
        </span>
      </td>
      <td className="hidden px-4 py-3 sm:table-cell">
        <CategoryPill category={row.category} />
      </td>
      <td className="px-4 py-3 text-right">
        {editing ? (
          <span className="inline-flex items-center gap-1">
            <input
              value={value}
              onChange={(event) => setValue(event.target.value.replace(/[^0-9.-]/g, ""))}
              inputMode="decimal"
              autoFocus
              className="h-7 w-28 rounded-sm border border-input bg-background px-2 text-right font-mono text-[11.5px] tabular outline-none focus:border-primary"
            />
            <button type="button" onClick={save} disabled={busy} aria-label="Save opening balance" className="rounded-sm p-1 text-primary transition-opacity hover:opacity-70 disabled:opacity-40">
              <Check className="h-3.5 w-3.5" strokeWidth={2} />
            </button>
            <button type="button" onClick={() => setEditing(false)} aria-label="Cancel" className="rounded-sm p-1 text-muted-foreground transition-colors hover:text-foreground">
              <X className="h-3.5 w-3.5" strokeWidth={2} />
            </button>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 font-mono text-[11.5px] tabular">
            {formatMoney(row.opening_balance, currency)}
            <button
              type="button"
              onClick={() => {
                setValue(String(row.opening_balance ?? 0));
                setEditing(true);
              }}
              aria-label={`Edit opening balance for ${row.account_no}`}
              className="rounded-sm p-1 text-muted-foreground transition-colors hover:text-foreground"
            >
              <Pencil className="h-3 w-3" strokeWidth={1.8} />
            </button>
          </span>
        )}
      </td>
      <td className="hidden px-4 py-3 text-right font-mono text-[11.5px] tabular text-muted-foreground md:table-cell">
        {row.movement >= 0 ? "+" : "−"}
        {formatMoney(Math.abs(row.movement), currency)}
      </td>
      <td className="hidden px-4 py-3 text-right font-mono text-[11.5px] tabular md:table-cell">
        {row.pending ? `${row.pending > 0 ? "+" : "−"}${formatMoney(Math.abs(row.pending), currency)}` : <span className="text-muted-foreground/50">—</span>}
      </td>
      <td className="px-4 py-3 text-right">
        <span className="font-mono text-[12px] font-medium tabular">{formatMoney(row.balance, currency)}</span>
        <span className="ml-1.5 font-mono text-[9.5px] uppercase tracking-[0.12em] text-muted-foreground">{row.side}</span>
      </td>
      <td className="px-4 py-3 text-right">
        <Link
          to="/ledger/$accountNo"
          params={{ accountNo: row.account_no }}
          search={{ company }}
          className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground transition-colors hover:text-foreground"
        >
          History
        </Link>
      </td>
    </tr>
  );
}
