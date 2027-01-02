import { Link, useLocation } from "@tanstack/react-router";
import { useAuth } from "@/lib/AuthContext";
import { cn } from "@/lib/utils";
import UserBlock from "@/components/layout/UserBlock";
import { useApi } from "@/lib/useApi";
import { Icon } from "@/components/ui/Icon";
import { Logo } from "@/components/ui/Logo";
import { Chip } from "@/components/ui/Chip";

// Icons are DS names (Line at rest, Fill when selected).
const NAV = [
  { to: "/", label: "Overview", icon: "home" },
  { to: "/transactions", label: "Staging queue", icon: "swap" },
  { to: "/new", label: "New entry", icon: "add", perm: "make" },
  { to: "/trades", label: "OTC tracker", icon: "trade" },
  { to: "/pro", label: "Pro tracker", icon: "activities" },
  { to: "/clients", label: "Clients", icon: "users" },
  { to: "/controls", label: "OTC controls", icon: "shield-check" },
  { to: "/statements", label: "Statements", icon: "document" },
  { to: "/matching", label: "Matching", icon: "links" },
  { to: "/ledger", label: "Balances", icon: "wallet" },
  { to: "/management-accounts", label: "Management accounts", icon: "reports" },
  { to: "/consolidation", label: "Consolidation", icon: "merge" },
  { to: "/tax", label: "Tax", icon: "fee" },
  { to: "/accounts", label: "Accounts & rules", icon: "config" },
  { to: "/settings", label: "Settings", icon: "settings" },
  { to: "/api-reference", label: "Posting API", icon: "terminal" },
  { to: "/users", label: "Users", icon: "user-settings", perm: "users" },
];

export default function SideNav({ onNavigate }) {
  const { pathname } = useLocation();
  const { can } = useAuth();
  const bc = useApi("/stats").data?.bc;
  const live = bc?.mode === "live";

  return (
    <div className="flex h-full flex-col">
      <Link to="/" onClick={onNavigate} className="block px-6 pb-6 pt-7">
        <Logo className="text-[26px]" />
        <span className="mt-1.5 block text-caption text-fg-secondary">General ledger console</span>
      </Link>

      <nav className="flex-1 space-y-0.5 overflow-y-auto px-3">
        {NAV.filter((n) => !n.perm || can(n.perm)).map(({ to, label, icon }) => {
          const active = to === "/" ? pathname === "/" : pathname.startsWith(to);
          return (
            <Link
              key={to}
              to={to}
              onClick={onNavigate}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex items-center gap-3 rounded-sm px-3 py-2 font-display text-body font-medium transition-colors",
                active ? "bg-brand-blue-subtle text-fg-brand" : "text-fg-secondary hover:bg-neutral hover:text-fg-primary",
              )}
            >
              <Icon name={icon} variant={active ? "fill" : "line"} size={18} className="shrink-0" />
              <span>{label}</span>
            </Link>
          );
        })}
      </nav>

      <div className="mx-3 my-3 rounded-md border border-stroke-soft bg-screen px-3 py-3">
        <p className="eyebrow">Target</p>
        <p className="mt-0.5 text-caption text-fg-primary">Dynamics 365 Business Central + MEM</p>
        <div className="mt-2 min-h-[24px]">
          {bc && <Chip tone={live ? "green" : "orange"}>{live ? `Live · ${bc.environment}` : "Simulated sandbox"}</Chip>}
        </div>
      </div>

      <div className="border-t border-stroke-soft px-3 py-4">
        <UserBlock />
      </div>
    </div>
  );
}
