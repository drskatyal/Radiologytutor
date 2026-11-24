import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { callerKey, normalizeBudgetPath, trustedClientIp } from "./edgeRateLimit";
import { PROXY_SECRET_HEADER } from "./trustedHost";

const SESSION_SECRET = "test-session-secret-for-edge-unit-tests";
const AUTH_SECRET = "test-better-auth-secret-for-edge-unit-tests";
const PROXY_SECRET = "test-proxy-secret-for-edge-unit-tests";

function makeFvCookie(userId: string, expSec: number, secret = SESSION_SECRET): string {
  const body = Buffer.from(
    JSON.stringify({ id: userId, email: `${userId}@example.com`, exp: expSec })
  ).toString("base64url");
  const mac = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${mac}`;
}

function makeDemoCookie(sub: string, expSec: number, secret = AUTH_SECRET): string {
  const payload = Buffer.from(JSON.stringify({ sub, exp: expSec })).toString("base64url");
  const mac = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${mac}`;
}

function makeBetterAuthCookie(tokenValue: string, secret = AUTH_SECRET, encode = true): string {
  const mac = createHmac("sha256", secret).update(tokenValue).digest("base64");
  const joined = `${tokenValue}.${mac}`;
  return encode ? encodeURIComponent(joined) : joined;
}

test("callerKey uses cryptographically verified cookies and rejects forged/expired cookies", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const env = {
    NODE_ENV: "production",
    SESSION_SECRET,
    BETTER_AUTH_SECRET: AUTH_SECRET,
    TRUSTED_PROXY_SECRET: PROXY_SECRET,
  };

  const fvReq = new NextRequest("https://learn.flowrad.ai/api/tutor", {
    headers: {
      cookie: `fv_session=${makeFvCookie("uid_99", nowSec + 600)}`,
      "x-forwarded-for": "203.0.113.5",
    },
  });
  assert.equal(await callerKey(fvReq, env), "u:fv:uid_99");

  const demoReq = new NextRequest("https://learn.flowrad.ai/api/tutor", {
    headers: {
      cookie: `flowrad_demo=${makeDemoCookie("demo_student", nowSec + 600)}`,
      "x-forwarded-for": "203.0.113.5",
    },
  });
  assert.equal(await callerKey(demoReq, env), "u:demo:demo_student");

  const baReq = new NextRequest("https://learn.flowrad.ai/api/tutor", {
    headers: {
      cookie: `__Secure-better-auth.session_token=${makeBetterAuthCookie("ba-token-abc")}`,
      "x-forwarded-for": "203.0.113.5",
    },
  });
  const baKey = await callerKey(baReq, env);
  assert.match(baKey, /^u:ba:[a-f0-9]{24}$/);

  // Forged / tampered / expired cookies must NEVER produce separate per-cookie buckets.
  const forged1 = new NextRequest("https://learn.flowrad.ai/api/tutor", {
    headers: {
      cookie: "flowrad_demo=forged.aaaaaaaaaa",
      "x-forwarded-for": "198.51.100.2, 203.0.113.9",
    },
  });
  const forged2 = new NextRequest("https://learn.flowrad.ai/api/tutor", {
    headers: {
      cookie: `fv_session=${makeFvCookie("uid_99", nowSec - 60)}`,
      "x-forwarded-for": "198.51.100.3, 203.0.113.9",
    },
  });
  assert.equal(await callerKey(forged1, env), "ip:203.0.113.9");
  assert.equal(await callerKey(forged2, env), "ip:203.0.113.9");
});

test("trustedClientIp trusts CF-Connecting-IP only with verified proxy secret, else rightmost XFF", async () => {
  const env = { TRUSTED_PROXY_SECRET: PROXY_SECRET };

  const spoofedCf = new Headers({
    "cf-connecting-ip": "1.2.3.4",
    [PROXY_SECRET_HEADER]: "wrong-secret",
    "x-forwarded-for": "198.51.100.1, 203.0.113.42",
  });
  assert.equal(await trustedClientIp(spoofedCf, env), "203.0.113.42");

  const authedCf = new Headers({
    "cf-connecting-ip": "198.51.100.77",
    [PROXY_SECRET_HEADER]: PROXY_SECRET,
    "x-forwarded-for": "203.0.113.42",
  });
  assert.equal(await trustedClientIp(authedCf, env), "198.51.100.77");
});

test("normalizeBudgetPath collapses dynamic route parameters", () => {
  assert.equal(
    normalizeBudgetPath("/api/exam/sessions/sess_123/speech"),
    "/api/exam/sessions/:id/speech"
  );
  assert.equal(
    normalizeBudgetPath("/api/exam/sessions/sess_456/transcribe"),
    "/api/exam/sessions/:id/transcribe"
  );
  assert.equal(
    normalizeBudgetPath("/api/cases/case_1/capture-sessions/cap_2/extract"),
    "/api/cases/:caseId/capture-sessions/:sessionId/extract"
  );
  assert.equal(normalizeBudgetPath("/api/studio/voice"), "/api/studio/voice");
});
