import { db } from "./supabase";
import type { RefundStatus } from "./types";

/**
 * Refunds as the accountant sees them: who to pay, how much, why, and how far
 * along it is. Deliberately no complaint text, voice note or topic — the
 * accountant does not need a patient's medical story to make a payment.
 *
 * The amount and state live on the case; when, why and by whom come from its
 * timeline, so refunds approved before this existed show up as well.
 */
export type RefundTrail = {
  /** Why the refund was asked for or approved. */
  reason: string | null;
  requestedAt: string | null;
  requestedBy: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  declinedAt: string | null;
  declineReason: string | null;
  paidAt: string | null;
  paidBy: string | null;
  paymentRef: string | null;
};

export type Refund = RefundTrail & {
  id: string;
  ref: string;
  branch: string;
  patient: string;
  mobile: string;
  amount: number;
  status: RefundStatus;
  createdAt: string;
  /** The case itself has been archived; only this record remains. */
  archived?: boolean;
};

const money = (n: number) => `AED ${n.toFixed(2)}`;

export const refundMessages = {
  requested: (amount: number, by: string, reason: string) =>
    `Refund of ${money(amount)} requested by ${by}: ${reason}`,
  approved: (amount: number, by: string, reason: string) =>
    `Refund of ${money(amount)} approved by ${by}: ${reason}`,
  declined: (amount: number, by: string, reason: string) =>
    `Refund of ${money(amount)} declined by ${by}: ${reason}`,
  paid: (amount: number, by: string, paymentRef: string) =>
    `Refund of ${money(amount)} paid, confirmed by ${by}.${paymentRef ? ` Payment reference: ${paymentRef}` : ""}`,
  unpaid: (amount: number, by: string, reason: string) =>
    `Refund of ${money(amount)} put back to not paid by ${by}: ${reason}`,
};

// Older approvals have no "by …"; older payments read "marked as processed".
const STEP = /^Refund of AED [\d.]+ (requested|approved|declined|put back to not paid)(?: by ([^:]+))?: ([\s\S]*)$/;
const PAID = /^Refund of AED [\d.]+ paid, confirmed by (\S+)\.(?: Payment reference: ([\s\S]*))?$/;

/** Replays the refund events, oldest first, into where things stand now. */
export function refundTrail(events: { message: string; created_at: string }[]): RefundTrail {
  const blank: RefundTrail = {
    reason: null, requestedAt: null, requestedBy: null, approvedAt: null, approvedBy: null,
    declinedAt: null, declineReason: null, paidAt: null, paidBy: null, paymentRef: null,
  };
  let t = { ...blank };
  for (const e of events) {
    const paid = PAID.exec(e.message);
    if (paid || e.message === "Refund marked as processed.") {
      t = { ...t, paidAt: e.created_at, paidBy: paid?.[1] ?? null, paymentRef: paid?.[2] || null };
      continue;
    }
    const m = STEP.exec(e.message);
    if (!m) continue;
    const [, step, by = null, text] = m;
    if (step === "requested") {
      t = { ...blank, requestedAt: e.created_at, requestedBy: by, reason: text };
    } else if (step === "approved") {
      t = { ...t, approvedAt: e.created_at, approvedBy: by, reason: text, declinedAt: null, declineReason: null };
    } else if (step === "declined") {
      t = { ...t, declinedAt: e.created_at, declineReason: text, approvedAt: null, approvedBy: null };
    } else {
      t = { ...t, paidAt: null, paidBy: null, paymentRef: null };
    }
  }
  return t;
}

const HISTORY = "refund_history:";

async function refundsOnCases(ids?: string[]): Promise<Refund[]> {
  let q = db()
    .from("cases")
    .select("id, ref, patient_name, mobile, refund_amount, refund_status, created_at, branches ( name_en )")
    .in("refund_status", ["requested", "pending", "processed", "declined"])
    .order("created_at", { ascending: false })
    .limit(1000);
  if (ids) q = q.in("id", ids);
  const { data, error } = await q;
  if (error) throw error;
  const rows = (data ?? []) as unknown as {
    id: string; ref: string; patient_name: string; mobile: string; created_at: string;
    refund_amount: number | string | null; refund_status: RefundStatus;
    branches: { name_en: string } | null;
  }[];

  const chunks: string[][] = [];
  for (let i = 0; i < rows.length; i += 100) chunks.push(rows.slice(i, i + 100).map((r) => r.id));
  const events: Record<string, { message: string; created_at: string }[]> = {};
  await Promise.all(chunks.map(async (chunk) => {
    const { data: ev, error: evErr } = await db()
      .from("case_events")
      .select("case_id, message, created_at")
      .eq("type", "refund")
      .in("case_id", chunk)
      .order("created_at", { ascending: true });
    if (evErr) throw evErr;
    for (const e of (ev ?? []) as { case_id: string; message: string; created_at: string }[]) {
      (events[e.case_id] ??= []).push(e);
    }
  }));

  return rows.map((r) => ({
    id: r.id, ref: r.ref, branch: r.branches?.name_en ?? "—",
    patient: r.patient_name, mobile: r.mobile, amount: Number(r.refund_amount ?? 0),
    status: r.refund_status, createdAt: r.created_at, ...refundTrail(events[r.id] ?? []),
  }));
}

/** Every refund, including those whose case has since been archived. */
export async function listRefunds(): Promise<Refund[]> {
  const [live, kept] = await Promise.all([
    refundsOnCases(),
    db().from("app_settings").select("value").like("key", `${HISTORY}%`),
  ]);
  if (kept.error) throw kept.error;
  const archived = ((kept.data ?? []) as { value: string }[]).flatMap((r) => {
    try {
      return [{ ...(JSON.parse(r.value) as Refund), archived: true }];
    } catch {
      return [];
    }
  });
  const here = new Set(live.map((r) => r.id));
  return [...live, ...archived.filter((r) => !here.has(r.id))];
}

/**
 * Called before cases are archived. Refuses while any of them still has a
 * refund in progress, and keeps a record of the finished ones, so the
 * accountant's history does not disappear with the cases.
 */
export async function keepRefundHistory(caseIds: string[]): Promise<{ unfinished: string[] }> {
  const found: Refund[] = [];
  for (let i = 0; i < caseIds.length; i += 200) {
    found.push(...(await refundsOnCases(caseIds.slice(i, i + 200))));
  }
  const unfinished = found.filter((r) => r.status === "requested" || r.status === "pending");
  if (unfinished.length) return { unfinished: unfinished.map((r) => r.ref) };

  if (found.length) {
    const now = new Date().toISOString();
    const { error } = await db().from("app_settings").upsert(
      found.map((r) => ({ key: `${HISTORY}${r.id}`, value: JSON.stringify(r), updated_at: now }))
    );
    if (error) throw error;
  }
  return { unfinished: [] };
}

export async function countRefunds(status: RefundStatus): Promise<number> {
  const { count } = await db()
    .from("cases").select("id", { count: "exact", head: true }).eq("refund_status", status);
  return count ?? 0;
}
