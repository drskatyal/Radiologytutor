import Link from "next/link";
import { ClipboardCheck, GraduationCap } from "lucide-react";
import { activeOrgId, getSession } from "@/lib/auth";
import {
  getBestAttemptForUserAssessment,
  getPublicAssessmentForCourse,
  listCasesForOrg,
  listCatalogCases,
  listMarketplaceCourses,
} from "@/lib/cases";
import { isPlaceholderCourse } from "@/lib/catalogPlaceholders";
import { PageHeader } from "@/components/AppShell";
import { Breadcrumbs, Button } from "@/components/ui";
import {
  PracticeHub,
  type PracticeCaseRow,
  type PracticeCourseRow,
} from "@/components/practice/PracticeHub";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Practice Tests & Exam Modes · RadLearn",
};

export default async function PracticePage() {
  const orgId = await activeOrgId();
  const session = await getSession();

  const [rawCourses, publishedCases, orgCases] = await Promise.all([
    listMarketplaceCourses(orgId),
    listCatalogCases(orgId),
    session ? listCasesForOrg(orgId) : Promise.resolve([]),
  ]);

  const coursesClean = rawCourses.filter((c) => !isPlaceholderCourse(c));
  const courseRows: PracticeCourseRow[] = await Promise.all(
    coursesClean.map(async (course) => {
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
        caseCount: course.caseIds.length,
        assessmentId: assessment?.id,
        questionCount: assessment?.questions.length ?? 0,
        passingScore: assessment?.passingScore ?? 70,
        bestScore: best?.score ?? null,
        passed: best?.passed ?? false,
      };
    })
  );

  // Merge published marketplace cases + org cases (for signed-in teachers previewing drafts)
  const merged = new Map<string, PracticeCaseRow>();
  for (const c of [...publishedCases, ...orgCases]) {
    if (c.modality === "US" || c.caseId.startsWith("demo-")) continue;
    const examReady =
      c.status === "published" &&
      c.findings.length > 0 &&
      c.findings.every((f) => f.status === "approved");
    if (!merged.has(c.caseId)) {
      merged.set(c.caseId, {
        caseId: c.caseId,
        title: c.title,
        modality: c.modality,
        system: c.system,
        difficulty: c.difficulty,
        specialty: c.specialty,
        findingCount: c.findings.length,
        tags: c.tags,
        examReady,
      });
    }
  }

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
              Full case library
            </Button>
          </Link>
        }
      />
      <PracticeHub
        courses={courseRows}
        cases={Array.from(merged.values())}
        isSignedIn={Boolean(session)}
      />
    </>
  );
}
