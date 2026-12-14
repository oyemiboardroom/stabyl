import { useState } from "react";

export default function JsonBlock({ title, value, maxHeight = 340 }) {
  const [copied, setCopied] = useState(false);
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);

  async function copy() {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  }

  return (
    <div className="overflow-hidden rounded-sm border border-border bg-[#111713]">
      <div className="flex items-center justify-between border-b border-white/10 px-3 py-2">
        <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-white/45">{title}</span>
        <button type="button" onClick={copy} className="font-mono text-[10px] uppercase tracking-[0.14em] text-white/50 transition-colors hover:text-white/90">
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre style={{ maxHeight }} className="overflow-auto px-3 py-3 font-mono text-[11px] leading-relaxed text-[#d7e4dd]">{text}</pre>
    </div>
  );
}
