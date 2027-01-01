import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/Icon";

// Stabyl DS TextButton (link): borderless brand-blue text action. Trailing icon only.
// Set `inline` inside a sentence so the link is always underlined.
const SIZES = { sm: "text-caption", md: "text-body", lg: "text-body-lg" };

export function TextButton({ variant = "primary", size = "md", inline, icon, className, children, ...props }) {
  return (
    <button
      type="button"
      className={cn(
        "link",
        SIZES[size],
        variant === "secondary" && "!text-fg-primary",
        variant === "destructive" && "!text-negative-text",
        inline && "underline underline-offset-[3px]",
        className,
      )}
      {...props}
    >
      <span>{children}</span>
      {icon && <Icon name={icon} size={16} />}
    </button>
  );
}

export default TextButton;
