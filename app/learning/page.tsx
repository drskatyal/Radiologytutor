import Link from "next/link";
import {
  Award,
  Bookmark,
  ClipboardCheck,
  GraduationCap,
  Library,
} from "lucide-react";
import {
  DEFAULT_ORG_ID,
  getMarketplaceCourse,
  getMarketplaceCasesByIds,
  listEnrollmentsForUser,
  listExamAttemptsForUser,
  listProgressForUser,
  listWishlistForUser,
  listCertificatesForUser,
} from "@/lib/cases";
import { getSession } from "@/lib/auth";
import {
  Badge,
  Breadcrumbs,
  Button,
  EmptyState,
  PageContainer,
  SectionHeading,
} from "@/components/ui";
import { PageHeader } from "@/components/AppShell";
import { ContinueLearning } from "@/components/learning/ContinueLearning";
import { CourseProgressBar } from "@/components/catalog/CourseProgressBar";
import type { Course, Progress } from "@/lib/types";
import { isPlaceholderCourse } from "@/lib/catalogPlaceholders";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "My learning · RadLearn",
};

export default async function LearningPage() {
  const session = await getSession();
  if (!session) {
    return (
      <>
        <PageHeader
          breadcrumbs={
            <Breadcrumbs items={[{ label: "Home", href: "/" }, { label: "My learning" }]} />
          }
          title="My learning"
          description="Sign in to track progress, save courses, and earn certificates."
        />
        <PageContainer>
          <EmptyState
            icon={<GraduationCap aria-hidden="true" />}
            title="Sign in to continue"
            description="Your enrolled courses, wishlist, and certificates live here."
            action={
              <Link href="/sign-in?next=/learning">
                <Button>Sign in</Button>
              </Link>
            }
          />
        </PageContainer>
      </>
    );
  }

  const DATE_UTC = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

  const orgId = session.user.activeOrgId || DEFAULT_ORG_ID;
  const [enrollments, progressList, wishlist, certificates, examAttempts] = await Promise.all([
    listEnrollmentsForUser(session.user.id),
    listProgressForUser(session.user.id),
    listWishlistForUser(session.user.id),
    listCertificatesForUser(session.user.id),
    listExamAttemptsForUser(orgId, session.user.id),
  ]);

  const completedCaseIds = new Set<string>();
  for (const p of progressList) {
    for (const id of p.completedCaseIds ?? []) completedCaseIds.add(id);
  }
  const closedExams = examAttempts.filter((a) => a.status === "closed");
  const scoredExams = closedExams.filter((a) => typeof a.scorePercent === "number");
  const avgExamScore =
    scoredExams.length > 0
      ? Math.round(
          scoredExams.reduce((sum, a) => sum + (a.scorePercent ?? 0), 0) / scoredExams.length
        )
      : null;

  const activeEnrollments = enrollments.filter((e) => e.status === "active");
  const [examCases, rawEnrolledCourses, rawWishlistCourses] = await Promise.all([
    examAttempts.length > 0
      ? getMarketplaceCasesByIds(
          orgId,
          Array.from(new Set(examAttempts.map((a) => a.caseId)))
        )
      : Promise.resolve([]),
    Promise.all(activeEnrollments.map((e) => getMarketplaceCourse(orgId, e.courseId))),
    Promise.all(wishlist.map((w) => getMarketplaceCourse(orgId, w.courseId))),
  ]);
  const examCaseById = new Map(examCases.map((c) => [c.caseId, c]));
  const enrolledCourses = rawEnrolledCourses.filter(
    (c): c is Course => c != null && !isPlaceholderCourse(c)
  );

  const progressByCourse = new Map(progressList.map((p) => [p.courseId, p]));
  const continueItems = enrolledCourses
    .map((course) => {
      const progress = progressByCourse.get(course.id);
      if (!progress || progress.percentComplete >= 100) return null;
      return { course, progress };
    })
    .filter((item): item is { course: Course; progress: Progress } => Boolean(item))
    .sort((a, b) => b.progress.updatedAt.localeCompare(a.progress.updatedAt));

  const wishlistCourses = rawWishlistCourses.filter(
    (c): c is Course => c != null && !isPlaceholderCourse(c)
  );

  return (
    <>
      <PageHeader
        breadcrumbs={
          <Breadcrumbs items={[{ label: "Home", href: "/" }, { label: "My learning" }]} />
        }
        title="My learning"
        description="Progress, saved courses, and certificates — all in one place."
        actions={
          <Link href="/library">
            <Button size="sm" variant="secondary" leadingIcon={<Library className="h-4 w-4" aria-hidden="true" />}>
              Browse library
            </Button>
          </Link>
        }
      />

      <PageContainer className="flex flex-col gap-10">
        <section aria-label="Learning summary" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-subtle bg-elevated p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">
              Cases completed
            </p>
            <p className="mt-1 font-display text-2xl font-semibold tabular-nums text-primary">
              {completedCaseIds.size}
            </p>
          </div>
          <div className="rounded-xl border border-subtle bg-elevated p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">
              Courses enrolled
            </p>
            <p className="mt-1 font-display text-2xl font-semibold tabular-nums text-primary">
              {enrolledCourses.length}
            </p>
          </div>
          <div className="rounded-xl border border-subtle bg-elevated p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">
              Completed exams
            </p>
            <p className="mt-1 font-display text-2xl font-semibold tabular-nums text-primary">
              {closedExams.length}
            </p>
          </div>
          <div className="rounded-xl border border-subtle bg-elevated p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">
              Avg exam score
            </p>
            <p className="mt-1 font-display text-2xl font-semibold tabular-nums text-primary">
              {avgExamScore !== null ? `${avgExamScore}%` : "—"}
            </p>
          </div>
        </section>

        {continueItems.length > 0 && <ContinueLearning items={continueItems} />}

        <section aria-labelledby="exams-heading">
          <SectionHeading
            id="exams-heading"
            title="Blind exam attempts"
            description="Practice reads taken under blind examination conditions."
            icon={<ClipboardCheck />}
            aside={
              <Badge variant="neutral" className="tabular-nums">
                {examAttempts.length}
              </Badge>
            }
          />
          {examAttempts.length === 0 ? (
            <EmptyState
              className="mt-4"
              icon={<ClipboardCheck aria-hidden="true" />}
              title="No blind exam attempts yet"
              description="Open any case with a teaching pack and choose Blind Exam to test yourself without spoilers."
              action={
                <Link href="/library">
                  <Button variant="secondary">Explore cases</Button>
                </Link>
              }
            />
          ) : (
            <ul className="mt-4 grid gap-3 sm:grid-cols-2">
              {examAttempts.slice(0, 8).map((attempt) => {
                const c = examCaseById.get(attempt.caseId);
                const isClosed = attempt.status === "closed";
                const updatedDate = new Date(attempt.updatedAt);
                const when = Number.isNaN(updatedDate.getTime())
                  ? ""
                  : DATE_UTC.format(updatedDate);
                return (
                  <li
                    key={attempt.attemptId}
                    className="flex flex-col justify-between gap-3 rounded-xl border border-subtle bg-elevated p-4"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate font-display text-sm font-semibold text-primary">
                          {isClosed ? (c?.title ?? attempt.caseId) : "Imaging examination"}
                        </p>
                        <p className="mt-1 text-xs text-muted tabular-nums">
                          Try #{attempt.round} · {attempt.answerCount} {attempt.answerCount === 1 ? "answer" : "answers"}
                          {when ? ` · ${when}` : ""}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {c?.modality ? <Badge variant="neutral">{c.modality}</Badge> : null}
                        {isClosed ? (
                          <Badge variant="success" className="tabular-nums">
                            {attempt.scorePercent ?? 0}%
                          </Badge>
                        ) : (
                          <Badge variant="accent">In progress</Badge>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center justify-end gap-2">
                      <Link
                        href={`/case/${encodeURIComponent(attempt.caseId)}?mode=exam&attempt=${encodeURIComponent(attempt.attemptId)}`}
                      >
                        <Button size="sm" variant={isClosed ? "secondary" : "primary"}>
                          {isClosed ? "Review attempt" : "Resume exam"}
                        </Button>
                      </Link>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section aria-labelledby="enrolled-heading">
          <SectionHeading
            id="enrolled-heading"
            title="Enrolled courses"
            description="Every course you are actively taking."
            icon={<GraduationCap />}
            aside={
              <Badge variant="neutral" className="tabular-nums">
                {enrolledCourses.length}
              </Badge>
            }
          />
          {enrolledCourses.length === 0 ? (
            <EmptyState
              className="mt-4"
              icon={<GraduationCap aria-hidden="true" />}
              title="No enrollments yet"
              description="Browse the library and enroll in a course to start learning."
              action={
                <Link href="/library#courses">
                  <Button variant="secondary">Browse courses</Button>
                </Link>
              }
            />
          ) : (
            <ul className="mt-4 grid gap-3 sm:grid-cols-2">
              {enrolledCourses.map((course) => {
                const progress = progressByCourse.get(course.id);
                return (
                  <li key={course.id}>
                    <Link
                      href={`/course/${course.id}`}
                      className="flex flex-col gap-3 rounded-xl border border-subtle bg-elevated p-4 transition-colors hover:border-strong"
                    >
                      <span className="font-display text-sm font-semibold text-primary">
                        {course.title}
                      </span>
                      {progress ? (
                        <CourseProgressBar percent={progress.percentComplete} />
                      ) : (
                        <p className="text-xs text-muted">Not started yet</p>
                      )}
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section aria-labelledby="wishlist-heading">
          <SectionHeading
            id="wishlist-heading"
            title="Wishlist"
            description="Courses you saved for later."
            icon={<Bookmark />}
            aside={
              <Badge variant="neutral" className="tabular-nums">
                {wishlistCourses.length}
              </Badge>
            }
          />
          {wishlistCourses.length === 0 ? (
            <EmptyState
              className="mt-4"
              icon={<Bookmark aria-hidden="true" />}
              title="Nothing saved yet"
              description="Tap the bookmark on any course to save it here."
              action={
                <Link href="/library#courses">
                  <Button variant="secondary">Explore courses</Button>
                </Link>
              }
            />
          ) : (
            <ul className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {wishlistCourses.map((course) => (
                <li key={course.id}>
                  <Link
                    href={`/course/${course.id}`}
                    className="block rounded-xl border border-subtle bg-elevated p-4 transition-colors hover:border-strong"
                  >
                    <span className="font-display text-sm font-semibold text-primary">
                      {course.title}
                    </span>
                    {course.description && (
                      <p className="mt-1 line-clamp-2 text-xs text-muted">{course.description}</p>
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-labelledby="certificates-heading">
          <SectionHeading
            id="certificates-heading"
            title="Certificates"
            description="Certificates of Completion — not CME credit."
            icon={<Award />}
            aside={
              <Badge variant="neutral" className="tabular-nums">
                {certificates.length}
              </Badge>
            }
          />
          {certificates.length === 0 ? (
            <EmptyState
              className="mt-4"
              icon={<Award aria-hidden="true" />}
              title="No certificates yet"
              description="Complete every case in a course to earn a Certificate of Completion."
            />
          ) : (
            <ul className="mt-4 grid gap-3 sm:grid-cols-2">
              {certificates.map((cert) => (
                <li key={cert.id}>
                  <Link
                    href={`/certificate/${cert.id}`}
                    className="flex flex-col gap-2 rounded-xl border border-subtle bg-elevated p-4 transition-colors hover:border-strong"
                  >
                    <span className="font-display text-sm font-semibold text-primary">
                      {cert.courseTitle}
                    </span>
                    <span className="text-xs text-muted">
                      Issued{" "}
                      {DATE_UTC.format(new Date(cert.issuedAt))}
                    </span>
                    <Badge variant="neutral">Certificate of Completion</Badge>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </PageContainer>
    </>
  );
}
