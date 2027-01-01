import { useState } from "react";
import SideNav from "@/components/layout/SideNav";
import Toaster from "@/components/Toaster";
import { Icon } from "@/components/ui/Icon";
import { Logo } from "@/components/ui/Logo";

export default function AppShell({ children }) {
  const [open, setOpen] = useState(false);

  return (
    <div className="min-h-screen bg-screen">
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-[256px] border-r border-stroke-soft bg-elevated lg:block">
        <SideNav />
      </aside>

      <header className="sticky top-0 z-30 flex items-center justify-between border-b border-stroke-soft bg-elevated px-5 py-3 backdrop-blur-md lg:hidden">
        <Logo className="text-[22px]" />
        <button type="button" onClick={() => setOpen(true)} aria-label="Open menu" className="btn btn-tertiary btn-icon">
          <Icon name="menu" size={16} />
        </button>
      </header>

      {open && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div className="absolute inset-0 bg-overlay" onClick={() => setOpen(false)} />
          <div className="absolute inset-y-0 left-0 w-[280px] border-r border-stroke-soft bg-elevated shadow-xl">
            <button type="button" onClick={() => setOpen(false)} aria-label="Close menu" className="btn btn-tertiary btn-icon absolute right-3 top-5">
              <Icon name="close" size={16} />
            </button>
            <SideNav onNavigate={() => setOpen(false)} />
          </div>
        </div>
      )}

      <main className="overflow-x-clip lg:pl-[256px]">
        <div className="mx-auto w-full max-w-content px-5 pb-20 pt-8 sm:px-8 lg:pb-24 lg:pt-12">{children}</div>
      </main>
      <Toaster />
    </div>
  );
}
