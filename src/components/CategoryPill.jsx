const CATEGORY_STYLE = {
  asset: "border-[hsl(205_35%_38%/0.22)] bg-[rgba(40,96,152,0.08)] text-[hsl(205_38%_34%)]",
  liability: "border-[hsl(38_62%_52%/0.28)] bg-[hsl(38_62%_52%/0.12)] text-[hsl(32_60%_32%)]",
  equity: "border-[rgba(112,70,160,0.25)] bg-[rgba(112,70,160,0.1)] text-[hsl(268_40%_38%)]",
  revenue: "border-[hsl(158_45%_28%/0.22)] bg-[hsl(158_45%_28%/0.10)] text-[hsl(158_52%_21%)]",
  expense: "border-[hsl(2_62%_43%/0.24)] bg-[hsl(2_62%_43%/0.10)] text-[hsl(2_62%_38%)]",
};

export default function CategoryPill({ category }) {
  return (
    <span
      className={`inline-flex border px-2 py-[2px] font-mono text-[9.5px] uppercase tracking-[0.14em] ${
        CATEGORY_STYLE[category] || "border-border bg-secondary text-muted-foreground"
      }`}
    >
      {category}
    </span>
  );
}
