"use server";

import { revalidatePath, revalidateTag } from "next/cache";
import { db } from "@/lib/supabase";
import {
  checkCredentials, adminUser, reissueAdminSession, requireAdmin,
  requireRefundPayer, requireSession, setAdminPassword,
} from "@/lib/auth";
import { assertCaseInScope } from "@/lib/scope";
import { validateNewPassword } from "@/lib/password";
import { BRANCHES_TAG, addEvent, createCase, getBranches, getCase, relatedOpenCases, slaHoursFor } from "@/lib/cases";
import { statusLabel } from "@/lib/i18n";
import { formatLongDateTime } from "@/lib/time";
import {
  appendArchiveLog, buildZip, clearPending, deleteCases, getPending,
  setPending, voiceBytesFor,
} from "@/lib/archive";
import { listCases } from "@/lib/cases";
import {
  USERNAME_RE, generateBranchLogins, generateCallCentreLogin, removeStaffUser, saveStaffUser,
  usernameTakenElsewhere, type GeneratedLogin, type StaffKind,
} from "@/lib/users";
import { audit } from "@/lib/audit";
import { inBackground } from "@/lib/background";
import { keepRefundHistory, refundMessages } from "@/lib/refunds";
import { createApiKey, revokeApiKey } from "@/lib/apikeys";
import { clearFollowUp, setFollowUp } from "@/lib/followup";
import { clinicDayStart } from "@/lib/time";
import { addressList, getSmtp, saveSmtp, setBranchEmail, writeJson, type SmtpSettings } from "@/lib/settings";
import {
  CALLCENTER_CODE, INTAKE_KEY, MANAGER_CODE, ensureInternalLocations, intakePointAt, isInternal, type IntakeCodes,
} from "@/lib/sources";
import { sendMail } from "@/lib/mailer";
import {
  ALLOWED_TYPES, DOC_BUCKET, MAX_FILES_PER_CASE, MAX_FILES_PER_UPLOAD, MAX_FILE_BYTES,
  addEvidenceFiles, ensureBucket, extensionFor, getEvidenceFiles, removeEvidenceFile,
  type EvidenceFile,
} from "@/lib/evidence";
import { setServiceDetail } from "@/lib/service-detail";
import { notifyClosed, notifyMoved, notifyReadyForReview, notifyReminder } from "@/lib/notify";
import { currentSession } from "@/lib/auth";
import {
  BRANCH_STATUSES, CATEGORIES, NOTE_REQUIRED_STATUSES,
  STATUSES, asksServiceDetail,
} from "@/lib/types";
import type { Category, Priority, RefundStatus, Status } from "@/lib/types";

export type ActionResult = { ok: true } | { ok: false; error: string };

const STAFF_LABEL: Record<StaffKind, string> = { viewer: "View-only", accountant: "Accountant" };

function refresh(id: string) {
  revalidatePath(`/admin/cases/${id}`);
  revalidatePath("/admin/cases");
  revalidatePath("/admin/dashboard");
}

// ---------------------------------------------------------------- cases

export async function changeStatus(formData: FormData): Promise<ActionResult> {
  await requireSession();

  const id = String(formData.get("id") ?? "");
  await assertCaseInScope(id);
  const status = String(formData.get("status") ?? "") as Status;
  const note = String(formData.get("note") ?? "").trim();
  const session = await currentSession();
  const isAdmin = session?.role === "admin";

  if (!id || !STATUSES.includes(status)) return { ok: false, error: "Unknown status." };

  // Closing is the review step, and the review belongs to the administrator.
  if (status === "closed" && !isAdmin) {
    return { ok: false, error: "Only the administrator can close a case, after reviewing it." };
  }
  if (!isAdmin && !BRANCH_STATUSES.includes(status)) {
    return { ok: false, error: "That status is not available to a branch." };
  }
  if (NOTE_REQUIRED_STATUSES.includes(status) && !note) {
    return { ok: false, error: `Moving a case to "${statusLabel(status)}" needs a note.` };
  }

  const [existing, attached] = await Promise.all([getCase(id), getEvidenceFiles(id)]);
  if (!existing) return { ok: false, error: "That case no longer exists." };

  const patch: Record<string, unknown> = { status };


  // Who, which service and on what, so the same colleague, service or machine
  // showing up repeatedly becomes visible.
  if (asksServiceDetail(existing.category)) {
    await setServiceDetail(id, {
      employee: String(formData.get("employee") ?? "").trim().slice(0, 120),
      service: String(formData.get("service") ?? "").trim().slice(0, 120),
      device: String(formData.get("device") ?? "").trim().slice(0, 120),
      recordedBy: session?.username ?? "unknown",
    });
  }

  if (status === "closed") {
    if (note) patch.resolution_note = note;
    patch.closed_at = new Date().toISOString();
  }

  const { error } = await db().from("cases").update(patch).eq("id", id);
  if (error) return { ok: false, error: error.message };

  await addEvent(
    id,
    status === "closed" ? "closed" : "status",
    `Status changed to ${statusLabel(status)}.${note ? ` ${note}` : ""}`
  );

  // The administrator is told when a case needs reviewing, not on every move.
  const fresh = await getCase(id);
  if (fresh) {
    if (status === "solved") {
      inBackground(notifyReadyForReview(fresh, note, attached.length > 0));
    }
    if (status === "closed") {
      inBackground(notifyClosed(fresh, note, Number(fresh.satisfaction ?? 0)));
    }
  }

  refresh(id);
  return { ok: true };
}

export async function changePriority(formData: FormData): Promise<ActionResult> {
  await requireSession();

  const id = String(formData.get("id") ?? "");
  await assertCaseInScope(id);
  const priority = String(formData.get("priority") ?? "") as Priority;
  if (!id || !["low", "normal", "high", "urgent"].includes(priority)) {
    return { ok: false, error: "Unknown priority." };
  }

  // The SLA clock is re-derived from the case's own creation time, so raising
  // priority tightens the deadline instead of granting a fresh window.
  const { data } = await db().from("cases").select("created_at").eq("id", id).maybeSingle();
  const created = data ? new Date((data as { created_at: string }).created_at) : new Date();
  const due = new Date(created.getTime() + slaHoursFor(priority) * 3600_000);

  const { error } = await db()
    .from("cases")
    .update({ priority, sla_due_at: due.toISOString() })
    .eq("id", id);
  if (error) return { ok: false, error: error.message };

  await addEvent(id, "status", `Priority set to ${priority}. SLA due ${formatLongDateTime(due)}.`);
  refresh(id);
  return { ok: true };
}

/**
 * Corrects the patient's name or moves the case to the branch it is really
 * about. The reference keeps its original branch code, because the patient has
 * already been given it.
 */
export async function editCaseDetails(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const id = String(formData.get("id") ?? "");
  const name = String(formData.get("patient_name") ?? "").trim().slice(0, 120);
  const branchId = String(formData.get("branch_id") ?? "");
  if (!name) return { ok: false, error: "Enter the patient's name." };

  const c = id ? await getCase(id) : null;
  if (!c) return { ok: false, error: "That case no longer exists." };
  const stale = { ok: false as const, error: "This case was just changed by someone else. Reload the page and try again." };
  if (c.branch_id !== formData.get("from_branch") || c.patient_name !== formData.get("from_name")) return stale;

  const renamed = name !== c.patient_name;
  const moved = branchId !== c.branch_id;
  if (!renamed && !moved) return { ok: true };

  const patch: Record<string, unknown> = {};
  if (renamed) patch.patient_name = name;

  const from = c.branches?.name_en ?? "another branch";
  let to = from;
  if (moved) {
    const branch = (await getBranches()).find((b) => b.id === branchId && b.is_active);
    if (!branch) return { ok: false, error: "Choose an active branch." };
    to = branch.name_en;
    const point = await intakePointAt(branch.id, c.qr_locations?.code);
    if (isInternal(c.qr_locations?.code) && !point) {
      return { ok: false, error: "The case could not be moved. Try again in a moment." };
    }
    patch.branch_id = branch.id;
    patch.assigned_to = branch.name_en;
    patch.qr_location_id = point;
    // The old branch opened it; the new one has not.
    if (c.status === "opened") patch.status = "new";
  }

  // Matching the status too: a branch may be working on it at this moment.
  const { data, error } = await db()
    .from("cases").update(patch)
    .eq("id", id).eq("branch_id", c.branch_id).eq("status", c.status)
    .select("id");
  if (error) return { ok: false, error: error.message };
  if ((data ?? []).length === 0) return stale;

  if (renamed) {
    await addEvent(id, "edit", `Patient name corrected from "${c.patient_name}" to "${name}" by ${adminUser()}.`);
  }
  if (moved) {
    const point = c.qr_locations ? ` (${c.qr_locations.label_en})` : "";
    await addEvent(id, "edit", `Moved from ${from}${point} to ${to} by ${adminUser()}.`);
  }
  await audit("case_edited", adminUser(), {
    branch: to,
    detail: [c.ref, renamed ? "patient name" : "", moved ? `moved from ${from} to ${to}` : ""].filter(Boolean).join(" · "),
  });

  if (moved && c.status !== "closed") {
    const fresh = await getCase(id);
    if (fresh) inBackground(notifyMoved(fresh, from));
  }

  revalidatePath("/admin/refunds");
  refresh(id);
  return { ok: true };
}

export async function addNote(formData: FormData): Promise<ActionResult> {
  await requireSession();

  const id = String(formData.get("id") ?? "");
  await assertCaseInScope(id);
  const note = String(formData.get("note") ?? "").trim();
  if (!id || !note) return { ok: false, error: "Write a note first." };

  await addEvent(id, "note", note);
  refresh(id);
  return { ok: true };
}

export async function logContact(formData: FormData): Promise<ActionResult> {
  await requireSession();

  const id = String(formData.get("id") ?? "");
  await assertCaseInScope(id);
  const method = String(formData.get("method") ?? "call");
  const outcome = String(formData.get("outcome") ?? "").trim();
  if (!id || !outcome) return { ok: false, error: "Describe the outcome of the contact." };

  // Reaching out is what "under review" means, so record it without asking.
  const { data } = await db().from("cases").select("status").eq("id", id).maybeSingle();
  const now = (data as { status: Status } | null)?.status;
  if (now === "new" || now === "opened") {
    await db().from("cases").update({ status: "under_review" }).eq("id", id);
  }

  await addEvent(id, "contact", `Contact attempt by ${method}: ${outcome}`);
  refresh(id);
  return { ok: true };
}

export async function escalate(formData: FormData): Promise<ActionResult> {
  await requireSession();

  const id = String(formData.get("id") ?? "");
  await assertCaseInScope(id);
  const reason = String(formData.get("reason") ?? "").trim();
  if (!id || !reason) return { ok: false, error: "Escalation needs a reason." };

  const { error } = await db().from("cases").update({ status: "escalated" }).eq("id", id);
  if (error) return { ok: false, error: error.message };

  await addEvent(id, "escalation", `Escalated: ${reason}`);
  refresh(id);
  return { ok: true };
}

/**
 * A branch or the call centre asks; only the administrator can say yes. Asking
 * again replaces a request still waiting, or reopens one that was declined.
 */
export async function requestRefund(formData: FormData): Promise<ActionResult> {
  const session = await requireSession();

  const id = String(formData.get("id") ?? "");
  await assertCaseInScope(id);
  const amount = Math.round(Number(formData.get("amount")) * 100) / 100;
  const reason = String(formData.get("reason") ?? "").trim();
  if (!id) return { ok: false, error: "Missing case." };
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: "Enter a refund amount." };
  if (!reason) return { ok: false, error: "Refunds need a reason." };

  const { data, error } = await db()
    .from("cases")
    .update({ refund_amount: amount, refund_status: "requested" })
    .eq("id", id)
    .or("refund_status.is.null,refund_status.eq.requested,refund_status.eq.declined")
    .select("ref");
  if (error) return { ok: false, error: error.message };
  const moved = (data ?? []) as { ref: string }[];
  if (moved.length === 0) return { ok: false, error: "This case's refund has already been approved." };

  await addEvent(id, "refund", refundMessages.requested(amount, session.username, reason));
  await audit("refund_requested", session.username, {
    branch: session.role === "branch" ? session.branchName : null,
    detail: `${moved[0].ref} · AED ${amount.toFixed(2)}`,
  });
  revalidatePath("/admin/refunds");
  refresh(id);
  return { ok: true };
}

/** Says no to a request, or calls back an approval that has not been paid. */
export async function declineRefund(formData: FormData): Promise<ActionResult> {
  await requireAdmin();
  if (!String(formData.get("detail") ?? "").trim()) return { ok: false, error: "Say why it is declined." };
  return moveRefund(formData, ["requested", "pending"], "declined", async (c, amount, detail) => {
    await addEvent(c.id, "refund", refundMessages.declined(amount, adminUser(), detail));
    await audit("refund_declined", adminUser(), { detail: `${c.ref} · AED ${amount.toFixed(2)}` });
  });
}

export async function approveRefund(formData: FormData): Promise<ActionResult> {
  // Money leaves the clinic on this word alone, so it is the administrator's.
  await requireAdmin();

  const id = String(formData.get("id") ?? "");
  await assertCaseInScope(id);
  const amount = Math.round(Number(formData.get("amount")) * 100) / 100;
  const reason = String(formData.get("reason") ?? "").trim();

  if (!id) return { ok: false, error: "Missing case." };
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: "Enter a refund amount." };
  if (!reason) return { ok: false, error: "Refunds need a reason." };

  // Approving again would put a paid refund back in the queue to be paid twice.
  const { data, error } = await db()
    .from("cases")
    // A refund is a fact about money, not a stage: the case still has to be
    // solved by the branch and closed by the administrator.
    .update({ refund_amount: amount, refund_status: "pending" })
    .eq("id", id)
    .or("refund_status.is.null,refund_status.neq.processed")
    .select("ref");
  if (error) return { ok: false, error: error.message };
  const approved = (data ?? []) as { ref: string }[];
  if (approved.length === 0) {
    return { ok: false, error: "This case's refund has already been paid." };
  }

  await addEvent(id, "refund", refundMessages.approved(amount, adminUser(), reason));
  await audit("refund_approved", adminUser(), { detail: `${approved[0].ref} · AED ${amount.toFixed(2)}` });
  revalidatePath("/admin/refunds");
  refresh(id);
  return { ok: true };
}

/**
 * The accountant's confirmation that the money went out. Matching on the state
 * and the amount in the update itself means two people cannot both record it,
 * and a refund whose amount was changed meanwhile is not marked by accident.
 */
export async function markRefundPaid(formData: FormData): Promise<ActionResult> {
  const s = await requireRefundPayer();
  return moveRefund(formData, ["pending"], "processed", async (c, amount, detail) => {
    await addEvent(c.id, "refund", refundMessages.paid(amount, s.username, detail));
    await audit("refund_paid", s.username, { detail: `${c.ref} · AED ${amount.toFixed(2)}` });
  });
}

export async function markRefundUnpaid(formData: FormData): Promise<ActionResult> {
  const s = await requireRefundPayer();
  if (!String(formData.get("detail") ?? "").trim()) return { ok: false, error: "Say why it is not paid." };
  return moveRefund(formData, ["processed"], "pending", async (c, amount, detail) => {
    await addEvent(c.id, "refund", refundMessages.unpaid(amount, s.username, detail));
    await audit("refund_unpaid", s.username, { detail: `${c.ref} · AED ${amount.toFixed(2)}` });
  });
}

async function moveRefund(
  formData: FormData,
  from: RefundStatus[],
  to: RefundStatus,
  record: (c: { id: string; ref: string }, amount: number, detail: string) => Promise<void>
): Promise<ActionResult> {
  const id = String(formData.get("id") ?? "");
  const amount = Number(formData.get("amount"));
  const detail = String(formData.get("detail") ?? "").trim().slice(0, 200);
  if (!id || !Number.isFinite(amount)) return { ok: false, error: "Missing refund." };

  const { data, error } = await db()
    .from("cases")
    .update({ refund_status: to })
    .eq("id", id).in("refund_status", from).eq("refund_amount", amount)
    .select("id, ref");
  if (error) return { ok: false, error: error.message };

  revalidatePath("/admin/refunds");
  const moved = (data ?? []) as { id: string; ref: string }[];
  if (moved.length === 0) {
    return { ok: false, error: "This refund was just changed by someone else. Reload the page and check it." };
  }
  await record(moved[0], amount, detail);
  refresh(id);
  return { ok: true };
}

export async function closeCase(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const id = String(formData.get("id") ?? "");
  await assertCaseInScope(id);
  const note = String(formData.get("resolution_note") ?? "").trim();
  const reason = String(formData.get("closure_reason") ?? "").trim();
  const satisfaction = Number(formData.get("satisfaction"));

  if (!id) return { ok: false, error: "Missing case." };
  if (!note) return { ok: false, error: "A resolution note is required to close." };
  if (!reason) return { ok: false, error: "Choose a closure reason." };
  if (!Number.isInteger(satisfaction) || satisfaction < 1 || satisfaction > 5) {
    return { ok: false, error: "Record the patient's satisfaction from 1 to 5." };
  }

  // Closing has two outcomes: finished, or finished for now with a date to
  // look again. A follow-up case is off everyone's desk until that morning.
  const mode = String(formData.get("close_mode") ?? "permanent");
  const followDate = String(formData.get("follow_up_at") ?? "").trim();

  if (mode === "follow_up") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(followDate)) {
      return { ok: false, error: "Choose the date to look at this again." };
    }
    if (new Date(`${followDate}T00:00:00.000+04:00`).getTime() < clinicDayStart().getTime()) {
      return { ok: false, error: "Choose today or a date after it." };
    }
  }

  const existingCase = await getCase(id);
  if (existingCase && asksServiceDetail(existingCase.category)) {
    await setServiceDetail(id, {
      employee: String(formData.get("employee") ?? "").trim().slice(0, 120),
      service: String(formData.get("service") ?? "").trim().slice(0, 120),
      device: String(formData.get("device") ?? "").trim().slice(0, 120),
      recordedBy: adminUser(),
    });
  }

  const closingNow = mode !== "follow_up";
  const { error } = await db()
    .from("cases")
    .update({
      status: closingNow ? "closed" : "follow_up",
      resolution_note: note,
      closure_reason: reason,
      satisfaction,
      closed_at: closingNow ? new Date().toISOString() : null,
    })
    .eq("id", id);
  if (error) return { ok: false, error: error.message };

  // The patient's duplicates close with it, whichever way the primary ends.
  const mergeIds = formData.getAll("merge_ids").map(String).filter(Boolean);
  const merged = existingCase
    ? await closeAlongside(
        { id, ref: existingCase.ref, mobile: existingCase.mobile },
        mergeIds,
        adminUser(),
        note
      )
    : [];
  if (merged.length) {
    await addEvent(id, "note", `Also closed ${merged.length} duplicate${merged.length === 1 ? "" : "s"} from the same patient: ${merged.join(", ")}.`);
    await audit("cases_merged", adminUser(), { detail: `${existingCase?.ref} absorbed ${merged.join(", ")}` });
  }

  if (!closingNow) {
    const rec = await setFollowUp(id, { at: followDate, note, setBy: adminUser() });
    await addEvent(
      id,
      "status",
      `Follow-up set for ${followDate} (round ${rec.round}). ${note}`
    );
    await audit("follow_up_set", adminUser(), { detail: `${followDate} — round ${rec.round}` });
    refresh(id);
    revalidatePath("/admin/follow-up");
    return { ok: true };
  }

  await clearFollowUp(id);

  await addEvent(id, "closed", `Closed (${reason}) · satisfaction ${satisfaction}/5. ${note}`);
  refresh(id);
  return { ok: true };
}

// ------------------------------------------------------------- branches

export async function saveBranch(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const id = String(formData.get("id") ?? "");
  const name_en = String(formData.get("name_en") ?? "").trim();
  const name_ar = String(formData.get("name_ar") ?? "").trim();
  const is_active = formData.get("is_active") === "on";

  if (!id || !name_en || !name_ar) return { ok: false, error: "Both names are required." };

  const { error } = await db()
    .from("branches")
    .update({ name_en, name_ar, is_active })
    .eq("id", id);
  if (error) return { ok: false, error: error.message };

  revalidatePath("/admin/branches");
  revalidatePath("/admin/qr");
  revalidateTag(BRANCHES_TAG);
  return { ok: true };
}

export async function saveLocation(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const id = String(formData.get("id") ?? "");
  const label_en = String(formData.get("label_en") ?? "").trim();
  const label_ar = String(formData.get("label_ar") ?? "").trim();
  if (!id || !label_en || !label_ar) return { ok: false, error: "Both labels are required." };

  const { error } = await db()
    .from("qr_locations")
    .update({ label_en, label_ar })
    .eq("id", id);
  if (error) return { ok: false, error: error.message };

  revalidatePath("/admin/branches");
  revalidatePath("/admin/qr");
  revalidateTag(BRANCHES_TAG);
  return { ok: true };
}

export async function addLocation(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const branch_id = String(formData.get("branch_id") ?? "");
  const code = String(formData.get("code") ?? "").trim().toUpperCase();
  const label_en = String(formData.get("label_en") ?? "").trim();
  const label_ar = String(formData.get("label_ar") ?? "").trim();

  if (!branch_id || !code || !label_en || !label_ar) {
    return { ok: false, error: "Code and both labels are required." };
  }
  if (!/^[A-Z0-9]{2,8}$/.test(code)) {
    return { ok: false, error: "Use 2–8 letters or digits for the code, e.g. TR2." };
  }

  const { error } = await db()
    .from("qr_locations")
    .insert({ branch_id, code, label_en, label_ar });
  if (error) {
    return {
      ok: false,
      error: error.code === "23505" ? "That code already exists at this branch." : error.message,
    };
  }

  revalidatePath("/admin/branches");
  revalidatePath("/admin/qr");
  revalidateTag(BRANCHES_TAG);
  return { ok: true };
}

export async function deleteLocation(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const id = String(formData.get("id") ?? "");
  if (!id) return { ok: false, error: "Missing location." };

  const { error } = await db().from("qr_locations").delete().eq("id", id);
  if (error) {
    return {
      ok: false,
      error: error.code === "23503"
        ? "Cases already reference this location, so it cannot be removed."
        : error.message,
    };
  }

  revalidatePath("/admin/branches");
  revalidatePath("/admin/qr");
  revalidateTag(BRANCHES_TAG);
  return { ok: true };
}

// ------------------------------------------------------------- credentials

export async function changePassword(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const current = String(formData.get("current_password") ?? "");
  const next = String(formData.get("new_password") ?? "");
  const confirm = String(formData.get("confirm_password") ?? "");

  if (!(await checkCredentials(adminUser(), current))) {
    return { ok: false, error: "That is not the current password." };
  }

  const problem = validateNewPassword(next, confirm, current);
  if (problem) return { ok: false, error: problem };

  // Re-issue this session against the new password, or the change would log
  // the person making it straight out along with everyone else.
  const pv = await setAdminPassword(next);
  await reissueAdminSession(pv);
  await audit("password_change", adminUser(), { detail: "Admin password changed" });

  revalidatePath("/admin/settings");
  return { ok: true };
}

// ---------------------------------------------------------------- archiving

/**
 * A second password, separate from the admin login, because this is the only
 * action in the system that destroys patient records. It lives in an
 * environment variable rather than the source: the repository is public, and a
 * password that deletes data must not be readable by everyone.
 */
function masterPasswordOk(supplied: string): boolean {
  const master = process.env.ARCHIVE_MASTER_PASS ?? "";
  return master.length > 0 && supplied === master;
}

export async function prepareArchive(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  if (!masterPasswordOk(String(formData.get("master") ?? ""))) {
    return { ok: false, error: "That is not the archive password." };
  }

  const scope = String(formData.get("scope") ?? "closed");
  const beforeRaw = String(formData.get("before") ?? "").trim();

  let rows = await listCases({}, 5000);
  if (scope !== "all") {
    // Only closed cases are finished now; "solved" still awaits review.
    rows = rows.filter((c) => c.status === "closed");
  }
  if (beforeRaw) {
    const cutoff = new Date(`${beforeRaw}T23:59:59.999+04:00`).getTime();
    rows = rows.filter((c) => new Date(c.created_at).getTime() <= cutoff);
  }

  // Archiving deletes the case, and a refund in progress would vanish with it.
  const inProgress = (c: { refund_status: RefundStatus | null }) =>
    c.refund_status === "pending" || c.refund_status === "requested";
  const unpaid = rows.filter(inProgress).length;
  rows = rows.filter((c) => !inProgress(c));

  if (rows.length === 0) {
    return {
      ok: false,
      error: unpaid
        ? "Every case in that selection has a refund still in progress, so none can be archived yet."
        : "No cases match that selection.",
    };
  }

  const refs = rows.map((r) => r.ref).sort();
  await setPending({
    caseIds: rows.map((r) => r.id),
    refs,
    count: rows.length,
    voiceCount: rows.filter((r) => r.voice_url).length,
    voiceBytes: await voiceBytesFor(rows),
    scope: scope === "all" ? "All cases" : "Closed and resolved",
    preparedAt: new Date().toISOString(),
    downloadedAt: null,
  });

  await audit("archive_prepared", adminUser(), {
    detail: `${rows.length} case${rows.length === 1 ? "" : "s"} staged (${scope === "all" ? "all cases" : "closed and resolved"})`,
  });
  revalidatePath("/admin/settings");
  return { ok: true };
}

export async function cancelArchive(): Promise<ActionResult> {
  await requireAdmin();
  await clearPending();
  revalidatePath("/admin/settings");
  return { ok: true };
}

/**
 * Deletes exactly the ids written into the ZIP. Cases created after the batch
 * was prepared are untouched, so nothing disappears unarchived.
 */
export async function confirmArchiveDelete(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  if (!masterPasswordOk(String(formData.get("master") ?? ""))) {
    return { ok: false, error: "That is not the archive password." };
  }
  if (String(formData.get("confirm") ?? "").trim().toUpperCase() !== "DELETE") {
    return { ok: false, error: 'Type DELETE to confirm.' };
  }

  const pending = await getPending();
  if (!pending) return { ok: false, error: "Nothing is prepared for archiving." };
  if (!pending.downloadedAt) {
    return { ok: false, error: "Download the archive first — nothing is deleted until you hold the file." };
  }

  // Checked again here: a refund may have been asked for since the download.
  const { unfinished } = await keepRefundHistory(pending.caseIds);
  if (unfinished.length) {
    return {
      ok: false,
      error: `A refund is now in progress on ${unfinished.slice(0, 5).join(", ")}. Finish it, or cancel and prepare the archive again.`,
    };
  }

  await deleteCases(pending.caseIds);
  await appendArchiveLog({
    at: new Date().toISOString(),
    caseCount: pending.count,
    voiceCount: pending.voiceCount,
    bytesFreed: pending.voiceBytes,
    refFirst: pending.refs[0] ?? "",
    refLast: pending.refs[pending.refs.length - 1] ?? "",
    scope: pending.scope,
    note: `${pending.count} cases and ${pending.voiceCount} voice notes exported and removed.`,
  });
  await clearPending();
  await audit("archive_deleted", adminUser(), {
    detail: `${pending.count} case${pending.count === 1 ? "" : "s"} and ${pending.voiceCount} recording${pending.voiceCount === 1 ? "" : "s"} removed (${pending.refs[0] ?? ""} to ${pending.refs[pending.refs.length - 1] ?? ""})`,
  });

  revalidatePath("/admin/settings");
  revalidatePath("/admin/cases");
  revalidatePath("/admin/dashboard");
  return { ok: true };
}

// ------------------------------------------------------------ branch logins

export type LoginsResult =
  | { ok: true; logins: GeneratedLogin[] }
  | { ok: false; error: string };

/**
 * Creates logins for branches that have none, or resets them all. The plaintext
 * passwords come back once, for the admin to hand out — only hashes are stored,
 * so there is no way to read them again afterwards.
 */
export async function createBranchLogins(formData: FormData): Promise<LoginsResult> {
  await requireAdmin();

  const reset = formData.get("reset") === "on";
  const only = String(formData.get("only") ?? "").trim() || undefined;

  try {
    const logins = await generateBranchLogins({ only, reset });
    if (logins.length === 0) {
      return { ok: false, error: "Every branch already has a login. Tick reset to reissue them." };
    }
    await audit("branch_logins", adminUser(), {
      detail: `${logins.length} login${logins.length === 1 ? "" : "s"} issued${reset ? " (full reset)" : ""}`,
    });
    revalidatePath("/admin/settings");
    return { ok: true, logins };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Could not create logins." };
  }
}

/**
 * Called when a case is viewed. Only the case's own branch opening it counts
 * as the response: the admin or call centre looking at it leaves it "New
 * case", so the branch's response clock keeps running until they see it.
 */
export async function markOpened(caseId: string): Promise<void> {
  try {
    const session = await currentSession();
    if (!session || session.role !== "branch") return;

    const { data } = await db().from("cases").select("status, branch_id").eq("id", caseId).maybeSingle();
    const row = data as { status: Status; branch_id: string } | null;
    if (row?.status !== "new" || row.branch_id !== session.branchId) return;

    await db().from("cases").update({ status: "opened" }).eq("id", caseId);
    await addEvent(caseId, "status", `Opened by ${session.branchName} branch (${session.username}).`);
    revalidatePath("/admin/cases");
  } catch {
    // Opening a case must never fail because of bookkeeping.
  }
}

// -------------------------------------------------------------- email setup

export async function saveSmtpSettings(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const existing = await getSmtp();
  const typed = String(formData.get("pass") ?? "");

  const next: SmtpSettings = {
    host: String(formData.get("host") ?? "").trim(),
    port: Number(formData.get("port") ?? 465) || 465,
    secure: formData.get("secure") === "on",
    user: String(formData.get("user") ?? "").trim(),
    // Blank means "leave it alone" — the field is never pre-filled with it.
    pass: typed || existing.pass,
    fromName: String(formData.get("fromName") ?? "").trim() || "Lumiere Patient Feedback",
    fromEmail: String(formData.get("fromEmail") ?? "").trim(),
    adminEmail: String(formData.get("adminEmail") ?? "").trim(),
    ccEmails: String(formData.get("ccEmails") ?? "").trim(),
    enabled: formData.get("enabled") === "on",
  };

  if (!next.host) return { ok: false, error: "Enter the SMTP server address." };
  if (!next.fromEmail) return { ok: false, error: "Enter the address mail should come from." };
  if (next.enabled && !next.pass) return { ok: false, error: "Enter the password before switching notifications on." };

  await saveSmtp(next);
  await audit("smtp_settings", adminUser(), {
    detail: next.enabled ? "Email notifications on" : "Email notifications off",
  });
  revalidatePath("/admin/settings");
  return { ok: true };
}

export async function sendTestEmail(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const to = String(formData.get("to") ?? "").trim();
  if (!to) return { ok: false, error: "Enter an address to send the test to." };

  const res = await sendMail(
    [to],
    "Lumiere — test message",
    `<p style="margin:0 0 4px;font-size:16px;color:#c9a84c">Email is working</p>
     <p style="margin:0;color:#a89364;font-size:13px">
       If you can read this, the clinic's feedback system can reach you. Nothing else
       needs doing.
     </p>`
  );
  if (!res.ok) return { ok: false, error: res.error };

  await audit("smtp_settings", adminUser(), { detail: `Test message sent to ${to}` });
  return { ok: true };
}

export async function saveBranchEmail(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const code = String(formData.get("code") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  if (!code) return { ok: false, error: "Missing branch." };
  const list = addressList(email);
  const bad = list.find((a) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a));
  if (bad) return { ok: false, error: `"${bad}" does not look like an email address.` };
  if (list.length > 10) return { ok: false, error: "Use at most 10 addresses per branch." };

  await setBranchEmail(code, email);
  revalidatePath("/admin/settings");
  revalidatePath("/admin/branches");
  return { ok: true };
}

// ------------------------------------------------------------- add a branch

export async function createBranch(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const code = String(formData.get("code") ?? "").trim().toUpperCase();
  const name_en = String(formData.get("name_en") ?? "").trim();
  const name_ar = String(formData.get("name_ar") ?? "").trim();

  if (!/^[A-Z0-9]{2,8}$/.test(code)) {
    return { ok: false, error: "Use 2–8 letters or digits for the code, for example BR11." };
  }
  if (!name_en || !name_ar) return { ok: false, error: "Both names are required." };

  const { data, error } = await db()
    .from("branches")
    .insert({ code, name_en, name_ar, is_active: true })
    .select("id")
    .single();
  if (error) {
    return {
      ok: false,
      error: error.code === "23505" ? "That branch code already exists." : error.message,
    };
  }

  // A branch with no QR points cannot receive anything, so seed the usual three.
  const branchId = (data as { id: string }).id;
  await db().from("qr_locations").insert([
    { branch_id: branchId, code: "REC", label_en: "Reception", label_ar: "الاستقبال" },
    { branch_id: branchId, code: "TR1", label_en: "Treatment Room", label_ar: "غرفة العلاج" },
    { branch_id: branchId, code: "WA1", label_en: "Waiting Area", label_ar: "منطقة الانتظار" },
  ]);

  await audit("branch_added", adminUser(), { detail: `${code} — ${name_en}` });
  revalidatePath("/admin/branches");
  revalidatePath("/admin/qr");
  revalidatePath("/admin/settings");
  revalidatePath("/start");
  revalidateTag(BRANCHES_TAG);
  return { ok: true };
}

// ------------------------------------------------------------ intake links

export async function saveIntakeCodes(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const clean = (v: unknown) => String(v ?? "").trim().replace(/[^A-Za-z0-9_-]/g, "");
  const codes: IntakeCodes = {
    branch: clean(formData.get("branch")),
    "call-center": clean(formData.get("callcenter")),
  };

  await writeJson(INTAKE_KEY, codes);
  await ensureInternalLocations();
  await audit("intake_codes", adminUser(), {
    detail:
      codes.branch && codes["call-center"]
        ? "Both intake links protected"
        : "One or both intake links left unguarded",
  });
  revalidatePath("/admin/settings");
  revalidateTag(BRANCHES_TAG);
  return { ok: true };
}

// ------------------------------------------------------- delete one case

/**
 * Removes a single case outright — for a test entry, a duplicate or spam.
 * Unlike archiving there is no export first, so it is administrator-only,
 * needs the archive password, and asks for the reference to be typed out:
 * the point is that it cannot happen by a mis-click on the wrong row.
 */
export async function deleteOneCase(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const id = String(formData.get("id") ?? "");
  const typedRef = String(formData.get("confirm_ref") ?? "").trim().toUpperCase();

  if (!masterPasswordOk(String(formData.get("master") ?? ""))) {
    return { ok: false, error: "That is not the archive password." };
  }
  if (!id) return { ok: false, error: "Missing case." };

  const c = await getCase(id);
  if (!c) return { ok: false, error: "That case no longer exists." };

  if (typedRef !== c.ref.toUpperCase()) {
    return { ok: false, error: `Type ${c.ref} exactly to confirm you mean this case.` };
  }

  await deleteCases([id]);
  await audit("case_deleted", adminUser(), {
    branch: c.branches?.name_en ?? null,
    detail: `${c.ref} — ${c.patient_name} — permanently removed`,
  });

  revalidatePath("/admin/cases");
  revalidatePath("/admin/dashboard");
  return { ok: true };
}

// ------------------------------------------------- log a complaint in-app

export type LoggedResult = { ok: true; ref: string } | { ok: false; error: string };

/**
 * A complaint raised by staff rather than by the patient. A branch may only
 * raise one against itself; the call centre and the administrator may pick any
 * branch. The case then follows the ordinary cycle.
 */
export async function logComplaint(formData: FormData): Promise<LoggedResult> {
  const session = await requireSession();

  const wantedBranch = String(formData.get("branchCode") ?? "").trim().toUpperCase();
  const category = String(formData.get("category") ?? "");
  if (!CATEGORIES.includes(category as Category)) {
    return { ok: false, error: "Choose what the complaint is about." };
  }

  let branchCode = wantedBranch;
  let locationCode: string;

  if (session.role === "branch") {
    // Ignore whatever was posted: a branch raises against itself, full stop.
    branchCode = session.branchCode;
    locationCode = MANAGER_CODE;
  } else if (session.role === "call_center") {
    locationCode = CALLCENTER_CODE;
  } else {
    locationCode = String(formData.get("channel") ?? "") === "cc" ? CALLCENTER_CODE : MANAGER_CODE;
  }

  if (!branchCode) return { ok: false, error: "Choose the branch this concerns." };

  try {
    await ensureInternalLocations();
    const { ref, id } = await createCase({
      branchCode,
      locationCode,
      category: category as Category,
      description: String(formData.get("description") ?? "").slice(0, 4000),
      patientName: String(formData.get("patientName") ?? "").slice(0, 120),
      mobile: String(formData.get("mobile") ?? ""),
      preferredLang: String(formData.get("preferredLang") ?? "en") === "ar" ? "ar" : "en",
      contactMethod:
        String(formData.get("contactMethod") ?? "call") === "whatsapp" ? "whatsapp" : "call",
      preferredTime: (["morning", "afternoon", "evening"].includes(
        String(formData.get("preferredTime") ?? "")
      )
        ? String(formData.get("preferredTime"))
        : "morning") as "morning" | "afternoon" | "evening",
      voice: null,
      service: {
        employee: String(formData.get("employee") ?? ""), service: String(formData.get("service") ?? ""),
        recordedBy: session.username,
      },
    });

    await addEvent(id, "note", `Raised by ${session.username} on the patient's behalf.`);
    await audit("case_logged", session.username, {
      branch: session.role === "branch" ? session.branchName : branchCode,
      detail: `${ref} raised on a patient's behalf`,
    });

    revalidatePath("/admin/cases");
    revalidatePath("/admin/logged");
    revalidatePath("/admin/dashboard");
    return { ok: true, ref };
  } catch (e) {
    const msg = e instanceof Error ? e.message : "FAILED";
    const friendly: Record<string, string> = {
      INVALID_BRANCH: "That branch is not available.",
      INVALID_MOBILE: "Enter a valid UAE mobile, for example 050 123 4567.",
      INVALID_NAME: "Enter the patient's name.",
      EMPTY_DETAILS: "Write down what the patient told you.",
    };
    return { ok: false, error: friendly[msg] ?? "Could not save it. Try again." };
  }
}

export async function createCallCentreLogin(): Promise<LoginsResult> {
  await requireAdmin();
  const { username, password } = await generateCallCentreLogin();
  await audit("branch_logins", adminUser(), { detail: "Call centre login issued" });
  revalidatePath("/admin/settings");
  return {
    ok: true,
    logins: [{ branchCode: "CC", branchName: "Call centre", username, password }],
  };
}


// ------------------------------------------------------------ view-only users

/**
 * Creates or resets a named login: a viewer or an accountant. The admin
 * chooses the password, so it is checked against the same rules as the admin's
 * own; existing sessions of that login end when it changes.
 */
export async function saveStaffLogin(kind: StaffKind, formData: FormData): Promise<ActionResult> {
  await requireAdmin();
  if (!(kind in STAFF_LABEL)) return { ok: false, error: "Unknown kind of login." };
  const username = String(formData.get("username") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");

  if (!USERNAME_RE.test(username)) {
    return { ok: false, error: "Use 3–32 lowercase letters, numbers, dots, dashes or underscores." };
  }
  if (username === adminUser().toLowerCase() || (await usernameTakenElsewhere(kind, username))) {
    return { ok: false, error: "That username is already used by another login." };
  }
  const problem = validateNewPassword(password, password, "");
  if (problem) return { ok: false, error: problem };

  await saveStaffUser(kind, username, password);
  await audit(`${kind}_saved`, adminUser(), { detail: `${STAFF_LABEL[kind]} login "${username}" saved` });
  revalidatePath("/admin/settings");
  return { ok: true };
}

export async function removeStaffLogin(kind: StaffKind, formData: FormData): Promise<ActionResult> {
  await requireAdmin();
  if (!(kind in STAFF_LABEL)) return { ok: false, error: "Unknown kind of login." };
  const username = String(formData.get("username") ?? "").trim().toLowerCase();
  if (!username) return { ok: false, error: "No username given." };
  await removeStaffUser(kind, username);
  await audit(`${kind}_removed`, adminUser(), { detail: `${STAFF_LABEL[kind]} login "${username}" removed` });
  revalidatePath("/admin/settings");
  return { ok: true };
}

// ----------------------------------------------------- close duplicates too

/**
 * Closes the same patient's other open cases alongside the one being closed.
 * The ids arrive from the form, so each is re-checked here against the
 * primary's mobile — a forged id for someone else's case is silently skipped,
 * never closed.
 */
async function closeAlongside(
  primary: { id: string; ref: string; mobile: string },
  requested: string[],
  by: string,
  note: string
): Promise<string[]> {
  if (requested.length === 0) return [];
  const eligible = await relatedOpenCases(primary.mobile, primary.id);
  const allowed = new Set(eligible.map((c) => c.id));
  const toClose = eligible.filter((c) => requested.includes(c.id) && allowed.has(c.id));
  if (toClose.length === 0) return [];

  const now = new Date().toISOString();
  const { error } = await db()
    .from("cases")
    .update({
      status: "closed",
      closed_at: now,
      resolution_note: `Closed together with ${primary.ref} — the same complaint from the same patient.${note ? ` ${note}` : ""}`,
      closure_reason: "Duplicate of another case",
    })
    .in("id", toClose.map((c) => c.id));
  if (error) throw error;

  for (const c of toClose) {
    // A merged case must not keep a follow-up reminder firing on its own.
    await clearFollowUp(c.id);
    await addEvent(c.id, "closed", `Closed together with ${primary.ref} by ${by} — same patient, same complaint.`);
    revalidatePath(`/admin/cases/${c.id}`);
  }
  return toClose.map((c) => c.ref);
}

// ------------------------------------------------------------- follow-ups

/** Push a case out to a new date, from the follow-up view. */
export async function rescheduleFollowUp(formData: FormData): Promise<ActionResult> {
  const session = await requireSession();
  const id = String(formData.get("id") ?? "");
  await assertCaseInScope(id);

  const at = String(formData.get("follow_up_at") ?? "").trim();
  const note = String(formData.get("note") ?? "").trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(at)) return { ok: false, error: "Choose a date." };
  if (new Date(`${at}T00:00:00.000+04:00`).getTime() < clinicDayStart().getTime()) {
    return { ok: false, error: "Choose today or a date after it." };
  }
  if (!note) return { ok: false, error: "Say what still needs checking." };

  const rec = await setFollowUp(id, { at, note, setBy: session.username });
  await db().from("cases").update({ status: "follow_up", closed_at: null }).eq("id", id);
  await addEvent(id, "note", `Follow-up moved to ${at} (round ${rec.round}). ${note}`);
  await audit("follow_up_set", session.username, { detail: `${at} — round ${rec.round}` });

  refresh(id);
  revalidatePath("/admin/follow-up");
  return { ok: true };
}

/** Nothing further needed — the case is finished for good. */
export async function closePermanently(formData: FormData): Promise<ActionResult> {
  await requireAdmin();

  const id = String(formData.get("id") ?? "");
  const note = String(formData.get("note") ?? "").trim();
  if (!id) return { ok: false, error: "Missing case." };
  if (!note) return { ok: false, error: "Say what the follow-up found." };

  const { error } = await db()
    .from("cases")
    .update({ status: "closed", closed_at: new Date().toISOString() })
    .eq("id", id);
  if (error) return { ok: false, error: error.message };

  await clearFollowUp(id);
  await addEvent(id, "closed", `Follow-up complete, closed for good. ${note}`);

  const primary = await getCase(id);
  const mergeIds = formData.getAll("merge_ids").map(String).filter(Boolean);
  if (primary && mergeIds.length) {
    const merged = await closeAlongside(
      { id, ref: primary.ref, mobile: primary.mobile }, mergeIds, adminUser(), note
    );
    if (merged.length) {
      await addEvent(id, "note", `Also closed ${merged.length} duplicate${merged.length === 1 ? "" : "s"}: ${merged.join(", ")}.`);
      await audit("cases_merged", adminUser(), { detail: `${primary.ref} absorbed ${merged.join(", ")}` });
    }
  }

  const fresh = await getCase(id);
  if (fresh) inBackground(notifyClosed(fresh, note, Number(fresh.satisfaction ?? 0)));

  refresh(id);
  revalidatePath("/admin/follow-up");
  return { ok: true };
}

// ---------------------------------------------------------- manual reminder

export type ReminderResult =
  | { ok: true; summary: string }
  | { ok: false; error: string };

/**
 * A nudge sent by hand when a case has gone quiet. Administrator only — a
 * branch chasing itself is not a reminder, and management is copied, so this
 * is not something to fire off casually.
 */
export async function sendCaseReminder(formData: FormData): Promise<ReminderResult> {
  await requireAdmin();

  const id = String(formData.get("id") ?? "");
  const message = String(formData.get("message") ?? "").trim().slice(0, 1000);
  if (!id) return { ok: false, error: "Missing case." };

  const c = await getCase(id);
  if (!c) return { ok: false, error: "That case no longer exists." };

  const res = await notifyReminder(c, message, adminUser());
  if (!res.ok) return { ok: false, error: res.error ?? "Could not send the reminder." };

  await addEvent(id, "note", `Reminder emailed by ${adminUser()}.${message ? ` ${message}` : ""}`);
  await audit("reminder_sent", adminUser(), {
    branch: c.branches?.name_en ?? null,
    detail: `${c.ref} — ${res.to.length} recipient${res.to.length === 1 ? "" : "s"}${
      res.cc.length ? `, ${res.cc.length} copied` : ""
    }`,
  });

  refresh(id);
  const ccNote = res.cc.length ? `, copying ${res.cc.length} management address${res.cc.length === 1 ? "" : "es"}` : "";
  return { ok: true, summary: `Reminder sent to ${res.to.join(", ")}${ccNote}.` };
}

// --------------------------------------------------- one-off data migration

/**
 * Folds the two old service topics into the single "Concern after service".
 * Idempotent, so running it twice changes nothing the second time.
 */
export async function mergeServiceCategories(): Promise<ActionResult> {
  await requireAdmin();

  const { data, error } = await db()
    .from("cases")
    .update({ category: "concern" })
    .in("category", ["treatment", "medical"])
    .select("id");
  if (error) return { ok: false, error: error.message };

  const n = (data ?? []).length;
  await audit("category_merge", adminUser(), { detail: `${n} case${n === 1 ? "" : "s"} moved` });
  revalidatePath("/admin/cases");
  revalidatePath("/admin/dashboard");
  return { ok: true };
}


// --------------------------------------------------- signed complaint forms

export type UploadSlot = { path: string; signedUrl: string; name: string };
export type PrepareResult = { ok: true; slots: UploadSlot[] } | { ok: false; error: string };

/**
 * Hands the browser one signed upload URL per file. The bytes then go straight
 * to storage, never through this function — that is the point, since a phone
 * photo of a form is routinely larger than a server action will accept.
 */
export async function prepareEvidenceUpload(
  caseId: string,
  files: { name: string; type: string; size: number }[]
): Promise<PrepareResult> {
  await assertCaseInScope(caseId);

  if (files.length === 0) return { ok: false, error: "Choose at least one file." };
  if (files.length > MAX_FILES_PER_UPLOAD) {
    return { ok: false, error: `Up to ${MAX_FILES_PER_UPLOAD} files at a time.` };
  }

  const c = await getCase(caseId);
  if (!c) return { ok: false, error: "That case no longer exists." };

  const existing = await getEvidenceFiles(caseId);
  if (existing.length + files.length > MAX_FILES_PER_CASE) {
    return { ok: false, error: `A case can hold up to ${MAX_FILES_PER_CASE} files.` };
  }

  for (const f of files) {
    if (!ALLOWED_TYPES.includes(f.type)) {
      return { ok: false, error: `"${f.name}" is not a PDF or a photo.` };
    }
    if (f.size > MAX_FILE_BYTES) return { ok: false, error: `"${f.name}" is larger than 10 MB.` };
    if (f.size === 0) return { ok: false, error: `"${f.name}" is empty.` };
  }

  await ensureBucket();
  const stamp = Date.now();
  const slots: UploadSlot[] = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const rand = Math.random().toString(36).slice(2, 7);
    const path = `${c.ref}/signed-form-${stamp}-${i + 1}-${rand}.${extensionFor(f.type)}`;
    const { data, error } = await db().storage.from(DOC_BUCKET).createSignedUploadUrl(path);
    if (error || !data) return { ok: false, error: "Could not prepare the upload. Try again." };
    slots.push({ path, signedUrl: data.signedUrl, name: f.name });
  }
  return { ok: true, slots };
}

/**
 * Records files the browser says it uploaded — but only those that are under
 * this case's own folder and actually present in storage. A path for another
 * case, or a file whose upload failed, is never written into the record.
 */
export async function recordEvidenceUpload(
  caseId: string,
  uploaded: { path: string; name: string; size: number; type: string }[]
): Promise<{ ok: true; count: number } | { ok: false; error: string }> {
  const session = await requireSession();
  await assertCaseInScope(caseId);

  const c = await getCase(caseId);
  if (!c) return { ok: false, error: "That case no longer exists." };

  const { data: listed } = await db().storage.from(DOC_BUCKET).list(c.ref, { limit: 1000 });
  const present = new Set((listed ?? []).map((o) => `${c.ref}/${o.name}`));

  const now = new Date().toISOString();
  const good: EvidenceFile[] = uploaded
    .filter((u) => u.path.startsWith(`${c.ref}/`) && present.has(u.path))
    .map((u) => ({
      path: u.path,
      name: u.name.slice(0, 160),
      size: u.size,
      type: u.type,
      at: now,
      by: session.username,
    }));

  if (good.length === 0) return { ok: false, error: "None of the files arrived. Try again." };

  await addEvidenceFiles(caseId, good);
  await addEvent(
    caseId,
    "evidence",
    good.length === 1
      ? `Signed complaint form attached: ${good[0].name}`
      : `${good.length} signed-form files attached: ${good.map((g) => g.name).join(", ")}`
  );
  refresh(caseId);
  return { ok: true, count: good.length };
}

/** Removing a document is the administrator's call, and it is logged. */
export async function removeEvidence(formData: FormData): Promise<ActionResult> {
  await requireAdmin();
  const caseId = String(formData.get("id") ?? "");
  const path = String(formData.get("path") ?? "");
  if (!caseId || !path) return { ok: false, error: "Missing file." };

  const gone = await removeEvidenceFile(caseId, path);
  if (!gone) return { ok: false, error: "That file is no longer attached." };

  await addEvent(caseId, "evidence", `Signed-form file removed by ${adminUser()}: ${gone.name}`);
  await audit("evidence_removed", adminUser(), { detail: gone.name });
  refresh(caseId);
  return { ok: true };
}

// ------------------------------------------------------------ API keys

export type NewKeyResult = { ok: true; key: string; name: string } | { ok: false; error: string };

export async function createManagementKey(formData: FormData): Promise<NewKeyResult> {
  await requireAdmin();
  const name = String(formData.get("name") ?? "").trim().slice(0, 60);
  const branchId = String(formData.get("branch") ?? "").trim() || null;
  if (!name) return { ok: false, error: "Name the key after the system that will use it." };

  const { key } = await createApiKey({ name, branchId, createdBy: adminUser() });
  await audit("api_key_created", adminUser(), { detail: `${name}${branchId ? " (one branch)" : " (clinic-wide)"}` });
  revalidatePath("/admin/api");
  return { ok: true, key, name };
}

export async function revokeManagementKey(formData: FormData): Promise<ActionResult> {
  await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const gone = await revokeApiKey(id);
  if (!gone) return { ok: false, error: "That key is already revoked." };
  await audit("api_key_revoked", adminUser(), { detail: gone.name });
  revalidatePath("/admin/api");
  return { ok: true };
}
