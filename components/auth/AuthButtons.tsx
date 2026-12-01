"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, cn } from "@/components/ui";
import { clearDicomDeviceCache } from "@/lib/dicomCdn/deviceCache";
import {
  demoEntryDestination,
  demoRoleBody,
  elevatedDemoAvailable,
  safeNext,
  type DemoPick,
  type DemoSessionUser,
} from "@/lib/demoEntry";
import { dashboardPath } from "@/lib/dashboardPath";
import type { IdentityConfig } from "@/lib/identitySession";
import type { MembershipRole, PlatformRole } from "@/lib/types";
import {
  SIGNUP_INTENT_HEADER,
  rememberSignupIntent,
  type PublicSignupRole,
} from "@/lib/signupIntent";

export type { DemoPick };

/**
 * One demo cookie path. Teacher posts `{ role: "author" }`, Student posts
 * `{ role: "student" }`. Full navigation so the next document loads the new
 * cookie and AppShell refetches /api/me (a client transition was keeping the
 * previous persona — Teacher demo stuck on Demo Student).
 */
export async function requestDemoSession(role: DemoPick, next?: string): Promise<void> {
  const res = await fetch("/api/auth/demo", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(demoRoleBody(role)),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || "Demo sign-in failed.");
  }
  const data = (await res.json()) as { user?: DemoSessionUser };
  window.location.assign(demoEntryDestination(data.user ?? {}, next));
}

export function useDemoSignIn(defaultNext?: string) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function signInAs(role: DemoPick, next?: string, id?: string) {
    if (busyId) return;
    // Production has no anonymous teacher/admin demo (lib/demoEntry.ts):
    // the teacher door is a real account, which gets its own org.
    if (role !== "student" && !elevatedDemoAvailable()) {
      const dest = safeNext(next ?? defaultNext);
      window.location.assign(dest ? `/sign-up?next=${encodeURIComponent(dest)}` : "/sign-up");
      return;
    }
    setBusyId(id ?? role);
    setError(null);
    try {
      await requestDemoSession(role, next ?? defaultNext);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Demo sign-in failed.");
      setBusyId(null);
    }
  }

  return { busyId, error, signInAs };
}

export function GoogleSignInButton({
  callbackURL,
  intent = "student",
  identity = null,
}: {
  callbackURL?: string;
  /** Applied when this Google login creates the account. Public sign-ups always provision a learner account. */
  intent?: PublicSignupRole;
  identity?: IdentityConfig | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const effectiveIntent: PublicSignupRole = "student";
  void intent;

  async function onClick() {
    if (busy) return;
    setBusy(true);
    setError(null);
    rememberSignupIntent(effectiveIntent);
    try {
      if (identity) {
        const mod = await import("./identityClient");
        const user = await mod.signInWithGoogleIdentity(identity, effectiveIntent);
        const dest =
          safeNext(callbackURL) ||
          dashboardPath({
            signedIn: true,
            platformRole: user?.platformRole as PlatformRole | null | undefined,
            membershipRole: user?.membershipRole as MembershipRole | null | undefined,
          }) ||
          "/library";
        window.location.assign(dest);
        return;
      }
      const res = await fetch("/api/auth/sign-in/social", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [SIGNUP_INTENT_HEADER]: effectiveIntent,
        },
        body: JSON.stringify({ provider: "google", callbackURL: safeNext(callbackURL) || "/library" }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        url?: string;
        message?: string;
        error?: string;
      };
      if (!res.ok || !data.url) {
        throw new Error(data.message || data.error || "Google sign-in is unavailable.");
      }
      window.location.href = data.url;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Google sign-in failed.");
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <Button
        type="button"
        variant="secondary"
        className="w-full"
        loading={busy}
        onClick={onClick}
      >
        Continue with Google
      </Button>
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}

/** Sign-in only. Dev-only demo entry — no public Teacher/Student split. */
export function DemoSignInButton({ next }: { next?: string }) {
  const { busyId, error, signInAs } = useDemoSignIn(next);
  const elevated = elevatedDemoAvailable();

  return (
    <div className="flex flex-col gap-2">
      <Button
        type="button"
        variant="secondary"
        className="w-full"
        loading={busyId === "student"}
        disabled={busyId != null && busyId !== "student"}
        onClick={() => signInAs("student")}
      >
        Continue as demo learner
      </Button>
      {elevated ? (
        <Button
          type="button"
          variant="ghost"
          className="w-full"
          loading={busyId === "super_admin"}
          disabled={busyId != null && busyId !== "super_admin"}
          onClick={() => signInAs("super_admin")}
        >
          Admin demo (dev)
        </Button>
      ) : null}
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}

type ButtonVariant = "primary" | "secondary" | "ghost";
type ButtonSize = "sm" | "md" | "lg";

/**
 * Teacher or Student in one click. Same POST as DemoSignInButton.
 * Pass `next` only for a safe in-app path (upload → /studio/new).
 */
export function DemoEntryButton({
  role,
  next,
  children,
  variant = "primary",
  size = "md",
  className,
  wrapClassName,
}: {
  role: "author" | "student";
  next?: string;
  children: React.ReactNode;
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
  wrapClassName?: string;
}) {
  const { busyId, error, signInAs } = useDemoSignIn(next);
  const loading = busyId === role;

  return (
    <span className={cn("inline-flex max-w-full flex-col items-start gap-1", wrapClassName)}>
      <Button
        type="button"
        variant={variant}
        size={size}
        className={className}
        loading={loading}
        disabled={busyId != null && !loading}
        onClick={() => signInAs(role, next, role)}
      >
        {children}
      </Button>
      {error && (
        <span className="text-xs text-danger" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

/** Single learner demo entry kept for backwards-compatible imports. */
export function DemoRoleEntry({
  studentLabel = "Try demo",
  studentNext,
  size = "md",
  studentVariant = "primary",
  className,
}: {
  teacherLabel?: string;
  studentLabel?: string;
  teacherNext?: string;
  studentNext?: string;
  size?: ButtonSize;
  teacherVariant?: ButtonVariant;
  studentVariant?: ButtonVariant;
  className?: string;
}) {
  const { busyId, error, signInAs } = useDemoSignIn();

  return (
    <div className={cn("flex flex-col items-start gap-2", className)}>
      <Button
        type="button"
        size={size}
        variant={studentVariant}
        loading={busyId === "student"}
        disabled={busyId != null && busyId !== "student"}
        onClick={() => signInAs("student", studentNext, "student")}
      >
        {studentLabel}
      </Button>
      {error && (
        <p className="text-xs text-danger" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Learner-focused demo entry kept for backwards-compatible landing imports.
 */
export function LandingDemoEntry() {
  const { busyId, error, signInAs } = useDemoSignIn();

  return (
    <div className="flex flex-col items-start gap-3">
      <div className="flex flex-wrap items-center gap-2.5">
        <Button
          type="button"
          size="lg"
          loading={busyId === "student"}
          disabled={busyId != null && busyId !== "student"}
          onClick={() => signInAs("student", "/library", "student")}
        >
          Explore Case Library
        </Button>
        <Link href="/sign-up">
          <Button type="button" variant="secondary" size="lg">
            Create Free Account
          </Button>
        </Link>
      </div>
      <Link
        href="/sign-in"
        className="text-xs font-semibold text-secondary underline-offset-4 transition-colors duration-150 ease-draw hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        Sign in with email
      </Link>
      {error && (
        <p className="text-xs text-danger" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function SignOutButton({ className }: { className?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function onClick() {
    if (busy) return;
    setBusy(true);
    try {
      await fetch("/api/auth/session", { method: "DELETE", credentials: "include" });
      await fetch("/api/auth/sign-out", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        credentials: "include",
      });
      await fetch("/api/auth/demo", { method: "DELETE", credentials: "include" });
      await import("./identityClient")
        .then((m) => m.signOutIdentity())
        .catch(() => undefined);
      // Converted DICOM chunks cached on this device belong to the session
      // that fetched them (lib/dicomCdn/deviceCache.ts).
      await clearDicomDeviceCache();
      router.push("/sign-in");
      router.refresh();
      window.location.href = "/sign-in";
    } finally {
      setBusy(false);
    }
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      loading={busy}
      onClick={onClick}
      className={className}
    >
      Sign out
    </Button>
  );
}
