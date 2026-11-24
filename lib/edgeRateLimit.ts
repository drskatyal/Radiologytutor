// Edge-safe Web Crypto helpers for middleware rate limiting.
// Never uses Node-only modules so it runs identically in Edge middleware and Node tests.

import { PROXY_SECRET_HEADER } from "./trustedHost";

const DEV_AUTH_SECRET = "dev-only-change-me-flowrad-learn-secret!!";
const DEV_SESSION_SECRET = "dev-only-flowrad-viewer-session-secret-change-me";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface MinimalRequestForRateLimit {
  cookies: {
    get(name: string): { value: string } | undefined;
  };
  headers: Pick<Headers, "get">;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function decodeBase64UrlBytes(value: string): Uint8Array | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function decodeBase64Bytes(value: string): Uint8Array | null {
  try {
    const bin = atob(value);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function verifyHmacSha256(secret: string, payload: string, sigBytes: Uint8Array): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify("HMAC", key, toArrayBuffer(sigBytes), encoder.encode(payload));
  } catch {
    return false;
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

async function authenticatesWorker(expected: string, supplied: string): Promise<boolean> {
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const [expectedDigest, suppliedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
  ]);
  const [expectedKey, suppliedKey] = await Promise.all([
    crypto.subtle.importKey("raw", expectedDigest, algorithm, false, ["sign"]),
    crypto.subtle.importKey("raw", suppliedDigest, algorithm, false, ["verify"]),
  ]);
  const message = encoder.encode("FlowRad trusted proxy host v1");
  const signature = await crypto.subtle.sign("HMAC", expectedKey, message);
  return crypto.subtle.verify("HMAC", suppliedKey, signature, message);
}

function resolveSessionSecret(env: Readonly<Record<string, string | undefined>>): string | null {
  const s = env.SESSION_SECRET?.trim();
  if (s) return s;
  if (env.NODE_ENV !== "production") return DEV_SESSION_SECRET;
  return null;
}

function resolveAuthSecret(env: Readonly<Record<string, string | undefined>>): string | null {
  const s = env.BETTER_AUTH_SECRET?.trim();
  if (s) return s;
  if (env.NODE_ENV !== "production") return DEV_AUTH_SECRET;
  return null;
}

async function verifyFvSessionCookie(
  raw: string,
  secret: string,
  nowMs: number
): Promise<string | null> {
  if (!raw || raw.length > 4096) return null;
  const dot = raw.indexOf(".");
  if (dot < 1) return null;
  const body = raw.slice(0, dot);
  const sig = decodeBase64UrlBytes(raw.slice(dot + 1));
  if (!sig || !(await verifyHmacSha256(secret, body, sig))) return null;
  const payloadBytes = decodeBase64UrlBytes(body);
  if (!payloadBytes) return null;
  try {
    const p = JSON.parse(decoder.decode(payloadBytes)) as { id?: unknown; email?: unknown; exp?: unknown };
    if (typeof p.id !== "string" || !p.id || typeof p.email !== "string") return null;
    if (typeof p.exp !== "number" || p.exp * 1000 <= nowMs) return null;
    return `u:fv:${p.id}`;
  } catch {
    return null;
  }
}

async function verifyDemoCookie(
  raw: string,
  secret: string,
  nowMs: number
): Promise<string | null> {
  if (!raw || raw.length > 2048) return null;
  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  const sig = decodeBase64UrlBytes(raw.slice(dot + 1));
  if (!sig || !(await verifyHmacSha256(secret, payload, sig))) return null;
  const payloadBytes = decodeBase64UrlBytes(payload);
  if (!payloadBytes) return null;
  try {
    const p = JSON.parse(decoder.decode(payloadBytes)) as { sub?: unknown; exp?: unknown };
    if (typeof p.sub !== "string" || !p.sub || typeof p.exp !== "number") return null;
    if (p.exp * 1000 < nowMs) return null;
    return `u:demo:${p.sub}`;
  } catch {
    return null;
  }
}

async function verifyBetterAuthCookie(raw: string, secret: string): Promise<string | null> {
  if (!raw || raw.length > 2048) return null;
  let value = raw;
  if (value.includes("%")) {
    try {
      value = decodeURIComponent(value);
    } catch {
      return null;
    }
  }
  const dot = value.lastIndexOf(".");
  if (dot < 1) return null;
  const signedValue = value.slice(0, dot);
  const sigB64 = value.slice(dot + 1);
  if (sigB64.length !== 44 || !sigB64.endsWith("=")) return null;
  const sig = decodeBase64Bytes(sigB64);
  if (!sig || !(await verifyHmacSha256(secret, signedValue, sig))) return null;
  return `u:ba:${(await sha256Hex(signedValue)).slice(0, 24)}`;
}

/**
 * Cryptographically verify the session cookie before keying a rate-limit bucket on it.
 * Unverified/forged cookies are ignored so callers cannot rotate buckets by mutating cookie bytes.
 */
export async function verifiedSessionBucketKey(
  req: MinimalRequestForRateLimit,
  env: Readonly<Record<string, string | undefined>> = process.env,
  nowMs = Date.now()
): Promise<string | null> {
  const sessionSec = resolveSessionSecret(env);
  const fvRaw = req.cookies.get("fv_session")?.value;
  if (fvRaw && sessionSec) {
    const verified = await verifyFvSessionCookie(fvRaw, sessionSec, nowMs);
    if (verified) return verified;
  }

  const authSec = resolveAuthSecret(env);
  if (authSec) {
    const baRaw =
      req.cookies.get("__Secure-better-auth.session_token")?.value ??
      req.cookies.get("better-auth.session_token")?.value;
    if (baRaw) {
      const verified = await verifyBetterAuthCookie(baRaw, authSec);
      if (verified) return verified;
    }

    const demoRaw = req.cookies.get("flowrad_demo")?.value;
    if (demoRaw) {
      const verified = await verifyDemoCookie(demoRaw, authSec, nowMs);
      if (verified) return verified;
    }
  }

  return null;
}

/**
 * Extract the most trustworthy client IP:
 * 1. `CF-Connecting-IP` when our Cloudflare Worker authenticates via `TRUSTED_PROXY_SECRET`.
 * 2. Rightmost `X-Forwarded-For` hop (appended by Google Cloud Load Balancer / Cloud Run),
 *    never the client-spoofable leftmost hop.
 * 3. `X-Real-IP` fallback, else `"unknown"`.
 */
export async function trustedClientIp(
  headers: Pick<Headers, "get">,
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<string> {
  const expected = env.TRUSTED_PROXY_SECRET?.trim();
  const supplied = headers.get(PROXY_SECRET_HEADER);
  if (expected && supplied && supplied.length <= 4096) {
    try {
      if (await authenticatesWorker(expected, supplied)) {
        const cfIp = headers.get("cf-connecting-ip")?.trim();
        if (cfIp && cfIp.length <= 64 && !/[\s,]/.test(cfIp)) {
          return cfIp;
        }
      }
    } catch {
      // Ignore crypto validation errors and fall through to proxy hop headers.
    }
  }

  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const hops = xff
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && part.length <= 64 && !/\s/.test(part));
    if (hops.length > 0) {
      return hops[hops.length - 1]!;
    }
  }

  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp && realIp.length <= 64 && !/[\s,]/.test(realIp)) {
    return realIp;
  }
  return "unknown";
}

export async function callerKey(
  req: MinimalRequestForRateLimit,
  env: Readonly<Record<string, string | undefined>> = process.env,
  nowMs = Date.now()
): Promise<string> {
  const verified = await verifiedSessionBucketKey(req, env, nowMs);
  if (verified) return verified;
  const ip = await trustedClientIp(req.headers, env);
  return `ip:${ip}`;
}

export function normalizeBudgetPath(pathname: string): string {
  if (/^\/api\/exam\/sessions\/[^/]+\/speech$/.test(pathname)) {
    return "/api/exam/sessions/:id/speech";
  }
  if (/^\/api\/exam\/sessions\/[^/]+\/transcribe$/.test(pathname)) {
    return "/api/exam/sessions/:id/transcribe";
  }
  if (/^\/api\/cases\/[^/]+\/capture-sessions\/[^/]+\/extract$/.test(pathname)) {
    return "/api/cases/:caseId/capture-sessions/:sessionId/extract";
  }
  return pathname;
}
