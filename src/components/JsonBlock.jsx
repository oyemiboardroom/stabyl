import { useState } from "react";

// Code panel: rendered in the DS dark theme so it sits as a charcoal block on the light console.
export default function JsonBlock({ title, value, maxHeight = 340 }) {
  const [copied, setCopied] = useState(false);
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);

  async function copy() {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  }

  return (
    <div data-theme="dark" className="overflow-hidden rounded-md border border-stroke-soft bg-screen">
      <div className="flex items-center justify-between border-b border-stroke-mild px-3 py-2">
        <span className="text-caption text-fg-secondary">{title}</span>
        <button type="button" onClick={copy} className="link text-caption">
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre style={{ maxHeight }} className="code overflow-auto px-3 py-3 text-fg-primary">{text}</pre>
    </div>
  );
}
