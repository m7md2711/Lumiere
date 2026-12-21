import { db } from "./supabase";

/**
 * Refunds as the accountant sees them: who to pay, how much, why, and whether
 * it has been paid. Deliberately no complaint text, voice note or topic — the
 * accountant does not need a patient's medical story to make a payment.
 *
 * The amount and state live on the case; when, why and by whom come from its
 * timeline, so refunds approved before this existed show up as well.
 */
export type Refund = {
  id: string;
  ref: string;
  branch: string;
  patient: string;
  mobile: string;
  amount: number;
  paid: boolean;
  approvedAt: string | null;
  approvedBy: string | null;
  reason: string | null;
  paidAt: string | null;
  paidBy: string | null;
  paymentRef: string | null;
};

const money = (n: number) => `AED ${n.toFixed(2)}`;

export const refundMessages = {
  approved: (amount: number, by: string, reason: string) =>
    `Refund of ${money(amount)} approved by ${by}: ${reason}`,
  paid: (amount: number, by: string, paymentRef: string) =>
    `Refund of ${money(amount)} paid, confirmed by ${by}.${paymentRef ? ` Payment reference: ${paymentRef}` : ""}`,
  unpaid: (amount: number, by: string, reason: string) =>
    `Refund of ${money(amount)} put back to not paid by ${by}: ${reason}`,
};

// Older approvals have no "by …"; older payments read "marked as processed".
const APPROVED = /^Refund of AED [\d.]+ approved(?: by ([^:]+))?: ([\s\S]*)$/;
const PAID = /^Refund of AED [\d.]+ paid, confirmed by (\S+)\.(?: Payment reference: ([\s\S]*))?$/;

export async function listRefunds(): Promise<Refund[]> {
  const { data, error } = await db()
    .from("cases")
    .select("id, ref, patient_name, mobile, refund_amount, refund_status, created_at, branches ( name_en )")
    .in("refund_status", ["pending", "processed"])
    .order("created_at", { ascending: false })
    .limit(1000);
  if (error) throw error;
  const rows = (data ?? []) as unknown as {
    id: string; ref: string; patient_name: string; mobile: string; created_at: string;
    refund_amount: number | string | null; refund_status: string;
    branches: { name_en: string } | null;
  }[];

  const events: Record<string, { message: string; created_at: string }[]> = {};
  for (let i = 0; i < rows.length; i += 100) {
    const { data: ev, error: evErr } = await db()
      .from("case_events")
      .select("case_id, message, created_at")
      .eq("type", "refund")
      .in("case_id", rows.slice(i, i + 100).map((r) => r.id))
      .order("created_at", { ascending: true });
    if (evErr) throw evErr;
    for (const e of (ev ?? []) as { case_id: string; message: string; created_at: string }[]) {
      (events[e.case_id] ??= []).push(e);
    }
  }

  return rows.map((r) => {
    const paid = r.refund_status === "processed";
    const out: Refund = {
      id: r.id, ref: r.ref, branch: r.branches?.name_en ?? "—",
      patient: r.patient_name, mobile: r.mobile, amount: Number(r.refund_amount ?? 0), paid,
      approvedAt: null, approvedBy: null, reason: null,
      paidAt: null, paidBy: null, paymentRef: null,
    };
    // Oldest first, so the latest approval and the latest payment win.
    for (const e of events[r.id] ?? []) {
      const a = APPROVED.exec(e.message);
      if (a) {
        out.approvedAt = e.created_at;
        out.approvedBy = a[1] ?? null;
        out.reason = a[2];
        continue;
      }
      const p = PAID.exec(e.message);
      if (paid && (p || e.message === "Refund marked as processed.")) {
        out.paidAt = e.created_at;
        out.paidBy = p?.[1] ?? null;
        out.paymentRef = p?.[2] || null;
      }
    }
    return out;
  });
}

export async function refundsToPay(): Promise<number> {
  const { count } = await db()
    .from("cases").select("id", { count: "exact", head: true }).eq("refund_status", "pending");
  return count ?? 0;
}
