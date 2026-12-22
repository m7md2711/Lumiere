import { isAdminSession } from "@/lib/scope";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { adminUser } from "@/lib/auth";
import { formatLongDateTime } from "@/lib/time";
import { db } from "@/lib/supabase";
import { archiveLog, getPending, storageStats } from "@/lib/archive";
import { listBranchUsers, listStaffUsers } from "@/lib/users";
import { getBranches } from "@/lib/cases";
import { getSmtp, getBranchEmails, redactSmtp, readJson } from "@/lib/settings";
import { INTAKE_KEY, defaultIntakeCodes, type IntakeCodes } from "@/lib/sources";
import SystemCheck from "./SystemCheck";
import ChangePasswordForm from "./ChangePasswordForm";
import BranchLogins from "./BranchLogins";
import StaffLogins from "./StaffLogins";
import ActivityLog from "./ActivityLog";
import Maintenance from "./Maintenance";
import EmailSettings from "./EmailSettings";
import IntakeLinks from "./IntakeLinks";
import { StorageMeter } from "./StorageMeter";
import ArchivePanel from "./ArchivePanel";

export const dynamic = "force-dynamic";

// Branch staff have no business here; the nav hides it, this enforces it.
async function requireAdminPage() {
  if (!(await isAdminSession())) redirect("/admin/cases");
}

export default async function SettingsPage() {
  await requireAdminPage();
  const [
    { data }, stats, pending, log, branchUsers, viewers, accountants,
    smtp, branchEmails, allBranches, intake, legacy,
  ] = await Promise.all([
    db().from("app_settings").select("updated_at").eq("key", "admin_password_hash").maybeSingle(),
    storageStats(),
    getPending(),
    archiveLog(),
    listBranchUsers(),
    listStaffUsers("viewer"),
    listStaffUsers("accountant"),
    getSmtp(),
    getBranchEmails(),
    getBranches(),
    readJson<IntakeCodes>(INTAKE_KEY, defaultIntakeCodes),
    db().from("cases").select("id", { count: "exact", head: true })
      .in("category", ["treatment", "medical"]),
  ]);
  const legacyCount = legacy.count;

  const changedAt = (data as { updated_at: string } | null)?.updated_at ?? null;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">Settings</h1>
        <p className="text-sm text-slate-500">Sign-ins, email, connections and storage.</p>
      </div>

      <section className="card p-5">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">Account</h2>
        <dl className="mt-3 grid grid-cols-2 gap-4 text-sm">
          <div>
            <dt className="text-xs text-slate-400">Username</dt>
            <dd className="mt-0.5 font-medium text-slate-800">{adminUser()}</dd>
          </div>
          <div>
            <dt className="text-xs text-slate-400">Password last changed</dt>
            <dd className="mt-0.5 font-medium text-slate-800">
              {changedAt ? formatLongDateTime(changedAt) : "Never — still the deployment password"}
            </dd>
          </div>
        </dl>
      </section>

      <Suspense fallback={<div className="card pulse-soft h-32" aria-busy="true" />}>
        <SystemCheck />
      </Suspense>

      <ChangePasswordForm />

      <IntakeLinks
        base={(process.env.NEXT_PUBLIC_BASE_URL ?? "").replace(/\/+$/, "")}
        codes={{ branch: intake.branch, callcenter: intake["call-center"] }}
      />

      <EmailSettings
        smtp={redactSmtp(smtp)}
        branches={allBranches.map((b) => ({
          code: b.code, name: b.name_en, email: branchEmails[b.code] ?? "",
        }))}
      />

      <Maintenance legacyCount={legacyCount ?? 0} />

      <ActivityLog />

      <BranchLogins
        existing={branchUsers.map((u) => ({
          branchCode: u.branchCode, branchName: u.branchName,
          username: u.username, updatedAt: u.updatedAt,
        }))}
      />

      <StaffLogins kind="viewer" existing={viewers} />

      <StaffLogins kind="accountant" existing={accountants} />

      <StorageMeter stats={stats} />

      <ArchivePanel pending={pending} log={log} />
    </div>
  );
}
