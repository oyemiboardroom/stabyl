import { useId } from "react";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/Icon";

// Stabyl DS InputField: visible label, optional suffix (currency code), trailing icon, hint and error.
// Small (36px) is the console default; Large is 48px. The placeholder is a hint, never the label.
export function InputField({ label, hint, error, size = "sm", suffix, trailingIcon, className, id, ...props }) {
  const auto = useId();
  const inputId = id || auto;
  const msgId = `${inputId}-msg`;
  const message = typeof error === "string" ? error : hint;
  const lg = size === "lg";
  return (
    <div className={cn("flex w-full flex-col gap-1", className)}>
      {label && (
        <label htmlFor={inputId} className={cn("font-medium text-fg-primary", lg ? "text-body" : "text-caption")}>
          {label}
        </label>
      )}
      <div
        className={cn(
          "flex items-center gap-2 border bg-elevated transition-colors hover:border-stroke-strong",
          "focus-within:border-stroke-focus focus-within:shadow-[inset_0_0_0_1px_var(--stroke-focus)]",
          lg ? "h-12 rounded-md px-4 text-body-lg" : "h-9 rounded-sm px-3 text-body",
          error ? "border-negative-text shadow-[inset_0_0_0_1px_var(--sentiment-negative-text)]" : "border-stroke-mild",
          props.disabled && "bg-subtle",
        )}
      >
        <input
          id={inputId}
          aria-invalid={error ? true : undefined}
          aria-describedby={message ? msgId : undefined}
          className="min-w-0 flex-1 bg-transparent text-fg-primary outline-none placeholder:text-fg-placeholder disabled:cursor-not-allowed disabled:text-fg-disabled"
          {...props}
        />
        {suffix && <span className="text-fg-tertiary">{suffix}</span>}
        {trailingIcon && <Icon name={trailingIcon} size={20} className="text-fg-primary" />}
      </div>
      {message && (
        <p id={msgId} className={cn(lg ? "text-body" : "text-caption", error ? "text-fg-error" : "text-fg-secondary")}>
          {message}
        </p>
      )}
    </div>
  );
}

export default InputField;
