import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { test } from "node:test";
import { evaluateAudioReadAccess } from "./audioAccess";
import { getAudioWithMeta, putAudio } from "./audioStore";
import { InvalidVoiceSampleUrlError, resolveVoiceSampleUrl } from "./voiceSampleUrl";
import type { AppSession } from "./auth";

process.env.DATA_DIR = `${process.cwd()}/.radlearn-tmp/audio-security-unit`;
process.env.MONGODB_URI = "";
mkdirSync(process.env.DATA_DIR, { recursive: true });

function makeSession(opts: {
  id?: string;
  orgId?: string;
  role?: "student" | "author" | "admin" | "owner";
  platformRole?: "super_admin" | null;
}): AppSession {
  const orgId = opts.orgId ?? "org_a";
  const role = opts.role ?? "student";
  return {
    user: {
      id: opts.id ?? "usr_1",
      email: "user@example.com",
      name: "Test User",
      platformRole: opts.platformRole ?? null,
      activeOrgId: orgId,
      membershipRole: role,
    },
    memberships: [
      {
        id: "mem_1",
        userId: opts.id ?? "usr_1",
        orgId,
        role,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
}

test("audioStore mints unguessable UUID clip ids and persists ownership metadata", async () => {
  const b64 = Buffer.from("RIFFsynthetic").toString("base64");
  const stored = await putAudio(b64, "audio/wav", {
    orgId: "org_alpha",
    caseId: "case_1",
    createdBy: "usr_teacher",
  });
  assert.match(stored.id, /^aud_[a-f0-9]{32}$/);
  const clip = await getAudioWithMeta(stored.id);
  assert.ok(clip);
  assert.equal(clip.meta.orgId, "org_alpha");
  assert.equal(clip.meta.caseId, "case_1");
  assert.equal(clip.meta.createdBy, "usr_teacher");
  assert.equal(clip.bytes.toString("utf8"), "RIFFsynthetic");
});

test("evaluateAudioReadAccess enforces session, org/case membership, share matching, and private caching", async () => {
  const meta = {
    mimeType: "audio/webm",
    ext: "webm",
    bytes: 128,
    orgId: "org_a",
    caseId: "case_draft",
    createdBy: "usr_author_a",
  };
  const lookup = async (_orgId: string, caseId: string) =>
    caseId === "case_pub" ? { status: "published" } : { status: "draft" };

  assert.deepEqual(
    await evaluateAudioReadAccess({ meta, session: null, share: null, getCase: lookup }),
    { allowed: false, status: 401 }
  );
  assert.deepEqual(
    await evaluateAudioReadAccess({
      meta,
      session: null,
      share: { orgId: "org_a", caseId: "case_other" },
      getCase: lookup,
    }),
    { allowed: false, status: 403 }
  );
  assert.deepEqual(
    await evaluateAudioReadAccess({
      meta,
      session: null,
      share: { orgId: "org_a", caseId: "case_draft" },
      getCase: lookup,
    }),
    { allowed: true, cacheControl: "private, no-store" }
  );

  // Cross-org denial for draft/org-only vs cross-org allow for published public marketplace case.
  assert.deepEqual(
    await evaluateAudioReadAccess({
      meta,
      session: makeSession({ orgId: "org_b", role: "owner" }),
      share: null,
      getCase: lookup,
      getMarketplaceCase: async () => null,
    }),
    { allowed: false, status: 403 }
  );
  assert.deepEqual(
    await evaluateAudioReadAccess({
      meta: { ...meta, caseId: "case_org_only" },
      session: makeSession({ orgId: "org_b", role: "student" }),
      share: null,
      getCase: lookup,
      getMarketplaceCase: async () => ({ orgId: "org_a", status: "published", visibility: "org" }),
    }),
    { allowed: false, status: 403 }
  );
  assert.deepEqual(
    await evaluateAudioReadAccess({
      meta: { ...meta, caseId: "case_pub" },
      session: makeSession({ orgId: "org_demo", role: "student" }),
      share: null,
      getCase: lookup,
      getMarketplaceCase: async () => ({ orgId: "org_a", status: "published", visibility: "public" }),
    }),
    { allowed: true, cacheControl: "private, max-age=3600" }
  );
  assert.deepEqual(
    await evaluateAudioReadAccess({
      meta,
      session: makeSession({ orgId: "org_a", role: "student" }),
      share: null,
      getCase: lookup,
    }),
    { allowed: false, status: 403 }
  );
  assert.deepEqual(
    await evaluateAudioReadAccess({
      meta: { ...meta, caseId: "case_pub" },
      session: makeSession({ orgId: "org_a", role: "student" }),
      share: null,
      getCase: lookup,
    }),
    { allowed: true, cacheControl: "private, max-age=3600" }
  );
  assert.deepEqual(
    await evaluateAudioReadAccess({
      meta,
      session: makeSession({ orgId: "org_a", role: "author" }),
      share: null,
      getCase: lookup,
    }),
    { allowed: true, cacheControl: "private, no-store" }
  );

  // Legacy un-scoped clip stays closed to students without matching share.
  const legacyMeta = { mimeType: "audio/webm", ext: "webm", bytes: 10 };
  assert.deepEqual(
    await evaluateAudioReadAccess({
      meta: legacyMeta,
      session: makeSession({ orgId: "org_a", role: "student" }),
      share: null,
      getCase: lookup,
    }),
    { allowed: false, status: 403 }
  );
  assert.deepEqual(
    await evaluateAudioReadAccess({
      meta: legacyMeta,
      session: makeSession({ orgId: "org_a", role: "author" }),
      share: null,
      getCase: lookup,
    }),
    { allowed: true, cacheControl: "private, no-store" }
  );
});

test("resolveVoiceSampleUrl blocks SSRF targets and restricts remote hosts to explicit HTTPS allowlist", () => {
  const origin = "https://learn.flowrad.ai";
  assert.deepEqual(resolveVoiceSampleUrl("/api/audio/aud_abcdef123456", origin, {}), {
    kind: "audio_id",
    id: "aud_abcdef123456",
  });
  assert.deepEqual(
    resolveVoiceSampleUrl("https://learn.flowrad.ai/api/audio/aud_abcdef123456", origin, {}),
    { kind: "audio_id", id: "aud_abcdef123456" }
  );

  const disallowed = [
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1:8080/api/audio/aud_abcdef123456",
    "http://localhost:3000/api/audio/aud_abcdef123456",
    "https://10.0.0.1/clip.mp3",
    "https://[::1]/clip.mp3",
    "file:///etc/passwd",
    "//evil.example/api/audio/aud_abcdef123456",
    "/api/admin/cases",
    "https://learn.flowrad.ai/api/dicomweb/studies",
    "https://evil.example/sample.mp3",
    "https://user:pass@cdn.flowrad.ai/sample.mp3",
    "https://cdn.flowrad.ai:8443/sample.mp3",
  ];
  for (const url of disallowed) {
    assert.throws(
      () =>
        resolveVoiceSampleUrl(url, origin, {
          VOICE_SAMPLE_ALLOWED_HOSTS: "cdn.flowrad.ai",
        }),
      InvalidVoiceSampleUrlError,
      `Expected SSRF/disallowed rejection for ${url}`
    );
  }

  const allowed = resolveVoiceSampleUrl("https://cdn.flowrad.ai/voices/ref.mp3", origin, {
    VOICE_SAMPLE_ALLOWED_HOSTS: "cdn.flowrad.ai, storage.googleapis.com",
  });
  assert.equal(allowed.kind, "remote_https");
  if (allowed.kind === "remote_https") {
    assert.equal(allowed.url.hostname, "cdn.flowrad.ai");
  }
});
