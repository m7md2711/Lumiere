import { getBranchByCode, getLocations } from "@/lib/cases";
import { LogoMark } from "@/components/Logo";
import FeedbackForm from "./FeedbackForm";
import { serverLang } from "@/lib/lang";
import { ensureCallCentreBranch, isCallCentreBranch } from "@/lib/sources";

export const dynamic = "force-dynamic";

export default async function PatientFormPage({
  params,
  searchParams,
}: {
  params: { branchCode: string };
  searchParams: { loc?: string };
}) {
  // The call centre's own form also works on the very first visit, before
  // the cached branch list has caught up with its creation.
  const branch = isCallCentreBranch(params.branchCode)
    ? await ensureCallCentreBranch()
    : await getBranchByCode(params.branchCode).catch(() => null);

  if (!branch || !branch.is_active) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 px-6 text-center">
        <LogoMark size={44} />
        <h1 className="text-lg font-semibold text-slate-900">This code is not valid</h1>
        <p className="text-sm text-slate-600">
          The link or QR code seems out of date. Please ask our reception team for help.
        </p>
        <p dir="rtl" className="text-sm text-slate-600">
          يبدو أن الرابط أو رمز الاستجابة السريعة غير محدث. يرجى طلب المساعدة من فريق الاستقبال.
        </p>
      </main>
    );
  }

  const [locations, callCentre] = await Promise.all([
    getLocations(branch.id),
    // Patients at a branch may send their complaint to the call centre
    // instead; not offered on the call centre's own form.
    isCallCentreBranch(branch.code) ? Promise.resolve(null) : ensureCallCentreBranch(),
  ]);
  const loc = searchParams.loc
    ? locations.find((l) => l.code.toUpperCase() === searchParams.loc!.toUpperCase()) ?? null
    : null;

  return (
    <FeedbackForm
      initialLang={serverLang()}
      branch={{
        code: branch.code,
        name_en: branch.name_en,
        name_ar: branch.name_ar,
      }}
      location={
        loc ? { code: loc.code, label_en: loc.label_en, label_ar: loc.label_ar } : null
      }
      callCentre={callCentre ? { name_en: callCentre.name_en, name_ar: callCentre.name_ar } : null}
    />
  );
}
