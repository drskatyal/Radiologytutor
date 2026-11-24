import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, type JsonWebKey } from "node:crypto";
import { mkdirSync } from "node:fs";
import { test } from "node:test";
import { NextRequest } from "next/server";
import {
  IdentityVerificationError,
  SESSION_COOKIE,
  identityConfig,
  identityCookieOptions,
  resetIdentityJwksCacheForTest,
  signIdentitySession,
  verifyIdentityIdToken,
  verifyIdentitySession,
} from "./identitySession";

process.env.DATA_DIR = `${process.cwd()}/.radlearn-tmp/identity-sso-unit`;
process.env.MONGODB_URI = "";
process.env.IDENTITY_API_KEY = "AIzaSyntheticApiKeyForTests";
process.env.IDENTITY_PROJECT_ID = "radlearn-test";
process.env.SESSION_SECRET = "synthetic-test-session-secret-32chars!!";
process.env.SESSION_COOKIE_DOMAIN = ".flowrad.ai";
mkdirSync(process.env.DATA_DIR, { recursive: true });

function makeKey(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as JsonWebKey & { kid?: string };
  jwk.kid = kid;
  return { jwk, privateKey };
}

function signJwt(
  claims: Record<string, unknown>,
  kid: string,
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"]
): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const sig = createSign("RSA-SHA256").update(signingInput).sign(privateKey).toString("base64url");
  return `${signingInput}.${sig}`;
}

test("identityConfig requires SESSION_SECRET in production and signs/verifies fv_session", () => {
  assert.equal(
    identityConfig({
      NODE_ENV: "production",
      IDENTITY_API_KEY: "key",
      IDENTITY_PROJECT_ID: "proj",
    }),
    null
  );
  const cfg = identityConfig({
    NODE_ENV: "production",
    IDENTITY_API_KEY: "key",
    IDENTITY_PROJECT_ID: "proj",
    SESSION_SECRET: "prod-session-secret",
  });
  assert.deepEqual(cfg, {
    apiKey: "key",
    projectId: "proj",
    authDomain: "proj.firebaseapp.com",
  });

  const cookieVal = signIdentitySession(
    { id: "fb_uid_1", email: "doc@flowrad.ai", name: "Dr Flow" },
    1_700_000_000_000,
    { NODE_ENV: "production", SESSION_SECRET: "prod-session-secret" }
  );
  assert.deepEqual(
    verifyIdentitySession(cookieVal, 1_700_000_001_000, {
      NODE_ENV: "production",
      SESSION_SECRET: "prod-session-secret",
    }),
    { id: "fb_uid_1", email: "doc@flowrad.ai", name: "Dr Flow" }
  );
  assert.equal(
    verifyIdentitySession(`${cookieVal}tamper`, 1_700_000_001_000, {
      NODE_ENV: "production",
      SESSION_SECRET: "prod-session-secret",
    }),
    null
  );

  const opts = identityCookieOptions({
    NODE_ENV: "production",
    BETTER_AUTH_URL: "https://learn.flowrad.ai",
  });
  assert.equal(opts.domain, ".flowrad.ai");
  assert.equal(opts.httpOnly, true);
  assert.equal(opts.sameSite, "lax");
  assert.equal(opts.secure, true);
});

test("verifyIdentityIdToken requires email_verified=true and retries JWKS once on key rotation", async (t) => {
  resetIdentityJwksCacheForTest();
  const key1 = makeKey("kid-1");
  const key2 = makeKey("kid-2");
  let fetchCount = 0;

  t.mock.method(globalThis, "fetch", async () => {
    fetchCount += 1;
    const keys = fetchCount === 1 ? [key1.jwk] : [key1.jwk, key2.jwk];
    return new Response(JSON.stringify({ keys }), {
      status: 200,
      headers: { "cache-control": "public, max-age=3600", "content-type": "application/json" },
    });
  });

  const cfg = {
    apiKey: "AIzaSyntheticApiKeyForTests",
    projectId: "radlearn-test",
    authDomain: "radlearn-test.firebaseapp.com",
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const baseClaims = {
    aud: cfg.projectId,
    iss: `https://securetoken.google.com/${cfg.projectId}`,
    sub: "fb_user_123",
    email: "resident@flowrad.ai",
    name: "Resident",
    iat: nowSec - 10,
    exp: nowSec + 3600,
  };

  const verifiedToken = signJwt({ ...baseClaims, email_verified: true }, "kid-1", key1.privateKey);
  const user = await verifyIdentityIdToken(verifiedToken, cfg);
  assert.deepEqual(user, { id: "fb_user_123", email: "resident@flowrad.ai", name: "Resident" });

  // Unverified email must fail with explicit unverified_email error.
  for (const extra of [{ email_verified: false }, {}]) {
    const unverifiedToken = signJwt({ ...baseClaims, ...extra }, "kid-1", key1.privateKey);
    await assert.rejects(
      () => verifyIdentityIdToken(unverifiedToken, cfg),
      err => err instanceof IdentityVerificationError && err.code === "unverified_email"
    );
  }

  // Rotated key triggers one JWKS refresh instead of immediately rejecting.
  const rotatedToken = signJwt({ ...baseClaims, email_verified: true }, "kid-2", key2.privateKey);
  const rotatedUser = await verifyIdentityIdToken(rotatedToken, cfg);
  assert.equal(rotatedUser.id, "fb_user_123");
  assert.equal(fetchCount, 2);
});

test("POST /api/auth/session rejects unverified emails (403) and clears stale cookies on success", async (t) => {
  resetIdentityJwksCacheForTest();
  const key = makeKey("kid-route");
  t.mock.method(globalThis, "fetch", async () => {
    return new Response(JSON.stringify({ keys: [key.jwk] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  const { POST } = await import("../app/api/auth/session/route");
  const nowSec = Math.floor(Date.now() / 1000);
  const cfg = {
    projectId: "radlearn-test",
  };

  const unverifiedJwt = signJwt(
    {
      aud: cfg.projectId,
      iss: `https://securetoken.google.com/${cfg.projectId}`,
      sub: "fb_unverified",
      email: "unverified@flowrad.ai",
      email_verified: false,
      iat: nowSec - 10,
      exp: nowSec + 3600,
    },
    "kid-route",
    key.privateKey
  );
  const res403 = await POST(
    new NextRequest("https://learn.flowrad.ai/api/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idToken: unverifiedJwt, intent: "student" }),
    })
  );
  assert.equal(res403.status, 403);

  const validJwt = signJwt(
    {
      aud: cfg.projectId,
      iss: `https://securetoken.google.com/${cfg.projectId}`,
      sub: "fb_verified_student",
      email: "verified@flowrad.ai",
      email_verified: true,
      name: "Verified Student",
      iat: nowSec - 10,
      exp: nowSec + 3600,
    },
    "kid-route",
    key.privateKey
  );
  const res200 = await POST(
    new NextRequest("https://learn.flowrad.ai/api/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idToken: validJwt, intent: "student" }),
    })
  );
  assert.equal(res200.status, 200);
  const setCookie = res200.headers.getSetCookie().join("\n");
  assert.match(setCookie, new RegExp(`${SESSION_COOKIE}=`));
  assert.match(setCookie, /flowrad_demo=;/);
  assert.match(setCookie, /better-auth\.session_token=;/);
});

test("passive readIdentitySession provisions unknown cross-subdomain users as student only and blocks super_admin hijack", async () => {
  const { resolvePassiveIdentityDomainUser, establishIdentitySession } = await import("./auth");
  const { createUser, listMembershipsForUser } = await import("./cases");

  const crossSubdomain = await resolvePassiveIdentityDomainUser({
    id: "fb_viewer_only_1",
    email: "viewer-visitor@flowrad.ai",
    name: "Viewer Visitor",
  });
  assert.ok(crossSubdomain);
  const memberships = await listMembershipsForUser(crossSubdomain.id);
  assert.equal(memberships.length, 1);
  assert.equal(memberships[0]?.role, "student");

  await createUser({
    id: "usr_super_guard",
    orgId: "org_demo",
    email: "boss@flowrad.ai",
    name: "Boss",
    role: "author",
    platformRole: "super_admin",
    authProviderId: "original_ba_id",
  });
  const hijackAttempt = await resolvePassiveIdentityDomainUser({
    id: "different_fb_uid",
    email: "boss@flowrad.ai",
  });
  assert.equal(hijackAttempt, null);

  // Explicit verified Identity exchange can link an existing email-matched user.
  await createUser({
    id: "usr_migrate_email",
    orgId: "org_demo",
    email: "migrate@flowrad.ai",
    name: "Migrate User",
    role: "student",
    authProviderId: "old_better_auth_id",
  });
  const migrated = await establishIdentitySession({
    id: "new_firebase_uid_1",
    email: "migrate@flowrad.ai",
    name: "Migrate User",
    intent: "student",
    emailVerified: true,
  });
  assert.equal(migrated.id, "usr_migrate_email");
});
