import { db } from "./supabase";
import { SERVICE_CONCERN, normalizeCategory } from "./types";

/**
 * Who was involved, which service, and on which machine. The patient can give
 * the employee and service when they write in, and the branch can fill in or
 * correct all three while working the case. All optional and free text — a
 * required field would just collect guesses.
 *
 * One app_settings row per case, so this ships without a migration.
 */
export type ServiceDetail = {
  employee: string;
  service: string;
  device: string;
  recordedBy: string;
  at: string;
};

const key = (caseId: string) => `case_service:${caseId}`;
const PREFIX = "case_service:";

/** Rows saved before the service was recorded have no such field. */
function parse(raw: string): ServiceDetail {
  const d = JSON.parse(raw) as Partial<ServiceDetail>;
  return {
    employee: d.employee ?? "", service: d.service ?? "", device: d.device ?? "",
    recordedBy: d.recordedBy ?? "", at: d.at ?? "",
  };
}

export async function getServiceDetail(caseId: string): Promise<ServiceDetail | null> {
  const { data } = await db()
    .from("app_settings").select("value").eq("key", key(caseId)).maybeSingle();
  const raw = (data as { value: string } | null)?.value;
  if (!raw) return null;
  try {
    return parse(raw);
  } catch {
    return null;
  }
}

export async function setServiceDetail(
  caseId: string,
  d: { employee: string; service: string; device: string; recordedBy: string }
): Promise<void> {
  // Nothing worth storing if all were left blank.
  if (!d.employee && !d.service && !d.device) return;

  const existing = await getServiceDetail(caseId);
  const rec: ServiceDetail = {
    employee: d.employee || existing?.employee || "",
    service: d.service || existing?.service || "",
    device: d.device || existing?.device || "",
    recordedBy: d.recordedBy,
    at: new Date().toISOString(),
  };
  await db()
    .from("app_settings")
    .upsert({ key: key(caseId), value: JSON.stringify(rec), updated_at: rec.at });
}

export async function serviceDetailsFor(caseIds: string[]): Promise<Record<string, ServiceDetail>> {
  if (caseIds.length === 0) return {};
  const out: Record<string, ServiceDetail> = {};

  // Chunked: a long "in" list is slower than a few round trips.
  for (let i = 0; i < caseIds.length; i += 200) {
    const slice = caseIds.slice(i, i + 200);
    const { data } = await db()
      .from("app_settings").select("key, value").in("key", slice.map(key));
    for (const r of (data ?? []) as { key: string; value: string }[]) {
      try {
        out[r.key.replace(PREFIX, "")] = parse(r.value);
      } catch {
        /* skip a malformed row */
      }
    }
  }
  return out;
}

export async function deleteServiceDetailFor(caseIds: string[]): Promise<void> {
  if (caseIds.length === 0) return;
  await db().from("app_settings").delete().in("key", caseIds.map(key));
}

// ---------------------------------------------------------------- analysis

export type Tally = { name: string; cases: number; share: number };

/** Ranked counts, commonest first, with blanks grouped as "not recorded". */
export function tally(values: string[]): Tally[] {
  const counts = new Map<string, number>();
  for (const raw of values) {
    const name = raw.trim() || "Not recorded";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const total = values.length || 1;
  return Array.from(counts.entries())
    .map(([name, cases]) => ({ name, cases, share: Math.round((cases / total) * 100) }))
    .sort((a, b) => b.cases - a.cases || a.name.localeCompare(b.name));
}

/**
 * The cases worth ranking: every concern after a service, plus any "Other"
 * case where somebody named an employee or a service. Unnamed "Other" cases
 * are left out, or they would bury the ranking under "Not recorded".
 */
export function aboutAService<T extends { id: string; category: string }>(
  rows: T[],
  details: Record<string, Partial<ServiceDetail>>
): T[] {
  return rows.filter((r) => {
    const d = details[r.id];
    return (
      normalizeCategory(r.category) === SERVICE_CONCERN ||
      Boolean(d?.employee || d?.service || d?.device)
    );
  });
}

export async function serviceTallies(
  rows: { id: string; category: string }[],
  top: number
): Promise<{ count: number; byEmployee: Tally[]; byService: Tally[]; byMachine: Tally[] }> {
  const details = await serviceDetailsFor(rows.map((r) => r.id));
  const picked = aboutAService(rows, details);
  // The machine is only asked about after a service.
  const machines = picked.filter(
    (r) => normalizeCategory(r.category) === SERVICE_CONCERN || details[r.id]?.device
  );
  return {
    count: picked.length,
    byEmployee: tally(picked.map((r) => details[r.id]?.employee ?? "")).slice(0, top),
    byService: tally(picked.map((r) => details[r.id]?.service ?? "")).slice(0, top),
    byMachine: tally(machines.map((r) => details[r.id]?.device ?? "")).slice(0, top),
  };
}
