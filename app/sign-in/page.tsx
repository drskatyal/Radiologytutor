import { AuthForm } from "@/components/auth/AuthForm";
import { AuthShowcaseShell } from "@/components/auth/AuthShowcaseShell";
import { demoAuthEnabled, googleAuthEnabled } from "@/lib/auth";
import { identityConfig } from "@/lib/identitySession";
import { parseSignupIntent } from "@/lib/signupIntent";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Sign in · RadLearn",
};

export default function SignInPage({
  searchParams,
}: {
  searchParams?: { next?: string; role?: string };
}) {
  const next =
    searchParams?.next?.startsWith("/") && !searchParams.next.startsWith("//")
      ? searchParams.next
      : undefined;
  const role = parseSignupIntent(searchParams?.role);
  return (
    <AuthShowcaseShell>
      <AuthForm
        mode="sign-in"
        googleEnabled={googleAuthEnabled() || Boolean(identityConfig())}
        demoEnabled={demoAuthEnabled()}
        identity={identityConfig()}
        next={next}
        initialRole={role}
      />
    </AuthShowcaseShell>
  );
}
