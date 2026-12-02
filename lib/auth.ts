// Identity seam — Better Auth + Google OAuth.
//
// No `better-auth` imports outside this file (the catch-all route re-exports
// `authHandlers`). Domain User / Membership rows in lib/cases.ts are the RBAC
// source of truth; Better Auth is only the credential provider.
//
// Without MONGODB_URI we use the in-memory adapter so `npm run build` and
// local demo work with no database. Cloud Run (K_SERVICE) refuses that
// fallback — MONGODB_URI must come from Secret Manager. A signed demo cookie
// additionally lets "Continue as demo" work even when the memory adapter is empty.

import * as React from "react";
import { elevatedDemoAvailable } from "./demoEntry";
import { configuredPublicOrigin } from "./trustedHost";
import { createHmac, timingSafeEqual } from "crypto";
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { memoryAdapter, type MemoryDB } from "better-auth/adapters/memory";
import { nextCookies, toNextJsHandler } from "better-auth/next-js";
import { assertCloudRunMongo } from "./durableStore";
import { getSharedMongoClient } from "./mongo";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { applyAuthUserCreate } from "@/lib/authProvision";
import {
  DEFAULT_ORG_ID,
  DEMO_STUDENT_USER_ID,
  DEMO_TEACHER_USER_ID,
  DEMO_USER_ID,
  ensureDemoIdentity,
  getUser,
  getUserByAuthProviderId,
  getUserByEmail,
  listMembershipsForUser,
  provisionAuthUser,
} from "@/lib/cases";
import { SIGNUP_INTENT_COOKIE, parseSignupIntent, type PublicSignupRole } from "@/lib/signupIntent";
import {
  SESSION_COOKIE as IDENTITY_SESSION_COOKIE,
  identityCookieOptions,
  verifyIdentitySession,
} from "@/lib/identitySession";
import {
  canAccessOrgResource,
  isPlatformSuperAdmin,
  membershipRank,
} from "@/lib/authRoles";
import type { Membership, MembershipRole, PlatformRole, User } from "@/lib/types";

/**
 * Per-request memoization in Next.js RSC (`React.cache`), falling back to a
 * direct call under plain Node (unit tests / non-RSC runtimes).
 */
const requestCache: <T extends (...args: never[]) => unknown>(fn: T) => T =
  typeof (React as { cache?: unknown }).cache === "function"
    ? (React as unknown as { cache: <T extends (...args: never[]) => unknown>(fn: T) => T }).cache
    : (fn) => fn;

const DEMO_COOKIE = "flowrad_demo";
const DEMO_MAX_AGE_SEC = 60 * 60 * 24 * 14;

// Authentication stays pinned to operator configuration, never request headers.
const APP_URL = configuredPublicOrigin();

/**
 * Session/demo-cookie signing key.
 *
 * There is deliberately NO usable production fallback: a hardcoded default that
 * ships in the repo lets anyone who reads it forge a cookie for any user id, so
 * a deploy that forgets the env var must fail loudly rather than quietly run
 * with a public key. Dev and `npm run build` keep a fixed dev-only value.
 */
const DEV_AUTH_SECRET = "dev-only-change-me-flowrad-learn-secret!!";

/**
 * `next build` evaluates route modules to collect page data, with NODE_ENV set
 * to production but no runtime env available. Throwing there would break the
 * build on a machine that legitimately has no secret, so the check is skipped
 * for the build phase only — a serving process still fails loudly.
 */
function isBuildPhase(): boolean {
  return process.env.NEXT_PHASE === "phase-production-build";
}

function resolveAuthSecret(): string {
  const configured = process.env.BETTER_AUTH_SECRET?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "production" && !isBuildPhase()) {
    throw new Error(
      "BETTER_AUTH_SECRET is not set. Refusing to serve with a public signing key — " +
        "generate one with `openssl rand -base64 32` and set it in the environment."
    );
  }
  return DEV_AUTH_SECRET;
}

/**
 * Resolved per use rather than cached at module load, so the failure surfaces
 * on the first request a misconfigured server handles instead of at import
 * time (where Next would swallow it into an opaque build/collect error).
 */
function authSecret(): string {
  return resolveAuthSecret();
}

const googleId = process.env.GOOGLE_CLIENT_ID?.trim();
const googleSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();

const memoryDb: MemoryDB = {
  user: [],
  session: [],
  account: [],
  verification: [],
};

function buildDatabase() {
  assertCloudRunMongo();
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) return memoryAdapter(memoryDb);
  // Reuse the shared lazy client from lib/mongo.ts — safe at `next build`
  // and avoids opening a second MongoDB connection pool.
  const client = getSharedMongoClient();
  const dbName = process.env.MONGODB_DB?.trim() || "flowrad";
  return mongodbAdapter(client.db(dbName), {
    client,
    transaction: false,
  });
}

export const auth = betterAuth({
  database: buildDatabase(),
  secret: resolveAuthSecret(),
  baseURL: APP_URL,
  trustedOrigins:
    process.env.NODE_ENV === "production"
      ? [APP_URL]
      : [APP_URL, "http://localhost:3000", "http://127.0.0.1:3000"],
  telemetry: { enabled: false },
  emailAndPassword: { enabled: true },
  socialProviders:
    googleId && googleSecret
      ? {
          google: {
            clientId: googleId,
            clientSecret: googleSecret,
          },
        }
      : undefined,
  databaseHooks: {
    user: {
      create: {
        after: async (user, context) => {
          // Email and Google sign-up both land here. Student is opt-in.
          // The hook never accepts an admin role from the request.
          await applyAuthUserCreate(user, context);
        },
      },
    },
  },
  plugins: [nextCookies()],
});

/** Next.js App Router handlers — the only thing `/api/auth/[...all]` re-exports. */
export const authHandlers = toNextJsHandler(auth);

export class AuthError extends Error {
  readonly status: 401 | 403;
  constructor(status: 401 | 403, message: string) {
    super(message);
    this.name = "AuthError";
    this.status = status;
  }
}

export type SessionUser = {
  id: string;
  email: string;
  name?: string | null;
  image?: string | null;
  platformRole?: PlatformRole | null;
  activeOrgId: string;
  membershipRole: MembershipRole | null;
};

export type AppSession = {
  user: SessionUser;
  memberships: Membership[];
};

function pickActiveMembership(memberships: Membership[]): Membership | null {
  if (memberships.length === 0) return null;
  return memberships.slice().sort((a, b) => membershipRank(b.role) - membershipRank(a.role))[0];
}

function toSessionUser(user: User, memberships: Membership[]): SessionUser {
  const active = pickActiveMembership(memberships);
  return {
    id: user.id,
    email: user.email,
    name: user.name ?? null,
    image: user.image ?? null,
    platformRole: user.platformRole ?? null,
    activeOrgId: active?.orgId || user.orgId || DEFAULT_ORG_ID,
    membershipRole: active?.role ?? null,
  };
}

function signupIntentFromRequest(): PublicSignupRole {
  try {
    return parseSignupIntent(cookies().get(SIGNUP_INTENT_COOKIE)?.value);
  } catch {
    return "student";
  }
}

async function domainUserFromAuth(authUser: {
  id: string;
  email: string;
  name?: string | null;
  image?: string | null;
  emailVerified?: boolean | null;
}): Promise<User> {
  const existing =
    (await getUserByAuthProviderId(authUser.id)) ?? (await getUserByEmail(authUser.email));
  if (existing) {
    if (existing.authProviderId !== authUser.id) {
      return provisionAuthUser({
        authProviderId: authUser.id,
        email: authUser.email,
        name: authUser.name ?? undefined,
        image: authUser.image ?? undefined,
        intent: signupIntentFromRequest(),
        emailVerified: authUser.emailVerified === true,
      });
    }
    return existing;
  }
  return provisionAuthUser({
    authProviderId: authUser.id,
    email: authUser.email,
    name: authUser.name ?? undefined,
    image: authUser.image ?? undefined,
    intent: signupIntentFromRequest(),
    emailVerified: authUser.emailVerified === true,
  });
}

function signDemoToken(userId: string): string {
  const exp = Math.floor(Date.now() / 1000) + DEMO_MAX_AGE_SEC;
  const payload = Buffer.from(JSON.stringify({ sub: userId, exp }), "utf8").toString(
    "base64url"
  );
  const mac = createHmac("sha256", authSecret()).update(payload).digest("base64url");
  return `${payload}.${mac}`;
}

function verifyDemoToken(token: string): string | null {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = createHmac("sha256", authSecret()).update(payload).digest("base64url");
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      sub?: string;
      exp?: number;
    };
    if (!json.sub || typeof json.exp !== "number") return null;
    if (json.exp * 1000 < Date.now()) return null;
    return json.sub;
  } catch {
    return null;
  }
}

function demoCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    maxAge: DEMO_MAX_AGE_SEC,
    secure: process.env.NODE_ENV === "production",
  };
}

/** Better Auth session cookies. Demo persona switches must drop these or
 *  getSession() keeps the previous account and ignores flowrad_demo. */
const BETTER_AUTH_COOKIE_NAMES = [
  "better-auth.session_token",
  "__Secure-better-auth.session_token",
  "better-auth.session_data",
  "__Secure-better-auth.session_data",
];

function clearBetterAuthCookies(res: NextResponse) {
  for (const name of BETTER_AUTH_COOKIE_NAMES) {
    res.cookies.set(name, "", {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 0,
      secure: name.startsWith("__Secure-"),
    });
  }
}

async function sessionFromDomainUser(user: User): Promise<AppSession> {
  const memberships = await listMembershipsForUser(user.id);
  return { user: toSessionUser(user, memberships), memberships };
}

async function readDemoSession(): Promise<AppSession | null> {
  try {
    const jar = cookies();
    const raw = jar.get(DEMO_COOKIE)?.value;
    if (!raw) return null;
    const userId = verifyDemoToken(raw);
    if (!userId) return null;
    // A teacher/admin demo cookie minted before the production lockdown is
    // still signed and unexpired. It must not resolve to an author session.
    if (!demoIdentityAllowed(userId)) return null;
    let user = await getUser(userId);
    let session = user ? await sessionFromDomainUser(user) : null;
    if (!session || session.memberships.length === 0) {
      await ensureDemoIdentity();
      user = await getUser(userId);
      session = user ? await sessionFromDomainUser(user) : null;
    }
    return session;
  } catch {
    return null;
  }
}

function clearIdentityCookie(res: NextResponse) {
  const opts = identityCookieOptions();
  res.cookies.set(IDENTITY_SESSION_COOKIE, "", { ...opts, maxAge: 0 });
  if (opts.domain) {
    // Also clear any legacy host-only fv_session cookie.
    res.cookies.set(IDENTITY_SESSION_COOKIE, "", {
      httpOnly: true,
      sameSite: "lax",
      secure: opts.secure,
      path: "/",
      maxAge: 0,
    });
  }
}

export function clearNonIdentityCookies(res: NextResponse) {
  clearBetterAuthCookies(res);
  res.cookies.set(DEMO_COOKIE, "", { ...demoCookieOptions(), maxAge: 0 });
}

export function clearUnifiedSessionCookies(res: NextResponse) {
  clearIdentityCookie(res);
  clearNonIdentityCookies(res);
}

export async function establishIdentitySession(input: {
  id: string;
  email: string;
  name?: string;
  intent: PublicSignupRole;
  emailVerified?: boolean;
}): Promise<SessionUser> {
  const existing =
    (await getUserByAuthProviderId(input.id)) ?? (await getUserByEmail(input.email));
  const domain = existing
    ? existing.authProviderId !== input.id
      ? await provisionAuthUser({
          authProviderId: input.id,
          email: input.email,
          name: input.name,
          intent: input.intent,
          emailVerified: input.emailVerified,
        })
      : existing
    : await provisionAuthUser({
        authProviderId: input.id,
        email: input.email,
        name: input.name,
        intent: input.intent,
        emailVerified: input.emailVerified,
      });
  const session = await sessionFromDomainUser(domain);
  return session.user;
}

export async function resolvePassiveIdentityDomainUser(identityUser: {
  id: string;
  email: string;
  name?: string;
}): Promise<User | null> {
  const existing =
    (await getUserByAuthProviderId(identityUser.id)) ??
    (await getUserByEmail(identityUser.email));
  // Passive cookie verification across *.flowrad.ai must never read request
  // signup-intent headers/cookies (preventing cross-subdomain role elevation)
  // and never silently rebind an existing account from another provider or super_admin.
  if (existing) {
    if (existing.authProviderId === identityUser.id) return existing;
    return null;
  }
  return provisionAuthUser({
    authProviderId: identityUser.id,
    email: identityUser.email,
    name: identityUser.name,
    intent: "student",
  });
}

async function readIdentitySession(): Promise<AppSession | null> {
  try {
    const raw = cookies().get(IDENTITY_SESSION_COOKIE)?.value;
    const identityUser = verifyIdentitySession(raw);
    if (!identityUser) return null;
    const domain = await resolvePassiveIdentityDomainUser(identityUser);
    return domain ? sessionFromDomainUser(domain) : null;
  } catch {
    return null;
  }
}

async function loadSession(): Promise<AppSession | null> {
  const unified = await readIdentitySession();
  if (unified) return unified;
  try {
    const ba = await auth.api.getSession({ headers: headers() });
    if (ba?.user?.email) {
      const domain = await domainUserFromAuth({
        id: ba.user.id,
        email: ba.user.email,
        name: ba.user.name,
        image: ba.user.image,
        emailVerified: ba.user.emailVerified,
      });
      return sessionFromDomainUser(domain);
    }
  } catch {
    // No request context, or Better Auth has no session — fall through to demo.
  }
  return readDemoSession();
}

/** Current session or null. Request-memoized in RSC; safe on route handlers. */
export const getSession: () => Promise<AppSession | null> = requestCache(loadSession);

export async function requireSession(): Promise<SessionUser> {
  const s = await getSession();
  if (!s) throw new AuthError(401, "Unauthorized");
  return s.user;
}

/** Org for data-layer calls — never take this from the client body. */
export async function activeOrgId(): Promise<string> {
  const s = await getSession();
  return s?.user.activeOrgId || DEFAULT_ORG_ID;
}

function sessionMeetsRole(session: AppSession, minRole: MembershipRole): boolean {
  const { user, memberships } = session;
  if (isPlatformSuperAdmin(user.platformRole)) return true;
  const membership = memberships.find((m) => m.orgId === user.activeOrgId);
  return canAccessOrgResource({
    platformRole: user.platformRole,
    membershipRole: membership?.role ?? user.membershipRole,
    need: minRole,
  });
}

/**
 * Require a signed-in user whose membership in the active org meets `minRole`
 * (platform super-admin always passes).
 */
export async function requireRole(minRole: MembershipRole): Promise<SessionUser> {
  const session = await getSession();
  if (!session) throw new AuthError(401, "Unauthorized");
  if (!sessionMeetsRole(session, minRole)) {
    throw new AuthError(403, "Forbidden");
  }
  return session.user;
}

/** Active org for admin APIs — never from the client body. */
export async function requireAdminOrg(): Promise<string> {
  return (await requireRole("admin")).activeOrgId;
}

/** Active org for studio/authoring APIs — never from the client body. */
export async function requireAuthorOrg(): Promise<string> {
  return (await requireRole("author")).activeOrgId;
}

export async function requirePlatformSuperAdmin(): Promise<SessionUser> {
  const user = await requireSession();
  if (!isPlatformSuperAdmin(user.platformRole)) {
    throw new AuthError(403, "Forbidden");
  }
  return user;
}

export function toClientUser(user: SessionUser) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    image: user.image,
    platformRole: user.platformRole,
    activeOrgId: user.activeOrgId,
    membershipRole: user.membershipRole,
  };
}

export function googleAuthEnabled(): boolean {
  return Boolean(googleId && googleSecret);
}

export function jsonAuthError(err: unknown): NextResponse | null {
  if (err instanceof AuthError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  return null;
}

/** Protect a server layout/page: redirect to sign-in (or home if forbidden). */
export async function requirePageRole(
  minRole: MembershipRole,
  nextPath: string
): Promise<SessionUser> {
  const session = await getSession();
  if (!session) {
    redirect(`/sign-in?next=${encodeURIComponent(nextPath)}`);
  }
  if (!sessionMeetsRole(session, minRole)) {
    redirect("/");
  }
  return session.user;
}

export type DemoRole = "super_admin" | "author" | "student";

/**
 * Is the keyless "Continue as demo" path available?
 *
 * Off in production unless explicitly switched on. Left ungated it is a full
 * authentication bypass: an empty POST to /api/auth/demo would hand any
 * anonymous caller a platform super-admin session.
 */
export function demoAuthEnabled(): boolean {
  const flag = process.env.DEMO_AUTH_ENABLED?.trim().toLowerCase();
  if (flag === "1" || flag === "true") return true;
  if (flag === "0" || flag === "false") return false;
  return process.env.NODE_ENV !== "production";
}

/**
 * Highest *implicit* demo role this deployment will hand out.
 *
 * An empty body and "Continue as demo" ask for platform super-admin. Outside
 * production that is allowed. In production it is never minted: the cap is
 * `student` unless `DEMO_AUTH_MAX_ROLE=author`. Explicit Teacher / Student
 * personas are handled in `clampDemoRole` and are not collapsed into this cap.
 */
export function maxDemoRole(): DemoRole {
  if (!elevatedDemoAvailable()) return "student";
  const cap = process.env.DEMO_AUTH_MAX_ROLE?.trim();
  if (cap === "student") return "student";
  if (cap === "author") return "author";
  return "super_admin";
}

const DEMO_ROLE_RANK: Record<DemoRole, number> = {
  student: 0,
  author: 1,
  super_admin: 2,
};

/**
 * Clamp a requested demo role to what this deployment allows.
 *
 * `student` and an explicit `author` are personas. Teacher demo posts
 * `{ role: "author" }` and must receive the author membership — including on a
 * production-mode local stack where demo auth is enabled — or Studio stays
 * behind the student gate. The implicit super-admin request (empty body /
 * Continue as demo) still follows `maxDemoRole` and is never a platform
 * super-admin in production.
 *
 * Set `DEMO_AUTH_MAX_ROLE=student` to lock the author persona down as well.
 */
export function clampDemoRole(requested: DemoRole): DemoRole {
  const cap = maxDemoRole();
  return DEMO_ROLE_RANK[requested] > DEMO_ROLE_RANK[cap] ? cap : requested;
}

/**
 * Role the demo route may hand to THIS request, or null to refuse.
 *
 * Production: an explicit request above student is refused outright (403),
 * not silently downgraded — the caller asked for a role it cannot have. An
 * empty body ("Continue as demo") is the student persona.
 */
export function demoRoleForRequest(
  requested: DemoRole,
  explicit: boolean
): DemoRole | null {
  if (!elevatedDemoAvailable()) {
    if (requested === "student" || !explicit) return "student";
    return null;
  }
  return clampDemoRole(requested);
}

/** Demo identities that may still resolve to a session on this deployment. */
export function demoIdentityAllowed(userId: string): boolean {
  return elevatedDemoAvailable() || userId === DEMO_STUDENT_USER_ID;
}

export async function createDemoSessionResponse(
  requestedRole: DemoRole = "super_admin",
  explicit = false
): Promise<NextResponse> {
  if (!demoAuthEnabled()) {
    return NextResponse.json(
      { error: "Demo sign-in is disabled on this deployment." },
      { status: 404 }
    );
  }
  const role = demoRoleForRequest(requestedRole, explicit);
  if (!role) {
    return NextResponse.json(
      {
        error:
          "Teacher and admin demos are off on this deployment. Create an account to author cases.",
      },
      { status: 403 }
    );
  }
  await ensureDemoIdentity();
  const userId =
    role === "student"
      ? DEMO_STUDENT_USER_ID
      : role === "author"
        ? DEMO_TEACHER_USER_ID
        : DEMO_USER_ID;
  const user = await getUser(userId);
  if (!user) {
    return NextResponse.json({ error: "Demo identity is missing." }, { status: 500 });
  }
  const session = await sessionFromDomainUser(user);
  const res = NextResponse.json({ user: toClientUser(session.user) });
  res.cookies.set(DEMO_COOKIE, signDemoToken(user.id), demoCookieOptions());
  clearIdentityCookie(res);
  clearBetterAuthCookies(res);
  return res;
}

export function clearDemoSessionResponse(): NextResponse {
  const res = NextResponse.json({ ok: true });
  clearUnifiedSessionCookies(res);
  return res;
}

/** Resolve domain user from a Better Auth id or email (used by hooks / tests). */
export async function resolveDomainUser(opts: {
  authProviderId?: string;
  email?: string;
}): Promise<User | null> {
  if (opts.authProviderId) {
    const byAuth = await getUserByAuthProviderId(opts.authProviderId);
    if (byAuth) return byAuth;
  }
  if (opts.email) return getUserByEmail(opts.email);
  return null;
}
