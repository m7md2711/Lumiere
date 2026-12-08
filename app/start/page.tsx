import { getBranches } from "@/lib/cases";
import BranchChooser from "./BranchChooser";
import { ensureCallCentreBranch, isCallCentreBranch } from "@/lib/sources";
import { serverLang } from "@/lib/lang";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Lumiere Skin Clinic — Share your experience",
  description: "Choose your branch and tell us about your visit.",
};

/**
 * The link the call centre sends to patients. They pick their branch and land
 * on that branch's reception form — the same place the QR code on the desk
 * would have taken them.
 */
export default async function StartPage() {
  // The call centre is offered first, on its own, then the branches.
  const [all, cc] = await Promise.all([getBranches(), ensureCallCentreBranch()]);
  const branches = all.filter((b) => b.is_active && !isCallCentreBranch(b.code));
  return (
    <BranchChooser
      callCentre={cc ? { code: cc.code, name_en: cc.name_en, name_ar: cc.name_ar } : null}
      initialLang={serverLang()}
      branches={branches.map((b) => ({
        code: b.code,
        name_en: b.name_en,
        name_ar: b.name_ar,
      }))}
    />
  );
}
