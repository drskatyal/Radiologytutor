import Link from "next/link";
import { ClipboardCheck, GraduationCap } from "lucide-react";
import { activeOrgId, getSession } from "@/lib/auth";
import {
  getBestAttemptForUserAssessment,
  getPublicAssessmentForCourse,
  queryCatalogPage,
} from "@/lib/cases";
import { PageHeader } from "@/components/AppShell";
import { Breadcrumbs, Button } from "@/components/ui";
import {
  PracticeHub,
  type PracticeCaseRow,
  type PracticeCourseRow,
} from "@/components/practice/PracticeHub";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Practice Tests & Exam Modes · FlowRad Learn",
};

export default async function PracticePage() {
  const orgId = await activeOrgId();
  const session = await getSession();

  const initialPage = await queryCatalogPage(orgId, {
    status: "published",
    page: 1,
    limit: 12,
  });

  const courseRows: PracticeCourseRow[] = await Promise.all(
    initialPage.courses.map(async (course) => {
      const assessment = await getPublicAssessmentForCourse(orgId, course.id);
      const best =
        session && assessment
          ? await getBestAttemptForUserAssessment(session.user.id, assessment.id)
          : null;
      return {
        id: course.id,
        title: course.title,
        description: course.description ?? "",
        system: course.system,
        difficulty: course.difficulty,
        caseCount: course.caseCount ?? course.caseIds.length,
        assessmentId: assessment?.id,
        questionCount: assessment?.questions.length ?? 0,
        passingScore: assessment?.passingScore ?? 70,
        bestScore: best?.score ?? null,
        passed: best?.passed ?? false,
      };
    })
  );

  const initialCases: PracticeCaseRow[] = initialPage.cases
    .filter((c) => c.modality !== "US" && !c.caseId.startsWith("demo-"))
    .map((c) => ({
      caseId: c.caseId,
      title: c.title,
      modality: c.modality,
      system: c.system,
      difficulty: c.difficulty,
      specialty: c.specialty,
      findingCount: c.findingCount,
      tags: c.tags,
      examReady: (c.status ?? "published") === "published" && c.findingCount > 0,
    }));

  return (
    <>
      <PageHeader
        breadcrumbs={
          <Breadcrumbs items={[{ label: "Home", href: "/" }, { label: "Practice & Exams" }]} />
        }
        title={
          <span className="inline-flex items-center gap-2.5">
            <ClipboardCheck className="h-6 w-6 text-accent" aria-hidden="true" />
            Practice Tests &amp; Exam Modes
          </span>
        }
        description="Organize your board prep by modality (CT, MRI, X-Ray), body system, and difficulty — with timed blind exams and graded practice tests."
        actions={
          <Link href="/library">
            <Button
              variant="secondary"
              leadingIcon={<GraduationCap className="h-4 w-4" aria-hidden="true" />}
            >
              Case Library
            </Button>
          </Link>
        }
      />
      <PracticeHub
        courses={courseRows}
        cases={initialCases}
        initialTotal={initialPage.total}
        initialHasMore={initialPage.hasMore}
        initialCounts={initialPage.counts}
        isSignedIn={Boolean(session)}
      />
    </>
  );
}
