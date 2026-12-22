import { cache } from "react";
import { unstable_cache } from "next/cache";
import { inBackground } from "./background";
import { fetchAll, inChunks } from "./fetch-all";
import { db, VOICE_BUCKET } from "./supabase";
import { categoryLabel } from "./i18n";
import { clinicDateEnd, clinicDateStart, formatForCsv } from "./time";
import { normalizeMobile, toWhatsApp } from "./phone";

export { normalizeMobile, toWhatsApp };
import { notifyNewCase } from "./notify";
import { aboutAService, setServiceDetail } from "./service-detail";
import { FIRST_RESPONSE_HOURS, SERVICE_CONCERN, asksServiceDetail } from "./types";
import type {
  Branch, Case, CaseEvent, CaseWithBranch, Category, ContactMethod,
  EventType, Lang, PreferredTime, Priority, QrLocation, Status,
} from "./types";

/** SLA clock: 24h for anything above normal, 48h otherwise. */
export function slaHoursFor(priority: Priority): number {
  return priority === "urgent" || priority === "high" ? 24 : 48;
}

/** A medical concern is never routine — it opens at high priority. */
export function priorityForCategory(category: Category): Priority {
  // A concern raised after a service is never routine.
  return category === SERVICE_CONCERN ? "high" : "normal";
}

// ------------------------------------------------------------- reads

/**
 * Branches and their QR points change a few times a year but were read on
 * every page view — including every patient scan. They are cached across
 * requests now, tagged so any edit in the admin clears them immediately, with
 * a five-minute ceiling as a backstop. Case data is never cached this way.
 */
export const BRANCHES_TAG = "branches";

const fetchBranches = unstable_cache(
  async (): Promise<Branch[]> => {
    const { data, error } = await db().from("branches").select("*").order("code");
    if (error) throw error;
    return (data ?? []) as Branch[];
  },
  ["branches-v1"],
  { tags: [BRANCHES_TAG], revalidate: 300 }
);

export const getBranches = cache(async function getBranches(): Promise<Branch[]> {
  return fetchBranches();
});

export async function getBranchByCode(code: string): Promise<Branch | null> {
  // Served from the cached list rather than its own query.
  const wanted = code.toUpperCase();
  return (await getBranches()).find((b) => b.code === wanted) ?? null;
}

const fetchLocations = unstable_cache(
  async (branchId?: string): Promise<QrLocation[]> => {
    let q = db().from("qr_locations").select("*").order("code");
    if (branchId) q = q.eq("branch_id", branchId);
    const { data, error } = await q;
    if (error) throw error;
    return (data ?? []) as QrLocation[];
  },
  ["locations-v1"],
  { tags: [BRANCHES_TAG], revalidate: 300 }
);

export const getLocations = cache(async function getLocations(branchId?: string): Promise<QrLocation[]> {
  return fetchLocations(branchId);
});

const CASE_SELECT =
  "*, branches ( code, name_en, name_ar ), qr_locations ( code, label_en, label_ar )";

export type CaseFilters = {
  branch?: string;
  source?: string;
  status?: string;
  category?: string;
  priority?: string;
  from?: string;
  to?: string;
  q?: string;
  overdue?: string;
};

/** A filter value is a comma-separated list, so one filter can hold several choices. */
export function filterList(v?: string): string[] {
  return v ? v.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

/** Characters that would break PostgREST's or() syntax are dropped, not escaped. */
function cleanSearch(q?: string): string {
  return (q ?? "").replace(/[%,()*\\]/g, " ").replace(/\s+/g, " ").trim();
}

/** Narrows a case query to the open work or the finished work. */
export type Stage = "open" | "closed";

const INTERNAL_SOURCES = ["MGR", "CC"];

/** Cases whose timeline mentions the search text. */
async function casesMentioning(s: string): Promise<string[]> {
  if (!s) return [];
  const { data } = await db().from("case_events").select("case_id").ilike("message", `%${s}%`).limit(1000);
  // Listed in the web address of the next query, so there cannot be too many.
  return Array.from(new Set(((data ?? []) as { case_id: string }[]).map((h) => h.case_id))).slice(0, 300);
}

/**
 * The one place filters become a query, so a list and its count always agree.
 * "Patient" as a source also means "no desk recorded", which the database
 * cannot say here, so listCases finishes that one itself.
 */
function caseQuery(f: CaseFilters, mentioned: string[], columns: string, stage?: Stage, head = false) {
  const sources = filterList(f.source);
  const internalOnly = sources.length > 0 && !sources.includes("patient");
  const select = internalOnly ? columns.replace("qr_locations (", "qr_locations!inner (") : columns;
  let q = db().from("cases").select(select, { count: "exact", head });

  // Every filter accepts several values; within one filter they widen the
  // result (this branch OR that one), across filters they narrow it.
  const branches = filterList(f.branch);
  const statuses = filterList(f.status);
  const priorities = filterList(f.priority);
  let categories = filterList(f.category);
  // The merged topic still has to find cases stored under the old names.
  if (categories.includes("concern")) categories = [...categories, "treatment", "medical"];

  if (branches.length) q = q.in("branch_id", branches);
  if (statuses.length) q = q.in("status", statuses);
  if (categories.length) q = q.in("category", categories);
  if (priorities.length) q = q.in("priority", priorities);
  if (internalOnly) {
    q = q.in("qr_locations.code", sources.flatMap((x) => (x === "internal" ? INTERNAL_SOURCES : [x])));
  }
  if (stage === "open") q = q.neq("status", "closed");
  if (stage === "closed") q = q.eq("status", "closed");
  if (f.overdue === "1") {
    q = q.not("status", "in", "(closed,follow_up)").lt("sla_due_at", new Date().toISOString());
  }

  // Date filters mean the clinic's day, not the server's UTC one.
  if (f.from) q = q.gte("created_at", clinicDateStart(f.from).toISOString());
  if (f.to) q = q.lte("created_at", clinicDateEnd(f.to).toISOString());

  const s = cleanSearch(f.q);
  if (s) {
    // Search reaches the case's own text and everything written on its
    // timeline — notes, contact outcomes, closure notes — so "no answer" or a
    // technician's name finds every case it appears in.
    const parts = [
      `ref.ilike.%${s}%`,
      `patient_name.ilike.%${s}%`,
      `mobile.ilike.%${s}%`,
      `description.ilike.%${s}%`,
      `resolution_note.ilike.%${s}%`,
    ];
    if (mentioned.length) parts.push(`id.in.(${mentioned.join(",")})`);
    q = q.or(parts.join(","));
  }
  return q;
}

export async function listCases(f: CaseFilters, limit = 300, stage?: Stage): Promise<CaseWithBranch[]> {
  const mentioned = await casesMentioning(cleanSearch(f.q));
  const rows = await fetchAll<CaseWithBranch>(
    (from, to) =>
      caseQuery(f, mentioned, CASE_SELECT, stage)
        .order("created_at", { ascending: false }).order("id").range(from, to),
    limit
  );

  const sources = filterList(f.source);
  if (!sources.includes("patient")) return rows;
  return rows.filter((c) => {
    const code = c.qr_locations?.code ?? "";
    return sources.some((src) =>
      src === "internal" ? INTERNAL_SOURCES.includes(code)
      : src === "patient" ? !INTERNAL_SOURCES.includes(code)
      : src === code
    );
  });
}

/**
 * The cases page: all the open work, and the newest of the closed. One limit
 * over both used to push older open cases off the list as closed ones piled up.
 */
export async function listCasesByStage(
  f: CaseFilters,
  closedLimit: number
): Promise<{ rows: CaseWithBranch[]; closedTotal: number }> {
  const statuses = filterList(f.status);
  const wantsClosed = f.overdue !== "1" && (statuses.length === 0 || statuses.includes("closed"));
  const wantsOpen = statuses.length === 0 || statuses.some((x) => x !== "closed");
  // The database cannot count this filter exactly (see caseQuery), so read more and count here.
  const countHere = filterList(f.source).includes("patient");
  const mentioned = countHere || !wantsClosed ? [] : await casesMentioning(cleanSearch(f.q));

  const [open, closed, counted] = await Promise.all([
    wantsOpen ? listCases(f, 1000, "open") : [],
    wantsClosed ? listCases(f, countHere ? 1000 : closedLimit, "closed") : [],
    wantsClosed && !countHere ? caseQuery(f, mentioned, CASE_SELECT, "closed", true) : null,
  ]);
  if (counted?.error) throw counted.error;
  return {
    rows: [...open, ...closed.slice(0, closedLimit)],
    closedTotal: counted?.count ?? closed.length,
  };
}

/**
 * Where the search text was found in each case, so the list can show why a
 * case matched — a reference match needs no explanation, a note match does.
 */
export async function searchSnippets(
  q: string,
  rows: CaseWithBranch[]
): Promise<Record<string, { where: string; text: string }>> {
  const s = cleanSearch(q);
  if (!s || rows.length === 0) return {};
  const needle = s.toLowerCase();
  const out: Record<string, { where: string; text: string }> = {};

  const around = (text: string) => {
    const i = text.toLowerCase().indexOf(needle);
    if (i < 0) return text.slice(0, 120);
    const start = Math.max(0, i - 45);
    const end = Math.min(text.length, i + needle.length + 60);
    return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
  };

  const needEvents: string[] = [];
  for (const c of rows) {
    const plain = [c.ref, c.patient_name, c.mobile].some((v) => (v ?? "").toLowerCase().includes(needle));
    if (plain) continue;
    if ((c.description ?? "").toLowerCase().includes(needle)) out[c.id] = { where: "Patient wrote", text: around(c.description!) };
    else if ((c.resolution_note ?? "").toLowerCase().includes(needle)) out[c.id] = { where: "Resolution", text: around(c.resolution_note!) };
    else needEvents.push(c.id);
  }

  if (needEvents.length) {
    const { data } = await db()
      .from("case_events")
      .select("case_id, type, message")
      .in("case_id", needEvents)
      .ilike("message", `%${s}%`)
      .order("created_at", { ascending: false });
    for (const e of (data ?? []) as { case_id: string; type: string; message: string }[]) {
      if (out[e.case_id]) continue;
      const where = e.type === "contact" ? "Contact log" : e.type === "note" ? "Note" : "Timeline";
      out[e.case_id] = { where, text: around(e.message) };
    }
  }
  return out;
}

export async function getCase(id: string): Promise<CaseWithBranch | null> {
  const { data } = await db().from("cases").select(CASE_SELECT).eq("id", id).maybeSingle();
  return (data as unknown as CaseWithBranch) ?? null;
}

/**
 * How many cases this mobile has raised, including the one in hand. A patient
 * writing in repeatedly is the strongest signal in the system that something
 * was not actually fixed.
 */
export async function repeatCountFor(mobile: string, excludeId?: string): Promise<number> {
  if (!mobile) return 0;
  let q = db().from("cases").select("id", { count: "exact", head: true }).eq("mobile", mobile);
  if (excludeId) q = q.neq("id", excludeId);
  const { count } = await q;
  return (count ?? 0) + (excludeId ? 1 : 0);
}

/**
 * The same patient's other cases that are still open — usually the same
 * complaint sent again because the first felt unanswered. Closing one offers
 * to close these with it.
 */
export type RelatedCase = {
  id: string;
  ref: string;
  category: string;
  status: string;
  created_at: string;
  description: string | null;
};

export async function relatedOpenCases(mobile: string, excludeId: string): Promise<RelatedCase[]> {
  return (await openCasesByMobile([mobile]))[mobile]?.filter((r) => r.id !== excludeId) ?? [];
}

/** Open cases grouped by the patient's mobile, for a whole list at once. */
export async function openCasesByMobile(mobiles: string[]): Promise<Record<string, RelatedCase[]>> {
  const unique = Array.from(new Set(mobiles.filter(Boolean)));
  const rows = await inChunks(unique, 100, (part) =>
    fetchAll<RelatedCase & { mobile: string }>((from, to) =>
      db()
        .from("cases")
        .select("id, ref, category, status, created_at, description, mobile", { count: "exact" })
        .in("mobile", part)
        .neq("status", "closed")
        .order("created_at", { ascending: true }).order("id")
        .range(from, to)
    )
  );
  const out: Record<string, RelatedCase[]> = {};
  for (const { mobile, ...r } of rows) (out[mobile] ??= []).push(r);
  return out;
}

/** Repeat counts for a whole list, rather than one query per row. */
export async function repeatCounts(mobiles: string[]): Promise<Record<string, number>> {
  const unique = Array.from(new Set(mobiles.filter(Boolean)));
  const rows = await inChunks(unique, 100, (part) =>
    fetchAll<{ mobile: string }>((from, to) =>
      db().from("cases").select("mobile", { count: "exact" }).in("mobile", part).order("id").range(from, to)
    )
  );
  const out: Record<string, number> = {};
  for (const r of rows) out[r.mobile] = (out[r.mobile] ?? 0) + 1;
  return out;
}

/**
 * While a page renders, React answers a repeated read from memory. `reread`
 * asks the database again, for after something has been added; carrying a
 * signal is React's documented way to opt out.
 */
export async function getEvents(caseId: string, reread = false): Promise<CaseEvent[]> {
  let q = db()
    .from("case_events")
    .select("*")
    .eq("case_id", caseId)
    .order("created_at", { ascending: true });
  if (reread) q = q.abortSignal(new AbortController().signal);
  const { data, error } = await q;
  if (error) throw error;
  return (data ?? []) as CaseEvent[];
}

export async function addEvent(caseId: string, type: EventType, message: string): Promise<void> {
  const { error } = await db().from("case_events").insert({ case_id: caseId, type, message });
  if (error) throw error;
}

// ------------------------------------------------------------- create

export type NewCaseInput = {
  branchCode: string;
  locationCode?: string | null;
  category: Category;
  description?: string | null;
  patientName: string;
  mobile: string;
  preferredLang: Lang;
  contactMethod: ContactMethod;
  preferredTime: PreferredTime;
  voice?: { base64: string; mime: string } | null;
  /** Who and which service, when the topic asks for it. Both optional. */
  service?: { employee: string; service: string; recordedBy: string } | null;
  /**
   * Set when a patient at one branch says the complaint is about the call
   * centre: the case belongs to the call centre branch, and the timeline
   * records where the patient actually was.
   */
  routedFrom?: { branchCode: string; locationCode?: string | null } | null;
};

export async function createCase(input: NewCaseInput): Promise<{ ref: string; id: string }> {
  const sb = db();

  const branch = await getBranchByCode(input.branchCode);
  if (!branch || !branch.is_active) throw new Error("INVALID_BRANCH");

  let locationId: string | null = null;
  if (input.locationCode) {
    const { data } = await sb
      .from("qr_locations")
      .select("id")
      .eq("branch_id", branch.id)
      .eq("code", input.locationCode.toUpperCase())
      .maybeSingle();
    locationId = (data as { id: string } | null)?.id ?? null;
  }

  const mobile = normalizeMobile(input.mobile);
  if (!mobile) throw new Error("INVALID_MOBILE");

  const name = input.patientName.trim();
  const description = (input.description ?? "").trim();
  if (!name) throw new Error("INVALID_NAME");
  if (!description && !input.voice) throw new Error("EMPTY_DETAILS");

  const priority = priorityForCategory(input.category);
  const now = new Date();
  // One clock for everyone: the branch has 24 hours to pick a case up.
  const slaDue = new Date(now.getTime() + FIRST_RESPONSE_HOURS * 3600_000);

  const period =
    String(now.getUTCFullYear()).slice(2) + String(now.getUTCMonth() + 1).padStart(2, "0");
  const { data: refData, error: refErr } = await sb.rpc("next_case_ref", {
    p_branch_code: branch.code,
    p_period: period,
  });
  if (refErr) throw refErr;
  const ref = refData as string;

  // Upload the voice note first: a case row with a dangling voice_url would be
  // worse than a submission that fails cleanly and can be retried.
  let voiceUrl: string | null = null;
  if (input.voice) {
    const ext = input.voice.mime.includes("mp4") ? "mp4" : "webm";
    const path = `${branch.code}/${ref}.${ext}`;
    const bytes = Buffer.from(input.voice.base64, "base64");
    const { error: upErr } = await sb.storage
      .from(VOICE_BUCKET)
      .upload(path, bytes, { contentType: input.voice.mime, upsert: true });
    if (upErr) throw upErr;
    voiceUrl = sb.storage.from(VOICE_BUCKET).getPublicUrl(path).data.publicUrl;
  }

  const { data: inserted, error } = await sb
    .from("cases")
    .insert({
      ref,
      branch_id: branch.id,
      qr_location_id: locationId,
      category: input.category,
      description: description || null,
      voice_url: voiceUrl,
      patient_name: name,
      mobile,
      preferred_lang: input.preferredLang,
      contact_method: input.contactMethod,
      preferred_time: input.preferredTime,
      priority,
      status: "new" as Status,
      assigned_to: branch.name_en,
      sla_due_at: slaDue.toISOString(),
    })
    .select("id, ref")
    .single();
  if (error) throw error;

  const row = inserted as { id: string; ref: string };
  let origin = `${branch.name_en}${input.locationCode ? ` · ${input.locationCode}` : ""}`;
  let routing = "";
  if (input.routedFrom) {
    const from = await getBranchByCode(input.routedFrom.branchCode);
    const loc = input.routedFrom.locationCode && from
      ? (await getLocations(from.id)).find((l) => l.code === input.routedFrom!.locationCode!.toUpperCase())
      : null;
    origin = `${from?.name_en ?? input.routedFrom.branchCode}${loc ? ` · ${loc.label_en}` : ""}`;
    routing = " The complaint is about the call centre, not the branch.";
  }

  // Kept in the timeline too, so what was first said survives a later correction.
  const employee = (input.service?.employee ?? "").trim().slice(0, 120);
  const service = (input.service?.service ?? "").trim().slice(0, 120);
  let named = "";
  if (asksServiceDetail(input.category) && (employee || service)) {
    named = ` Named in the complaint: ${[
      employee ? `employee ${employee}` : "", service ? `service ${service}` : "",
    ].filter(Boolean).join(", ")}.`;
    // The case already exists; losing this must not make the patient resend.
    await setServiceDetail(row.id, {
      employee, service, device: "", recordedBy: input.service?.recordedBy ?? "patient",
    }).catch((e) => console.error("service detail not saved", e));
  }
  await addEvent(
    row.id, "created",
    `Case created from ${origin} and assigned to ${branch.name_en}.${routing}${named}`
  );

  // A mail server being slow must not hold up a patient.
  inBackground((async () => {
    const full = await getCase(row.id);
    if (!full) return;
    const repeat = await repeatCountFor(mobile);
    await notifyNewCase(full, repeat, named ? { employee, service } : null);
  })());

  return { ref: row.ref, id: row.id };
}

// ------------------------------------------------------------- csv

export function casesToCsv(
  rows: CaseWithBranch[],
  service: Record<string, { employee: string; service: string; device: string }> = {}
): string {
  const head = [
    "Reference", "Created (GST)", "Branch", "Location", "Category", "Priority", "Status",
    "Assigned to", "SLA due (GST)", "Overdue", "Patient", "Mobile", "Language", "Contact method",
    "Preferred time", "Description", "Voice note", "Resolution note", "Closure reason",
    "Refund amount", "Refund status", "Satisfaction", "Closed at (GST)",
    "Employee", "Machine", "Service",
  ];
  const now = Date.now();

  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  const lines = rows.map((c) =>
    [
      c.ref, formatForCsv(c.created_at), c.branches?.name_en ?? "", c.qr_locations?.label_en ?? "",
      c.category, c.priority, c.status, c.assigned_to ?? "", formatForCsv(c.sla_due_at),
      c.status !== "closed" && new Date(c.sla_due_at).getTime() < now
        ? "YES" : "",
      c.patient_name, c.mobile, c.preferred_lang, c.contact_method, c.preferred_time,
      c.description ?? "", c.voice_url ?? "", c.resolution_note ?? "", c.closure_reason ?? "",
      c.refund_amount ?? "", c.refund_status ?? "", c.satisfaction ?? "", formatForCsv(c.closed_at),
      service[c.id]?.employee ?? "", service[c.id]?.device ?? "",
      service[c.id]?.service ?? "",
    ].map(esc).join(",")
  );

  // An analysis block after the rows: whoever opens this in Excel gets the
  // ranking without having to build a pivot table.
  const concerns = aboutAService(rows, service);
  const rank = (pick: (id: string) => string) => {
    const counts = new Map<string, number>();
    for (const c of concerns) {
      const name = (pick(c.id) || "").trim() || "Not recorded";
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, n]) => [name, n, `${Math.round((n / (concerns.length || 1)) * 100)}%`]);
  };

  const analysis: string[] = [];
  if (concerns.length > 0) {
    analysis.push("", `CASES ABOUT A SERVICE,${concerns.length}`, "");
    analysis.push("BY MACHINE,Cases,Share");
    for (const r of rank((id) => service[id]?.device ?? "")) analysis.push(r.map(esc).join(","));
    analysis.push("", "BY EMPLOYEE,Cases,Share");
    for (const r of rank((id) => service[id]?.employee ?? "")) analysis.push(r.map(esc).join(","));
    analysis.push("", "BY SERVICE,Cases,Share");
    for (const r of rank((id) => service[id]?.service ?? "")) analysis.push(r.map(esc).join(","));
  }

  return "﻿" + [head.join(","), ...lines, ...analysis].join("\r\n");
}

export type { Case };
