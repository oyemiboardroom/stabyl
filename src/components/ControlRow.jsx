import { CheckCircle2, AlertTriangle, Info, XCircle } from "lucide-react";
import { formatMoney } from "@/lib/format";

// Shared by the Overview panels and the Controls page

export function ControlRow({ name, sub, pass, badge, detail, explain, okLabel = "Matched" }) {
  return (
    <div className="px-5 py-3.5">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[12.5px] tracking-tight">{name}</span>
        {pass ? (
          <span className="inline-flex items-center gap-1 border tone-ok px-1.5 py-[2px] font-mono text-[9.5px] uppercase tracking-[0.12em]">
            <CheckCircle2 className="h-2.5 w-2.5" /> {okLabel}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 border tone-warn px-1.5 py-[2px] font-mono text-[9.5px] uppercase tracking-[0.12em]">
            <AlertTriangle className="h-2.5 w-2.5" /> {badge}
          </span>
        )}
      </div>
      <p className="mt-1 text-[10.5px] text-muted-foreground">{sub}</p>
      {detail && <p className="mt-1 font-mono text-[10.5px] tabular text-muted-foreground">{detail}</p>}
      {explain && <p className="mt-1 text-[10.5px] text-[hsl(32_60%_30%)]">{explain}</p>}
    </div>
  );
}

export function FundsRow({ name, sub, r, currency }) {
  return (
    <div className="px-5 py-3.5">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[12.5px] tracking-tight">{name}</span>
        {r.pass ? (
          <span className="inline-flex items-center gap-1 border tone-ok px-1.5 py-[2px] font-mono text-[9.5px] uppercase tracking-[0.12em]">
            <CheckCircle2 className="h-2.5 w-2.5" /> Matched
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 border tone-warn px-1.5 py-[2px] font-mono text-[9.5px] uppercase tracking-[0.12em]">
            <AlertTriangle className="h-2.5 w-2.5" /> {formatMoney(r.difference, currency)}
          </span>
        )}
      </div>
      <p className="mt-1 text-[10.5px] text-muted-foreground">{sub}</p>
      <p className="mt-1 font-mono text-[10.5px] tabular text-muted-foreground">
        held {formatMoney(r.held, currency)} · owed {formatMoney(r.owed, currency)}
      </p>
      {!r.pass && <p className="mt-1 text-[10.5px] text-[hsl(32_60%_30%)]">{r.explain}</p>}
    </div>
  );
}

const BADGE = {
  pass: ["tone-ok", CheckCircle2, "Pass"],
  fail: ["tone-bad", XCircle, "Fail"],
  alert: ["tone-warn", AlertTriangle, "Alert"],
  info: ["tone-ok", Info, "Info"],
  error: ["tone-bad", XCircle, "Error"],
};
export function StatusBadge({ status, label }) {
  const [tone, Icon, text] = BADGE[status] || BADGE.info;
  return (
    <span className={`inline-flex items-center gap-1 border ${tone} px-1.5 py-[2px] font-mono text-[9.5px] uppercase tracking-[0.12em]`}>
      <Icon className="h-2.5 w-2.5" /> {label || text}
    </span>
  );
}
