"use client";

// Browser side of the unified Google Cloud Identity Platform sign-in for RadLearn.
// Dynamically imports firebase/app & firebase/auth only on sign-in / sign-up / sign-out.

import type { IdentityConfig } from "@/lib/identitySession";
import { SIGNUP_INTENT_HEADER, type PublicSignupRole } from "@/lib/signupIntent";

let ready: Promise<typeof import("firebase/auth") & { auth: import("firebase/auth").Auth }> | null =
  null;

function load(cfg: IdentityConfig) {
  if (!ready) {
    ready = (async () => {
      const [{ initializeApp, getApps }, authMod] = await Promise.all([
        import("firebase/app"),
        import("firebase/auth"),
      ]);
      const app =
        getApps()[0] ??
        initializeApp({
          apiKey: cfg.apiKey,
          authDomain: cfg.authDomain,
          projectId: cfg.projectId,
        });
      return { ...authMod, auth: authMod.getAuth(app) };
    })();
  }
  return ready;
}

async function exchange(idToken: string, intent: PublicSignupRole, name?: string) {
  const res = await fetch("/api/auth/session", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      [SIGNUP_INTENT_HEADER]: intent,
    },
    body: JSON.stringify({ idToken, intent, ...(name ? { name } : {}) }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    error?: string;
    user?: { platformRole?: string | null; membershipRole?: string | null };
  };
  if (!res.ok) throw new Error(body.error || "Sign-in failed. Try again.");
  return body.user;
}

export async function signInWithGoogleIdentity(cfg: IdentityConfig, intent: PublicSignupRole) {
  const fb = await load(cfg);
  const result = await fb.signInWithPopup(fb.auth, new fb.GoogleAuthProvider());
  const idToken = await result.user.getIdToken();
  return exchange(idToken, intent, result.user.displayName ?? undefined);
}

export async function signInWithEmailIdentity(
  cfg: IdentityConfig,
  opts: { email: string; password: string; name?: string; create: boolean; intent: PublicSignupRole }
) {
  const fb = await load(cfg);
  const cred = opts.create
    ? await fb.createUserWithEmailAndPassword(fb.auth, opts.email.trim(), opts.password)
    : await fb.signInWithEmailAndPassword(fb.auth, opts.email.trim(), opts.password);
  if (!cred.user.emailVerified) {
    if (opts.create) {
      await fb.sendEmailVerification(cred.user).catch(() => undefined);
    }
    await fb.signOut(fb.auth).catch(() => undefined);
    throw new Error(
      opts.create
        ? "Account created. Check your inbox to verify your email, then sign in."
        : "Verify your email address before signing in."
    );
  }
  const idToken = await cred.user.getIdToken();
  return exchange(idToken, opts.intent, opts.name?.trim() || cred.user.displayName || undefined);
}

export async function signOutIdentity(): Promise<void> {
  const { getApps } = await import("firebase/app");
  const apps = getApps();
  if (apps.length === 0) return;
  const { getAuth, signOut } = await import("firebase/auth");
  await signOut(getAuth(apps[0]!));
}
