// ============================================================================
// middleware.ts — edge guardrails for the expensive/abusable API surface.
//
// Two things nothing else in the app was doing (docs/EVALUATION.md §2.5):
//
//   1. RATE LIMITING. The AI, TTS and token-mint routes each spend real money
//      per call. Without a limiter one caller can drain the account.
//      /api/upload is deliberately not counted: a teaching study is hundreds
//      of DICOM instances in one sitting, and a counter 429s a normal upload.
//   2. BODY-SIZE CAPS. Voice routes accept base64 audio and TTS accepts free
//      text; both were unbounded, so a single request could pin a serverless
//      invocation and bill for a huge upstream call. Upload keeps a per-request
//      sanity cap for the same reason, with no request-rate limit.
//
// Deliberately simple: a fixed-window counter in module memory. That is correct
// for a single server process (each Cloud Run instance) and degrades to
// per-instance limits if we ever scale horizontally — at which point this moves
// behind Redis/Upstash. It is a floor, not a billing control; it exists so the
// *absence* of a limit is no longer the thing standing between us and a bill.
//
// Identity for the bucket is the session cookie when present, else the client
// IP. We do not read the session here — middleware runs on the edge runtime and
// the auth stack is Node-only — the route handlers still do the real authz.
// ============================================================================

import { NextResponse, type NextRequest } from "next/server";
import { shareCookieOptions, tokenFromSharePath, SHARE_COOKIE } from "@/lib/caseShare";
import { callerKey, normalizeBudgetPath } from "@/lib/edgeRateLimit";
import { learnViewerRedirect, viewerHostRedirect } from "@/lib/viewerHostRedirect";
import { trustedPublicOrigin } from "@/lib/trustedHost";

export const config = {
  matcher: [
    "/",
    "/viewer",
    // `:path*` is the matcher token Next statically compiles. A custom
    // name such as `:token` is ignored, and the cookie never gets set.
    "/s/:path*",
    "/api/tutor",
    "/api/tour-check-in",
    "/api/transcribe",
    "/api/transcribe-narration",
    "/api/tts",
    "/api/grade-report",
    "/api/structure-finding",
    "/api/structure-session",
    "/api/gemini/files",
    "/api/audio",
    "/api/voice/realtime",
    "/api/voice/search",
    "/api/studio/voice",
    "/api/exam/sessions/:id/speech",
    "/api/exam/sessions/:id/transcribe",
    "/api/cases/:caseId/capture-sessions/:sessionId/extract",
    "/api/auth/demo",
    "/api/auth/session",
    "/api/upload",
  ],
};

/**
 * Per-route budget. `limit` requests per `windowMs`, plus a max request body.
 * Omit `limit` to apply only the body-size cap (no request counter).
 */
interface Budget {
  limit?: number;
  windowMs: number;
  maxBodyBytes: number;
}

const MB = 1024 * 1024;
const MINUTE = 60_000;

/** Tuned to comfortably clear real interactive use, and nothing beyond it. */
const BUDGETS: Record<string, Budget> = {
  // A student asking questions: a handful of turns a minute.
  "/api/tutor": { limit: 20, windowMs: MINUTE, maxBodyBytes: 256 * 1024 },
  // One check-in per finding. The body is teaching text, not audio.
  "/api/tour-check-in": { limit: 30, windowMs: MINUTE, maxBodyBytes: 32 * 1024 },
  // Mic capture — base64 audio, so allow real size but bound it.
  "/api/transcribe": { limit: 20, windowMs: MINUTE, maxBodyBytes: 12 * MB },
  "/api/transcribe-narration": { limit: 20, windowMs: MINUTE, maxBodyBytes: 12 * MB },
  "/api/tts": { limit: 40, windowMs: MINUTE, maxBodyBytes: 32 * 1024 },
  "/api/grade-report": { limit: 10, windowMs: MINUTE, maxBodyBytes: 128 * 1024 },
  // Authoring: dictation in, structured JSON out.
  "/api/structure-finding": { limit: 20, windowMs: MINUTE, maxBodyBytes: 12 * MB },
  "/api/structure-session": { limit: 10, windowMs: MINUTE, maxBodyBytes: 48 * MB },
  // Viewport video for a long teaching take. Body cap only would be too open
  // on a billed Files API upload, so this route keeps a small request budget.
  "/api/gemini/files": { limit: 4, windowMs: MINUTE, maxBodyBytes: 96 * MB },
  "/api/audio": { limit: 30, windowMs: MINUTE, maxBodyBytes: 48 * MB },
  // Token mint — one per session turn is plenty.
  "/api/voice/realtime": { limit: 10, windowMs: MINUTE, maxBodyBytes: 4 * 1024 },
  // Live web_search tool. Short text in, a grounded answer out.
  "/api/voice/search": { limit: 20, windowMs: MINUTE, maxBodyBytes: 8 * 1024 },
  // Voice cloning (ElevenLabs) + exam voice & capture extraction AI routes.
  "/api/studio/voice": { limit: 20, windowMs: MINUTE, maxBodyBytes: 24 * MB },
  "/api/exam/sessions/:id/speech": { limit: 20, windowMs: MINUTE, maxBodyBytes: 12 * MB },
  "/api/exam/sessions/:id/transcribe": { limit: 20, windowMs: MINUTE, maxBodyBytes: 12 * MB },
  "/api/cases/:caseId/capture-sessions/:sessionId/extract": {
    limit: 10,
    windowMs: MINUTE,
    maxBodyBytes: 48 * MB,
  },
  // Credential-adjacent: keep the attempt rate low.
  "/api/auth/demo": { limit: 10, windowMs: 5 * MINUTE, maxBodyBytes: 4 * 1024 },
  "/api/auth/session": { limit: 20, windowMs: 5 * MINUTE, maxBodyBytes: 16 * 1024 },
  // Teaching-study upload: hundreds of files, quickly. Body size is a sanity
  // cap only — this route is not rate limited.
  "/api/upload": { windowMs: 5 * MINUTE, maxBodyBytes: 512 * MB },
};

const DEFAULT_BUDGET: Budget = { limit: 60, windowMs: MINUTE, maxBodyBytes: MB };

interface CounterWindow {
  count: number;
  resetAt: number;
}

const windows = new Map<string, CounterWindow>();

/** Drop expired windows so the map cannot grow without bound. */
function sweep(now: number): void {
  if (windows.size < 10_000) return;
  for (const [key, w] of windows) {
    if (w.resetAt <= now) windows.delete(key);
  }
}

function budgetFor(normalizedPath: string): Budget {
  return BUDGETS[normalizedPath] ?? DEFAULT_BUDGET;
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // Public entry points must never enter the API budget/rate-limit logic.
  if (pathname === "/" || pathname === "/viewer") {
    const publicUrl = new URL(await trustedPublicOrigin(req.headers));
    const requestUrl = req.nextUrl.clone();
    requestUrl.protocol = publicUrl.protocol;
    requestUrl.host = publicUrl.host;
    requestUrl.port = publicUrl.port;
    const redirect = viewerHostRedirect(publicUrl.hostname, requestUrl) ?? learnViewerRedirect(publicUrl.hostname, requestUrl);
    return redirect
      ? NextResponse.redirect(redirect.url, redirect.status)
      : NextResponse.next();
  }

  // Visiting a share link plants the capability cookie before the viewer
  // asks /api/dicomweb for pixels. The token is checked in the data layer;
  // a malformed path does not get a cookie. This branch is not rate-limited.
  const shareToken = tokenFromSharePath(pathname);
  if (shareToken) {
    const res = NextResponse.next();
    const options = shareCookieOptions();
    // Raw Set-Cookie. Next's matcher only compiles `:path` / `:path*`, so the
    // route above is `/s/:path*` and the token is checked here.
    const secure = options.secure ? "; Secure" : "";
    res.headers.append(
      "set-cookie",
      `${SHARE_COOKIE}=${shareToken}; Path=${options.path}; HttpOnly; SameSite=Lax; Max-Age=${options.maxAge}${secure}`
    );
    return res;
  }
  if (pathname.startsWith("/s/")) return NextResponse.next();

  const normalizedPath = normalizeBudgetPath(pathname);
  const budget = budgetFor(normalizedPath);

  // 1. Body-size cap — reject before the handler reads (and before we pay to
  //    forward it upstream). A missing Content-Length is let through; the
  //    platform enforces its own hard ceiling.
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > budget.maxBodyBytes) {
    return NextResponse.json(
      { error: "Request body too large.", maxBytes: budget.maxBodyBytes },
      { status: 413 }
    );
  }

  // 2. Fixed-window rate limit. Routes with no `limit` (DICOM upload) skip
  //    the counter entirely so a multi-file study cannot 429.
  if (budget.limit == null) {
    return NextResponse.next();
  }

  const now = Date.now();
  sweep(now);
  const key = `${normalizedPath} ${await callerKey(req)}`;
  const existing = windows.get(key);
  const win =
    existing && existing.resetAt > now
      ? existing
      : { count: 0, resetAt: now + budget.windowMs };
  win.count += 1;
  windows.set(key, win);

  const remaining = Math.max(0, budget.limit - win.count);
  const retryAfterSec = Math.max(1, Math.ceil((win.resetAt - now) / 1000));

  if (win.count > budget.limit) {
    return NextResponse.json(
      { error: "Too many requests — slow down and try again shortly." },
      {
        status: 429,
        headers: {
          "Retry-After": String(retryAfterSec),
          "RateLimit-Limit": String(budget.limit),
          "RateLimit-Remaining": "0",
          "RateLimit-Reset": String(retryAfterSec),
        },
      }
    );
  }

  const res = NextResponse.next();
  res.headers.set("RateLimit-Limit", String(budget.limit));
  res.headers.set("RateLimit-Remaining", String(remaining));
  res.headers.set("RateLimit-Reset", String(retryAfterSec));
  return res;
}
