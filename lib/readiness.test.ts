import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { PROXY_SECRET_HEADER } from "./trustedHost";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "flowrad-readiness-unit-"));
process.env.MONGODB_URI = "";
process.env.BETTER_AUTH_SECRET = "synthetic-readiness-test-secret-32chars";
process.env.TRUSTED_PROXY_SECRET = "synthetic-proxy-secret-for-readiness";

test("GET /api/healthz/ready denies anonymous requests and never leaks secrets on 503", async () => {
  const { GET } = await import("../app/api/healthz/ready/route");

  const anonRes = await GET(new NextRequest("https://learn.flowrad.ai/api/healthz/ready"));
  assert.equal(anonRes.status, 401);
  assert.equal(anonRes.headers.get("cache-control"), "no-store");

  const wrongSecretRes = await GET(
    new NextRequest("https://learn.flowrad.ai/api/healthz/ready", {
      headers: { [PROXY_SECRET_HEADER]: "wrong-secret" },
    })
  );
  assert.equal(wrongSecretRes.status, 401);

  const authedRes = await GET(
    new NextRequest("https://learn.flowrad.ai/api/healthz/ready", {
      headers: { [PROXY_SECRET_HEADER]: process.env.TRUSTED_PROXY_SECRET! },
    })
  );
  assert.equal(authedRes.headers.get("cache-control"), "no-store");
  assert.ok([200, 503].includes(authedRes.status));
  const payload = await authedRes.json();
  assert.ok(payload.checks?.mongo);
  assert.ok(payload.checks?.imaging);
  assert.ok(payload.checks?.storage);
  assert.doesNotMatch(JSON.stringify(payload), /synthetic-readiness-test-secret|synthetic-proxy-secret/);
});

test("GET /api/healthz/ready reports 200 when dev imaging/storage are configured cleanly", async () => {
  const { GET } = await import("../app/api/healthz/ready/route");
  const prevOrthanc = process.env.ORTHANC_URL;
  const prevBackend = process.env.DICOMWEB_BACKEND;
  try {
    process.env.DICOMWEB_BACKEND = "orthanc";
    process.env.ORTHANC_URL = "http://127.0.0.1:8042";

    const res = await GET(
      new NextRequest("https://learn.flowrad.ai/api/healthz/ready", {
        headers: { [PROXY_SECRET_HEADER]: process.env.TRUSTED_PROXY_SECRET! },
      })
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "ready");
    assert.equal(body.checks.mongo.ok, true);
    assert.equal(body.checks.imaging.ok, true);
    assert.equal(body.checks.storage.ok, true);
  } finally {
    if (prevOrthanc === undefined) delete process.env.ORTHANC_URL;
    else process.env.ORTHANC_URL = prevOrthanc;
    if (prevBackend === undefined) delete process.env.DICOMWEB_BACKEND;
    else process.env.DICOMWEB_BACKEND = prevBackend;
  }
});

test("Phase 1 observability, legal placeholders, and prod-smoke target contracts hold", () => {
  assert.ok(existsSync("app/global-error.tsx"));
  assert.ok(existsSync("app/error.tsx"));

  const globalErr = readFileSync("app/global-error.tsx", "utf8");
  const rootErr = readFileSync("app/error.tsx", "utf8");
  for (const src of [globalErr, rootErr]) {
    assert.match(src, /client_boundary_error/);
    assert.doesNotMatch(src, /window\.location\.search|window\.location\.href|error\.stack/);
  }

  const privacy = readFileSync("app/privacy/page.tsx", "utf8");
  const terms = readFileSync("app/terms/page.tsx", "utf8");
  for (const doc of [privacy, terms]) {
    assert.match(doc, /LEGAL SIGN-OFF REQUIRED/);
    assert.match(doc, /HIPAA/);
    assert.match(doc, /voice/i);
  }
  for (const sub of ["Google Cloud Platform", "MongoDB Atlas", "Gemini", "ElevenLabs", "Cloudflare"]) {
    assert.match(privacy, new RegExp(sub));
  }

  const smokeYml = readFileSync(".github/workflows/prod-smoke.yml", "utf8");
  assert.match(smokeYml, /PROD_URL:\s*https:\/\/learn\.flowrad\.ai/);
  assert.match(smokeYml, /\/api\/healthz/);
  assert.doesNotMatch(smokeYml, /railway\.app/i);

  const smokeScript = readFileSync("scripts/prod-smoke.mjs", "utf8");
  assert.match(smokeScript, /\/api\/healthz/);
});
