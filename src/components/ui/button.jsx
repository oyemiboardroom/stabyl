import { cloneElement, isValidElement } from "react";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/Icon";

// Stabyl DS Button: pill-shaped, five variants, three sizes. The console defaults to Small (30px).
// primary: the one main action on a screen. secondary: alternatives. tertiary: functional actions and icon buttons.
// destructive / destructive-secondary: confirming destructive actions.
const LEGACY = { default: "primary", outline: "tertiary", neutral: "tertiary" };
const SIZES = { sm: "", md: "btn-md", lg: "btn-lg" };
const ICON_PX = { sm: 16, md: 16, lg: 20 };

export function Button({ variant = "primary", size = "sm", icon, iconPosition = "leading", fullWidth, asChild, className, children, ...props }) {
  const v = LEGACY[variant] || variant;
  const only = iconPosition === "only";
  const cls = cn("btn", `btn-${v}`, SIZES[size], only && (size === "sm" ? "btn-icon" : "aspect-square px-0"), fullWidth && "w-full", className);
  const glyph = icon ? <Icon name={icon} size={ICON_PX[size]} /> : null;
  if (asChild && isValidElement(children)) return cloneElement(children, { className: cn(cls, children.props.className) });
  return (
    <button type="button" className={cls} {...props}>
      {iconPosition === "leading" && glyph}
      {only ? glyph : children}
      {iconPosition === "trailing" && glyph}
    </button>
  );
}

export default Button;
