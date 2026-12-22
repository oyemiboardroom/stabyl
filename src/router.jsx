import { createRootRoute, createRoute, createRouter, lazyRouteComponent, Link, Outlet } from "@tanstack/react-router";
import AppShell from "@/components/layout/AppShell";
import { DefaultCatchBoundary } from "@/components/DefaultCatchBoundary";

// Each page is its own bundle, loaded when first opened (or on hover, with preload: intent)
const Overview = lazyRouteComponent(() => import("@/pages/Overview"));
const Transactions = lazyRouteComponent(() => import("@/pages/Transactions"));
const TransactionDetail = lazyRouteComponent(() => import("@/pages/TransactionDetail"));
const NewEntry = lazyRouteComponent(() => import("@/pages/NewEntry"));
const Ledger = lazyRouteComponent(() => import("@/pages/Ledger"));
const AccountHistory = lazyRouteComponent(() => import("@/pages/AccountHistory"));
const TrialBalance = lazyRouteComponent(() => import("@/pages/TrialBalance"));
const ManagementAccounts = lazyRouteComponent(() => import("@/pages/ManagementAccounts"));
const Accounts = lazyRouteComponent(() => import("@/pages/Accounts"));
const ApiReference = lazyRouteComponent(() => import("@/pages/ApiReference"));
const Clients = lazyRouteComponent(() => import("@/pages/Clients"));
const Controls = lazyRouteComponent(() => import("@/pages/Controls"));
const Statements = lazyRouteComponent(() => import("@/pages/Statements"));
const Matching = lazyRouteComponent(() => import("@/pages/Matching"));
const TradeTracker = lazyRouteComponent(() => import("@/pages/TradeTracker"));
const ProTracker = lazyRouteComponent(() => import("@/pages/ProTracker"));
const Users = lazyRouteComponent(() => import("@/pages/Users"));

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
  r("/management-accounts", ManagementAccounts),
  r("/trades", TradeTracker),
  r("/pro", ProTracker),
  r("/clients", Clients),
  r("/controls", Controls),
  r("/statements", Statements),
  r("/matching", Matching),
  r("/accounts", Accounts),
  r("/api-reference", ApiReference),
  r("/users", Users),
]);

export const router = createRouter({ routeTree, defaultPreload: "intent", scrollRestoration: true });
