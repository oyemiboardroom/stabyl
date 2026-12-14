import { useEffect, useState } from "react";

export default function Toaster() {
  const [items, setItems] = useState([]);

  useEffect(() => {
    const onToast = (e) => {
      const t = e.detail;
      setItems((s) => [...s, t]);
      setTimeout(() => setItems((s) => s.filter((x) => x.id !== t.id)), 4200);
    };
    window.addEventListener("stabyl:toast", onToast);
    return () => window.removeEventListener("stabyl:toast", onToast);
  }, []);

  return (
    <div className="pointer-events-none fixed bottom-5 right-5 z-[60] flex w-[360px] max-w-[calc(100vw-2.5rem)] flex-col gap-2">
      {items.map((t) => (
        <div key={t.id} className={`pointer-events-auto rounded-sm border bg-card px-4 py-3 text-[12.5px] shadow-lg ${t.tone === "bad" ? "tone-bad" : t.tone === "warn" ? "tone-warn" : "tone-ok"}`}>
          {t.message}
        </div>
      ))}
    </div>
  );
}
