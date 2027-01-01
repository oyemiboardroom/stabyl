import { cn } from "@/lib/utils";

// DS card: bg-elevated with a soft 1px border and the resting shadow, 12px corners.
export function Panel({ title, eyebrow, action, children, className, bodyClassName }) {
  return (
    <section className={cn("overflow-hidden rounded-md border border-stroke-soft bg-elevated shadow-xs", className)}>
      {(title || eyebrow || action) && (
        <header className="flex flex-wrap items-end justify-between gap-3 border-b border-stroke-soft px-5 py-4">
          <div>
            {eyebrow && <p className="eyebrow">{eyebrow}</p>}
            {title && <h2 className="mt-0.5 font-display text-body-lg font-semibold">{title}</h2>}
          </div>
          {action}
        </header>
      )}
      <div className={bodyClassName}>{children}</div>
    </section>
  );
}

// One per screen: the DS screen title in Host Grotesk semibold.
export function PageHeader({ eyebrow, title, description, actions }) {
  return (
    <div className="mb-8 flex flex-wrap items-end justify-between gap-5">
      <div className="max-w-[720px]">
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <h1 className="mt-1 font-display text-title-h6 font-semibold sm:text-title-h5">{title}</h1>
        {description && <p className="mt-2 text-body text-fg-secondary">{description}</p>}
      </div>
      {actions && <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 [&>*]:max-w-full">{actions}</div>}
    </div>
  );
}

// Segmented control: a recessed track with the selected option in Stabyl Blue.
export function Tabs({ value, onChange, options }) {
  return (
    <div className="inline-flex flex-wrap gap-0.5 rounded-full bg-surface p-0.5" role="tablist">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            "h-[26px] rounded-full px-3 font-display text-caption font-medium transition-colors",
            value === o.value ? "bg-brand-blue text-fg-on-brand" : "text-fg-secondary hover:bg-neutral hover:text-fg-primary",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Loading({ label = "Loading" }) {
  return <p className="px-5 py-12 text-center text-caption text-fg-secondary">{label}…</p>;
}

export function ErrorNote({ error }) {
  if (!error) return null;
  return <p className="tone-bad rounded-md border px-4 py-3 text-body">{error.message || String(error)}</p>;
}
