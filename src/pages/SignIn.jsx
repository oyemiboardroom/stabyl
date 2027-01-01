import { useState } from "react";
import { useAuth } from "@/lib/AuthContext";
import { Logo } from "@/components/ui/Logo";

// Shown instead of the console until someone signs in, and after signing in with a temporary
// password until it is changed.
function Card({ eyebrow, title, children }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-screen px-4">
      <div className="w-full max-w-sm">
        <Logo className="text-[34px]" />
        <p className="mb-8 mt-1.5 text-caption text-fg-secondary">General ledger console</p>
        <div className="rounded-xl border border-stroke-soft bg-elevated p-6 shadow-xs">
          <p className="eyebrow">{eyebrow}</p>
          <h1 className="mb-5 mt-0.5 font-display text-title-h6 font-semibold">{title}</h1>
          {children}
        </div>
      </div>
    </div>
  );
}

function Field({ label, ...props }) {
  return (
    <label className="mb-4 block">
      <span className="mb-1 block text-caption font-medium text-fg-primary">{label}</span>
      <input className="field w-full" {...props} />
    </label>
  );
}

export function SignIn() {
  const { login } = useAuth();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(username, password);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card eyebrow="Sign in" title="Welcome back">
      <form onSubmit={submit}>
        <Field label="Username or email" autoComplete="username" autoFocus value={username} onChange={(e) => setUsername(e.target.value)} />
        <Field label="Password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        {error && <p className="mb-4 text-caption text-fg-error">{error}</p>}
        <button type="submit" disabled={busy || !username || !password} className="btn btn-primary btn-lg w-full">
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
      <p className="mt-4 text-caption text-fg-secondary">Forgotten your password? Ask an admin to reset it.</p>
    </Card>
  );
}

export function ChangePassword({ forced = true, onDone }) {
  const { user, changePassword, logout } = useAuth();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    if (next !== again) return setError("The new passwords don't match");
    setBusy(true);
    setError(null);
    try {
      await changePassword(current, next);
      onDone?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card eyebrow={forced ? "Temporary password" : "Password"} title={forced ? `Choose your password, ${user?.full_name?.split(" ")[0] || ""}` : "Change your password"}>
      <form onSubmit={submit}>
        <Field label={forced ? "Temporary password" : "Current password"} type="password" autoComplete="current-password" autoFocus value={current} onChange={(e) => setCurrent(e.target.value)} />
        <Field label="New password (10 characters or more)" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
        <Field label="New password again" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
        {error && <p className="mb-4 text-caption text-fg-error">{error}</p>}
        <button type="submit" disabled={busy || !current || !next || !again} className="btn btn-primary btn-lg w-full">
          {busy ? "Saving…" : "Save password"}
        </button>
      </form>
      <button type="button" onClick={forced ? logout : onDone} className="link mt-4 text-caption">
        {forced ? "Sign out" : "Cancel"}
      </button>
    </Card>
  );
}
