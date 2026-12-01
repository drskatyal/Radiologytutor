import { AuthForm } from "@/components/auth/AuthForm";
import { AuthShowcaseShell } from "@/components/auth/AuthShowcaseShell";
import { demoAuthEnabled, googleAuthEnabled } from "@/lib/auth";
import { identityConfig } from "@/lib/identitySession";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Sign in · RadLearn",
};

export default function SignInPage({
  searchParams,
}: {
  searchParams?: { next?: string };
}) {
  const next =
    searchParams?.next?.startsWith("/") && !searchParams.next.startsWith("//")
      ? searchParams.next
      : undefined;
  return (
    <AuthShowcaseShell>
      <AuthForm
        mode="sign-in"
        googleEnabled={googleAuthEnabled() || Boolean(identityConfig())}
        demoEnabled={demoAuthEnabled()}
        identity={identityConfig()}
        next={next}
      />
    </AuthShowcaseShell>
  );
}
