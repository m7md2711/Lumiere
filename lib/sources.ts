import { db } from "./supabase";
import { revalidateTag } from "next/cache";
import { BRANCHES_TAG, getBranches, getLocations } from "./cases";
import type { Branch } from "./types";

/**
 * Where a case came in. A patient scanning the QR at reception is one route;
 * a complaint made face to face to a branch manager, or by phone to the call
 * centre, is another — same workflow, but worth counting apart, because an
 * internally logged complaint never reached the patient-facing form at all.
 *
 * Intake points are modelled as qr_locations with reserved codes rather than a
 * new column: the branch/location relationship already exists, filtering and
 * the case detail view already understand it, and it needs no migration
 * against a live database. These two never get a printed QR poster.
 */
export const MANAGER_CODE = "MGR";
export const CALLCENTER_CODE = "CC";

export const INTERNAL_CODES = [MANAGER_CODE, CALLCENTER_CODE] as const;

export type Channel = "branch" | "call-center";

export type Source = "patient" | "branch_manager" | "call_center";

export const channelCode: Record<Channel, string> = {
  branch: MANAGER_CODE,
  "call-center": CALLCENTER_CODE,
};

export const channelMeta: Record<Channel, { en: string; ar: string; blurb: string }> = {
  branch: {
    en: "Branch manager",
    ar: "مدير الفرع",
    blurb: "A patient raised this in person at the branch.",
  },
  "call-center": {
    en: "Call centre",
    ar: "مركز الاتصال",
    blurb: "A patient raised this by phone.",
  },
};

export function sourceOf(locationCode: string | null | undefined): Source {
  if (locationCode === MANAGER_CODE) return "branch_manager";
  if (locationCode === CALLCENTER_CODE) return "call_center";
  return "patient";
}

export function isInternal(locationCode: string | null | undefined): boolean {
  return sourceOf(locationCode) !== "patient";
}

export const sourceLabels: Record<Source, string> = {
  patient: "Patient — scanned or linked",
  branch_manager: "Logged by a branch manager",
  call_center: "Logged by the call centre",
};

export const sourceShort: Record<Source, string> = {
  patient: "Patient",
  branch_manager: "Branch manager",
  call_center: "Call centre",
};

/**
 * Makes sure every active branch has the two internal intake points. Safe to
 * call repeatedly — existing rows are left alone.
 */
export async function ensureInternalLocations(): Promise<void> {
  const branches = (await getBranches()).filter((b) => b.is_active);
  if (branches.length === 0) return;

  // This used to upsert twenty rows on every view of the intake and "raise"
  // pages, even though they had existed for weeks. Check the cached list
  // first and write only what is genuinely missing — normally nothing.
  const existing = await getLocations();
  const have = new Set(existing.map((l) => `${l.branch_id}:${l.code}`));
  const missing = branches.filter(
    (b) => !have.has(`${b.id}:${MANAGER_CODE}`) || !have.has(`${b.id}:${CALLCENTER_CODE}`)
  );
  if (missing.length === 0) return;

  const rows = missing.flatMap((b) => [
    {
      branch_id: b.id,
      code: MANAGER_CODE,
      label_en: "Branch manager",
      label_ar: "مدير الفرع",
    },
    {
      branch_id: b.id,
      code: CALLCENTER_CODE,
      label_en: "Call centre",
      label_ar: "مركز الاتصال",
    },
  ]);

  // onConflict leaves anything already there untouched.
  await db().from("qr_locations").upsert(rows, {
    onConflict: "branch_id,code",
    ignoreDuplicates: true,
  });
}

/**
 * The intake point a case should have at another branch. "Logged by the call
 * centre" is true wherever the case goes — and is how the call centre keeps
 * seeing it — but the desk whose QR was scanned belongs to the old branch only.
 */
export async function intakePointAt(branchId: string, code: string | null | undefined): Promise<string | null> {
  if (!code || !isInternal(code)) return null;
  await ensureInternalLocations();
  const { data, error } = await db()
    .from("qr_locations").select("id").eq("branch_id", branchId).eq("code", code).maybeSingle();
  if (error) throw error;
  return (data as { id: string } | null)?.id ?? null;
}

// ------------------------------------------------------------ access codes

export const INTAKE_KEY = "intake_codes";

export type IntakeCodes = { branch: string; "call-center": string };

export const defaultIntakeCodes: IntakeCodes = { branch: "", "call-center": "" };

/**
 * These links create real cases, so they are not left wide open. A blank code
 * means the link is unguarded, which the settings page says plainly.
 */
export function intakeLinkFor(channel: Channel, code: string): string {
  const b = (process.env.NEXT_PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");
  const q = code ? `?k=${encodeURIComponent(code)}` : "";
  return `${b}/intake/${channel}${q}`;
}

// ------------------------------------------------------ call centre branch

/**
 * The call centre is also a branch of its own for complaints about it:
 * patients at any branch can say their complaint is about the call centre
 * rather than the branch, and its manager signs in like a branch and sees only
 * its cases. It is an ordinary row in `branches` under a reserved code, so
 * every list, dashboard and email setting already understands it.
 */
export const CALLCENTRE_BRANCH_CODE = "CC";
export const CALLCENTRE_BRANCH = { name_en: "Call Center", name_ar: "مركز الاتصال" };

export function isCallCentreBranch(code: string | null | undefined): boolean {
  return (code ?? "").toUpperCase() === CALLCENTRE_BRANCH_CODE;
}

/** The call centre branch, if it exists and is active. Read from the cached list. */
export async function getCallCentreBranch() {
  return (await getBranches()).find((b) => isCallCentreBranch(b.code) && b.is_active) ?? null;
}

const CC_SETUP_KEY = "callcentre_branch_setup";
let setupSettled = false;
let lastSetupAttempt = 0;

/**
 * Makes sure the call centre branch exists and is switched on — once. An
 * older inactive "CC" row is switched back on and renamed; otherwise the row
 * is created. A flag in app_settings records that this has been done, so if
 * the admin later deactivates the branch on purpose, it stays off.
 *
 * Normally free: the cached branch list already has it. Returns the branch
 * when it is active, for pages that want to show it in this same request.
 */
export async function ensureCallCentreBranch(): Promise<Branch | null> {
  const branches = await getBranches();
  const existing = branches.find((b) => isCallCentreBranch(b.code)) ?? null;
  if (existing?.is_active) return existing;
  if (setupSettled) return null;
  // At most one attempt per instance every few minutes, so a busy public
  // page can never turn into a stream of writes.
  if (Date.now() - lastSetupAttempt < 5 * 60_000) return null;
  lastSetupAttempt = Date.now();

  try {
    const { data: flag } = await db().from("app_settings").select("value").eq("key", CC_SETUP_KEY).maybeSingle();
    if (flag) {
      setupSettled = true;
      return null;
    }

    const { data: row } = await db().from("branches").select("*").eq("code", CALLCENTRE_BRANCH_CODE).maybeSingle();
    let branch: Branch | null = null;
    if (row) {
      const { data, error } = await db()
        .from("branches")
        .update({ ...CALLCENTRE_BRANCH, is_active: true })
        .eq("code", CALLCENTRE_BRANCH_CODE)
        .select("*")
        .single();
      if (error) throw error;
      branch = data as Branch;
    } else {
      const { data, error } = await db()
        .from("branches")
        .insert({ code: CALLCENTRE_BRANCH_CODE, ...CALLCENTRE_BRANCH, is_active: true })
        .select("*")
        .single();
      if (error) throw error;
      branch = data as Branch;
    }

    await db().from("app_settings").upsert({
      key: CC_SETUP_KEY,
      value: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    setupSettled = true;
    try {
      revalidateTag(BRANCHES_TAG);
    } catch {
      /* the cached list refreshes within five minutes anyway */
    }
    return branch;
  } catch (e) {
    console.error("call centre branch setup failed:", e instanceof Error ? e.message : e);
    return null;
  }
}
