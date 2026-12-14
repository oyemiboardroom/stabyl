import { Check } from "lucide-react";
import { formatMoney } from "@/lib/format";

export default function BalanceCheck({ debits, credits, currency = "NGN", note, title = "Double-entry check" }) {
  const difference = Number(debits) - Number(credits);
  const balanced = Math.abs(difference) < 0.005;

  return (
    <div className="rounded-lg border border-border bg-card p-5 sm:p-6">
      <div className="flex items-center justify-between">
        <p className="eyebrow">{title}</p>
        <span className={`inline-flex items-center gap-1.5 border px-2 py-[3px] font-mono text-[10px] uppercase tracking-[0.14em] ${balanced ? "tone-ok" : "tone-bad"}`}>
          {balanced && <Check className="h-2.5 w-2.5" strokeWidth={2.5} />}
          {balanced ? "Balanced" : "Out of balance"}
        </span>
      </div>

      <dl className="mt-5 space-y-2.5">
        <div className="flex items-baseline justify-between gap-4 border-b border-border/70 pb-2.5">
          <dt className="text-[12.5px] text-muted-foreground">Total debits</dt>
          <dd className="font-mono text-[12.5px] tabular">{formatMoney(debits, currency)}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-4 border-b border-border/70 pb-2.5">
          <dt className="text-[12.5px] text-muted-foreground">Total credits</dt>
          <dd className="font-mono text-[12.5px] tabular">{formatMoney(credits, currency)}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-4">
          <dt className="text-[12.5px] text-muted-foreground">Difference</dt>
          <dd className="font-mono text-[12.5px] tabular">{formatMoney(difference, currency)}</dd>
        </div>
      </dl>

      {note && <p className="mt-4 text-[11.5px] leading-relaxed text-muted-foreground">{note}</p>}
    </div>
  );
}
