import { Suspense } from "react";
import Link from "next/link";
import {
  DEFAULT_ORG_ID,
  getCourse,
  listAuthors,
  listCourses,
  listPlaylists,
  listEnrollmentsForUser,
  listProgressForUser,
  listCasesForOrg,
  listActiveSharesForOrg,
  listCaseImagingRefsAllOrgs,
  type CatalogFacets,
} from "@/lib/cases";
import { demoAuthEnabled, getSession } from "@/lib/auth";
import { kickstartAutoBackfill } from "@/lib/dicomCdn/jobs";
import { firstTeacherSlice, seriesHintFromCase } from "@/lib/viewerLoad";
import { Breadcrumbs, Button, PageContainer, SectionHeading, Skeleton } from "@/components/ui";
import { PageHeader } from "@/components/AppShell";
import { Catalog } from "@/components/catalog/Catalog";
import { MyLearning } from "@/components/catalog/MyLearning";
import type { CatalogResponse } from "@/components/catalog/types";
import type { MyLearningCourse } from "@/components/catalog/MyLearning";
import CasesPrefetcher from "@/components/CasesPrefetcher";
import { DashboardError } from "@/components/home/DashboardError";
import { isPlaceholderCatalogCase, isPlaceholderCourse, toLearnerCatalog } from "@/lib/catalogPlaceholders";
import { caseHasTeachingPack, sharePath, studyUidsForCase } from "@/lib/caseShare";
import { CaseLocker, type LockerCase } from "@/components/library/CaseLocker";
import type { CaseWarmTarget } from "@/components/viewer/caseWarmIntent";
import type { AppSession } from "@/lib/auth";
import type { BodySystem, Case, Difficulty } from "@/lib/types";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Library · RadLearn",
};

function sessionCanTeach(session: AppSession | null): boolean {
  if (!session) return false;
  if (session.user.platformRole === "super_admin") return true;
  const role = session.user.membershipRole;
  return role === "author" || role === "admin" || role === "owner";
}

function facetsFromCases(all: readonly Case[]): CatalogFacets {
  const systems = new Set<BodySystem>();
  const difficulties = new Set<Difficulty>();
  const modalities = new Set<string>();
  const specialties = new Set<string>();
  for (const c of all) {
    if (isPlaceholderCatalogCase(c)) continue;
    if (c.system) systems.add(c.system);
    if (c.difficulty) difficulties.add(c.difficulty);
    if (c.modality) modalities.add(c.modality);
    if (c.specialty) specialties.add(c.specialty);
  }
  return {
    systems: [...systems],
    difficulties: [...difficulties],
    modalities: [...modalities].sort(),
    specialties: [...specialties].sort(),
  };
}

function warmTargetForCase(item: Case): CaseWarmTarget | null {
  const firstSeries = seriesHintFromCase(
    { modality: item.modality, findings: item.findings, studyRefs: item.studyRefs },
    "/api/dicomweb"
  )[0];
  if (!firstSeries) return null;
  const open = firstTeacherSlice(item.findings, firstSeries.seriesInstanceUID);
  return {
    studyInstanceUID: firstSeries.studyInstanceUID,
    seriesInstanceUID: firstSeries.seriesInstanceUID,
    ...(open?.sopInstanceUID ? { sopInstanceUID: open.sopInstanceUID } : {}),
    ...(open?.sliceIndex != null ? { sliceIndex: open.sliceIndex } : {}),
  };
}

/**
 * Case locker. Courses stay on this page for the teach catalog, under the
 * studies you can open and share without starting the tutor.
 */
export default async function LibraryPage() {
  kickstartAutoBackfill(listCaseImagingRefsAllOrgs);
  const session = await getSession();
  const orgId = session?.user.activeOrgId || DEFAULT_ORG_ID;
  const canManage = sessionCanTeach(session);

  let rows: LockerCase[] = [];
  let lockerError: string | null = null;
  let initial: CatalogResponse | null = null;
  let catalogError: string | null = null;
  let enrolledCourses: MyLearningCourse[] = [];

  // Run every independent read in one parallel batch and scan `cases` once.
  const [casesRes, sharesRes, authorsRes, coursesRes, playlistsRes, enrollmentsRes, progressRes] =
    await Promise.allSettled([
      listCasesForOrg(orgId, canManage ? {} : { status: "published" }),
      canManage ? listActiveSharesForOrg(orgId) : Promise.resolve([]),
      listAuthors(orgId),
      listCourses(orgId, { status: "published" }),
      listPlaylists(orgId),
      session ? listEnrollmentsForUser(session.user.id) : Promise.resolve([]),
      session ? listProgressForUser(session.user.id) : Promise.resolve([]),
    ]);

  if (casesRes.status === "rejected" || sharesRes.status === "rejected") {
    const err = casesRes.status === "rejected" ? casesRes.reason : (sharesRes as PromiseRejectedResult).reason;
    lockerError = err instanceof Error ? err.message : "Something went wrong.";
  } else {
    const allCases = casesRes.value;
    const shareByCase = new Map(sharesRes.value.map((share) => [share.caseId, share]));
    rows = allCases.map((item) => {
      const live = shareByCase.get(item.caseId);
      return {
        caseId: item.caseId,
        title: item.title,
        modality: item.modality,
        status: item.status,
        updatedAt: item.updatedAt,
        studyCount: studyUidsForCase(item).length,
        hasPack: caseHasTeachingPack(item),
        sharePath: live ? sharePath(live.id) : null,
        warmTarget: warmTargetForCase(item),
      };
    });
  }

  try {
    if (casesRes.status === "rejected") throw casesRes.reason;
    if (authorsRes.status === "rejected") throw authorsRes.reason;
    if (coursesRes.status === "rejected") throw coursesRes.reason;
    if (playlistsRes.status === "rejected") throw playlistsRes.reason;
    if (enrollmentsRes.status === "rejected") throw enrollmentsRes.reason;
    if (progressRes.status === "rejected") throw progressRes.reason;

    const allCases = casesRes.value;
    const catalogCases = allCases
      .filter((c) => c.status === "published" && !isPlaceholderCatalogCase(c))
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    const facets = facetsFromCases(allCases);
    const courses = coursesRes.value;
    initial = toLearnerCatalog({
      cases: catalogCases,
      facets,
      authors: authorsRes.value,
      courses,
      playlists: playlistsRes.value,
    });

    if (session) {
      const active = enrollmentsRes.value.filter(
        (entry) => entry.status === "active" && entry.orgId === orgId
      );
      const progressByCourse = new Map(progressRes.value.map((entry) => [entry.courseId, entry]));
      const courseById = new Map(courses.map((course) => [course.id, course]));
      const resolved = await Promise.all(
        active.map((entry) =>
          courseById.has(entry.courseId)
            ? Promise.resolve(courseById.get(entry.courseId)!)
            : getCourse(orgId, entry.courseId)
        )
      );
      enrolledCourses = resolved
        .filter((course): course is NonNullable<typeof course> => course != null && !isPlaceholderCourse(course))
        .map((course) => ({
          ...course,
          percentComplete: progressByCourse.get(course.id)?.percentComplete,
        }));
    }
  } catch (err) {
    catalogError = err instanceof Error ? err.message : "Something went wrong.";
  }

  const warmTargets: CaseWarmTarget[] = rows
    .map((item) => item.warmTarget)
    .filter((target): target is CaseWarmTarget => target != null);

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs items={[{ label: "Home", href: "/" }, { label: "Library" }]} />}
        title="Library"
        description="A case locker. Open a study in the viewer, or copy a link someone can open without an account. Teaching stays a separate step."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canManage ? (
              <Link href="/studio/new">
                <Button size="sm">Add a case</Button>
              </Link>
            ) : null}
            <Link href="/learning">
              <Button size="sm" variant="secondary">
                My learning
              </Button>
            </Link>
          </div>
        }
      />

      {lockerError ? (
        <DashboardError title="Couldn't load the library" message={lockerError} />
      ) : (
        <CaseLocker
          cases={rows}
          canManageShare={canManage}
          addCaseHref={canManage ? "/studio/new" : undefined}
          signedIn={Boolean(session)}
        />
      )}

      <PageContainer className="pb-16">
        <section id="courses" className="mt-4 flex flex-col gap-6 border-t border-subtle pt-10">
          <SectionHeading
            title="Courses"
            description="Recorded teaches and curricula."
          />
          {catalogError || !initial ? (
            <DashboardError
              title="Couldn't load courses"
              message={catalogError ?? "Something went wrong."}
            />
          ) : (
            <>
              <MyLearning courses={enrolledCourses} />
              <Suspense fallback={<Skeleton className="h-64 w-full rounded-2xl" />}>
                <Catalog
                  initial={initial}
                  demoEntry={!session && demoAuthEnabled()}
                  teachHref={canManage ? "/studio" : "/sign-up"}
                  uploadHref={canManage ? "/studio/new" : "/sign-up"}
                />
              </Suspense>
            </>
          )}
        </section>
      </PageContainer>

      {rows.length > 0 ? (
        <CasesPrefetcher
          caseIds={rows.map((item) => item.caseId)}
          targets={warmTargets}
          signedIn={Boolean(session)}
        />
      ) : null}
    </>
  );
}
