import { cn } from "@/lib/utils";

export function Panel({ title, eyebrow, action, children, className, bodyClassName }) {
  return (
    <section className={cn("overflow-hidden rounded-lg border border-border bg-card", className)}>
      {(title || eyebrow || action) && (
        <header className="flex flex-wrap items-end justify-between gap-3 border-b border-border px-5 py-4">
          <div>
            {eyebrow && <p className="eyebrow">{eyebrow}</p>}
            {title && <h2 className="mt-1 text-[14px] font-medium tracking-tight">{title}</h2>}
          </div>
          {action}
        </header>
      )}
      <div className={bodyClassName}>{children}</div>
    </section>
  );
}

export function PageHeader({ eyebrow, title, description, actions }) {
  return (
    <div className="mb-8 flex flex-wrap items-end justify-between gap-5">
      <div className="max-w-[720px]">
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <h1 className="mt-2.5 font-display text-[38px] leading-[1.05] tracking-tight sm:text-[44px]">{title}</h1>
        {description && <p className="mt-3 text-[13.5px] leading-relaxed text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Tabs({ value, onChange, options }) {
  return (
    <div className="inline-flex flex-wrap gap-0.5 rounded-sm border border-border bg-card p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          onClick={() => onChange(o.value)}
          className={cn(
            "rounded-[3px] px-3 py-1.5 text-[12px] tracking-tight transition-colors",
            value === o.value ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Loading({ label = "Loading" }) {
  return <p className="px-5 py-12 text-center font-mono text-[10px] uppercase tracking-[0.2em] text-muted-foreground">{label}…</p>;
}

export function ErrorNote({ error }) {
  if (!error) return null;
  return <p className="rounded-sm border tone-bad px-4 py-3 text-[12.5px]">{error.message || String(error)}</p>;
}
