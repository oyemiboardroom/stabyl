import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "@/components/ui/icons";
import { api } from "@/lib/api";
import { useMeta } from "@/lib/meta";
import { PRODUCTS, COMPANY_SHORT } from "@/lib/products";
import CategoryPill from "@/components/CategoryPill";
import { Panel, PageHeader, Tabs, Loading } from "@/components/Panel";

export default function Accounts() {
  const meta = useMeta();
  const [tab, setTab] = useState("rules");
  const [rules, setRules] = useState(null);

  useEffect(() => {
    api("/rules").then(setRules);
  }, []);

  return (
    <div>
      <PageHeader
        eyebrow="Accounts & rules"
        title="Chart, posting rules and dimensions"
        description="The master data the posting engine validates against: the illustrative chart of accounts from the OTC guide (§3) plus each product tab's additions, one posting rule per guide step, and the shared dimensions with the accounts where each is mandatory."
        actions={
          <Tabs
            value={tab}
            onChange={setTab}
            options={[
              { value: "rules", label: "Posting rules" },
              { value: "coa", label: "Chart of accounts" },
              { value: "dims", label: "Dimensions" },
            ]}
          />
        }
      />
      {!meta ? (
        <Loading />
      ) : tab === "rules" ? (
        <Rules rules={rules} />
      ) : tab === "coa" ? (
        <Coa meta={meta} />
      ) : (
        <Dims meta={meta} />
      )}
    </div>
  );
}

function Rules({ rules }) {
  const [product, setProduct] = useState(PRODUCTS[0].value);
  if (!rules) return <Loading />;
  // One tab per product that has rules; rules with no product go under "Manual"
  const groups = [
    ...PRODUCTS.map((p) => ({ value: p.value, label: p.label })),
    { value: "MANUAL", label: "Manual" },
  ]
    .map((g) => ({
      ...g,
      list: rules.filter((r) => (r.product || "MANUAL") === g.value),
    }))
    .filter((g) => g.list.length);
  const active = groups.find((g) => g.value === product) || groups[0];
  if (!active) return null;
  return (
    <div className="space-y-5">
      <Tabs
        value={active.value}
        onChange={setProduct}
        options={groups.map((g) => ({
          value: g.value,
          label: (
            <>
              {g.label}{" "}
              <span className="ml-1 text-caption opacity-70">
                {g.list.length}
              </span>
            </>
          ),
        }))}
      />
      <div className="grid gap-4 lg:grid-cols-2">
        {active.list.map((r) => (
          <article
            key={r.code}
            className="flex flex-col rounded-lg border border-stroke-mild bg-elevated p-5"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-caption text-fg-brand">
                  {r.step} · {r.code}
                </p>
                <h3 className="mt-1 text-body font-medium">
                  {r.title}
                </h3>
              </div>
              <Link
                to="/new"
                search={{ rule: r.code }}
                className="btn btn-tertiary shrink-0 !py-1 !text-caption"
              >
                Try <ArrowRight className="h-3 w-3" />
              </Link>
            </div>
            <p className="mt-2 whitespace-pre-line text-caption leading-relaxed text-fg-secondary">
              {r.description}
            </p>
            <div className="mt-3 space-y-1.5">
              {r.sample_documents.map((d) => (
                <div
                  key={d.company}
                  className="flex flex-wrap items-center gap-1"
                >
                  <span className="mr-1 text-caption text-fg-secondary">
                    {COMPANY_SHORT[d.company]}
                  </span>
                  {d.lines.map((l, i) => (
                    <span
                      key={i}
                      title={l.account_name}
                      className={`tag ${l.side === "Dr" ? "tone-info" : "tone-warn"}`}
                    >
                      {l.side} {l.account_no}
                    </span>
                  ))}
                </div>
              ))}
            </div>
            <p className="mt-auto pt-3 text-caption text-fg-secondary">
              required: {r.required.join(", ")}
            </p>
          </article>
        ))}
      </div>
    </div>
  );
}

function Coa({ meta }) {
  const [company, setCompany] = useState("all");
  const rows = meta.accounts.filter(
    (a) => company === "all" || a.companies.includes(company),
  );
  return (
    <Panel
      eyebrow={`${rows.length} accounts · numbers are illustrative until the Stabyl CoA is signed off`}
      title="Chart of accounts"
      action={
        <Tabs
          value={company}
          onChange={setCompany}
          options={[
            { value: "all", label: "All" },
            ...meta.companies.map((c) => ({
              value: c.id,
              label: COMPANY_SHORT[c.id],
            })),
          ]}
        />
      }
    >
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] border-collapse text-body">
          <thead>
            <tr className="border-b border-stroke-mild bg-screen text-left">
              <th className="th">No.</th>
              <th className="th">Account</th>
              <th className="th">Category</th>
              <th className="th">Companies</th>
              <th className="th">Source ccy</th>
              <th className="th">Mandatory dimensions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <tr
                key={a.no}
                className="border-b border-stroke-soft last:border-0"
              >
                <td className="px-4 py-2.5 text-caption">{a.no}</td>
                <td className="px-4 py-2.5">
                  {a.name}
                  {a.purpose && (
                    <span className="block text-caption text-fg-secondary">
                      {a.purpose}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2.5">
                  <CategoryPill category={a.category} />
                </td>
                <td className="px-4 py-2.5 text-caption text-fg-secondary">
                  {a.companies.map((c) => COMPANY_SHORT[c]).join(", ")}
                </td>
                <td className="px-4 py-2.5 text-caption">
                  {a.currency || "any"}
                </td>
                <td className="px-4 py-2.5 text-caption text-fg-secondary">
                  {a.required_dims.join(", ") || "—"}
                  {a.required_dims_otc.length > a.required_dims.length && (
                    <span className="block text-fg-brand">
                      OTC:{" "}
                      {a.required_dims_otc
                        .filter((d) => !a.required_dims.includes(d))
                        .join(", ")}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function Dims({ meta }) {
  return (
    <Panel
      eyebrow="Set as Code Mandatory in BC; beyond the 8 shortcut slots via dimension set entries"
      title="Dimensions"
    >
      <div className="overflow-x-auto">
      <table className="w-full border-collapse text-body">
        <thead>
          <tr className="border-b border-stroke-mild bg-screen text-left">
            <th className="th">Code</th>
            <th className="th">Values</th>
            <th className="th">Mandatory on</th>
          </tr>
        </thead>
        <tbody>
          {meta.dimensions.map((d) => (
            <tr
              key={d.code}
              className="border-b border-stroke-soft align-top last:border-0"
            >
              <td className="px-4 py-3 text-caption">
                {d.code}
                <span className="block font-body text-caption text-fg-secondary">
                  {d.name}
                </span>
              </td>
              <td className="px-4 py-3">
                <span className="flex flex-wrap gap-1">
                  {d.values.map((v) => (
                    <span
                      key={v}
                      className="tag border-stroke-mild bg-screen text-caption"
                    >
                      {v}
                    </span>
                  ))}
                </span>
              </td>
              <td className="px-4 py-3 text-caption text-fg-secondary">
                {d.mandatory}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </Panel>
  );
}
