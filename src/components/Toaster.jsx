import { useEffect, useState } from "react";
import { Icon } from "@/components/ui/Icon";

// DS toasts are small inverse surfaces. In the light theme the inverse surface is the dark-theme charcoal, so each
// toast renders in the dark theme (data-theme="dark"): its screen colour is that charcoal and its status colours are
// the bright dark-mode ones that read on it.
const TONE = {
  ok: { icon: "checkbox-circle", color: "text-positive-text" },
  warn: { icon: "alert", color: "text-warning-text" },
  bad: { icon: "close-circle", color: "text-negative-text" },
};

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
    <div className="pointer-events-none fixed bottom-5 right-5 z-[60] flex w-[360px] max-w-[calc(100vw-2.5rem)] flex-col gap-2" role="status" aria-live="polite">
      {items.map((t) => {
        const tone = TONE[t.tone] || TONE.ok;
        return (
          <div key={t.id} data-theme="dark" className="pointer-events-auto flex items-start gap-2.5 rounded-md bg-screen px-4 py-3 text-body text-fg-primary shadow-lg">
            <Icon name={tone.icon} variant="fill" size={18} className={`mt-px shrink-0 ${tone.color}`} />
            <span>{t.message}</span>
          </div>
        );
      })}
    </div>
  );
}
