"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Award,
  BookOpen,
  ClipboardCheck,
  Clock,
  ExternalLink,
  Layers,
  ShieldAlert,
  Sparkles,
  Stethoscope,
  X,
} from "lucide-react";
import { Badge, Button, Card, EmptyState, PageContainer, Skeleton } from "@/components/ui";
import { CaseThumbnail } from "@/components/catalog/CaseCard";
import {
  fetchCatalog,
  type CatalogCaseSummary,
  type CatalogCounts,
} from "@/components/catalog/types";
import { difficultyBadgeVariant, difficultyLabel, SYSTEM_CAPTION } from "@/lib/taxonomy";
import type { BodySystem, Difficulty } from "@/lib/types";

export interface PracticeCourseRow {
  id: string;
  title: string;
  description: string;
  system?: BodySystem;
  difficulty?: Difficulty;
  specialty?: string;
  caseCount: number;
  assessmentId?: string;
  questionCount: number;
  passingScore?: number;
  bestScore?: number | null;
  passed?: boolean;
}

export interface PracticeCaseRow {
  caseId: string;
  title: string;
  modality: string;
  system?: BodySystem;
  difficulty?: Difficulty;
  specialty?: string;
  findingCount: number;
  tags?: string[];
  examReady: boolean;
}

const EXAM_PAGE_SIZE = 12;

function summaryToPracticeCase(c: CatalogCaseSummary): PracticeCaseRow {
  return {
    caseId: c.caseId,
    title: c.title,
    modality: c.modality,
    system: c.system,
    difficulty: c.difficulty,
    specialty: c.specialty,
    findingCount: c.findingCount,
    tags: c.tags,
    examReady: (c.status ?? "published") === "published" && c.findingCount > 0,
  };
}

export function PracticeHub({
  courses,
  cases: initialCases,
  initialTotal,
  initialHasMore,
  initialCounts,
  isSignedIn,
}: {
  courses: PracticeCourseRow[];
  cases: PracticeCaseRow[];
  initialTotal?: number;
  initialHasMore?: boolean;
  initialCounts?: CatalogCounts;
  isSignedIn: boolean;
}) {
  const [modality, setModality] = useState<string>("");
  const [difficulty, setDifficulty] = useState<string>("");
  const [system, setSystem] = useState<string>("");

  const [examCases, setExamCases] = useState<PracticeCaseRow[]>(initialCases);
  const [totalCases, setTotalCases] = useState<number>(initialTotal ?? initialCases.length);
  const [page, setPage] = useState<number>(1);
  const [hasMore, setHasMore] = useState<boolean>(
    initialHasMore ?? initialCases.length > EXAM_PAGE_SIZE
  );
  const [loadingCases, setLoadingCases] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);

  const counts = useMemo<CatalogCounts>(() => {
    if (initialCounts) return initialCounts;
    const byModality = { CT: 0, MR: 0, CR: 0 };
    const byDifficulty = { beginner: 0, intermediate: 0, advanced: 0 };
    const bySys = new Map<BodySystem, number>();
    for (const c of initialCases) {
      if (c.modality === "CT") byModality.CT += 1;
      else if (c.modality === "MR") byModality.MR += 1;
      else if (c.modality === "CR" || c.modality === "DX") byModality.CR += 1;
      if (c.difficulty && c.difficulty in byDifficulty) byDifficulty[c.difficulty] += 1;
      if (c.system) bySys.set(c.system, (bySys.get(c.system) ?? 0) + 1);
    }
    return {
      total: initialCases.length,
      byModality,
      byDifficulty,
      bySystem: Array.from(bySys.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([sys, count]) => ({ system: sys, count })),
    };
  }, [initialCounts, initialCases]);

  // Fetch filtered exam cases from the cached paginated `/api/catalog` endpoint.
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    let active = true;
    setLoadingCases(true);
    fetchCatalog({
      modality: modality || undefined,
      difficulty: difficulty || undefined,
      system: system || undefined,
      page: 1,
      limit: EXAM_PAGE_SIZE,
    })
      .then((res) => {
        if (!active) return;
        setExamCases(
          res.cases
            .filter((c) => c.modality !== "US" && !c.caseId.startsWith("demo-"))
            .map(summaryToPracticeCase)
        );
        setTotalCases(res.total);
        setPage(res.page);
        setHasMore(res.hasMore);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setLoadingCases(false);
      });
    return () => {
      active = false;
    };
  }, [modality, difficulty, system]);

  const loadMoreCases = useCallback(async () => {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    try {
      const nextPage = page + 1;
      const res = await fetchCatalog({
        modality: modality || undefined,
        difficulty: difficulty || undefined,
        system: system || undefined,
        page: nextPage,
        limit: EXAM_PAGE_SIZE,
      });
      setTotalCases(res.total);
      setPage(res.page);
      setHasMore(res.hasMore);
      const nextRows = res.cases
        .filter((c) => c.modality !== "US" && !c.caseId.startsWith("demo-"))
        .map(summaryToPracticeCase);
      setExamCases((prev) => {
        const seen = new Set(prev.map((c) => c.caseId));
        return [...prev, ...nextRows.filter((c) => !seen.has(c.caseId))];
      });
    } catch {
      // Keep current list visible on transient network error
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, hasMore, page, modality, difficulty, system]);

  const filteredCourses = useMemo(
    () =>
      courses.filter((c) => {
        if (difficulty && c.difficulty !== difficulty) return false;
        if (system && c.system !== system) return false;
        if (modality) {
          const titleUpper = c.title.toUpperCase();
          if (modality === "CT" && !titleUpper.includes("CT")) return false;
          if (modality === "MR" && !titleUpper.includes("MRI")) return false;
          if (modality === "CR" && !titleUpper.includes("X-RAY")) return false;
        }
        return true;
      }),
    [courses, difficulty, system, modality]
  );

  const hasFilters = Boolean(modality || difficulty || system);

  const clearAllFilters = () => {
    setModality("");
    setDifficulty("");
    setSystem("");
  };

  const remainingExamCases = Math.max(0, totalCases - examCases.length);

  return (
    <PageContainer className="space-y-8 pb-16">
      {/* 1. Modality & Training Level Quick Filter Matrix */}
      <section className="grid gap-4 lg:grid-cols-12">
        <Card className="space-y-3 lg:col-span-6">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">
              Modality
            </h2>
            {modality && (
              <button
                type="button"
                onClick={() => setModality("")}
                className="text-xs font-semibold text-accent hover:underline"
              >
                Reset
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {(
              [
                { id: "CT", label: "CT", desc: "Chest, Abdomen, Neuro, Vascular", count: counts.byModality.CT },
                { id: "MR", label: "MRI", desc: "Brain, Spine, MSK, Body", count: counts.byModality.MR },
                { id: "CR", label: "X-Ray", desc: "Chest, Trauma, Lines & Tubes", count: counts.byModality.CR },
              ] as const
            ).map((m) => {
              const active = modality === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setModality(active ? "" : m.id)}
                  className={`flex flex-col rounded-xl border p-3.5 text-left transition-all ${
                    active
                      ? "border-accent bg-accent-muted/50 ring-1 ring-accent/30"
                      : "border-subtle bg-surface hover:border-strong hover:bg-canvas/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-sm font-bold text-primary">{m.label}</span>
                    <Badge variant={active ? "accent" : "neutral"} className="font-mono tabular-nums">
                      {m.count.toLocaleString()}
                    </Badge>
                  </div>
                  <span className="mt-1.5 text-xs leading-snug text-secondary">{m.desc}</span>
                </button>
              );
            })}
          </div>
        </Card>

        <Card className="space-y-3 lg:col-span-6">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">
              Difficulty
            </h2>
            {difficulty && (
              <button
                type="button"
                onClick={() => setDifficulty("")}
                className="text-xs font-semibold text-accent hover:underline"
              >
                Reset
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {(
              [
                {
                  id: "beginner",
                  label: "Beginner",
                  desc: "Core search patterns & call basics",
                  count: counts.byDifficulty.beginner,
                },
                {
                  id: "intermediate",
                  label: "Intermediate",
                  desc: "Daily rotation & on-call reads",
                  count: counts.byDifficulty.intermediate,
                },
                {
                  id: "advanced",
                  label: "Advanced",
                  desc: "Board exam & rare viva cases",
                  count: counts.byDifficulty.advanced,
                },
              ] as const
            ).map((d) => {
              const active = difficulty === d.id;
              return (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setDifficulty(active ? "" : d.id)}
                  className={`flex flex-col rounded-xl border p-3.5 text-left transition-all ${
                    active
                      ? "border-accent bg-accent-muted/50 ring-1 ring-accent/30"
                      : "border-subtle bg-surface hover:border-strong hover:bg-canvas/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <Badge variant={difficultyBadgeVariant(d.id)}>{d.label}</Badge>
                    <span className="font-mono text-xs font-semibold text-secondary tabular-nums">
                      {d.count.toLocaleString()}
                    </span>
                  </div>
                  <span className="mt-2 text-xs leading-snug text-secondary">{d.desc}</span>
                </button>
              );
            })}
          </div>
        </Card>
      </section>

      {/* 2. Body System Quick Chips */}
      {counts.bySystem.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-primary">Body systems</h2>
            {hasFilters && (
              <button
                type="button"
                onClick={clearAllFilters}
                className="inline-flex items-center gap-1 text-xs font-semibold text-accent hover:underline"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
                Reset all filters
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {counts.bySystem.map(({ system: sys, count }) => {
              const active = system === sys;
              return (
                <button
                  key={sys}
                  type="button"
                  onClick={() => setSystem(active ? "" : sys)}
                  title={SYSTEM_CAPTION[sys]}
                  className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? "border-accent bg-accent text-accent-foreground shadow-sm"
                      : "border-subtle bg-surface text-secondary hover:border-strong hover:text-primary"
                  }`}
                >
                  <span>{sys}</span>
                  <span
                    className={`font-mono text-[11px] tabular-nums ${
                      active ? "text-white/85" : "text-muted"
                    }`}
                  >
                    {count.toLocaleString()}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* 3. Structured Practice Tests & Rotation Tracks */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-primary">
              <ClipboardCheck className="h-5 w-5 text-accent" aria-hidden="true" />
              Practice Tests &amp; Study Tracks
            </h2>
            <p className="mt-0.5 text-sm text-secondary">
              Graded diagnosis questions, concise reporting checks, and localization drills
              organized by modality, body system, and training level.
            </p>
          </div>
          <Badge variant="neutral" className="font-mono tabular-nums">
            {filteredCourses.length} track{filteredCourses.length === 1 ? "" : "s"}
          </Badge>
        </div>

        {filteredCourses.length === 0 ? (
          <EmptyState
            icon={<BookOpen aria-hidden="true" />}
            title="No practice tracks match these filters"
            description="Clear one of the modality, difficulty, or body-system filters above to see all tracks."
            action={
              <Button variant="secondary" onClick={clearAllFilters}>
                Reset filters
              </Button>
            }
          />
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {filteredCourses.map((course) => (
              <Card
                key={course.id}
                className="flex flex-col justify-between gap-4 transition-[border-color,box-shadow] duration-150 hover:border-accent/45 hover:shadow-md"
              >
                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {course.difficulty && (
                      <Badge variant={difficultyBadgeVariant(course.difficulty)}>
                        {difficultyLabel(course.difficulty)}
                      </Badge>
                    )}
                    {course.system && <Badge variant="info">{course.system}</Badge>}
                    {course.specialty && <Badge variant="neutral">{course.specialty}</Badge>}
                    {course.bestScore != null && (
                      <Badge variant={course.passed ? "success" : "warning"} className="tabular-nums">
                        <Award className="mr-1 h-3 w-3" aria-hidden="true" />
                        Best {course.bestScore}%
                      </Badge>
                    )}
                  </div>
                  <h3 className="mt-2.5 text-base font-semibold tracking-tight text-primary">
                    {course.title}
                  </h3>
                  <p className="mt-1 text-sm leading-relaxed text-secondary">
                    {course.description}
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-subtle pt-3">
                  <div className="flex items-center gap-3 font-mono text-xs text-muted tabular-nums">
                    <span className="inline-flex items-center gap-1">
                      <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                      {course.caseCount} case{course.caseCount === 1 ? "" : "s"}
                    </span>
                    {course.questionCount > 0 && (
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                        {course.questionCount} Qs · Pass ≥ {course.passingScore ?? 70}%
                      </span>
                    )}
                  </div>
                  <Link href={`/course/${encodeURIComponent(course.id)}`}>
                    <Button
                      size="sm"
                      trailingIcon={<ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />}
                    >
                      {course.questionCount > 0 ? "Start Practice Test" : "Open Track"}
                    </Button>
                  </Link>
                </div>
              </Card>
            ))}
          </div>
        )}
      </section>

      {/* 4. Timed Blind Exam & Viva Simulator */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-primary">
              <ShieldAlert className="h-5 w-5 text-accent" aria-hidden="true" />
              Timed Blind Exam &amp; Viva Mode
            </h2>
            <p className="mt-0.5 max-w-[70ch] text-sm text-secondary">
              Read a full real scan against a countdown timer, dictate or type your impression,
              mark the primary finding, and compare your read with the attending&apos;s walkthrough
              immediately after submission.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="neutral" className="font-mono tabular-nums">
              {totalCases.toLocaleString()} case{totalCases === 1 ? "" : "s"}
            </Badge>
            {!isSignedIn && (
              <Link href="/sign-in?next=/practice">
                <Button size="sm" variant="secondary">
                  Sign in to save scores
                </Button>
              </Link>
            )}
          </div>
        </div>

        {loadingCases ? (
          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3" aria-busy="true">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="overflow-hidden rounded-2xl border border-subtle bg-surface shadow-sm">
                <Skeleton className="aspect-[16/10] w-full rounded-none" />
                <div className="space-y-2.5 p-4">
                  <Skeleton className="h-3 w-1/3" />
                  <Skeleton className="h-4 w-4/5" />
                </div>
              </div>
            ))}
          </div>
        ) : examCases.length === 0 ? (
          <EmptyState
            icon={<Stethoscope aria-hidden="true" />}
            title="No exam cases match these filters"
            description="Clear one of the modality, difficulty, or body-system filters above to view all available studies."
            action={
              hasFilters ? (
                <Button variant="secondary" onClick={clearAllFilters}>
                  Reset filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
              {examCases.map((c) => {
                const primaryHref = c.examReady
                  ? `/case/${encodeURIComponent(c.caseId)}?mode=exam`
                  : `/case/${encodeURIComponent(c.caseId)}`;
                return (
                  <Card
                    key={c.caseId}
                    padded={false}
                    className="group flex flex-col overflow-hidden transition-[border-color,box-shadow,transform] duration-200 ease-draw hover:-translate-y-0.5 hover:border-accent/50 hover:shadow-md"
                  >
                    <Link href={primaryHref} className="block">
                      <CaseThumbnail
                        caseId={c.caseId}
                        title={c.title}
                        modality={c.modality}
                        system={c.system}
                        difficulty={c.difficulty}
                      />
                    </Link>
                    <div className="flex flex-1 flex-col gap-2.5 p-4">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                        {c.system && (
                          <span className="rounded-md bg-overlay px-2 py-0.5 text-[11px] font-semibold text-primary">
                            {c.system}
                          </span>
                        )}
                        {c.findingCount > 0 && (
                          <span className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-secondary">
                            <Layers className="h-3 w-3 text-muted" aria-hidden="true" />
                            {c.findingCount} finding{c.findingCount === 1 ? "" : "s"}
                          </span>
                        )}
                      </div>
                      <Link
                        href={`/case/${encodeURIComponent(c.caseId)}`}
                        className="line-clamp-2 text-[15px] font-semibold leading-snug tracking-tight text-primary transition-colors group-hover:text-accent"
                      >
                        {c.title}
                      </Link>
                      <div className="mt-auto flex items-center gap-2 border-t border-subtle/80 pt-3">
                        <Link href={`/case/${encodeURIComponent(c.caseId)}`} className="flex-1">
                          <Button size="sm" variant="secondary" className="w-full">
                            Guided Study
                          </Button>
                        </Link>
                        {c.examReady && (
                          <Link
                            href={`/case/${encodeURIComponent(c.caseId)}?mode=exam`}
                            className="flex-1"
                          >
                            <Button
                              size="sm"
                              className="w-full"
                              trailingIcon={<ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />}
                            >
                              Timed Exam
                            </Button>
                          </Link>
                        )}
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>

            {hasMore && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-subtle bg-surface px-5 py-3.5 shadow-sm">
                <p className="text-sm text-secondary tabular-nums">
                  Showing{" "}
                  <span className="font-semibold text-primary">
                    {examCases.length.toLocaleString()}
                  </span>{" "}
                  of{" "}
                  <span className="font-semibold text-primary">
                    {totalCases.toLocaleString()}
                  </span>{" "}
                  practice cases
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  loading={loadingMore}
                  onClick={loadMoreCases}
                >
                  Load {Math.min(EXAM_PAGE_SIZE, remainingExamCases)} more cases
                </Button>
              </div>
            )}
          </>
        )}
      </section>

      {/* 5. Cross-link to FlowRad Normal Anatomy Atlas (High-Contrast Dark Surface) */}
      <section>
        <div className="dark-surface flex flex-wrap items-center justify-between gap-6 rounded-2xl border border-white/15 bg-[#0B0C0E] p-6 text-white shadow-lg sm:p-8">
          <div className="max-w-2xl">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 font-mono text-[11px] font-semibold uppercase tracking-wider text-blue-300">
              <Sparkles className="h-3 w-3" aria-hidden="true" />
              FlowRad Normal Anatomy Atlas
            </span>
            <h2 className="mt-3 text-xl font-semibold tracking-tight text-white sm:text-2xl">
              Need a normal reference scan beside your pathology read?
            </h2>
            <p className="mt-1.5 text-sm leading-relaxed text-white/80">
              Open the FlowRad Normal Anatomy Atlas for labeled normal CT, MRI, CTA, MRA, and X-Ray
              stacks — ideal for verifying subtle landmarks and ruling out normal anatomical
              variants.
            </p>
          </div>
          <a
            href="https://anatomy.flowrad.ai"
            target="_blank"
            rel="noopener noreferrer"
          >
            <Button
              size="lg"
              trailingIcon={<ExternalLink className="h-4 w-4" aria-hidden="true" />}
            >
              Open Normal Anatomy Atlas
            </Button>
          </a>
        </div>
      </section>
    </PageContainer>
  );
}
