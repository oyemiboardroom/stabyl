import { createRootRoute, createRoute, createRouter, lazyRouteComponent, Link, Outlet, redirect } from "@tanstack/react-router";
import AppShell from "@/components/layout/AppShell";
import { DefaultCatchBoundary } from "@/components/DefaultCatchBoundary";

// Each page is its own bundle, loaded when first opened (or on hover, with preload: intent)
const Overview = lazyRouteComponent(() => import("@/pages/Overview"));
const Transactions = lazyRouteComponent(() => import("@/pages/Transactions"));
const TransactionDetail = lazyRouteComponent(() => import("@/pages/TransactionDetail"));
const NewEntry = lazyRouteComponent(() => import("@/pages/NewEntry"));
const Ledger = lazyRouteComponent(() => import("@/pages/Ledger"));
const AccountHistory = lazyRouteComponent(() => import("@/pages/AccountHistory"));
const ManagementAccounts = lazyRouteComponent(() => import("@/pages/ManagementAccounts"));
const Tax = lazyRouteComponent(() => import("@/pages/Tax"));
const Consolidation = lazyRouteComponent(() => import("@/pages/Consolidation"));
const Accounts = lazyRouteComponent(() => import("@/pages/Accounts"));
const Settings = lazyRouteComponent(() => import("@/pages/Settings"));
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
      <p className="mt-3 font-display text-title-h6 font-semibold">Nothing posted here.</p>
      <Link to="/" className="link mt-6 text-body">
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
  // The trial balance is now a tab of the management accounts page; old links land on it
  createRoute({ getParentRoute: () => rootRoute, path: "/trial-balance", beforeLoad: () => { throw redirect({ to: "/management-accounts", search: { view: "trial" } }); } }),
  r("/management-accounts", ManagementAccounts),
  r("/consolidation", Consolidation),
  r("/tax", Tax),
  r("/trades", TradeTracker),
  r("/pro", ProTracker),
  r("/clients", Clients),
  r("/controls", Controls),
  r("/statements", Statements),
  r("/matching", Matching),
  r("/accounts", Accounts),
  r("/settings", Settings),
  r("/api-reference", ApiReference),
  r("/users", Users),
]);

export const router = createRouter({ routeTree, defaultPreload: "intent", scrollRestoration: true });
