import { ExamSession } from "@/components/exam/ExamSession";
import { ExamError } from "@/lib/exam/types";
import { isExamMode, learnerCaseProjection } from "@/lib/exam/projection";
import { hasActiveExam } from "@/lib/exam/access";
import { startExam, ownedExam } from "@/lib/exam/service";
import { redirect, notFound } from "next/navigation";
import { getSession } from "@/lib/auth";
import { canAccessOrgResource } from "@/lib/authRoles";
import { DEFAULT_ORG_ID, getMarketplaceAuthor, getMarketplaceCase, groundedCase, listCaseShares } from "@/lib/cases";
import { materializeLiveTeachingPack } from "@/lib/liveTeachingPack";
import { firstTeacherSlice, seriesHintFromCase } from "@/lib/viewerLoad";
import {
  BUNDLED_CASE,
  caseSeriesToSource,
  type ViewerSource,
} from "@/lib/viewerSource";
import StudentSession from "@/components/student/StudentSession";
import { RecordCaseOpen } from "@/components/learning/RecordCaseOpen";
import { CaseViewer } from "@/components/library/CaseViewer";
import { ViewerPrewarm } from "@/components/viewer/ViewerPrewarm";
import {
  activeShare,
  caseHasTeachingPack,
  caseOpenMode,
  sharePath,
  studyUidsForCase,
  viewerChrome,
} from "@/lib/caseShare";

export const dynamic = "force-dynamic";

/** WADO-RS root served by our same-origin proxy (creds/CORS handled server-side). */
const WADO_RS_ROOT = "/api/dicomweb";

export default async function CasePage({
  params,
  searchParams,
}: {
  params: { caseId: string };
  searchParams?: { course?: string; mode?: string; attempt?: string };
}) {
  const session = await getSession();
  const orgId = session?.user.activeOrgId || DEFAULT_ORG_ID;
  const openMode = caseOpenMode(searchParams?.mode);
  const [fetchedCase, activeExam] = await Promise.all([
    getMarketplaceCase(orgId, params.caseId),
    session ? hasActiveExam(params.caseId, session) : Promise.resolve(false),
  ]);
  let caseData = fetchedCase;
  if (!caseData) notFound();

  const canAuthor = session
    ? canAccessOrgResource({
        platformRole: session.user.platformRole,
        membershipRole: session.user.membershipRole,
        need: "author",
      })
    : false;

  // Drafts: same-org authors/admins only. Published marketplace cases are open for learning.
  if (caseData.status !== "published" && (!canAuthor || caseData.orgId !== orgId)) notFound();

  if (isExamMode(searchParams?.mode) || activeExam) {
    if (!session) redirect(`/sign-in?next=${encodeURIComponent(`/case/${params.caseId}?mode=exam`)}`);
    let attempt;
    try {
      attempt = searchParams?.attempt
        ? await ownedExam(orgId, session.user.id, searchParams.attempt)
        : await startExam(orgId, session.user.id, params.caseId);
    } catch (err) {
      if (err instanceof ExamError && (err.status === 404 || err.status === 403)) notFound();
      throw err;
    }
    if (attempt.caseId !== params.caseId) notFound();
    return (
      <div className="min-h-dvh bg-[#0e0d0c] text-[#f4f1ea]">
        <ExamSession caseData={learnerCaseProjection(caseData)} attemptId={attempt.id} />
      </div>
    );
  }

  // Viewer-only. The tutor mounts only for teach / exam. Series hints are the
  // same fast path as teach: HTML does not wait on the archive.
  if (openMode === "view") {
    const series = seriesHintFromCase(
      {
        modality: caseData.modality,
        findings: caseData.findings,
        studyRefs: caseData.studyRefs,
      },
      WADO_RS_ROOT
    );
    const canManageShare = canAuthor && caseData.orgId === orgId;
    const chrome = viewerChrome({
      hasPack: caseHasTeachingPack(caseData),
      canManageShare,
      sharedLink: false,
    });
    const share = canManageShare ? activeShare(await listCaseShares(orgId, params.caseId)) : null;
    return (
      <>
      {/* Engine chunks + the opening frame start now, in parallel with the
          viewer's own code-split download. See lib/viewerWarmup.ts. */}
      {/* Archive reads need a session (lib/studyAccess): a signed-out visitor
          gets the sign-in prompt, so warm nothing that would only 401. */}
      {session ? (
        <ViewerPrewarm
          series={series[0] ?? null}
          openSlice={firstTeacherSlice(caseData.findings, series[0]?.seriesInstanceUID) ?? null}
        />
      ) : null}
      <CaseViewer
        caseId={caseData.caseId}
        title={caseData.title}
        modality={caseData.modality}
        source={series[0] ? caseSeriesToSource(series[0]) : BUNDLED_CASE}
        series={series}
        showTeach={chrome.showTeach}
        showShare={chrome.showShare}
        sharePath={share ? sharePath(share.id) : null}
        sharedLink={false}
        namedStudy={studyUidsForCase(caseData).length > 0}
        openSlice={firstTeacherSlice(caseData.findings, series[0]?.seriesInstanceUID) ?? null}
        // Pixels are served to signed-in members only (lib/studyAccess): a
        // signed-out visitor gets a sign-in prompt, not a row of 401s.
        signedIn={!!session}
      />
      </>
    );
  }

  if (!session) {
    const nextParams = new URLSearchParams();
    if (searchParams?.course) nextParams.set("course", searchParams.course);
    if (searchParams?.mode) nextParams.set("mode", searchParams.mode);
    const qs = nextParams.toString();
    redirect(`/sign-in?next=${encodeURIComponent(`/case/${params.caseId}${qs ? `?${qs}` : ""}`)}`);
  }

  const storedCase = caseData;
  const rawAuthorId = storedCase.authorId;
  const hasVersionedWorkflow = Boolean(
    storedCase.findingApprovals?.length ||
    storedCase.findings.some((f) => f.currentVersion != null || f.approvedVersion != null)
  );
  const [grounded, preloadedAuthor] = await Promise.all([
    groundedCase(storedCase),
    rawAuthorId ? getMarketplaceAuthor(orgId, rawAuthorId) : Promise.resolve(null),
  ]);
  caseData = grounded;
  if (
    caseData.findings.length === 0 &&
    storedCase.status === "published" &&
    !hasVersionedWorkflow &&
    storedCase.findings.length > 0
  ) {
    caseData = {
      ...caseData,
      primaryDiagnosis: caseData.primaryDiagnosis ?? storedCase.primaryDiagnosis,
      differentials: caseData.differentials ?? storedCase.differentials,
      findings: storedCase.findings,
      liveTeachingPack: materializeLiveTeachingPack({
        caseId: storedCase.caseId,
        modality: storedCase.modality,
        clinicalQuestion: storedCase.clinicalHistory,
        findings: storedCase.findings,
        studySeriesUIDs: (storedCase.studyRefs ?? []).flatMap((r) => r.seriesInstanceUIDs ?? []),
      }),
    };
  }
  const resolvedAuthorId = caseData.authorId ?? rawAuthorId;
  if (resolvedAuthorId && !caseData.authorId) {
    caseData = { ...caseData, authorId: resolvedAuthorId };
  }

  // Series UIDs already on the case. Descriptions and counts arrive in the
  // client from /api/cases/:id/series so HTML does not wait on every series.
  const series = seriesHintFromCase(
    {
      modality: caseData.modality,
      findings: caseData.findings,
      studyRefs: caseData.studyRefs,
    },
    WADO_RS_ROOT
  );
  const author =
    resolvedAuthorId && resolvedAuthorId === rawAuthorId
      ? preloadedAuthor
      : resolvedAuthorId
        ? await getMarketplaceAuthor(orgId, resolvedAuthorId)
        : null;

  const source: ViewerSource = series[0] ? caseSeriesToSource(series[0]) : BUNDLED_CASE;
  const imagingResolved = series.length > 0;
  const courseId = searchParams?.course?.trim() || null;
  const tutorVoice =
    author?.voice?.status === "ready" && author.voice.voiceId
      ? { authorName: author.name, cloned: true as const }
      : author
        ? { authorName: author.name, cloned: false as const }
        : null;

  return (
    <div className="min-h-dvh bg-[#0e0d0c] text-[#f4f1ea]">
      {session && <ViewerPrewarm
        series={series[0] ?? null}
        openSlice={firstTeacherSlice(caseData.findings, series[0]?.seriesInstanceUID) ?? null}
      />}
      <RecordCaseOpen courseId={courseId} caseId={params.caseId} />
      <StudentSession
        caseData={caseData}
        source={source}
        series={series}
        manifest={null}
        imagingResolved={imagingResolved}
        tutorVoice={tutorVoice}
        courseId={courseId}
        initialIntent="teach"
      />
    </div>
  );
}
