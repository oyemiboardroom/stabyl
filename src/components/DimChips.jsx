export default function DimChips({ dims = {}, hide = [] }) {
  const entries = Object.entries(dims).filter(([k]) => !hide.includes(k));
  if (!entries.length) return null;
  return (
    <span className="mt-1 flex flex-wrap gap-1">
      {entries.map(([k, v]) => (
        <span key={k} className="tag border-stroke-mild bg-screen text-caption text-fg-secondary">
          {k}:<span className="text-fg-secondary">{v}</span>
        </span>
      ))}
    </span>
  );
}
