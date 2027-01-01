import { CheckCircle2, AlertTriangle, Info, XCircle } from "@/components/ui/icons";
import { formatMoney } from "@/lib/format";

// Shared by the Overview panels and the Controls page

export function ControlRow({ name, sub, pass, badge, detail, explain, okLabel = "Matched" }) {
  return (
    <div className="px-5 py-3.5">
      <div className="flex items-center justify-between gap-3">
        <span className="text-body">{name}</span>
        {pass ? (
          <span className="tag tone-ok text-caption">
            <CheckCircle2 className="h-2.5 w-2.5" /> {okLabel}
          </span>
        ) : (
          <span className="tag tone-warn text-caption">
            <AlertTriangle className="h-2.5 w-2.5" /> {badge}
          </span>
        )}
      </div>
      <p className="mt-1 text-caption text-fg-secondary">{sub}</p>
      {detail && <p className="mt-1 text-caption tabular text-fg-secondary">{detail}</p>}
      {explain && <p className="mt-1 text-caption text-warning-text">{explain}</p>}
    </div>
  );
}

export function FundsRow({ name, sub, r, currency }) {
  return (
    <div className="px-5 py-3.5">
      <div className="flex items-center justify-between gap-3">
        <span className="text-body">{name}</span>
        {r.pass ? (
          <span className="tag tone-ok text-caption">
            <CheckCircle2 className="h-2.5 w-2.5" /> Matched
          </span>
        ) : (
          <span className="tag tone-warn text-caption">
            <AlertTriangle className="h-2.5 w-2.5" /> {formatMoney(r.difference, currency)}
          </span>
        )}
      </div>
      <p className="mt-1 text-caption text-fg-secondary">{sub}</p>
      <p className="mt-1 text-caption tabular text-fg-secondary">
        held {formatMoney(r.held, currency)} · owed {formatMoney(r.owed, currency)}
      </p>
      {!r.pass && <p className="mt-1 text-caption text-warning-text">{r.explain}</p>}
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
    <span className={`tag ${tone}`}>
      <Icon className="h-2.5 w-2.5" /> {label || text}
    </span>
  );
}
