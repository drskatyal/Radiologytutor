import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectDicomTags } from "./deid.ts";

const env = process.env as Record<string, string | undefined>;
const TMP_DIR = mkdtempSync(join(tmpdir(), "flowrad-marketplace-"));
env.DATA_DIR = TMP_DIR;
env.MONGODB_URI = "";
env.NODE_ENV = "test";

type CasesModule = typeof import("./cases.ts");
let casesModule: Promise<CasesModule> | null = null;
function store(): Promise<CasesModule> {
  if (!casesModule) casesModule = import("./cases.ts");
  return casesModule;
}

async function createPublishedCaseInOrg(
  cases: CasesModule,
  orgId: string,
  opts: {
    title: string;
    authorId?: string;
    studyUid: string;
    visibility?: "marketplace" | "org" | "private";
    primaryDiagnosis?: string;
  }
) {
  await cases.upsertDeidReport(orgId, {
    ...inspectDicomTags({ Modality: "CT" }),
    studyInstanceUID: opts.studyUid,
  });
  const draft = await cases.createCaseForOrg(orgId, {
    title: opts.title,
    modality: "CT",
    pacsbinBaseUrl: "/cornerstone",
    status: "draft",
    authorId: opts.authorId,
    clinicalHistory: "62M smoker with cough",
    technique: "Non-contrast chest CT",
    primaryDiagnosis: opts.primaryDiagnosis ?? "CANARY_SECRET_DX",
    system: "Chest",
    difficulty: "intermediate",
    studyRefs: [{ studyInstanceUID: opts.studyUid, role: "current", order: 0 }],
  });
  await cases.createFinding(orgId, draft.caseId, {
    id: `f_${draft.caseId}`,
    label: "Left upper lobe nodule",
    description: "Spiculated peripheral nodule.",
    teachingPoints: ["Check lung windows"],
    state: " ",
    marker: { x_pct: 0.6, y_pct: 0.4, shape: "circle" },
    order: 1,
    studyInstanceUID: opts.studyUid,
    seriesInstanceUID: `${opts.studyUid}.1`,
    sopInstanceUID: `${opts.studyUid}.1.1`,
    frameNumber: 1,
    phiReview: { pixels: true, audio: true, screen: true },
  });
  await cases.mutateCase(orgId, draft.caseId, (c) => ({
    ...c,
    ...(opts.visibility ? { visibility: opts.visibility } : {}),
    findings: c.findings.map((f) => ({
      ...f,
      status: "approved",
      approvedVersion: f.currentVersion,
    })),
  }));
  return (await cases.updateCaseForOrg(orgId, draft.caseId, { status: "published" }))!;
}

test("marketplace visibility shares published cases/courses/playlists/authors across orgs while isolating drafts and org-private records", async () => {
  const cases = await store();
  const teacher = await cases.provisionAuthUser({
    authProviderId: "ba_mkt_teacher",
    email: "mkt.teacher@example.com",
    name: "Dr. Marketplace",
  });
  const student = await cases.provisionAuthUser({
    authProviderId: "ba_mkt_student",
    email: "mkt.student@example.com",
    name: "Student Learner",
    intent: "student",
  });
  assert.notEqual(teacher.orgId, student.orgId);

  const author = await cases.createAuthor(teacher.orgId, {
    name: "Dr. Marketplace",
    institution: "General Hospital",
  });
  const pubCase = await createPublishedCaseInOrg(cases, teacher.orgId, {
    title: "Marketplace Chest Case",
    authorId: author.id,
    studyUid: "1.2.840.mkt.pub.1",
  });
  const privateCase = await createPublishedCaseInOrg(cases, teacher.orgId, {
    title: "Internal Residency Only Case",
    authorId: author.id,
    studyUid: "1.2.840.mkt.priv.1",
    visibility: "org",
  });
  const draftCase = await cases.createCaseForOrg(teacher.orgId, {
    title: "Teacher Unpublished Draft",
    modality: "CT",
    pacsbinBaseUrl: "/cornerstone",
    status: "draft",
    authorId: author.id,
    studyRefs: [{ studyInstanceUID: "1.2.840.mkt.draft.1", role: "current", order: 0 }],
  });

  const pubCourse = await cases.createCourse(teacher.orgId, {
    title: "Chest Essentials",
    authorId: author.id,
    caseIds: [pubCase.caseId, privateCase.caseId, draftCase.caseId],
    status: "published",
  });
  const pubPlaylist = await cases.createPlaylist(teacher.orgId, {
    title: "Top Chest Cases",
    caseIds: [pubCase.caseId, draftCase.caseId],
  });

  // Student in org_demo discovers published marketplace entities across orgs:
  const catalog = await cases.listCatalogCases(student.orgId, { status: "published" });
  assert.equal(catalog.some((c) => c.caseId === pubCase.caseId), true);
  assert.equal(catalog.some((c) => c.caseId === privateCase.caseId), false);
  assert.equal(catalog.some((c) => c.caseId === draftCase.caseId), false);

  const facets = await cases.getCatalogFacets(student.orgId);
  assert.ok(facets.systems.includes("Chest"));

  const mktCourses = await cases.listMarketplaceCourses(student.orgId, { status: "published" });
  assert.equal(mktCourses.some((c) => c.id === pubCourse.id), true);

  const mktPlaylists = await cases.listMarketplacePlaylists(student.orgId);
  assert.equal(mktPlaylists.some((p) => p.id === pubPlaylist.id), true);

  const mktAuthors = await cases.listMarketplaceAuthors(student.orgId);
  assert.equal(mktAuthors.some((a) => a.id === author.id), true);
  assert.ok(await cases.getMarketplaceAuthor(student.orgId, author.id));

  // Course/playlist case resolution returns public case only, dropping private & draft cases:
  const resolvedCases = await cases.getMarketplaceCasesByIds(student.orgId, pubCourse.caseIds);
  assert.deepEqual(
    resolvedCases.map((c) => c.caseId),
    [pubCase.caseId]
  );

  assert.equal(await cases.resolveMarketplaceStudyOrg("1.2.840.mkt.pub.1"), teacher.orgId);
  assert.equal(await cases.resolveMarketplaceStudyOrg("1.2.840.mkt.priv.1"), null);
  assert.equal(await cases.resolveMarketplaceStudyOrg("1.2.840.mkt.draft.1"), null);

  // Admin/ownership APIs stay strictly org-scoped:
  assert.equal(await cases.getCaseForOrg(student.orgId, pubCase.caseId), null);
  assert.equal(await cases.getCourse(student.orgId, pubCourse.id), null);
  assert.equal(await cases.getPlaylist(student.orgId, pubPlaylist.id), null);
  assert.equal(await cases.getAuthor(student.orgId, author.id), null);

  // Learner progress, reviews, and certificates work on cross-org marketplace courses:
  const progress = await cases.upsertProgress({
    userId: student.id,
    orgId: student.orgId,
    courseId: pubCourse.id,
    caseId: pubCase.caseId,
    markComplete: true,
  });
  assert.equal(progress.completedCaseIds.includes(pubCase.caseId), true);

  await cases.createReview({
    userId: student.id,
    orgId: student.orgId,
    courseId: pubCourse.id,
    rating: 5,
    body: "Clear nodule teaching",
  });
  const reviews = await cases.listReviewsForCourse(student.orgId, pubCourse.id);
  assert.equal(reviews.count, 1);

  // groundedCase preserves authorId/title/clinicalHistory/technique while omitting answers:
  const projected = await cases.groundedCase(pubCase);
  assert.equal(projected.title, "Marketplace Chest Case");
  assert.equal(projected.authorId, author.id);
  assert.equal(projected.clinicalHistory, "62M smoker with cough");
  assert.equal(projected.technique, "Non-contrast chest CT");
  assert.equal(projected.primaryDiagnosis, undefined);
});

test("provisionAuthUser never overwrites authProviderId on unverified email match", async () => {
  const cases = await store();
  const victim = await cases.provisionAuthUser({
    authProviderId: "ba_victim_real",
    email: "victim@hospital.org",
    name: "Dr. Victim",
  });

  await assert.rejects(
    () =>
      cases.provisionAuthUser({
        authProviderId: "firebase_attacker_uid",
        email: "victim@hospital.org",
        name: "Attacker",
      }),
    /Verified email is required/
  );

  const unchanged = await cases.getUser(victim.id);
  assert.equal(unchanged?.authProviderId, "ba_victim_real");

  // Explicit verified email (e.g. verified Google IdP login) is allowed to link:
  const linked = await cases.provisionAuthUser({
    authProviderId: "firebase_verified_uid",
    email: "victim@hospital.org",
    name: "Dr. Victim",
    emailVerified: true,
  });
  assert.equal(linked.id, victim.id);
  assert.equal(linked.authProviderId, "firebase_verified_uid");
});

test("ensureDemoIdentity does nothing in production when DEMO_AUTH_ENABLED=0", async () => {
  const prodDir = mkdtempSync(join(tmpdir(), "flowrad-prod-nodemo-"));
  const { execFileSync } = await import("node:child_process");
  const script = `
    process.env.DATA_DIR = ${JSON.stringify(prodDir)};
    process.env.NODE_ENV = "production";
    process.env.DEMO_AUTH_ENABLED = "0";
    const cases = await import("./lib/cases.ts");
    await cases.ensureDemoIdentity();
    const u1 = await cases.getUser("user_demo");
    const u2 = await cases.getUser("user_teacher");
    const u3 = await cases.getUser("user_student");
    if (u1 || u2 || u3) {
      console.error("Unexpected demo user created:", { u1, u2, u3 });
      process.exit(1);
    }
  `;
  execFileSync(
    process.execPath,
    [join(process.cwd(), "node_modules/tsx/dist/cli.mjs"), "--tsconfig", "tsconfig.test.json", "-e", script],
    {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 20_000,
    }
  );
});

test("importPublicCase does not hardcode DEFAULT_ORG_ID for DeidReport or auth_demo placeholder", () => {
  const src = readFileSync("lib/dicomImport/importPublicCase.ts", "utf8");
  assert.doesNotMatch(src, /upsertDeidReport\(DEFAULT_ORG_ID/);
  assert.doesNotMatch(src, /authorId:\s*["']auth_demo["']/);
});

test("fresh store boots with a grounded, approved, non-placeholder LIDC starter case and author", async () => {
  const freshDir = mkdtempSync(join(tmpdir(), "flowrad-fresh-starter-"));
  const helper = `
    import assert from "node:assert/strict";
    process.env.DATA_DIR = ${JSON.stringify(freshDir)};
    process.env.MONGODB_URI = "";
    process.env.NODE_ENV = "test";
    const cases = await import("./lib/cases.ts");
    const { toLearnerCatalog } = await import("./lib/catalogPlaceholders.ts");
    const { caseHasTeachingPack } = await import("./lib/caseShare.ts");
    const { findingContent, hashContent } = await import("./lib/findingContent.ts");

    const catalog = await cases.listCatalogCases(cases.DEFAULT_ORG_ID, { status: "published" });
    const lidc = catalog.find((c) => c.caseId === "case-lidc-nodule-search");
    assert.ok(lidc, "starter LIDC case must appear in org_demo catalog");
    assert.equal(lidc.authorId, "auth_radlearn");
    assert.equal(caseHasTeachingPack(lidc), true);
    assert.equal(lidc.findings.length, 3);
    for (const f of lidc.findings) {
      assert.equal(f.currentVersion, 1);
      assert.equal(f.approvedVersion, 1);
      assert.equal(f.status, "approved");
      assert.equal(f.anchor?.sopUID, f.sopInstanceUID);
      assert.equal(f.anchor?.frame, 1);
      const v = lidc.findingVersions?.find((x) => x.findingId === f.id && x.version === 1);
      assert.ok(v);
      assert.equal(v.contentHash, hashContent(findingContent(f)));
      const a = lidc.findingApprovals?.find((x) => x.findingId === f.id && x.version === 1);
      assert.ok(a && a.contentHash === v.contentHash);
    }

    const authors = await cases.listMarketplaceAuthors(cases.DEFAULT_ORG_ID);
    const starterAuthor = authors.find((a) => a.id === "auth_radlearn");
    assert.ok(starterAuthor, "starter author auth_radlearn must exist in org_demo");
    assert.equal(starterAuthor.verification, "verified");

    const learnerView = toLearnerCatalog({
      cases: catalog,
      courses: [],
      playlists: [],
      authors,
    });
    assert.equal(learnerView.cases.some((c) => c.caseId === "case-lidc-nodule-search"), true);
    assert.equal(learnerView.authors.some((a) => a.id === "auth_radlearn"), true);
  `;
  const { execFileSync } = await import("node:child_process");
  execFileSync(
    process.execPath,
    [join(process.cwd(), "node_modules/tsx/dist/cli.mjs"), "--tsconfig", "tsconfig.test.json", "-e", helper],
    { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 20_000 }
  );
});

test("learner API routes use marketplace course helpers instead of strict org-only getCourse", () => {
  for (const file of [
    "app/api/enrollments/route.ts",
    "app/api/reviews/route.ts",
    "app/api/wishlist/route.ts",
    "app/learning/page.tsx",
  ]) {
    const src = readFileSync(file, "utf8");
    assert.match(src, /getMarketplaceCourse/);
    assert.doesNotMatch(src, /\bgetCourse\(/);
  }

  for (const file of [
    "app/api/cases/[caseId]/route.ts",
    "app/api/cases/[caseId]/series/route.ts",
    "app/api/cases/[caseId]/findings/route.ts",
    "lib/exam/keyStore.ts",
    "app/api/assessments/question-view/route.ts",
  ]) {
    const src = readFileSync(file, "utf8");
    assert.match(src, /getMarketplaceCase/);
  }
});

test("catalog CaseCard and Rails never render initial=\"hidden\" opacity-0 in SSR", () => {
  for (const file of ["components/catalog/CaseCard.tsx", "components/catalog/Rails.tsx"]) {
    const src = readFileSync(file, "utf8");
    assert.doesNotMatch(src, /initial=["']hidden["']|initial=\{[^}]*"hidden"/);
  }
});
