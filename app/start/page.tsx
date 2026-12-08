import { getBranches } from "@/lib/cases";
import BranchChooser from "./BranchChooser";
import { isCallCentreBranch } from "@/lib/sources";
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
  // Patients pick the branch they visited; the call centre is offered on
  // that branch's form instead of being listed as a place to have visited.
  const branches = (await getBranches()).filter((b) => b.is_active && !isCallCentreBranch(b.code));
  return (
    <BranchChooser
      initialLang={serverLang()}
      branches={branches.map((b) => ({
        code: b.code,
        name_en: b.name_en,
        name_ar: b.name_ar,
      }))}
    />
  );
}
