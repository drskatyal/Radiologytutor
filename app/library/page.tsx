import { Suspense } from "react";
import Link from "next/link";
import {
  DEFAULT_ORG_ID,
  listCaseImagingRefsAllOrgs,
  queryCatalogPage,
  type CatalogFilter,
} from "@/lib/cases";
import { getSession, type AppSession } from "@/lib/auth";
import { kickstartAutoBackfill } from "@/lib/dicomCdn/jobs";
import { Breadcrumbs, Button, PageContainer, Skeleton } from "@/components/ui";
import { PageHeader } from "@/components/AppShell";
import { Catalog } from "@/components/catalog/Catalog";
import type { CatalogResponse } from "@/components/catalog/types";
import CasesPrefetcher from "@/components/CasesPrefetcher";
import { DashboardError } from "@/components/home/DashboardError";
import { BODY_SYSTEMS, DIFFICULTIES, type BodySystem, type Difficulty } from "@/lib/types";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Case Library · FlowRad Learn",
};

function isAdminSession(session: AppSession | null): boolean {
  if (!session) return false;
  if (session.user.platformRole === "super_admin") return true;
  const role = session.user.membershipRole;
  return role === "admin" || role === "owner";
}

function firstParam(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0] || undefined;
  return value || undefined;
}

function asSystem(v: string | undefined): BodySystem | undefined {
  return v && (BODY_SYSTEMS as string[]).includes(v) ? (v as BodySystem) : undefined;
}

function asDifficulty(v: string | undefined): Difficulty | undefined {
  return v && (DIFFICULTIES as string[]).includes(v) ? (v as Difficulty) : undefined;
}

function asSort(v: string | undefined): CatalogFilter["sort"] {
  return v === "title" || v === "difficulty" || v === "recent" ? v : undefined;
}

/**
 * Shared curated Case Library. Server-side paginated (24 cases per page) and
 * backed by a 60-second in-memory catalog index cache so SSR stays <100 KB
 * even across thousands of cases.
 */
export default async function LibraryPage({
  searchParams,
}: {
  searchParams?: Record<string, string | string[] | undefined>;
}) {
  kickstartAutoBackfill(listCaseImagingRefsAllOrgs);
  const session = await getSession();
  const orgId = session?.user.activeOrgId || DEFAULT_ORG_ID;
  const canManage = isAdminSession(session);

  let initial: CatalogResponse | null = null;
  let catalogError: string | null = null;
  try {
    initial = await queryCatalogPage(orgId, {
      status: "published",
      system: asSystem(firstParam(searchParams?.system)),
      difficulty: asDifficulty(firstParam(searchParams?.difficulty)),
      modality: firstParam(searchParams?.modality),
      specialty: firstParam(searchParams?.specialty),
      authorId: firstParam(searchParams?.author),
      q: firstParam(searchParams?.q),
      sort: asSort(firstParam(searchParams?.sort)),
      page: 1,
      limit: 24,
    });
  } catch (err) {
    catalogError = err instanceof Error ? err.message : "Something went wrong.";
  }

  const prefetchCaseIds =
    initial && initial.cases.length > 0 ? [initial.cases[0]!.caseId] : [];

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs items={[{ label: "Home", href: "/" }, { label: "Case Library" }]} />}
        title="Case Library"
        description="Explore real full-volume CT, MRI, and X-Ray studies across every subspecialty — click any case to start reading."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canManage ? (
              <Link href="/studio/new">
                <Button size="sm">Add a case</Button>
              </Link>
            ) : null}
            <Link href="/practice">
              <Button size="sm" variant="secondary">
                Practice &amp; Exams
              </Button>
            </Link>
          </div>
        }
      />

      <PageContainer className="pb-16">
        <section id="courses" className="flex flex-col gap-6">
          {catalogError || !initial ? (
            <DashboardError
              title="Couldn't load the case library"
              message={catalogError ?? "Something went wrong."}
            />
          ) : (
            <Suspense fallback={<Skeleton className="h-64 w-full rounded-2xl" />}>
              <Catalog initial={initial} />
            </Suspense>
          )}
        </section>
      </PageContainer>

      {prefetchCaseIds.length > 0 ? (
        <CasesPrefetcher caseIds={prefetchCaseIds} signedIn={Boolean(session)} />
      ) : null}
    </>
  );
}
