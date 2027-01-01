import { cn } from "@/lib/utils";

export default function StatTile({ label, value, meta, tone }) {
  return (
    <div className="px-5 py-6 sm:px-6">
      <p className="eyebrow">{label}</p>
      <p className={cn("mt-3 font-display text-title-h6 font-semibold tabular sm:text-title-h5", tone)}>{value}</p>
      {meta && <p className="mt-2 text-caption text-fg-secondary">{meta}</p>}
    </div>
  );
}
