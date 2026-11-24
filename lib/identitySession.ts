// Unified FlowRad identity seam — Google Cloud Identity Platform (Firebase Auth).
//
// Shares the exact same `fv_session` HMAC-signed cookie (`Domain=.flowrad.ai`)
// and `SESSION_SECRET` (`flowrad-viewer-session-secret`) as viewer.flowrad.ai
// and anatomy.flowrad.ai, enabling single sign-on across *.flowrad.ai.

import {
  createHmac,
  createPublicKey,
  createVerify,
  timingSafeEqual,
  type JsonWebKey,
} from "node:crypto";

export const SESSION_COOKIE = "fv_session";
export const SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 14;
const JWKS_FORCE_REFRESH_COOLDOWN_MS = 15_000;

export interface IdentitySessionUser {
  id: string;
  email: string;
  name?: string;
}

export interface IdentityConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
}

export class IdentityVerificationError extends Error {
  readonly code: "unverified_email" | "invalid_token";
  constructor(code: "unverified_email" | "invalid_token", message: string) {
    super(message);
    this.name = "IdentityVerificationError";
    this.code = code;
  }
}

function sessionSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const s = env.SESSION_SECRET?.trim();
  if (s) return s;
  if (env.NODE_ENV !== "production") {
    return "dev-only-flowrad-viewer-session-secret-change-me";
  }
  return null;
}

export function identityConfig(env: NodeJS.ProcessEnv = process.env): IdentityConfig | null {
  const apiKey = env.IDENTITY_API_KEY?.trim();
  const projectId = env.IDENTITY_PROJECT_ID?.trim();
  if (!apiKey || !projectId) return null;
  if (!sessionSecret(env)) return null;
  return {
    apiKey,
    projectId,
    authDomain: env.IDENTITY_AUTH_DOMAIN?.trim() || `${projectId}.firebaseapp.com`,
  };
}

function sharedCookieDomain(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.SESSION_COOKIE_DOMAIN?.trim();
  if (explicit) return explicit;
  const origin = (env.PUBLIC_ORIGIN ?? env.BETTER_AUTH_URL ?? "").toLowerCase();
  if (origin.includes(".flowrad.ai") || origin.includes("://flowrad.ai")) {
    return ".flowrad.ai";
  }
  return undefined;
}

interface SessionPayload extends IdentitySessionUser {
  exp: number;
}

export function signIdentitySession(
  user: IdentitySessionUser,
  now = Date.now(),
  env: NodeJS.ProcessEnv = process.env
): string {
  const secret = sessionSecret(env);
  if (!secret) throw new Error("SESSION_SECRET is not configured.");
  const payload: SessionPayload = {
    ...user,
    exp: Math.floor(now / 1000) + SESSION_MAX_AGE_SEC,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const mac = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verifyIdentitySession(
  value: string | undefined | null,
  now = Date.now(),
  env: NodeJS.ProcessEnv = process.env
): IdentitySessionUser | null {
  if (!value || value.length > 4096) return null;
  const secret = sessionSecret(env);
  if (!secret) return null;
  const dot = value.indexOf(".");
  if (dot < 1) return null;
  const body = value.slice(0, dot);
  const mac = Buffer.from(value.slice(dot + 1), "base64url");
  const want = createHmac("sha256", secret).update(body).digest();
  if (mac.length !== want.length || !timingSafeEqual(mac, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SessionPayload;
    if (typeof p.id !== "string" || !p.id || typeof p.email !== "string") return null;
    if (typeof p.exp !== "number" || p.exp * 1000 <= now) return null;
    return { id: p.id, email: p.email, name: typeof p.name === "string" ? p.name : undefined };
  } catch {
    return null;
  }
}

export function identityCookieOptions(env: NodeJS.ProcessEnv = process.env) {
  const domain = sharedCookieDomain(env);
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_MAX_AGE_SEC,
    ...(domain ? { domain } : {}),
  };
}

// ---------------------------------------------------------------------------
// Identity Platform ID token verification (RS256, Google securetoken JWKS)
// ---------------------------------------------------------------------------

const JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
let jwksCache: { keys: Record<string, JsonWebKey>; exp: number } | null = null;
let lastForceRefreshAt = 0;

/** Test helper for isolated unit tests. */
export function resetIdentityJwksCacheForTest(): void {
  jwksCache = null;
  lastForceRefreshAt = 0;
}

async function securetokenKeys(forceRefresh = false): Promise<Record<string, JsonWebKey>> {
  const now = Date.now();
  if (jwksCache) {
    if (!forceRefresh && jwksCache.exp > now) return jwksCache.keys;
    if (forceRefresh && now - lastForceRefreshAt < JWKS_FORCE_REFRESH_COOLDOWN_MS) {
      return jwksCache.keys;
    }
  }
  if (forceRefresh) lastForceRefreshAt = now;
  const res = await fetch(JWKS_URL, { cache: "no-store", signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`securetoken keys -> ${res.status}`);
  const body = (await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
  const keys: Record<string, JsonWebKey> = {};
  for (const k of body.keys ?? []) if (k.kid) keys[k.kid] = k;
  const parsedMaxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "")?.[1]);
  const maxAgeSec = Number.isFinite(parsedMaxAge) && parsedMaxAge > 0 ? parsedMaxAge : 3600;
  jwksCache = {
    keys,
    exp: now + Math.min(maxAgeSec, 6 * 3600) * 1000,
  };
  return keys;
}

interface IdTokenClaims {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  aud: string;
  iss: string;
  exp: number;
  iat: number;
  auth_time?: number;
}

export async function verifyIdentityIdToken(
  token: string,
  cfg: IdentityConfig
): Promise<IdentitySessionUser> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new IdentityVerificationError("invalid_token", "Malformed ID token");
  }
  const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as {
    alg?: string;
    kid?: string;
  };
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    throw new IdentityVerificationError("invalid_token", "Unsupported ID token header");
  }
  let jwk = (await securetokenKeys())[header.kid];
  if (!jwk) {
    // Key rotation: retry once with a forced JWKS refresh.
    jwk = (await securetokenKeys(true))[header.kid];
  }
  if (!jwk) {
    throw new IdentityVerificationError("invalid_token", "Unknown ID token key");
  }
  const ok = createVerify("RSA-SHA256")
    .update(`${parts[0]}.${parts[1]}`)
    .verify(createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(parts[2]!, "base64url"));
  if (!ok) {
    throw new IdentityVerificationError("invalid_token", "Bad ID token signature");
  }
  const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as IdTokenClaims;
  const nowSec = Math.floor(Date.now() / 1000);
  if (claims.aud !== cfg.projectId) {
    throw new IdentityVerificationError("invalid_token", "wrong audience");
  }
  if (claims.iss !== `https://securetoken.google.com/${cfg.projectId}`) {
    throw new IdentityVerificationError("invalid_token", "wrong issuer");
  }
  if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 128) {
    throw new IdentityVerificationError("invalid_token", "missing subject");
  }
  if (typeof claims.exp !== "number" || claims.exp <= nowSec - 30) {
    throw new IdentityVerificationError("invalid_token", "expired");
  }
  if (typeof claims.iat !== "number" || claims.iat > nowSec + 300) {
    throw new IdentityVerificationError("invalid_token", "issued in the future");
  }
  if (typeof claims.auth_time === "number" && claims.auth_time > nowSec + 300) {
    throw new IdentityVerificationError("invalid_token", "auth time in the future");
  }
  if (typeof claims.email !== "string" || !claims.email.includes("@")) {
    throw new IdentityVerificationError("invalid_token", "account has no email");
  }
  if (claims.email_verified !== true) {
    throw new IdentityVerificationError(
      "unverified_email",
      "Verify your email address before signing in."
    );
  }
  return { id: claims.sub, email: claims.email, name: claims.name };
}
