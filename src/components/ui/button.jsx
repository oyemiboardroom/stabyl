import { cloneElement, isValidElement } from "react";
import { cn } from "@/lib/utils";

const VARIANTS = { default: "btn-primary", outline: "btn-ghost", destructive: "btn-danger" };

export function Button({ variant = "default", asChild, className, children, ...props }) {
  const cls = cn("btn", VARIANTS[variant] || VARIANTS.default, className);
  if (asChild && isValidElement(children)) return cloneElement(children, { className: cn(cls, children.props.className) });
  return (
    <button type="button" className={cls} {...props}>
      {children}
    </button>
  );
}
