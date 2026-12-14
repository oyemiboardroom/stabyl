import { useAuth } from "@/lib/AuthContext";

export default function UserBlock() {
  const { user, switchUser } = useAuth();

  return (
    <div className="flex items-center gap-3 px-2">
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 font-mono text-[11px] uppercase text-primary">
        {user?.full_name?.split(" ").map((p) => p[0]).join("") || "ST"}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium tracking-tight">{user?.full_name || "Signed in"}</p>
        <p className="truncate text-[11px] text-muted-foreground">{user?.email}</p>
      </div>
      <button
        type="button"
        onClick={() => {
          switchUser();
          window.location.reload();
        }}
        title="Switch between maker and checker to try maker-checker approval"
        className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground transition-colors hover:text-foreground"
      >
        Switch
      </button>
    </div>
  );
}
