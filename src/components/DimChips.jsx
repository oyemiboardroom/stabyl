export default function DimChips({ dims = {}, hide = [] }) {
  const entries = Object.entries(dims).filter(([k]) => !hide.includes(k));
  if (!entries.length) return null;
  return (
    <span className="mt-1 flex flex-wrap gap-1">
      {entries.map(([k, v]) => (
        <span key={k} className="border border-border bg-secondary/60 px-1.5 py-[1px] font-mono text-[9px] uppercase tracking-[0.08em] text-muted-foreground">
          {k}:<span className="text-foreground/80">{v}</span>
        </span>
      ))}
    </span>
  );
}
