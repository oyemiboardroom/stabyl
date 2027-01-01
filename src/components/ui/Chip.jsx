import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/Icon";

// Stabyl DS Chip: a pill for statuses and filters. Always pair the colour with a word.
// green settled/completed, orange pending, red failed/rejected, info processing; default/highlight for filters.
// size "md" is the DS 36px chip; "sm" (24px) is the console's dense variant for table cells.
const TONES = {
  default: "tone-neutral",
  highlight: "bg-elevated border-stroke-soft text-fg-brand",
  info: "tone-info",
  green: "tone-ok",
  red: "tone-bad",
  orange: "tone-warn",
  disabled: "bg-subtle border-transparent text-fg-disabled",
};

export function Chip({ tone = "default", size = "sm", leadingIcon, trailingIcon, className, children }) {
  const px = size === "md" ? 18 : 14;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center whitespace-nowrap rounded-xl border font-display font-medium",
        size === "md" ? "h-9 gap-2 px-3 text-body" : "h-6 gap-1 px-2 text-caption",
        TONES[tone] || TONES.default,
        className,
      )}
    >
      {leadingIcon && <Icon name={leadingIcon} size={px} />}
      {children}
      {trailingIcon && <Icon name={trailingIcon} size={px} />}
    </span>
  );
}

export default Chip;
