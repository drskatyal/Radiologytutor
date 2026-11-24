import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectDicomTags } from "./deid";
import { createTtlMemo } from "./ttlMemo";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "flowrad-study-access-"));
process.env.MONGODB_URI = "";

test("auth cookies are recognised by name; others are not", async () => {
  const { hasAuthCookie } = await import("./studyAccess");
  assert.equal(hasAuthCookie("fv_session=header.mac"), true);
  assert.equal(hasAuthCookie("flowrad_demo=abc.def"), true);
  assert.equal(hasAuthCookie("x=1; better-auth.session_token=t"), true);
  assert.equal(hasAuthCookie("__Secure-better-auth.session_token=t"), true);
  assert.equal(hasAuthCookie("flowrad_consent=1; theme=dark"), false);
  assert.equal(hasAuthCookie(""), false);
});

test("ownership memo never caches a no: a study created a moment later is readable", async () => {
  const { memoisedOwnership } = await import("./studyAccess");
  const memo = createTtlMemo<boolean>({ ttlMs: 60_000, maxEntries: 10 });
  let exists = false;
  let lookups = 0;
  const lookup = async () => {
    lookups++;
    return exists;
  };
  assert.equal(await memoisedOwnership(memo, "k", lookup), false);
  exists = true; // the case is saved, the Study record now exists
  assert.equal(await memoisedOwnership(memo, "k", lookup), true);
  assert.equal(await memoisedOwnership(memo, "k", lookup), true);
  assert.equal(lookups, 2, "the yes is cached, the no was not");
});

test("resolveStudyReadForCaller grants published public marketplace studies cross-org and denies draft/org/spoofed studies", async () => {
  const cases = await import("./cases");
  const { resolveStudyReadForCaller } = await import("./studyAccess");

  const sellerOrg = "org_seller_study_test";
  const victimOrg = "org_victim_study_test";
  const publicUid = "1.2.840.9999.100";
  const orgOnlyUid = "1.2.840.9999.101";
  const draftUid = "1.2.840.9999.102";
  const victimUid = "1.2.840.9999.103";

  for (const [orgId, uid] of [
    [sellerOrg, publicUid],
    [sellerOrg, orgOnlyUid],
    [sellerOrg, draftUid],
    [victimOrg, victimUid],
  ] as const) {
    await cases.createStudy(orgId, {
      patientId: "pat_study_test",
      studyInstanceUID: uid,
      modality: "CT",
    });
    await cases.upsertDeidReport(orgId, { ...inspectDicomTags({ Modality: "CT" }), studyInstanceUID: uid });
  }

  const publishStudyCase = async (
    orgId: string,
    title: string,
    studyUid: string,
    status: "published" | "draft",
    visibility: "public" | "org"
  ) => {
    const created = await cases.createCaseForOrg(orgId, {
      title,
      modality: "CT",
      pacsbinBaseUrl: "/cornerstone",
      status: "draft",
      studyRefs: [{ studyInstanceUID: studyUid, role: "current", order: 0 }],
      authorId: "auth_seller_1",
    });
    await cases.createFinding(orgId, created.caseId, {
      id: `f_${created.caseId}`,
      label: "Pulmonary nodule",
      description: "6 mm right upper lobe nodule.",
      teachingPoints: ["Check lung windows."],
      state: " ",
      marker: { x_pct: 0.4, y_pct: 0.5, shape: "circle" },
      order: 1,
      phiReview: { pixels: true, audio: true, screen: true },
    });
    await cases.mutateCase(orgId, created.caseId, (c) => ({
      ...c,
      visibility,
      findings: c.findings.map((f) => ({
        ...f,
        status: "approved",
        approvedVersion: f.currentVersion,
      })),
    }));
    if (status === "published") {
      await cases.updateCaseForOrg(orgId, created.caseId, { status: "published" });
    }
    return created.caseId;
  };

  await publishStudyCase(sellerOrg, "Public Nodule Case", publicUid, "published", "public");
  await publishStudyCase(sellerOrg, "Internal Org Case", orgOnlyUid, "published", "org");
  await publishStudyCase(sellerOrg, "Draft Case", draftUid, "draft", "public");

  // Forged public case pointing to victimOrg's studyUID (sellerOrg does NOT own victimUid).
  await cases.upsertDeidReport(sellerOrg, { ...inspectDicomTags({ Modality: "CT" }), studyInstanceUID: victimUid });
  await publishStudyCase(sellerOrg, "Spoofed Case", victimUid, "published", "public");

  const student = { orgId: "org_demo", canAuthor: false };
  assert.deepEqual(
    await resolveStudyReadForCaller({ caller: student, studyUid: publicUid }),
    { ok: true, orgId: sellerOrg }
  );
  assert.deepEqual(
    await resolveStudyReadForCaller({ caller: student, studyUid: orgOnlyUid }),
    { ok: false, status: 404 }
  );
  assert.deepEqual(
    await resolveStudyReadForCaller({ caller: student, studyUid: draftUid }),
    { ok: false, status: 404 }
  );
  assert.deepEqual(
    await resolveStudyReadForCaller({ caller: student, studyUid: victimUid }),
    { ok: false, status: 404 }
  );
  // Same-org student in sellerOrg cannot read draftUid either.
  assert.deepEqual(
    await resolveStudyReadForCaller({ caller: { orgId: sellerOrg, canAuthor: false }, studyUid: draftUid }),
    { ok: false, status: 404 }
  );
});
