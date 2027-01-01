import { STATUS_META } from "@/lib/products";
import { Chip } from "@/components/ui/Chip";

export default function StatusPill({ status, className }) {
  const meta = STATUS_META[status] || STATUS_META.draft;
  return (
    <Chip tone={meta.tone} leadingIcon={meta.icon} className={className}>
      {meta.label}
    </Chip>
  );
}
