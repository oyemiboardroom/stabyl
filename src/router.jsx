import { createRootRoute, createRoute, createRouter, Link, Outlet } from "@tanstack/react-router";
import AppShell from "@/components/layout/AppShell";
import { DefaultCatchBoundary } from "@/components/DefaultCatchBoundary";
import Overview from "@/pages/Overview";
import Transactions from "@/pages/Transactions";
import TransactionDetail from "@/pages/TransactionDetail";
import NewEntry from "@/pages/NewEntry";
import Ledger from "@/pages/Ledger";
import AccountHistory from "@/pages/AccountHistory";
import TrialBalance from "@/pages/TrialBalance";
import Accounts from "@/pages/Accounts";
import ApiReference from "@/pages/ApiReference";
import Clients from "@/pages/Clients";
import Controls from "@/pages/Controls";
import Statements from "@/pages/Statements";
import Matching from "@/pages/Matching";
import TradeTracker from "@/pages/TradeTracker";

function NotFound() {
  return (
    <div className="py-24 text-center">
      <p className="eyebrow">404</p>
      <p className="mt-3 font-display text-3xl">Nothing posted here.</p>
      <Link to="/" className="mt-6 inline-block font-mono text-[11px] uppercase tracking-[0.16em] text-primary">
        Back to overview
      </Link>
    </div>
  );
}

const rootRoute = createRootRoute({
  component: () => (
    <AppShell>
      <Outlet />
    </AppShell>
  ),
  notFoundComponent: NotFound,
  errorComponent: DefaultCatchBoundary,
});

const r = (path, component) => createRoute({ getParentRoute: () => rootRoute, path, component });

const routeTree = rootRoute.addChildren([
  r("/", Overview),
  r("/transactions", Transactions),
  r("/transactions/$transactionId", TransactionDetail),
  r("/new", NewEntry),
  r("/ledger", Ledger),
  r("/ledger/$accountNo", AccountHistory),
  r("/trial-balance", TrialBalance),
  r("/trades", TradeTracker),
  r("/clients", Clients),
  r("/controls", Controls),
  r("/statements", Statements),
  r("/matching", Matching),
  r("/accounts", Accounts),
  r("/api-reference", ApiReference),
]);

export const router = createRouter({ routeTree, defaultPreload: "intent", scrollRestoration: true });
