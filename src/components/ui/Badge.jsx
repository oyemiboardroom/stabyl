import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/Icon";

// Stabyl DS Badge: a 16px pill for counts and short tags ("New", "Beta"). Not for status: use Chip.
const TONES = {
  default: "bg-elevated text-fg-primary",
  "n-green": "bg-brand-green text-fg-on-accent",
  blue: "bg-brand-blue text-fg-on-brand",
  red: "bg-negative text-negative-on-default",
  green: "bg-positive text-positive-on-default",
  amber: "bg-warning text-warning-on-default",
};

export function Badge({ tone = "default", icon, className, children }) {
  return (
    <span className={cn("inline-flex h-4 items-center gap-1 whitespace-nowrap rounded-xl px-1 py-0.5 font-body text-badge font-medium", TONES[tone], className)}>
      {icon && <Icon name={icon} size={12} />}
      {children}
    </span>
  );
}

export default Badge;
