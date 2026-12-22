import { cache } from "react";
import { db } from "./supabase";
import { currentSession } from "./auth";
import { fetchAll } from "./fetch-all";
import { followUpsFor } from "./followup";
import { clinicDayStart } from "./time";
import { countRefunds } from "./refunds";
import { CALLCENTER_CODE } from "./sources";

export type NavCounts = { open: number; followDue: number; review: number; overdue: number; refunds: number };

export const NO_COUNTS: NavCounts = { open: 0, followDue: 0, review: 0, overdue: 0, refunds: 0 };

/**
 * The numbers on the menu badges, scoped exactly like everything else: a
 * branch counts only its own cases, the call centre only what it raised.
 * Counted once per page load.
 */
export const navCounts = cache(async function navCounts(): Promise<NavCounts> {
  const s = await currentSession();
  if (!s) return NO_COUNTS;
  if (s.role === "accountant") return { ...NO_COUNTS, refunds: await countRefunds("pending") };
  // Each sees the refunds waiting on them: the admin approves, the accountant pays.
  const refundCount = s.role === "admin" ? countRefunds("requested") : Promise.resolve(0);

  const agents = s.role === "call_center";
  const [rows, refunds] = await Promise.all([
    fetchAll<{ id: string; status: string; sla_due_at: string }>((from, to) => {
      let q = db()
        .from("cases")
        .select(agents ? "id, status, sla_due_at, qr_locations!inner ( code )" : "id, status, sla_due_at", { count: "exact" })
        .neq("status", "closed");
      if (s.role === "branch") q = q.eq("branch_id", s.branchId);
      if (agents) q = q.eq("qr_locations.code", CALLCENTER_CODE);
      return q.order("id").range(from, to);
    }),
    refundCount,
  ]);

  const now = Date.now();
  const open = rows.filter((r) => r.status !== "follow_up");
  const follow = rows.filter((r) => r.status === "follow_up");
  const recs = follow.length ? await followUpsFor(follow.map((r) => r.id)) : {};
  const today = clinicDayStart().getTime();

  return {
    refunds,
    open: open.length,
    review: open.filter((r) => r.status === "solved").length,
    overdue: open.filter((r) => new Date(r.sla_due_at).getTime() < now).length,
    followDue: follow.filter((r) => {
      const at = recs[r.id]?.at;
      return at ? new Date(`${at}T00:00:00.000+04:00`).getTime() <= today : false;
    }).length,
  };
});
