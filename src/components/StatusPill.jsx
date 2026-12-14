import { AlertTriangle, Ban, CheckCircle2, CircleDashed, Clock, NotebookPen } from "lucide-react";
import { cn } from "@/lib/utils";
import { STATUS_META } from "@/lib/products";

const ICONS = {
  posted: CheckCircle2,
  queued: Clock,
  draft: CircleDashed,
  failed: AlertTriangle,
  rejected: Ban,
  recorded: NotebookPen,
};

export default function StatusPill({ status, className }) {
  const meta = STATUS_META[status] || STATUS_META.draft;
  const Icon = ICONS[status] || CircleDashed;

  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap border px-2 py-[3px] font-mono text-[10px] uppercase tracking-[0.14em]", meta.className, className)}>
      <Icon className="h-2.5 w-2.5" strokeWidth={2.4} />
      {meta.label}
    </span>
  );
}
