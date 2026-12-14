import { cn } from "@/lib/utils";

export default function StatTile({ label, value, meta, tone }) {
  return (
    <div className="px-5 py-6 sm:px-6">
      <p className="eyebrow">{label}</p>
      <p className={cn("mt-3.5 font-display text-[30px] leading-none tracking-tight tabular sm:text-[34px]", tone)}>{value}</p>
      {meta && <p className="mt-2.5 text-[11.5px] leading-snug text-muted-foreground">{meta}</p>}
    </div>
  );
}
