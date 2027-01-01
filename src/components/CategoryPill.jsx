import { Chip } from "@/components/ui/Chip";

// Account category tags. DS status tones only: the secondary palette is not for UI states.
const CATEGORY_TONE = { asset: "info", liability: "orange", equity: "default", revenue: "green", expense: "red" };
const LABEL = { asset: "Asset", liability: "Liability", equity: "Equity", revenue: "Revenue", expense: "Expense" };

export default function CategoryPill({ category }) {
  return (
    <Chip tone={CATEGORY_TONE[category] || "default"} className="h-5 px-1.5">
      {LABEL[category] || category}
    </Chip>
  );
}
