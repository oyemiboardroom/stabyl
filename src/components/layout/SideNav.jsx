import { Link, useLocation } from "@tanstack/react-router";
import { Activity, ArrowLeftRight, BarChart3, Combine, ClipboardCheck, FileText, Link2, Layers, LayoutDashboard, ListChecks, Plus, Receipt, Terminal, UserCog, Users, Wallet } from "lucide-react";
import { useAuth } from "@/lib/AuthContext";
import { cn } from "@/lib/utils";
import UserBlock from "@/components/layout/UserBlock";
import { useApi } from "@/lib/useApi";

const NAV = [
  { to: "/", label: "Overview", icon: LayoutDashboard },
  { to: "/transactions", label: "Staging queue", icon: ArrowLeftRight },
  { to: "/new", label: "New entry", icon: Plus, perm: "make" },
  { to: "/trades", label: "OTC tracker", icon: ListChecks },
  { to: "/pro", label: "Pro tracker", icon: Activity },
  { to: "/clients", label: "Clients", icon: Users },
  { to: "/controls", label: "OTC controls", icon: ClipboardCheck },
  { to: "/statements", label: "Statements", icon: FileText },
  { to: "/matching", label: "Matching", icon: Link2 },
  { to: "/ledger", label: "Balances", icon: Wallet },
  { to: "/management-accounts", label: "Management accounts", icon: BarChart3 },
  { to: "/consolidation", label: "Consolidation", icon: Combine },
  { to: "/tax", label: "Tax", icon: Receipt },
  { to: "/accounts", label: "Accounts & rules", icon: Layers },
  { to: "/api-reference", label: "Posting API", icon: Terminal },
  { to: "/users", label: "Users", icon: UserCog, perm: "users" },
];

export default function SideNav({ onNavigate }) {
  const { pathname } = useLocation();
  const { can } = useAuth();
  const bc = useApi("/stats").data?.bc;
  const live = bc?.mode === "live";

  return (
    <div className="flex h-full flex-col">
      <Link to="/" onClick={onNavigate} className="block px-6 pb-8 pt-7">
        <span className="font-display text-[26px] leading-none tracking-tight">Stabyl</span>
        <span className="mt-2 block font-mono text-[9px] uppercase tracking-[0.3em] text-muted-foreground">General ledger console</span>
      </Link>

      <nav className="flex-1 space-y-0.5 px-3">
        {NAV.filter((n) => !n.perm || can(n.perm)).map(({ to, label, icon: Icon }) => {
          const active = to === "/" ? pathname === "/" : pathname.startsWith(to);
          return (
            <Link
              key={to}
              to={to}
              onClick={onNavigate}
              className={cn(
                "group flex items-center gap-3 rounded-sm px-3 py-2.5 text-[13px] transition-colors",
                active ? "bg-card text-foreground shadow-[inset_0_0_0_1px_hsl(var(--border))]" : "text-muted-foreground hover:bg-card/60 hover:text-foreground",
              )}
            >
              <Icon className={cn("h-[15px] w-[15px] shrink-0", active ? "text-primary" : "opacity-60")} strokeWidth={1.6} />
              <span className="tracking-tight">{label}</span>
              {active && <span className="ml-auto h-1 w-1 rounded-full bg-primary" />}
            </Link>
          );
        })}
      </nav>

      <div className="mx-3 mb-3 rounded-sm border border-dashed border-border px-3 py-2.5">
        <p className="font-mono text-[9px] uppercase tracking-[0.2em] text-muted-foreground">Target</p>
        <p className="mt-1 text-[11.5px] leading-snug text-foreground/80">Dynamics 365 Business Central + MEM</p>
        <p className={cn("mt-0.5 min-h-[14px] font-mono text-[9.5px] uppercase tracking-[0.14em]", live ? "text-primary" : "text-[hsl(32_60%_32%)]")}>
          {bc ? (live ? `Live · ${bc.environment}` : "Simulated sandbox") : ""}
        </p>
      </div>

      <div className="border-t border-border px-3 py-4">
        <UserBlock />
      </div>
    </div>
  );
}
