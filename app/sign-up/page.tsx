import { AuthForm } from "@/components/auth/AuthForm";
import { AuthShowcaseShell } from "@/components/auth/AuthShowcaseShell";
import { demoAuthEnabled, googleAuthEnabled } from "@/lib/auth";
import { identityConfig } from "@/lib/identitySession";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Create account · RadLearn",
};

export default function SignUpPage({
  searchParams,
}: {
  searchParams?: { next?: string };
}) {
  const next =
    searchParams?.next?.startsWith("/") && !searchParams.next.startsWith("//")
      ? searchParams.next
      : "/library";
  return (
    <AuthShowcaseShell>
      <AuthForm
        mode="sign-up"
        googleEnabled={googleAuthEnabled() || Boolean(identityConfig())}
        demoEnabled={demoAuthEnabled()}
        identity={identityConfig()}
        next={next}
      />
    </AuthShowcaseShell>
  );
}
