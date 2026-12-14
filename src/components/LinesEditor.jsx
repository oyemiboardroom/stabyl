import { Plus, Trash2 } from "lucide-react";
import { isBalanced, lineTotals } from "@/lib/journal";
import { formatMoney } from "@/lib/format";

const CELL = "h-8 w-full rounded-sm border border-input bg-background px-2 text-[12px] outline-none focus:border-primary";

function toAmount(value) {
  const cleaned = String(value).replace(/[^0-9.]/g, "");
  return cleaned === "" ? 0 : Number(cleaned);
}

export default function LinesEditor({ lines = [], accounts = [], currency = "NGN", onChange }) {
  const { debits, credits } = lineTotals(lines);
  const balanced = isBalanced(lines) && debits > 0;

  const update = (index, patch) => onChange(lines.map((line, i) => (i === index ? { ...line, ...patch } : line)));
  const remove = (index) => onChange(lines.filter((_, i) => i !== index));
  const add = () => onChange([...lines, { account_no: "", account_name: "", description: "", debit: 0, credit: 0 }]);

  function pickAccount(index, accountNo) {
    const account = accounts.find((item) => item.account_no === accountNo);
    update(index, { account_no: accountNo, account_name: account?.name || "" });
  }

  return (
    <div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[620px] border-collapse text-[12px]">
          <thead>
            <tr className="border-y border-border bg-secondary/40 text-left">
              <th className="px-3 py-2 font-mono text-[10px] font-normal uppercase tracking-[0.16em] text-muted-foreground">Account</th>
              <th className="px-3 py-2 font-mono text-[10px] font-normal uppercase tracking-[0.16em] text-muted-foreground">Narration</th>
              <th className="px-3 py-2 text-right font-mono text-[10px] font-normal uppercase tracking-[0.16em] text-muted-foreground">Debit</th>
              <th className="px-3 py-2 text-right font-mono text-[10px] font-normal uppercase tracking-[0.16em] text-muted-foreground">Credit</th>
              <th className="w-8 px-2 py-2" />
            </tr>
          </thead>
          <tbody>
            {lines.map((line, index) => (
              <tr key={index} className="border-b border-border/60 align-middle last:border-0">
                <td className="px-3 py-2">
                  <select value={line.account_no} onChange={(event) => pickAccount(index, event.target.value)} className={CELL}>
                    <option value="">Select account</option>
                    {accounts.map((account) => (
                      <option key={account.account_no} value={account.account_no}>
                        {account.account_no} · {account.name}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="px-3 py-2">
                  <input value={line.description || ""} onChange={(event) => update(index, { description: event.target.value })} placeholder="Line narration" className={CELL} />
                </td>
                <td className="px-3 py-2">
                  <input
                    value={line.debit || ""}
                    onChange={(event) => update(index, { debit: toAmount(event.target.value), credit: 0 })}
                    inputMode="decimal"
                    placeholder="0"
                    className={`${CELL} text-right font-mono tabular`}
                  />
                </td>
                <td className="px-3 py-2">
                  <input
                    value={line.credit || ""}
                    onChange={(event) => update(index, { credit: toAmount(event.target.value), debit: 0 })}
                    inputMode="decimal"
                    placeholder="0"
                    className={`${CELL} text-right font-mono tabular`}
                  />
                </td>
                <td className="px-2 py-2 text-center">
                  <button
                    type="button"
                    onClick={() => remove(index)}
                    disabled={lines.length <= 2}
                    aria-label="Remove line"
                    className="rounded-sm p-1 text-muted-foreground transition-colors hover:text-destructive disabled:opacity-30"
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-border bg-secondary/30">
              <td colSpan={2} className="px-3 py-2 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
                Totals
              </td>
              <td className="px-3 py-2 text-right font-mono text-[12px] font-medium tabular">{formatMoney(debits, currency)}</td>
              <td className="px-3 py-2 text-right font-mono text-[12px] font-medium tabular">{formatMoney(credits, currency)}</td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="flex items-center justify-between gap-4 px-3 py-3">
        <button
          type="button"
          onClick={add}
          className="inline-flex items-center gap-1.5 rounded-sm border border-border px-2.5 py-1.5 text-[11.5px] text-muted-foreground transition-colors hover:text-foreground"
        >
          <Plus className="h-3 w-3" strokeWidth={2} />
          Add line
        </button>
        <span className={balanced ? "font-mono text-[10px] uppercase tracking-[0.14em] text-[hsl(158_52%_25%)]" : "font-mono text-[10px] uppercase tracking-[0.14em] text-destructive"}>
          {balanced ? "Balanced" : "Out of balance"}
        </span>
      </div>
    </div>
  );
}
