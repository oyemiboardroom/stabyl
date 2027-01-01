import { useMemo, useState } from "react";
import { api } from "@/lib/api";
import { useApi } from "@/lib/useApi";
import { notify } from "@/lib/toast";
import { formatMoney } from "@/lib/format";
import BalanceRow from "@/components/layout/BalanceRow";
import { Panel, PageHeader, Tabs, Loading, ErrorNote } from "@/components/Panel";

export const COMPANY_TABS = [
  { value: "STABYL-PAY", label: "Stabyl Payments · USD", lcy: "USD" },
  { value: "SETTYL", label: "Settyl · NGN", lcy: "NGN" },
  { value: "STABYL-INC", label: "Stabyl, Inc. · USD", lcy: "USD" },
];

export default function Ledger() {
  const [company, setCompany] = useState(() => sessionStorage.getItem("stabyl.company") || "STABYL-PAY");
  const [hideZero, setHideZero] = useState(true);
  const { data, error, reload } = useApi(`/balances?company=${company}`);
  const lcy = COMPANY_TABS.find((c) => c.value === company).lcy;

  const rows = useMemo(() => (data || []).filter((r) => !hideZero || r.net || r.pending || r.opening_balance), [data, hideZero]);
  const pending = rows.filter((r) => r.pending).length;

  async function saveOpening(accountNo, amount) {
    try {
      await api(`/balances/${company}/${accountNo}/opening`, { method: "PUT", body: { amount } });
      notify(`Opening balance for ${accountNo} saved`);
      reload();
    } catch (e) {
      notify(e.message, "bad");
    }
  }

  function pick(c) {
    sessionStorage.setItem("stabyl.company", c);
    setCompany(c);
  }

  return (
    <div>
      <PageHeader
        eyebrow="Balances"
        title="Account balances by company"
        description="Balances are in each company's local currency (LCY), built from journals posted to Business Central. Pending shows staged and approved journals not yet posted. Opening balances are stored in LCY with debits positive. The banks and wallets are carried into BC from Overview (opening balances): once that journal posts, its amounts move out of Opening and into the posted balance, and Opening shows only what is not in BC yet."
        actions={<Tabs value={company} onChange={pick} options={COMPANY_TABS} />}
      />
      <ErrorNote error={error} />
      <Panel
        eyebrow={`LCY ${lcy}`}
        title={COMPANY_TABS.find((c) => c.value === company).label.split(" ·")[0]}
        action={
          <label className="flex items-center gap-2 text-caption text-fg-secondary">
            <input type="checkbox" checked={hideZero} onChange={(e) => setHideZero(e.target.checked)} className="accent-brand-blue" /> Hide unused accounts
            {pending ? <span className="ml-3 text-warning-text">{pending} with pending movements</span> : null}
          </label>
        }
      >
        {!data ? (
          <Loading />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] border-collapse">
              <thead>
                <tr className="border-b border-stroke-mild bg-screen text-left">
                  <th className="th">Account</th>
                  <th className="th hidden sm:table-cell">Category</th>
                  <th className="th text-right">Opening</th>
                  <th className="th hidden text-right md:table-cell">Posted movement</th>
                  <th className="th hidden text-right md:table-cell">Pending</th>
                  <th className="th text-right">Balance</th>
                  <th className="th" />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <BalanceRow key={row.account_no} row={row} onSave={saveOpening} currency={lcy} company={company} />
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-stroke-mild bg-screen">
                  <td colSpan={5} className="px-4 py-2.5 text-caption text-fg-secondary">
                    Net of all balances (should be zero)
                  </td>
                  <td className="px-4 py-2.5 text-right text-caption font-medium tabular">{formatMoney(data.reduce((s, r) => s + r.net, 0), lcy)}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
