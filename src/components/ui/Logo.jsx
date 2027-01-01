import { cn } from "@/lib/utils";

// Stand-in for the Stabyl logo. The official SVGs (stabyl-logo-main / -mono-white) sit in the DS artifact's
// asset store, which this repo could not copy from; replace this wordmark with them when they are exported.
// tone "main": Stabyl Blue on light surfaces. tone "white": on brand blue or inverse surfaces.
export function Logo({ tone = "main", className }) {
  return (
    <span
      className={cn("font-display font-bold lowercase leading-none tracking-[-0.02em]", tone === "white" ? "text-fg-on-brand" : "text-fg-brand", className)}
      aria-label="Stabyl"
    >
      stabyl
    </span>
  );
}

export default Logo;
