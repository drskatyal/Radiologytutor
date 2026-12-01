import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { canAccessOrgResource } from "@/lib/authRoles";
import { DriveCaseImporter } from "@/components/studio/DriveCaseImporter";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Import from Drive · Studio · RadLearn",
};

export default async function StudioImportPage() {
  const session = await getSession();
  if (!session) redirect("/sign-in?next=/studio/import");
  if (
    !canAccessOrgResource({
      platformRole: session.user.platformRole,
      membershipRole: session.user.membershipRole,
      need: "author",
    })
  ) {
    redirect("/library");
  }
  return <DriveCaseImporter />;
}
