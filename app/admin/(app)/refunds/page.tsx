import { redirect } from "next/navigation";
import AppLink from "@/components/AppLink";
import { currentSession } from "@/lib/auth";
import { listRefunds, type Refund } from "@/lib/refunds";
import { formatLongDateTime } from "@/lib/time";
import PaidControls from "./PaidControls";

export const dynamic = "force-dynamic";

const aed = (n: number) =>
  `AED ${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * The accountant's only page. Approved refunds wait here until the accountant
 * confirms the money has gone out; paid ones stay on record in the second tab.
 */
export default async function RefundsPage({ searchParams }: { searchParams: { show?: string } }) {
  const s = await currentSession();
  if (!s) redirect("/admin/login");
  if (s.role !== "admin" && s.role !== "accountant" && s.role !== "viewer") redirect("/admin/dashboard");

  const canPay = s.role !== "viewer";
  const canOpenCase = s.role !== "accountant";
  const showPaid = searchParams.show === "paid";

  const all = await listRefunds();
  const toPay = all.filter((r) => !r.paid)
    .sort((a, b) => (a.approvedAt ?? "").localeCompare(b.approvedAt ?? ""));
  const paid = all.filter((r) => r.paid)
    .sort((a, b) => (b.paidAt ?? "").localeCompare(a.paidAt ?? ""));
  const sum = (list: Refund[]) => list.reduce((t, r) => t + r.amount, 0);
  const rows = showPaid ? paid : toPay;

  const tabs = [
    { show: false, href: "/admin/refunds", label: "To pay", n: toPay.length, total: sum(toPay) },
    { show: true, href: "/admin/refunds?show=paid", label: "Paid", n: paid.length, total: sum(paid) },
  ];

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl text-slate-900">Refunds</h1>
        <p className="text-sm text-slate-500">
          Approved refunds, oldest first. Mark each one as paid once the money has been sent.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3">
        {tabs.map((t) => (
          <AppLink
            key={t.label}
            href={t.href}
            aria-current={t.show === showPaid ? "page" : undefined}
            className={`card block p-4 ${t.show === showPaid ? "border-clinic-600 bg-clinic-50" : "hover:border-clinic-600"}`}
          >
            <div className="label mb-0">{t.label} · {t.n}</div>
            <div className="tabular mt-2 text-lg text-slate-900 sm:text-2xl">{aed(t.total)}</div>
          </AppLink>
        ))}
      </div>

      {rows.length === 0 ? (
        <p className="card p-8 text-center text-sm text-slate-500">
          {showPaid ? "No refunds have been marked as paid yet." : "Nothing is waiting to be paid."}
        </p>
      ) : null}

      <div className="space-y-3">
        {rows.map((r) => (
          <article key={r.id} className="card p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="tabular text-2xl text-slate-900">{aed(r.amount)}</div>
                <div className="mt-1 text-sm text-slate-800">
                  {r.patient} · <span className="tabular" dir="ltr">{r.mobile}</span>
                </div>
                <div className="mt-0.5 text-xs text-slate-500">
                  {canOpenCase ? (
                    <AppLink href={`/admin/cases/${r.id}`} className="tabular text-clinic-700 hover:underline">{r.ref}</AppLink>
                  ) : (
                    <span className="tabular">{r.ref}</span>
                  )}{" "}
                  · {r.branch}
                </div>
              </div>
              <span className={`pill pill-dot ${r.paid ? "t-ok" : "t-warn"}`}>{r.paid ? "Paid" : "To pay"}</span>
            </div>

            <dl className="mt-4 grid gap-3 border-t border-slate-200 pt-4 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs text-slate-500">Approved</dt>
                <dd className="mt-0.5 text-slate-800">
                  {r.approvedAt ? formatLongDateTime(r.approvedAt) : "—"}
                  {r.approvedBy ? ` by ${r.approvedBy}` : ""}
                </dd>
              </div>
              {r.paid ? (
                <div>
                  <dt className="text-xs text-slate-500">Paid</dt>
                  <dd className="mt-0.5 text-slate-800">
                    {r.paidAt ? formatLongDateTime(r.paidAt) : "—"}
                    {r.paidBy ? `, confirmed by ${r.paidBy}` : ""}
                    {r.paymentRef ? <span className="block text-xs text-slate-500">Reference: {r.paymentRef}</span> : null}
                  </dd>
                </div>
              ) : null}
              {r.reason ? (
                <div className="sm:col-span-2">
                  <dt className="text-xs text-slate-500">Reason</dt>
                  <dd className="mt-0.5 whitespace-pre-wrap text-slate-800" dir="auto">{r.reason}</dd>
                </div>
              ) : null}
            </dl>

            {canPay ? <PaidControls id={r.id} amount={r.amount} label={aed(r.amount)} patient={r.patient} paid={r.paid} /> : null}
          </article>
        ))}
      </div>
    </div>
  );
}
