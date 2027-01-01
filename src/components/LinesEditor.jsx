import { Plus, Trash2 } from "@/components/ui/icons";
import { isBalanced, lineTotals } from "@/lib/journal";
import { formatMoney } from "@/lib/format";
import AmountInput from "@/components/AmountInput";

const CELL = "h-8 w-full rounded-sm border border-stroke-mild bg-screen px-2 text-caption outline-none focus:border-stroke-focus";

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
        <table className="w-full min-w-[620px] border-collapse text-caption">
          <thead>
            <tr className="border-y border-stroke-mild bg-screen text-left">
              <th className="px-3 py-2 text-caption font-normal text-fg-secondary">Account</th>
              <th className="px-3 py-2 text-caption font-normal text-fg-secondary">Narration</th>
              <th className="px-3 py-2 text-right text-caption font-normal text-fg-secondary">Debit</th>
              <th className="px-3 py-2 text-right text-caption font-normal text-fg-secondary">Credit</th>
              <th className="w-8 px-2 py-2" />
            </tr>
          </thead>
          <tbody>
            {lines.map((line, index) => (
              <tr key={index} className="border-b border-stroke-soft align-middle last:border-0">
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
                  <AmountInput value={line.debit || ""} onChange={(v) => update(index, { debit: toAmount(v), credit: 0 })} placeholder="0" className={CELL} />
                </td>
                <td className="px-3 py-2">
                  <AmountInput value={line.credit || ""} onChange={(v) => update(index, { credit: toAmount(v), debit: 0 })} placeholder="0" className={CELL} />
                </td>
                <td className="px-2 py-2 text-center">
                  <button
                    type="button"
                    onClick={() => remove(index)}
                    disabled={lines.length <= 2}
                    aria-label="Remove line"
                    className="rounded-sm p-1 text-fg-secondary transition-colors hover:text-negative-text disabled:opacity-30"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-stroke-mild bg-screen">
              <td colSpan={2} className="px-3 py-2 text-caption text-fg-secondary">
                Totals
              </td>
              <td className="px-3 py-2 text-right text-caption font-medium tabular">{formatMoney(debits, currency)}</td>
              <td className="px-3 py-2 text-right text-caption font-medium tabular">{formatMoney(credits, currency)}</td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="flex items-center justify-between gap-4 px-3 py-3">
        <button
          type="button"
          onClick={add}
          className="inline-flex items-center gap-1.5 rounded-sm border border-stroke-mild px-2.5 py-1.5 text-caption text-fg-secondary transition-colors hover:text-fg-primary"
        >
          <Plus className="h-3 w-3" />
          Add line
        </button>
        <span className={balanced ? " text-caption   text-positive-text" : " text-caption   text-negative-text"}>
          {balanced ? "Balanced" : "Out of balance"}
        </span>
      </div>
    </div>
  );
}
