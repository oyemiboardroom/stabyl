import { useState } from "react";
import AmountInput from "@/components/AmountInput";
import { Link } from "@tanstack/react-router";
import { Check, Pencil, X } from "@/components/ui/icons";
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
    <tr className="border-b border-stroke-soft last:border-0">
      <td className="px-4 py-3">
        <span className="text-caption">{row.account_no}</span>
        <span className="mt-0.5 block text-caption text-fg-secondary">
          {row.name}
          {row.currency && row.currency !== currency ? <span className="ml-1.5 text-caption text-fg-brand">{row.currency}</span> : null}
        </span>
      </td>
      <td className="hidden px-4 py-3 sm:table-cell">
        <CategoryPill category={row.category} />
      </td>
      <td className="px-4 py-3 text-right">
        {editing ? (
          <span className="inline-flex items-center gap-1">
            <AmountInput
              value={value}
              onChange={setValue}
              signed
              autoFocus
              className="h-7 w-28 rounded-sm border border-stroke-mild bg-screen px-2 text-caption outline-none focus:border-stroke-focus"
            />
            <button type="button" onClick={save} disabled={busy} aria-label="Save opening balance" className="rounded-sm p-1 text-fg-brand transition-opacity hover:opacity-70 disabled:opacity-40">
              <Check className="h-3.5 w-3.5" />
            </button>
            <button type="button" onClick={() => setEditing(false)} aria-label="Cancel" className="rounded-sm p-1 text-fg-secondary transition-colors hover:text-fg-primary">
              <X className="h-3.5 w-3.5" />
            </button>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-caption tabular">
            {formatMoney(row.opening_balance, currency)}
            <button
              type="button"
              onClick={() => {
                setValue(String(row.opening_balance ?? 0));
                setEditing(true);
              }}
              aria-label={`Edit opening balance for ${row.account_no}`}
              className="rounded-sm p-1 text-fg-secondary transition-colors hover:text-fg-primary"
            >
              <Pencil className="h-3 w-3" />
            </button>
          </span>
        )}
      </td>
      <td className="hidden px-4 py-3 text-right text-caption tabular text-fg-secondary md:table-cell">
        {row.movement >= 0 ? "+" : "−"}
        {formatMoney(Math.abs(row.movement), currency)}
      </td>
      <td className="hidden px-4 py-3 text-right text-caption tabular md:table-cell">
        {row.pending ? `${row.pending > 0 ? "+" : "−"}${formatMoney(Math.abs(row.pending), currency)}` : <span className="text-fg-tertiary">—</span>}
      </td>
      <td className="px-4 py-3 text-right">
        <span className="text-caption font-medium tabular">{formatMoney(row.balance, currency)}</span>
        <span className="ml-1.5 text-caption text-fg-secondary">{row.side}</span>
      </td>
      <td className="px-4 py-3 text-right">
        <Link
          to="/ledger/$accountNo"
          params={{ accountNo: row.account_no }}
          search={{ company }}
          className="link text-caption"
        >
          History
        </Link>
      </td>
    </tr>
  );
}
