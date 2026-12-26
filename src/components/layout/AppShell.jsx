import { useState } from "react";
import { Menu, X } from "lucide-react";
import SideNav from "@/components/layout/SideNav";
import Toaster from "@/components/Toaster";

export default function AppShell({ children }) {
  const [open, setOpen] = useState(false);

  return (
    <div className="min-h-screen bg-background">
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-[250px] border-r border-border bg-[hsl(var(--sidebar-background))] lg:block">
        <SideNav />
      </aside>

      <header className="sticky top-0 z-30 flex items-center justify-between border-b border-border bg-background/90 px-5 py-3.5 backdrop-blur-md lg:hidden">
        <div className="flex items-baseline gap-2">
          <span className="font-display text-xl leading-none tracking-tight">Stabyl</span>
          <span className="font-mono text-[9px] uppercase tracking-[0.22em] text-muted-foreground">GL</span>
        </div>
        <button type="button" onClick={() => setOpen(true)} aria-label="Open menu" className="rounded-sm border border-border p-2 text-muted-foreground">
          <Menu className="h-4 w-4" strokeWidth={1.6} />
        </button>
      </header>

      {open && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div className="absolute inset-0 bg-foreground/20 backdrop-blur-sm" onClick={() => setOpen(false)} />
          <div className="absolute inset-y-0 left-0 w-[280px] border-r border-border bg-[hsl(var(--sidebar-background))]">
            <button type="button" onClick={() => setOpen(false)} aria-label="Close menu" className="absolute right-3 top-4 rounded-sm p-2 text-muted-foreground">
              <X className="h-4 w-4" strokeWidth={1.6} />
            </button>
            <SideNav onNavigate={() => setOpen(false)} />
          </div>
        </div>
      )}

      <main className="overflow-x-clip lg:pl-[250px]">
        <div className="mx-auto w-full max-w-[1200px] px-5 pb-20 pt-8 sm:px-8 lg:pb-24 lg:pt-14">{children}</div>
      </main>
      <Toaster />
    </div>
  );
}
