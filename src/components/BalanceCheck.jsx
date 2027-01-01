import { Check } from "@/components/ui/icons";
import { formatMoney } from "@/lib/format";

export default function BalanceCheck({ debits, credits, currency = "NGN", note, title = "Double-entry check" }) {
  const difference = Number(debits) - Number(credits);
  const balanced = Math.abs(difference) < 0.005;

  return (
    <div className="rounded-lg border border-stroke-mild bg-elevated p-5 sm:p-6">
      <div className="flex items-center justify-between">
        <p className="eyebrow">{title}</p>
        <span className={`tag ${balanced ? "tone-ok" : "tone-bad"}`}>
          {balanced && <Check className="h-2.5 w-2.5" />}
          {balanced ? "Balanced" : "Out of balance"}
        </span>
      </div>

      <dl className="mt-5 space-y-2.5">
        <div className="flex items-baseline justify-between gap-4 border-b border-stroke-soft pb-2.5">
          <dt className="text-body text-fg-secondary">Total debits</dt>
          <dd className="text-body tabular">{formatMoney(debits, currency)}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-4 border-b border-stroke-soft pb-2.5">
          <dt className="text-body text-fg-secondary">Total credits</dt>
          <dd className="text-body tabular">{formatMoney(credits, currency)}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-4">
          <dt className="text-body text-fg-secondary">Difference</dt>
          <dd className="text-body tabular">{formatMoney(difference, currency)}</dd>
        </div>
      </dl>

      {note && <p className="mt-4 text-caption leading-relaxed text-fg-secondary">{note}</p>}
    </div>
  );
}
