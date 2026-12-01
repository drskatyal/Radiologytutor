// Unified FlowRad Identity Platform session route for RadLearn.
// Exchanges a Google Cloud Identity Platform ID token for the shared `.flowrad.ai`
// `fv_session` cookie and provisions/links the RadLearn domain User + Membership.

import { NextResponse, type NextRequest } from "next/server";
import {
  clearNonIdentityCookies,
  clearUnifiedSessionCookies,
  establishIdentitySession,
  jsonAuthError,
  toClientUser,
} from "@/lib/auth";
import {
  IdentityVerificationError,
  SESSION_COOKIE,
  identityConfig,
  identityCookieOptions,
  signIdentitySession,
  verifyIdentityIdToken,
} from "@/lib/identitySession";
import { parseSignupIntent } from "@/lib/signupIntent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const cfg = identityConfig();
  if (!cfg) {
    return NextResponse.json(
      { error: "Google Cloud Identity Platform is not configured on this server." },
      { status: 503 }
    );
  }
  let body: { idToken?: unknown; intent?: unknown; name?: unknown };
  try {
    body = (await req.json()) as { idToken?: unknown; intent?: unknown; name?: unknown };
  } catch {
    return NextResponse.json({ error: "Send { idToken }." }, { status: 400 });
  }
  if (typeof body.idToken !== "string" || !body.idToken || body.idToken.length > 8192) {
    return NextResponse.json({ error: "Send { idToken }." }, { status: 400 });
  }
  let verified;
  try {
    verified = await verifyIdentityIdToken(body.idToken, cfg);
  } catch (err) {
    if (err instanceof IdentityVerificationError && err.code === "unverified_email") {
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    return NextResponse.json(
      { error: "That sign-in could not be verified. Try again." },
      { status: 401 }
    );
  }
  const name =
    typeof body.name === "string" && body.name.trim() ? body.name.trim() : verified.name;
  // Public sign-ups always provision a standard learner account. Existing admins,
  // owners, and faculty keep their existing memberships via establishIdentitySession.
  const intent = parseSignupIntent("student");

  try {
    const sessionUser = await establishIdentitySession({
      id: verified.id,
      email: verified.email,
      name,
      intent,
      emailVerified: true,
    });

    const res = NextResponse.json({ user: toClientUser(sessionUser) });
    res.cookies.set(
      SESSION_COOKIE,
      signIdentitySession({ id: verified.id, email: verified.email, name }),
      identityCookieOptions()
    );
    clearNonIdentityCookies(res);
    return res;
  } catch (err) {
    const denied = jsonAuthError(err);
    if (denied) return denied;
    const message = err instanceof Error ? err.message : "Failed to establish session.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE() {
  const res = NextResponse.json({ ok: true });
  clearUnifiedSessionCookies(res);
  return res;
}
