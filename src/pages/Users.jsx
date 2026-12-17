import { useEffect, useState } from "react";
import { Copy, KeyRound, Plus, RotateCcw } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/AuthContext";
import { notify } from "@/lib/toast";
import { formatDate } from "@/lib/format";
import { Panel, PageHeader, Loading, ErrorNote } from "@/components/Panel";

// Users and roles (admin). A new person gets a temporary password to change at first sign-in; a
// technical user gets an API key. Either is shown once, here, and only a hash is kept.
const BLANK = { id: "", full_name: "", email: "", role: "maker" };

export default function Users() {
  const { user: me } = useAuth();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [form, setForm] = useState(BLANK);
  const [secret, setSecret] = useState(null); // { who, kind, value }: shown once
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      setData(await api("/users"));
      setError(null);
    } catch (e) {
      setError(e);
    }
  }
  useEffect(() => {
    load();
  }, []);

  async function run(fn, done) {
    setBusy(true);
    try {
      const res = await fn();
      if (done) done(res);
      await load();
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }

  const create = (e) => {
    e.preventDefault();
    run(
      () => api("/users", { method: "POST", body: { ...form, email: form.email || null } }),
      (res) => {
        setForm(BLANK);
        setSecret(res.api_key ? { who: res.user.id, kind: "API key", value: res.api_key } : { who: res.user.id, kind: "Temporary password", value: res.temporary_password });
      },
    );
  };
  const update = (u, body) => run(() => api(`/users/${u.id}`, { method: "PATCH", body }), () => notify(`${u.id} updated`));
  const reset = (u) =>
    window.confirm(`Reset ${u.full_name}'s password? Their sessions end and they sign in with a temporary password.`) &&
    run(() => api(`/users/${u.id}/reset-password`, { method: "POST" }), (res) => setSecret({ who: u.id, kind: "Temporary password", value: res.temporary_password }));
  const newKey = (u) =>
    window.confirm(u.api_key_prefix ? `Issue a new API key for ${u.id}? The current key (${u.api_key_prefix}…) stops working at once.` : `Issue an API key for ${u.id}?`) &&
    run(() => api(`/users/${u.id}/api-key`, { method: "POST" }), (res) => setSecret({ who: u.id, kind: "API key", value: res.api_key }));

  const roles = data?.roles || {};
  const field = (k, label, props = {}) => (
    <label className="block">
      <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">{label}</span>
      <input className="field w-full" value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} {...props} />
    </label>
  );

  return (
    <div>
      <PageHeader
        eyebrow="Access"
        title="Users and roles"
        description="Makers stage entries; checkers also approve, reject and post others' journals; admins manage users and settings. The technical user calls the API with a key, and may approve its own journals and post them straight to Business Central (direct: true)."
      />

      {secret && (
        <div className="mb-6 rounded-sm border tone-warn px-5 py-4">
          <p className="font-mono text-[10px] uppercase tracking-[0.16em]">
            {secret.kind} for {secret.who}: shown once
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <code className="break-all rounded-sm bg-card px-3 py-2 font-mono text-[13px]">{secret.value}</code>
            <button
              type="button"
              className="btn btn-ghost !py-1"
              onClick={() => navigator.clipboard.writeText(secret.value).then(() => notify("Copied"))}
            >
              <Copy className="h-3.5 w-3.5" /> Copy
            </button>
            <button type="button" className="btn btn-ghost !py-1" onClick={() => setSecret(null)}>
              Done
            </button>
          </div>
          <p className="mt-2 text-[11.5px]">
            {secret.kind === "API key"
              ? "Keep it in your platform's secret store and send it as Authorization: Bearer <key>. Only a hash is kept: it can't be shown again, only replaced."
              : "Pass it on privately. They must choose their own password when they first sign in."}
          </p>
        </div>
      )}

      <ErrorNote error={error} />
      <Panel title="Users" eyebrow={data ? `${data.data.length} accounts` : null} bodyClassName="">
        {!data ? (
          <Loading />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-sm">
              <thead>
                <tr className="border-y border-border bg-secondary/40 text-left">
                  <th className="th">User</th>
                  <th className="th">Role</th>
                  <th className="th">Sign-in</th>
                  <th className="th">Last signed in</th>
                  <th className="th text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {data.data.map((u) => (
                  <tr key={u.id} className={`border-b border-border/70 last:border-0 ${u.active ? "" : "opacity-50"}`}>
                    <td className="px-4 py-3">
                      <span className="block">{u.full_name}{u.id === me.id && <span className="ml-1.5 text-[11px] text-muted-foreground">(you)</span>}</span>
                      <span className="block font-mono text-[11px] text-muted-foreground">
                        {u.id}
                        {u.email ? ` · ${u.email}` : ""}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <select
                        className="field !py-1 text-[12.5px]"
                        value={u.role}
                        disabled={busy || u.id === me.id}
                        onChange={(e) => update(u, { role: e.target.value })}
                      >
                        {Object.entries(roles)
                          .filter(([k]) => (k === "technical") === (u.role === "technical"))
                          .map(([k, r]) => (
                            <option key={k} value={k}>
                              {r.label}
                            </option>
                          ))}
                      </select>
                    </td>
                    <td className="px-4 py-3 text-[12px] text-muted-foreground">
                      {u.role === "technical"
                        ? u.api_key_prefix
                          ? <>API key <span className="font-mono">{u.api_key_prefix}…</span> · {formatDate(u.api_key_created_at)}</>
                          : "No API key yet"
                        : u.must_change_password
                          ? "Temporary password (not yet changed)"
                          : "Password set"}
                    </td>
                    <td className="px-4 py-3 text-[12px] text-muted-foreground">{u.last_login_at ? formatDate(u.last_login_at) : "—"}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex justify-end gap-2">
                        {u.role === "technical" ? (
                          <button type="button" disabled={busy || !u.active} onClick={() => newKey(u)} className="btn btn-ghost !py-1 !text-[11px]">
                            <KeyRound className="h-3.5 w-3.5" /> {u.api_key_prefix ? "New key" : "Issue key"}
                          </button>
                        ) : (
                          <button type="button" disabled={busy || !u.active} onClick={() => reset(u)} className="btn btn-ghost !py-1 !text-[11px]">
                            <RotateCcw className="h-3.5 w-3.5" /> Reset password
                          </button>
                        )}
                        {u.id !== me.id && (
                          <button type="button" disabled={busy} onClick={() => update(u, { active: !u.active })} className={`btn !py-1 !text-[11px] ${u.active ? "btn-danger" : "btn-ghost"}`}>
                            {u.active ? "Deactivate" : "Reactivate"}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title="Add a user" eyebrow="New account" className="mt-6">
        <form onSubmit={create} className="grid gap-4 p-5 md:grid-cols-5 md:items-end">
          {field("id", "Username", { placeholder: "e.g. chidi.eze", autoComplete: "off" })}
          {field("full_name", "Full name")}
          {field("email", "Email (optional)", { type: "email" })}
          <label className="block">
            <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">Role</span>
            <select className="field w-full" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              {Object.entries(roles).map(([k, r]) => (
                <option key={k} value={k}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" disabled={busy || !form.id || !form.full_name} className="btn btn-primary justify-center">
            <Plus className="h-3.5 w-3.5" /> Add user
          </button>
        </form>
        <p className="border-t border-border px-5 py-3 text-[11.5px] text-muted-foreground">
          A person gets a temporary password to change at first sign-in; a technical user gets an API key. Each is shown once.
        </p>
      </Panel>
    </div>
  );
}
