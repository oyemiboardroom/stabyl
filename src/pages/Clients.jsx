import { useEffect, useState } from "react";
import { Pencil, Plus, X } from "lucide-react";
import { api } from "@/lib/api";
import { notify } from "@/lib/toast";
import { Panel, PageHeader, Tabs, Loading } from "@/components/Panel";

const ROUTES = ["A", "B-DIRECT", "B-VIA", "B-INC"];
const CORRIDORS = ["NGN-USD", "USD-NGN", "NGN-GBP", "NGN-EUR"];
const BLANK = { name: "", default_route: "", default_corridor: "NGN-USD", email: "", phone: "", credit_enabled: false, credit_limit_usd: "", trading_fee_bps: "", pro_role: "EXTERNAL", agent_id: "" };
const AGENT_BLANK = { name: "", basis: "PERCENT", rate: "", email: "", phone: "", bank_details: "" };
// An agent's commission terms, as the C3 memo shows them
const terms = (a) => (a.basis === "PER_USD" ? `NGN ${a.rate} per USD` : `${a.rate}% of spread + fee`);
const usd = (n) => Number(n || 0).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

// The client list: console C1 / C2 pick from it; platform events add unknown clients when staged.
export default function Clients() {
  const [view, setView] = useState("clients");
  const [status, setStatus] = useState("active");
  const [rows, setRows] = useState(null);
  const [agents, setAgents] = useState([]);
  const [editing, setEditing] = useState(null); // null | "new" | client
  const load = () => api(`/clients?status=${status}`).then(setRows).catch((e) => notify(e.message, "bad"));
  const loadAgents = () => api("/agents?status=all").then(setAgents).catch((e) => notify(e.message, "bad"));
  useEffect(() => {
    setRows(null);
    load();
  }, [status]);
  useEffect(() => {
    loadAgents();
  }, [view]);
  const agentOf = (id) => agents.find((a) => a.id === id);
  if (view === "agents") return <Agents agents={agents} reload={loadAgents} onBack={() => setView("clients")} />;

  async function setActive(c, active) {
    try {
      await api(`/clients/${c.id}`, { method: "PATCH", body: { status: active ? "active" : "inactive" } });
      notify(`${c.id} ${active ? "reactivated" : "deactivated"}`, "ok");
      load();
    } catch (e) {
      notify(e.message, "bad");
    }
  }

  return (
    <div>
      <PageHeader
        eyebrow="Clients"
        title="Client list"
        description="OTC clients for rate locks (C1) and deposits (C2) keyed in the console, and Stabyl Pro clients. Clients sent by the platform are added when their event is staged. An inactive client stays on its past journals but isn't offered for new trades. Credit: a Stabyl Pro client with the privilege may place credit-backed orders (T1), up to its USD limit across all its open credit."
        actions={
          <div className="flex items-center gap-3">
            <Tabs
              value={status}
              onChange={setStatus}
              options={[
                { value: "active", label: "Active" },
                { value: "inactive", label: "Inactive" },
                { value: "all", label: "All" },
              ]}
            />
            <button type="button" className="btn btn-ghost" onClick={() => setView("agents")}>
              Agents ({agents.length})
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setEditing("new")}>
              <Plus className="h-3.5 w-3.5" /> New client
            </button>
          </div>
        }
      />

      {editing && (
        <ClientForm
          agents={agents.filter((a) => a.status === "active" || a.id === editing?.agent_id)}
          client={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(c) => {
            setEditing(null);
            notify(editing === "new" ? `${c.id} ${c.name} added` : `${c.id} updated`, "ok");
            load();
          }}
        />
      )}

      <Panel eyebrow={rows ? `${rows.length} client(s)` : "Clients"} title="Clients">
        {!rows ? (
          <Loading />
        ) : !rows.length ? (
          <p className="p-5 text-[12.5px] text-muted-foreground">No {status === "all" ? "" : status} clients.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] border-collapse text-[12.5px]">
              <thead>
                <tr className="border-b border-border bg-secondary/40 text-left">
                  <th className="th">ID</th>
                  <th className="th">Name</th>
                  <th className="th">Status</th>
                  <th className="th">Default route · corridor</th>
                  <th className="th">Email</th>
                  <th className="th">Phone</th>
                  <th className="th" title="Stabyl Pro trading fee on each match: the client's own rate, else the default; Atrium pays none">Pro fee</th>
                  <th className="th" title="Stabyl Pro credit-backed orders: the privilege and its USD limit">Credit</th>
                  <th className="th" title="OTC: the agent the client was introduced by, paid commission on each conversion (C3)">Agent</th>
                  <th className="th text-right">Trades</th>
                  <th className="th">Last activity</th>
                  <th className="th" />
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.id} className="border-b border-border/60 last:border-0">
                    <td className="px-4 py-2.5 font-mono text-[11.5px]">{c.id}</td>
                    <td className="px-4 py-2.5">{c.name}</td>
                    <td className="px-4 py-2.5">
                      <span className={`border px-1.5 py-[2px] font-mono text-[10px] uppercase tracking-[0.1em] ${c.status === "active" ? "tone-ok" : "tone-warn"}`}>{c.status}</span>
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[11.5px]">{[c.default_route, c.default_corridor].filter(Boolean).join(" · ") || "—"}</td>
                    <td className="px-4 py-2.5">{c.email || "—"}</td>
                    <td className="px-4 py-2.5">{c.phone || "—"}</td>
                    <td className="px-4 py-2.5 font-mono text-[11.5px]">{c.pro_role === "ATRIUM" ? "none (Atrium)" : c.trading_fee_bps !== null && c.trading_fee_bps !== undefined ? `${c.trading_fee_bps} bps` : "default"}</td>
                    <td className="px-4 py-2.5 font-mono text-[11.5px]">{c.credit_enabled ? `Up to ${usd(c.credit_limit_usd)}` : "—"}</td>
                    <td className="px-4 py-2.5 text-[12px]" title={agentOf(c.agent_id) ? terms(agentOf(c.agent_id)) : ""}>{c.agent_id ? agentOf(c.agent_id)?.name || c.agent_id : "—"}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular">{c.trades}</td>
                    <td className="px-4 py-2.5 font-mono text-[11.5px]">{c.last_activity || "—"}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right">
                      <button type="button" className="btn btn-ghost !px-2 !py-1 !text-[11px]" onClick={() => setEditing(c)}>
                        <Pencil className="h-3 w-3" /> Edit
                      </button>{" "}
                      <button type="button" className="btn btn-ghost !px-2 !py-1 !text-[11px]" onClick={() => setActive(c, c.status !== "active")}>
                        {c.status === "active" ? "Deactivate" : "Reactivate"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}

function ClientForm({ client, agents, onClose, onSaved }) {
  const [f, setF] = useState(client ? { name: client.name, default_route: client.default_route || "", default_corridor: client.default_corridor || "", email: client.email || "", phone: client.phone || "", credit_enabled: !!client.credit_enabled, credit_limit_usd: client.credit_limit_usd || "", trading_fee_bps: client.trading_fee_bps ?? "", pro_role: client.pro_role || "EXTERNAL", agent_id: client.agent_id || "" } : BLANK);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  async function save() {
    setBusy(true);
    try {
      const c = client ? await api(`/clients/${client.id}`, { method: "PATCH", body: f }) : await api("/clients", { method: "POST", body: f });
      onSaved(c);
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel
      className="mb-6"
      eyebrow={client ? `Editing ${client.id}` : "New client"}
      title={client ? client.name : "Add a client"}
      action={
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          <X className="h-3.5 w-3.5" /> Close
        </button>
      }
    >
      <div className="grid gap-3 p-5 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Name *">
          <input value={f.name} onChange={set("name")} className="field w-full" autoFocus />
        </Field>
        <Field label="Default route">
          <select value={f.default_route} onChange={set("default_route")} className="field w-full">
            <option value="">— none —</option>
            {ROUTES.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </Field>
        <Field label="Default corridor">
          <select value={f.default_corridor} onChange={set("default_corridor")} className="field w-full">
            <option value="">— none —</option>
            {CORRIDORS.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </Field>
        <Field label="Email">
          <input type="email" value={f.email} onChange={set("email")} className="field w-full" />
        </Field>
        <Field label="Phone">
          <input value={f.phone} onChange={set("phone")} className="field w-full" />
        </Field>
        <Field label="Stabyl Pro role">
          <select value={f.pro_role} onChange={set("pro_role")} className="field w-full">
            <option value="EXTERNAL">External client (pays trading fees)</option>
            <option value="LP">Liquidity provider (pays trading fees)</option>
            <option value="ATRIUM">Atrium, the market maker (no trading fee)</option>
          </select>
        </Field>
        <Field label="Trading fee (bps; empty = the default)">
          <input type="number" min="0" step="0.5" value={f.trading_fee_bps} disabled={f.pro_role === "ATRIUM"} onChange={set("trading_fee_bps")} placeholder="default" className="field w-full" />
        </Field>
        <Field label="Agent (OTC commission)">
          <select value={f.agent_id} onChange={set("agent_id")} className="field w-full">
            <option value="">— no agent —</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.id} · {a.name} · {terms(a)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Credit-backed orders (Stabyl Pro)">
          <label className="flex h-[34px] items-center gap-2 text-[12.5px]">
            <input type="checkbox" checked={f.credit_enabled} onChange={(e) => setF({ ...f, credit_enabled: e.target.checked })} /> Privilege: may trade before funding
          </label>
        </Field>
        <Field label="Credit limit (USD, all open credit)">
          <input type="number" min="0" step="1000" value={f.credit_limit_usd} disabled={!f.credit_enabled} onChange={set("credit_limit_usd")} className="field w-full" />
        </Field>
        <div className="flex items-end justify-end">
          <button type="button" className="btn btn-primary !px-4 !py-2" disabled={busy || !f.name.trim()} onClick={save}>
            {client ? "Save changes" : "Add client"}
          </button>
        </div>
      </div>
      <p className="px-5 pb-4 text-[11px] text-muted-foreground">
        {client ? "The ID doesn't change. Past journals keep the name they were staged with." : "The ID (CL-nnnn) is assigned when the client is added."}
      </p>
    </Panel>
  );
}

// OTC agents: who introduced a client, and what each is paid on its clients' conversions (C3)
function Agents({ agents, reload, onBack }) {
  const [editing, setEditing] = useState(null); // null | "new" | agent
  async function setActive(a, active) {
    try {
      await api(`/agents/${a.id}`, { method: "PATCH", body: { status: active ? "active" : "inactive" } });
      notify(`${a.id} ${active ? "reactivated" : "deactivated"}`, "ok");
      reload();
    } catch (e) {
      notify(e.message, "bad");
    }
  }
  return (
    <div>
      <PageHeader
        eyebrow="Clients"
        title="Agents"
        description="Agents who introduce OTC clients. A client attached to an agent (on the client list) earns it commission on each conversion (C3): a percentage of the C3's spread + fee (40110 + 40120), or a flat naira amount per USD of the payout (0.5 = 50 kobo). It accrues to 20130 Agent Commissions Payable, and is paid per trade from the tracker's Pay button (AC), by Settyl, less WHT (20170). Each C3 keeps the terms it was booked with, so a change applies to later conversions. An inactive agent earns nothing on new conversions."
        actions={
          <div className="flex items-center gap-3">
            <button type="button" className="btn btn-ghost" onClick={onBack}>
              ← Clients
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setEditing("new")}>
              <Plus className="h-3.5 w-3.5" /> New agent
            </button>
          </div>
        }
      />
      {editing && (
        <AgentForm
          agent={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(a) => {
            setEditing(null);
            notify(editing === "new" ? `${a.id} ${a.name} added` : `${a.id} updated`, "ok");
            reload();
          }}
        />
      )}
      <Panel eyebrow={`${agents.length} agent(s)`} title="Agents">
        {!agents.length ? (
          <p className="p-5 text-[12.5px] text-muted-foreground">No agents yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] border-collapse text-[12.5px]">
              <thead>
                <tr className="border-b border-border bg-secondary/40 text-left">
                  <th className="th">ID</th>
                  <th className="th">Name</th>
                  <th className="th">Status</th>
                  <th className="th">Commission</th>
                  <th className="th">Clients</th>
                  <th className="th">Email · phone</th>
                  <th className="th" />
                </tr>
              </thead>
              <tbody>
                {agents.map((a) => (
                  <tr key={a.id} className="border-b border-border/60 last:border-0">
                    <td className="px-4 py-2.5 font-mono text-[11.5px]">{a.id}</td>
                    <td className="px-4 py-2.5">{a.name}</td>
                    <td className="px-4 py-2.5">
                      <span className={`border px-1.5 py-[2px] font-mono text-[10px] uppercase tracking-[0.1em] ${a.status === "active" ? "tone-ok" : "tone-warn"}`}>{a.status}</span>
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[11.5px]">{terms(a)}</td>
                    <td className="px-4 py-2.5 text-[12px]">{a.clients?.length ? a.clients.map((c) => c.name).join(", ") : "—"}</td>
                    <td className="px-4 py-2.5">{[a.email, a.phone].filter(Boolean).join(" · ") || "—"}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right">
                      <button type="button" className="btn btn-ghost !px-2 !py-1 !text-[11px]" onClick={() => setEditing(a)}>
                        <Pencil className="h-3 w-3" /> Edit
                      </button>{" "}
                      <button type="button" className="btn btn-ghost !px-2 !py-1 !text-[11px]" onClick={() => setActive(a, a.status !== "active")}>
                        {a.status === "active" ? "Deactivate" : "Reactivate"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}

function AgentForm({ agent, onClose, onSaved }) {
  const [f, setF] = useState(agent ? { name: agent.name, basis: agent.basis, rate: agent.rate, email: agent.email || "", phone: agent.phone || "", bank_details: agent.bank_details || "" } : AGENT_BLANK);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  async function save() {
    setBusy(true);
    try {
      const a = agent ? await api(`/agents/${agent.id}`, { method: "PATCH", body: f }) : await api("/agents", { method: "POST", body: f });
      onSaved(a);
    } catch (e) {
      notify(e.message, "bad");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Panel
      className="mb-6"
      eyebrow={agent ? `Editing ${agent.id}` : "New agent"}
      title={agent ? agent.name : "Add an agent"}
      action={
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          <X className="h-3.5 w-3.5" /> Close
        </button>
      }
    >
      <div className="grid gap-3 p-5 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Name *">
          <input value={f.name} onChange={set("name")} className="field w-full" autoFocus />
        </Field>
        <Field label="Commission basis *">
          <select value={f.basis} onChange={set("basis")} className="field w-full">
            <option value="PERCENT">Percentage of spread + fee</option>
            <option value="PER_USD">Flat spread: NGN per USD</option>
          </select>
        </Field>
        <Field label={f.basis === "PER_USD" ? "Rate (NGN per USD; 0.5 = 50 kobo) *" : "Rate (% of spread + fee) *"}>
          <input type="number" min="0" step={f.basis === "PER_USD" ? "0.01" : "0.5"} value={f.rate} onChange={set("rate")} className="field w-full" />
        </Field>
        <Field label="Email">
          <input type="email" value={f.email} onChange={set("email")} className="field w-full" />
        </Field>
        <Field label="Phone">
          <input value={f.phone} onChange={set("phone")} className="field w-full" />
        </Field>
        <Field label="Bank details (for AC payments)">
          <input value={f.bank_details} onChange={set("bank_details")} className="field w-full" />
        </Field>
        <div className="flex items-end justify-end sm:col-span-2 lg:col-span-3">
          <button type="button" className="btn btn-primary !px-4 !py-2" disabled={busy || !f.name.trim() || f.rate === ""} onClick={save}>
            {agent ? "Save changes" : "Add agent"}
          </button>
        </div>
      </div>
      <p className="px-5 pb-4 text-[11px] text-muted-foreground">{agent ? "A new rate applies to conversions (C3) staged from now on; booked commission keeps its terms." : "The ID (AG-nnn) is assigned when the agent is added."}</p>
    </Panel>
  );
}

function Field({ label, children }) {
  return (
    <label className="block">
      <span className="mb-1 block font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}
