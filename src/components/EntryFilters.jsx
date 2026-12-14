import { PRODUCTS, STATUS_META } from "@/lib/products";
import { formatMoney, formatNumber } from "@/lib/format";

const FIELD = "h-9 rounded-sm border border-input bg-card px-2.5 text-[12px] outline-none transition-colors focus:border-primary";
export const EMPTY_FILTERS = { search: "", product: "all", status: "all", accountNo: "all", dateFrom: "", dateTo: "" };

export default function EntryFilters({ filters, accounts = [], onChange, totals, total }) {
  const set = (patch) => onChange({ ...filters, ...patch });
  const active = filters.product !== "all" || filters.status !== "all" || filters.accountNo !== "all" || filters.dateFrom || filters.dateTo || filters.search;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2.5">
        <input value={filters.search} onChange={(event) => set({ search: event.target.value })} placeholder="Search reference, counterparty or narration" className={`${FIELD} w-full max-w-[300px]`} />
        <select value={filters.product} onChange={(event) => set({ product: event.target.value })} className={FIELD} aria-label="Product">
          <option value="all">All products</option>
          {PRODUCTS.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
        <select value={filters.accountNo} onChange={(event) => set({ accountNo: event.target.value })} className={`${FIELD} max-w-[220px]`} aria-label="Account">
          <option value="all">All accounts</option>
          {accounts.map((account) => (
            <option key={account.no} value={account.no}>
              {account.no} · {account.name}
            </option>
          ))}
        </select>
        <select value={filters.status} onChange={(event) => set({ status: event.target.value })} className={FIELD} aria-label="Status">
          <option value="all">Any status</option>
          {Object.entries(STATUS_META).map(([value, meta]) => (
            <option key={value} value={value}>
              {meta.label}
            </option>
          ))}
        </select>
        <span className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
          <input type="date" value={filters.dateFrom} onChange={(event) => set({ dateFrom: event.target.value })} className={FIELD} aria-label="From date" />
          <span>to</span>
          <input type="date" value={filters.dateTo} onChange={(event) => set({ dateTo: event.target.value })} className={FIELD} aria-label="To date" />
        </span>
        {active ? (
          <button type="button" onClick={() => onChange(EMPTY_FILTERS)} className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
            Clear
          </button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
        <span>{formatNumber(total)} journals</span>
        <span>Lines Dr {formatMoney(totals?.debits || 0, "USD")} (LCY mixed)</span>
        <span>Value ≈ {formatMoney(totals?.value || 0, "USD")}</span>
      </div>
    </div>
  );
}
