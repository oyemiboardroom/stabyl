import { useState } from "react";
import { useAuth } from "@/lib/AuthContext";
import { ChangePassword } from "@/pages/SignIn";

export default function UserBlock() {
  const { user, logout } = useAuth();
  const [changing, setChanging] = useState(false);

  return (
    <div className="flex items-center gap-3 px-2">
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-blue-subtle font-display text-caption font-semibold text-fg-brand">
        {user?.full_name?.split(" ").map((p) => p[0]).slice(0, 2).join("").toUpperCase() || "ST"}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-body font-medium">{user?.full_name || "Signed in"}</p>
        <p className="truncate text-caption text-fg-secondary">{user?.role_label}</p>
      </div>
      <div className="flex flex-col items-end">
        <button type="button" onClick={logout} className="link text-caption">
          Sign out
        </button>
        <button type="button" onClick={() => setChanging(true)} className="link text-caption !text-fg-secondary">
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
