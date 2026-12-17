import { useState } from "react";
import { useAuth } from "@/lib/AuthContext";
import { ChangePassword } from "@/pages/SignIn";

export default function UserBlock() {
  const { user, logout } = useAuth();
  const [changing, setChanging] = useState(false);

  return (
    <div className="flex items-center gap-3 px-2">
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 font-mono text-[11px] uppercase text-primary">
        {user?.full_name?.split(" ").map((p) => p[0]).slice(0, 2).join("") || "ST"}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium tracking-tight">{user?.full_name || "Signed in"}</p>
        <p className="truncate text-[11px] text-muted-foreground">{user?.role_label}</p>
      </div>
      <div className="flex flex-col items-end gap-1">
        <button type="button" onClick={logout} className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground transition-colors hover:text-foreground">
          Sign out
        </button>
        <button type="button" onClick={() => setChanging(true)} className="font-mono text-[9px] uppercase tracking-[0.16em] text-muted-foreground/80 transition-colors hover:text-foreground">
          Password
        </button>
      </div>
      {changing && (
        <div className="fixed inset-0 z-50">
          <ChangePassword forced={false} onDone={() => setChanging(false)} />
        </div>
      )}
    </div>
  );
}
