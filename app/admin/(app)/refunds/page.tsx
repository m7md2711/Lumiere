import { redirect } from "next/navigation";
import AppLink from "@/components/AppLink";
import { currentSession } from "@/lib/auth";
import { listRefunds, type Refund } from "@/lib/refunds";
import { formatLongDateTime } from "@/lib/time";
import { REFUND_LABEL, type RefundStatus } from "@/lib/types";
import RefundButtons from "./RefundButtons";

export const dynamic = "force-dynamic";

const aed = (n: number) =>
  `AED ${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const TONE: Record<RefundStatus, string> = {
  requested: "t-info", pending: "t-warn", processed: "t-ok", declined: "t-crit",
};

const MAX_SHOWN = 300;

/** The last thing that happened to a refund, for ordering the history. */
const lastStep = (r: Refund) =>
  [r.paidAt, r.declinedAt, r.approvedAt, r.requestedAt].filter(Boolean).sort().pop() ?? r.createdAt;

const VIEWS = {
  waiting: { label: "Waiting for admin", status: "requested", empty: "Nothing is waiting for the admin's approval." },
  topay: { label: "To pay", status: "pending", empty: "Nothing is waiting to be paid." },
  paid: { label: "Paid", status: "processed", empty: "No refunds have been marked as paid yet." },
  all: { label: "All refunds", status: null, empty: "There are no refunds yet." },
} as const;
type View = keyof typeof VIEWS;

/**
 * Every refund and where it stands: asked for, approved, paid or declined. The
 * accountant's only page; the admin approves here and the accountant pays.
 */
export default async function RefundsPage({
  searchParams,
}: {
  searchParams: { show?: string; q?: string };
}) {
  const s = await currentSession();
  if (!s) redirect("/admin/login");
  if (s.role !== "admin" && s.role !== "accountant" && s.role !== "viewer") redirect("/admin/dashboard");

  const canOpenCase = s.role !== "accountant";
  const view: View =
    searchParams.show && searchParams.show in VIEWS ? (searchParams.show as View)
    : s.role === "admin" ? "waiting" : "topay";

  const all = await listRefunds();
  const inView = (v: View) => all.filter((r) => !VIEWS[v].status || r.status === VIEWS[v].status);
  const sum = (list: Refund[]) => list.reduce((t, r) => t + r.amount, 0);

  const q = String(searchParams.q ?? "").trim().slice(0, 80);
  const needle = q.toLowerCase();
  const rows = inView(view)
    .filter((r) =>
      !needle ||
      [r.patient, r.mobile, r.ref, r.branch, r.paymentRef ?? "", r.amount.toFixed(2)]
        .some((v) => v.toLowerCase().includes(needle)))
    // Work still to do runs oldest first; history runs newest first.
    .sort((a, b) =>
      view === "waiting" || view === "topay"
        ? lastStep(a).localeCompare(lastStep(b))
        : lastStep(b).localeCompare(lastStep(a)));

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl text-slate-900">Refunds</h1>
        <p className="text-sm text-slate-500">
          The admin approves a refund, then the accountant pays it and marks it as paid.
        </p>
      </div>

      <nav className="grid grid-cols-2 gap-3 xl:grid-cols-4" aria-label="Refund lists">
        {(Object.keys(VIEWS) as View[]).map((v) => {
          const list = inView(v);
          return (
            <AppLink
              key={v}
              href={`/admin/refunds?show=${v}`}
              aria-current={v === view ? "page" : undefined}
              className={`card block p-4 ${v === view ? "border-clinic-600 bg-clinic-50" : "hover:border-clinic-600"}`}
            >
              <div className="label mb-0">{VIEWS[v].label}</div>
              <div className="tabular mt-2 text-xl text-slate-900">{list.length}</div>
              {/* A total across asked, paid and declined would mean nothing. */}
              <div className="tabular mt-0.5 text-xs text-slate-500">{v === "all" ? "Full history" : aed(sum(list))}</div>
            </AppLink>
          );
        })}
      </nav>

      <form className="flex gap-2" role="search">
        <input type="hidden" name="show" value={view} />
        <input
          key={`${view}-${q}`} name="q" defaultValue={q} className="field py-2.5 text-sm" dir="auto"
          placeholder={`Search ${VIEWS[view].label.toLowerCase()}: patient, mobile, case, reference`}
          aria-label="Search refunds"
        />
        <button className="btn btn-ghost">Search</button>
      </form>

      {rows.length === 0 ? (
        <p className="card p-8 text-center text-sm text-slate-500">
          {q ? `Nothing in this list matches “${q}”.` : VIEWS[view].empty}
        </p>
      ) : null}
      {rows.length > MAX_SHOWN ? (
        <p className="text-sm text-slate-500">Showing {MAX_SHOWN} of {rows.length}. Search to find the others.</p>
      ) : null}

      <div className="space-y-3">
        {rows.slice(0, MAX_SHOWN).map((r) => {
          const kinds =
            r.archived ? []
            : r.status === "requested" ? (s.role === "admin" ? (["approve", "decline"] as const) : [])
            : r.status === "pending"
              ? s.role === "admin" ? (["pay", "decline"] as const) : s.role === "accountant" ? (["pay"] as const) : []
            : r.status === "processed" && s.role !== "viewer" ? (["undo"] as const) : [];
          return (
            <article key={r.id} className="card p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="tabular text-2xl text-slate-900">{aed(r.amount)}</div>
                  <div className="mt-1 text-sm text-slate-800">
                    {r.patient} · <span className="tabular" dir="ltr">{r.mobile}</span>
                  </div>
                  <div className="mt-0.5 text-xs text-slate-500">
                    {canOpenCase && !r.archived ? (
                      <AppLink href={`/admin/cases/${r.id}`} className="tabular text-clinic-700 hover:underline">{r.ref}</AppLink>
                    ) : (
                      <span className="tabular">{r.ref}</span>
                    )}{" "}
                    · {r.branch}{r.archived ? " · case archived" : ""}
                  </div>
                </div>
                <span className={`pill pill-dot ${TONE[r.status]}`}>{REFUND_LABEL[r.status]}</span>
              </div>

              <dl className="mt-4 grid gap-3 border-t border-slate-200 pt-4 text-sm sm:grid-cols-2">
                {r.requestedAt ? <Step label="Requested" at={r.requestedAt} by={r.requestedBy} /> : null}
                {r.status === "requested" ? (
                  <Row label="Admin approval">Not yet</Row>
                ) : r.status === "declined" ? (
                  <Row label="Declined by admin">
                    {r.declinedAt ? formatLongDateTime(r.declinedAt) : "—"}
                    {r.declineReason ? <span className="block text-xs text-slate-500" dir="auto">{r.declineReason}</span> : null}
                  </Row>
                ) : (
                  <Step label="Approved" at={r.approvedAt} by={r.approvedBy ?? "someone not recorded at the time"} />
                )}
                {r.status === "processed" ? (
                  <Row label="Paid">
                    {r.paidAt ? formatLongDateTime(r.paidAt) : "—"}
                    {r.paidBy ? `, confirmed by ${r.paidBy}` : ""}
                    {r.paymentRef ? <span className="block text-xs text-slate-500">Reference: {r.paymentRef}</span> : null}
                  </Row>
                ) : null}
                {r.reason ? (
                  <div className="sm:col-span-2">
                    <dt className="text-xs text-slate-500">Reason</dt>
                    <dd className="mt-0.5 whitespace-pre-wrap text-slate-800" dir="auto">{r.reason}</dd>
                  </div>
                ) : null}
              </dl>

              {kinds.length ? (
                <RefundButtons
                  key={r.status} id={r.id} amount={r.amount} label={aed(r.amount)} patient={r.patient}
                  reason={r.reason ?? "As requested"} kinds={[...kinds]}
                />
              ) : null}
            </article>
          );
        })}
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-slate-500">{label}</dt>
      <dd className="mt-0.5 text-slate-800">{children}</dd>
    </div>
  );
}

function Step({ label, at, by }: { label: string; at: string | null; by: string | null }) {
  return <Row label={label}>{at ? formatLongDateTime(at) : "—"}{by ? ` by ${by}` : ""}</Row>;
}
