import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deidAllowsPublish, inspectDicomTags } from "./deid.ts";

test("deidAllowsPublish rejects null and failed reports", () => {
  assert.equal(deidAllowsPublish(null), false);
  assert.equal(deidAllowsPublish(undefined), false);
  assert.equal(deidAllowsPublish(inspectDicomTags({ PatientID: "MRN" })), false);
});

test("passing header report is enough to allow publish (OCR not required)", () => {
  const report = inspectDicomTags({ Modality: "CT", SeriesDescription: "Axial" });
  assert.equal(report.pixelOcrScanned, false);
  assert.equal(deidAllowsPublish(report), true);
});

// ---------------------------------------------------------------------------
// Enforcement, not just policy.
//
// The checks above prove the *rule*. These prove the data layer actually
// applies it — the gap that let a case be created already-published, or
// published with no studyRefs at all, or cleared by another tenant's report.
// The store is pointed at a scratch dir so this never touches real data.
// ---------------------------------------------------------------------------

// DATA_DIR must be set before lib/cases.ts is first evaluated (it reads the env
// at module scope), so the store is imported lazily inside the tests rather than
// at the top of the file.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "flowrad-publishgate-"));

type CasesModule = typeof import("./cases.ts");
let casesModule: Promise<CasesModule> | null = null;
function store(): Promise<CasesModule> {
  if (!casesModule) casesModule = import("./cases.ts");
  return casesModule;
}

const ORG = "org_gate_test";
const OTHER_ORG = "org_gate_other";
const UID = "1.2.840.gate.test.study";

function passingReport(studyInstanceUID: string) {
  return {
    ...inspectDicomTags({ Modality: "CT" }),
    studyInstanceUID,
  };
}

test("a case with no studyRefs cannot be published", async () => {
  const cases = await store();
  await assert.rejects(
    () =>
      cases.createCaseForOrg(ORG, {
        title: "No studies declared",
        modality: "CT",
        pacsbinBaseUrl: "/cornerstone",
        status: "published",
      }),
    /declares no studyRefs/
  );
});

test("publishing at CREATE time is gated, not only on transition", async () => {
  const cases = await store();
  await assert.rejects(
    () =>
      cases.createCaseForOrg(ORG, {
        title: "Published straight out of the gate",
        modality: "CT",
        pacsbinBaseUrl: "/cornerstone",
        status: "published",
        studyRefs: [{ studyInstanceUID: UID, role: "current", order: 0 }],
      }),
    /lack a passing de-id report/
  );
});

test("another org's passing report does not clear this org's gate", async () => {
  const cases = await store();
  await cases.upsertDeidReport(OTHER_ORG, passingReport(UID));

  await assert.rejects(
    () =>
      cases.createCaseForOrg(ORG, {
        title: "Borrowing a neighbour's report",
        modality: "CT",
        pacsbinBaseUrl: "/cornerstone",
        status: "published",
        studyRefs: [{ studyInstanceUID: UID, role: "current", order: 0 }],
      }),
    /lack a passing de-id report/
  );
});

test("de-id reports are keyed per org so a second tenant never overwrites the first", async () => {
  const cases = await store();
  await cases.upsertDeidReport(ORG, passingReport(UID));
  await cases.upsertDeidReport(OTHER_ORG, {
    ...inspectDicomTags({ PatientID: "MRN-OTHER" }),
    studyInstanceUID: UID,
  });

  const mine = await cases.getDeidReport(ORG, UID);
  const theirs = await cases.getDeidReport(OTHER_ORG, UID);
  assert.equal(deidAllowsPublish(mine), true);
  assert.equal(deidAllowsPublish(theirs), false);
});

test("a passing report alone cannot publish with 0 findings or unapproved findings", async () => {
  const cases = await store();
  await cases.upsertDeidReport(ORG, passingReport(UID));

  await assert.rejects(
    () =>
      cases.createCaseForOrg(ORG, {
        title: "Zero findings",
        modality: "CT",
        pacsbinBaseUrl: "/cornerstone",
        status: "published",
        studyRefs: [{ studyInstanceUID: UID, role: "current", order: 0 }],
      }),
    (err: unknown) => {
      assert.equal((err as { status?: number })?.status, 422);
      assert.match(String((err as Error)?.message), /at least one finding/);
      return true;
    }
  );

  const draft = await cases.createCaseForOrg(ORG, {
    title: "Unapproved finding",
    modality: "CT",
    pacsbinBaseUrl: "/cornerstone",
    status: "draft",
    studyRefs: [{ studyInstanceUID: UID, role: "current", order: 0 }],
  });
  await cases.createFinding(ORG, draft.caseId, {
    id: "f_unapproved",
    label: "Apical nodule",
    description: "Small right upper lobe nodule.",
    teachingPoints: ["Check apical slices"],
    state: " ",
    marker: { x_pct: 0.5, y_pct: 0.5, shape: "circle" },
    order: 1,
    phiReview: { pixels: true, audio: true, screen: true },
  });

  await assert.rejects(
    () => cases.updateCaseForOrg(ORG, draft.caseId, { status: "published" }),
    (err: unknown) => {
      assert.equal((err as { status?: number })?.status, 422);
      assert.match(String((err as Error)?.message), /review and approval/);
      return true;
    }
  );
});

test("a passing report plus approved findings in the case's own org lets it publish", async () => {
  const cases = await store();
  await cases.upsertDeidReport(ORG, passingReport(UID));

  const draft = await cases.createCaseForOrg(ORG, {
    title: "Properly cleared",
    modality: "CT",
    pacsbinBaseUrl: "/cornerstone",
    status: "draft",
    studyRefs: [{ studyInstanceUID: UID, role: "current", order: 0 }],
  });
  await cases.createFinding(ORG, draft.caseId, {
    id: "f_approved",
    label: "Apical nodule",
    description: "Small right upper lobe nodule.",
    teachingPoints: ["Check apical slices"],
    state: " ",
    marker: { x_pct: 0.5, y_pct: 0.5, shape: "circle" },
    order: 1,
    phiReview: { pixels: true, audio: true, screen: true },
  });
  await cases.mutateCase(ORG, draft.caseId, (c) => ({
    ...c,
    findings: c.findings.map((f) => ({
      ...f,
      status: "approved",
      approvedVersion: f.currentVersion,
    })),
  }));

  const published = await cases.updateCaseForOrg(ORG, draft.caseId, {
    status: "published",
  });
  assert.equal(published?.status, "published");
});

test("draft to published transition is gated too", async () => {
  const cases = await store();
  const draft = await cases.createCaseForOrg(ORG, {
    title: "Draft with an unverified study",
    modality: "CT",
    pacsbinBaseUrl: "/cornerstone",
    status: "draft",
    studyRefs: [
      { studyInstanceUID: "1.2.840.gate.test.unverified", role: "current", order: 0 },
    ],
  });
  assert.equal(draft.status, "draft");

  await assert.rejects(
    () => cases.updateCaseForOrg(ORG, draft.caseId, { status: "published" }),
    /lack a passing de-id report/
  );
});
