// Unified FlowRad Identity Platform session route for RadLearn.
// Exchanges a Google Cloud Identity Platform ID token for the shared `.flowrad.ai`
// `fv_session` cookie and provisions/links the RadLearn domain User + Membership.

import { NextResponse, type NextRequest } from "next/server";
import {
  clearUnifiedSessionCookies,
  establishIdentitySession,
  toClientUser,
} from "@/lib/auth";
import {
  SESSION_COOKIE,
  identityConfig,
  identityCookieOptions,
  signIdentitySession,
  verifyIdentityIdToken,
} from "@/lib/identitySession";
import { SIGNUP_INTENT_HEADER, parseSignupIntent } from "@/lib/signupIntent";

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
  if (typeof body.idToken !== "string" || body.idToken.length > 8192) {
    return NextResponse.json({ error: "Send { idToken }." }, { status: 400 });
  }
  const verified = await verifyIdentityIdToken(body.idToken, cfg).catch(() => null);
  if (!verified) {
    return NextResponse.json(
      { error: "That sign-in could not be verified. Try again." },
      { status: 401 }
    );
  }
  const name =
    typeof body.name === "string" && body.name.trim() ? body.name.trim() : verified.name;
  const intentRaw =
    typeof body.intent === "string"
      ? body.intent
      : req.headers.get(SIGNUP_INTENT_HEADER) ?? undefined;
  const intent = parseSignupIntent(intentRaw);

  const sessionUser = await establishIdentitySession({
    id: verified.id,
    email: verified.email,
    name,
    intent,
  });

  const res = NextResponse.json({ user: toClientUser(sessionUser) });
  res.cookies.set(
    SESSION_COOKIE,
    signIdentitySession({ id: verified.id, email: verified.email, name }),
    identityCookieOptions()
  );
  return res;
}

export async function DELETE() {
  const res = NextResponse.json({ ok: true });
  clearUnifiedSessionCookies(res);
  return res;
}
