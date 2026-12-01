"use client";

// Filterable radiology case library. Filters live in the URL
// (?system=&difficulty=&modality=&specialty=&author=&q=&sort=) so filtered
// views are shareable and survive reload/back-forward.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowUpRight,
  MagnifyingGlass,
  Rows,
  SlidersHorizontal,
  SquaresFour,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import {
  Badge,
  Button,
  cn,
  EmptyState,
  Input,
  Select,
  SectionHeading,
  Skeleton,
} from "@/components/ui";
import { DIFFICULTIES } from "@/lib/types";
import { difficultyLabel, SYSTEM_CAPTION } from "@/lib/taxonomy";
import { CaseCardGrid } from "./CaseCard";
import { CoursesRail, PlaylistsRail, TeachersRail } from "./Rails";
import {
  fetchCatalog,
  type Author,
  type BodySystem,
  type CatalogQuery,
  type CatalogResponse,
} from "./types";

/** The filter keys persisted in the URL. */
const FILTER_KEYS = ["system", "difficulty", "modality", "specialty", "author", "q", "sort"] as const;
type FilterKey = (typeof FILTER_KEYS)[number];

const PAGE_SIZE = 24;

const SORTS: { value: string; label: string }[] = [
  { value: "recent", label: "Most recent" },
  { value: "title", label: "Title (A–Z)" },
  { value: "difficulty", label: "Difficulty" },
];

function modalityDisplay(mod: string): string {
  if (mod === "MR") return "MRI";
  if (mod === "CR" || mod === "DX") return "X-Ray";
  return mod;
}

function readQuery(params: URLSearchParams): CatalogQuery {
  const q: CatalogQuery = {};
  for (const k of FILTER_KEYS) {
    const v = params.get(k);
    if (v) q[k] = v;
  }
  return q;
}

export function Catalog({
  initial,
}: {
  initial: CatalogResponse;
  teachHref?: string;
  uploadHref?: string;
  demoEntry?: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // The active filter, derived from the URL (single source of truth).
  const query = useMemo(() => readQuery(new URLSearchParams(searchParams.toString())), [searchParams]);

  const [data, setData] = useState<CatalogResponse>(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  // Local, immediately-responsive search box mirrored into the URL (debounced).
  const [searchText, setSearchText] = useState(query.q ?? "");

  const authorById = useMemo<Record<string, Author>>(
    () => Object.fromEntries(data.authors.map((a) => [a.id, a])),
    [data.authors]
  );

  // Baseline catalog counts from the full initial catalog so modality and body-system
  // quick pills always reflect library breadth cleanly even while filtered.
  const libraryCounts = useMemo(() => {
    const byMod = { CT: 0, MR: 0, CR: 0 };
    const byDiff = { beginner: 0, intermediate: 0, advanced: 0 };
    const bySys = new Map<BodySystem, number>();
    for (const c of initial.cases) {
      if (c.modality === "CT") byMod.CT += 1;
      else if (c.modality === "MR") byMod.MR += 1;
      else if (c.modality === "CR" || c.modality === "DX") byMod.CR += 1;
      if (c.difficulty && c.difficulty in byDiff) byDiff[c.difficulty] += 1;
      if (c.system) bySys.set(c.system, (bySys.get(c.system) ?? 0) + 1);
    }
    return {
      total: initial.cases.length,
      byMod,
      byDiff,
      systems: Array.from(bySys.entries()).sort((a, b) => b[1] - a[1]),
    };
  }, [initial.cases]);

  // Keep the search box in sync if the URL changes externally (e.g. back button).
  useEffect(() => {
    setSearchText(query.q ?? "");
  }, [query.q]);

  // Reset pagination whenever filters or sort order change.
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [searchParams]);

  // Fetch whenever the URL-derived query changes. Skip the very first render —
  // we already have server-rendered `initial` for the unfiltered view.
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      if (FILTER_KEYS.every((k) => !query[k])) return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    fetchCatalog(query)
      .then((res) => {
        if (active) setData(res);
      })
      .catch((e) => active && setError((e as Error).message))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  /** Write a single filter into the URL (replace, no history spam). */
  const setFilter = useCallback(
    (key: FilterKey, value: string | undefined) => {
      const next = new URLSearchParams(searchParams.toString());
      if (value) next.set(key, value);
      else next.delete(key);
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname, searchParams]
  );

  // Debounce the search box into the URL.
  useEffect(() => {
    const handle = setTimeout(() => {
      if ((query.q ?? "") !== searchText) {
        setFilter("q", searchText.trim() || undefined);
      }
    }, 250);
    return () => clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchText]);

  const clearAll = useCallback(() => {
    setSearchText("");
    setVisibleCount(PAGE_SIZE);
    router.replace(pathname, { scroll: false });
  }, [router, pathname]);

  const retryCatalog = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchCatalog(query)
      .then((res) => setData(res))
      .catch((e) => setError((e as Error).message))
      .finally(() => setLoading(false));
  }, [query]);

  const activeCount = FILTER_KEYS.filter((k) => k !== "sort" && query[k]).length;
  const { facets } = data;

  const caseCountByAuthor = useMemo(() => {
    const map: Record<string, number> = {};
    for (const c of data.cases) {
      if (!c.authorId) continue;
      map[c.authorId] = (map[c.authorId] ?? 0) + 1;
    }
    return map;
  }, [data.cases]);

  const courseCountByAuthor = useMemo(() => {
    const map: Record<string, number> = {};
    for (const c of data.courses) {
      if (!c.authorId) continue;
      map[c.authorId] = (map[c.authorId] ?? 0) + 1;
    }
    return map;
  }, [data.courses]);

  const visibleCases = useMemo(
    () => data.cases.slice(0, visibleCount),
    [data.cases, visibleCount]
  );
  const remainingCount = Math.max(0, data.cases.length - visibleCases.length);

  // Rails only show in the unfiltered view (a clean library landing).
  const showRails = activeCount === 0 && !query.q;

  const activeFilters: { key: FilterKey; label: string }[] = [];
  if (query.modality) activeFilters.push({ key: "modality", label: `Modality: ${modalityDisplay(query.modality)}` });
  if (query.system) activeFilters.push({ key: "system", label: `System: ${query.system}` });
  if (query.difficulty) {
    activeFilters.push({
      key: "difficulty",
      label: `Level: ${difficultyLabel(query.difficulty as (typeof DIFFICULTIES)[number])}`,
    });
  }
  if (query.specialty) activeFilters.push({ key: "specialty", label: `Specialty: ${query.specialty}` });
  if (query.author) {
    activeFilters.push({
      key: "author",
      label: `Faculty: ${authorById[query.author]?.name ?? query.author}`,
    });
  }
  if (query.q) activeFilters.push({ key: "q", label: `Search: “${query.q}”` });

  return (
    <div className="flex flex-col gap-8">
      {/* Unified, effortless search + 1-click clinical filter deck */}
      <div className="flex flex-col gap-4 rounded-2xl border border-subtle bg-surface p-4 shadow-sm sm:p-5">
        {/* Row 1: Instant Search + Sort + View Toggle + Quick Links */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-[240px] flex-1">
            <MagnifyingGlass
              aria-hidden="true"
              weight="regular"
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
            />
            <Input
              type="search"
              name="q"
              autoComplete="off"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="Search diagnoses, findings, anatomy, or specialties…"
              aria-label="Search cases"
              className={cn("h-11 pl-10 text-sm", searchText && "pr-9")}
            />
            {searchText && (
              <button
                type="button"
                onClick={() => setSearchText("")}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted transition-colors duration-150 hover:bg-overlay hover:text-primary"
              >
                <X className="h-3.5 w-3.5" weight="regular" aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {facets.specialties.length > 0 && (
              <Select
                value={query.specialty ?? ""}
                onChange={(e) => setFilter("specialty", e.target.value || undefined)}
                aria-label="Filter by specialty"
                className={cn(
                  "h-11 w-auto min-w-[9.5rem]",
                  query.specialty
                    ? "border-accent/60 bg-accent-muted/45 font-medium text-accent"
                    : "text-secondary"
                )}
              >
                <option value="">All specialties</option>
                {facets.specialties.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </Select>
            )}

            <div className="flex items-center gap-1.5">
              <SlidersHorizontal className="hidden h-4 w-4 text-muted sm:block" weight="regular" aria-hidden="true" />
              <Select
                value={query.sort ?? "recent"}
                onChange={(e) => setFilter("sort", e.target.value === "recent" ? undefined : e.target.value)}
                aria-label="Sort cases"
                className="h-11 w-40"
              >
                {SORTS.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </Select>
            </div>

            <div
              role="group"
              aria-label="View mode"
              className="inline-flex h-11 items-center rounded-lg border border-subtle bg-canvas p-1"
            >
              <button
                type="button"
                onClick={() => setViewMode("grid")}
                aria-pressed={viewMode === "grid"}
                aria-label="Grid view"
                className={cn(
                  "flex h-9 w-9 items-center justify-center rounded-md transition-colors",
                  viewMode === "grid"
                    ? "bg-surface text-accent shadow-sm"
                    : "text-muted hover:text-primary"
                )}
              >
                <SquaresFour className="h-4 w-4" weight={viewMode === "grid" ? "fill" : "regular"} aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => setViewMode("list")}
                aria-pressed={viewMode === "list"}
                aria-label="List view"
                className={cn(
                  "flex h-9 w-9 items-center justify-center rounded-md transition-colors",
                  viewMode === "list"
                    ? "bg-surface text-accent shadow-sm"
                    : "text-muted hover:text-primary"
                )}
              >
                <Rows className="h-4 w-4" weight={viewMode === "list" ? "fill" : "regular"} aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>

        {/* Row 2: 1-Click Modality & Difficulty Pills + Practice & Normal Anatomy Shortcuts */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-subtle/70 pt-3.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { value: undefined, label: "All scans", count: libraryCounts.total },
                { value: "CT", label: "CT", count: libraryCounts.byMod.CT },
                { value: "MR", label: "MRI", count: libraryCounts.byMod.MR },
                { value: "CR", label: "X-Ray", count: libraryCounts.byMod.CR },
              ] as const
            ).map((m) => {
              const active = query.modality === m.value;
              return (
                <button
                  key={m.label}
                  type="button"
                  onClick={() => setFilter("modality", m.value)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors",
                    active
                      ? "border-accent bg-accent text-accent-foreground shadow-sm"
                      : "border-subtle bg-canvas/70 text-primary hover:border-strong hover:bg-overlay"
                  )}
                >
                  <span>{m.label}</span>
                  {m.count > 0 && (
                    <span
                      className={cn(
                        "font-mono text-[11px] tabular-nums",
                        active ? "text-white/85" : "text-muted"
                      )}
                    >
                      {m.count}
                    </span>
                  )}
                </button>
              );
            })}

            <span className="mx-1 hidden h-5 w-px bg-subtle sm:inline-block" aria-hidden="true" />

            {(
              [
                { value: "beginner", label: "Beginner", count: libraryCounts.byDiff.beginner },
                { value: "intermediate", label: "Intermediate", count: libraryCounts.byDiff.intermediate },
                { value: "advanced", label: "Advanced", count: libraryCounts.byDiff.advanced },
              ] as const
            ).map((d) => {
              const active = query.difficulty === d.value;
              return (
                <button
                  key={d.value}
                  type="button"
                  onClick={() => setFilter("difficulty", active ? undefined : d.value)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
                    active
                      ? "border-accent bg-accent-muted font-semibold text-accent"
                      : "border-subtle bg-surface text-secondary hover:border-strong hover:text-primary"
                  )}
                >
                  <span>{d.label}</span>
                  {d.count > 0 && (
                    <span className="font-mono text-[11px] tabular-nums opacity-75">
                      {d.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/practice"
              className="inline-flex items-center gap-1.5 rounded-lg border border-accent/35 bg-accent-muted/50 px-3 py-1.5 text-xs font-semibold text-accent transition-colors hover:bg-accent-muted"
            >
              Practice &amp; Exams →
            </Link>
            <a
              href="https://anatomy.flowrad.ai"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-subtle bg-canvas/70 px-3 py-1.5 text-xs font-semibold text-primary transition-colors hover:border-strong hover:bg-overlay"
            >
              Normal Anatomy Atlas
              <ArrowUpRight className="h-3.5 w-3.5 text-muted" weight="bold" aria-hidden="true" />
            </a>
          </div>
        </div>

        {/* Row 3: One-click body system chips */}
        {libraryCounts.systems.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-subtle/70 pt-3">
            <span className="mr-1 text-xs font-semibold text-muted">Body system:</span>
            {libraryCounts.systems.map(([sys, count]) => {
              const active = query.system === sys;
              return (
                <button
                  key={sys}
                  type="button"
                  title={SYSTEM_CAPTION[sys]}
                  onClick={() => setFilter("system", active ? undefined : sys)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                    active
                      ? "border-accent bg-accent text-accent-foreground shadow-sm"
                      : "border-subtle bg-surface text-secondary hover:border-strong hover:text-primary"
                  )}
                >
                  <span>{sys}</span>
                  <span
                    className={cn(
                      "font-mono text-[11px] tabular-nums",
                      active ? "text-white/85" : "text-muted"
                    )}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Active Filter Chips */}
        {activeFilters.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t border-subtle/70 pt-3">
            {activeFilters.map((chip) => (
              <button
                key={chip.key}
                type="button"
                onClick={() => {
                  if (chip.key === "q") setSearchText("");
                  setFilter(chip.key, undefined);
                }}
                className="inline-flex items-center gap-1.5 rounded-full border border-accent/35 bg-accent-muted/50 px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent-muted"
              >
                <span>{chip.label}</span>
                <X className="h-3 w-3" weight="bold" aria-hidden="true" />
              </button>
            ))}
            <button
              type="button"
              onClick={clearAll}
              className="ml-1 text-xs font-semibold text-secondary underline-offset-4 hover:text-primary hover:underline"
            >
              Clear all
            </button>
          </div>
        )}
      </div>

      {showRails && (
        <>
          {data.courses.length > 0 && (
            <CoursesRail id="courses" courses={data.courses} authorById={authorById} />
          )}
          <PlaylistsRail playlists={data.playlists} />
        </>
      )}

      {/* Case Results Section */}
      <div id="cases" className="flex scroll-mt-24 flex-col gap-5">
        <SectionHeading
          icon={<SquaresFour aria-hidden="true" weight="regular" />}
          title={activeCount > 0 || query.q ? "Matching cases" : "Clinical case library"}
          aside={
            loading ? (
              <Skeleton className="h-6 w-28 rounded-md" />
            ) : (
              <Badge variant="neutral" className="font-mono tabular-nums">
                {data.cases.length > visibleCases.length
                  ? `Showing 1–${visibleCases.length} of ${data.cases.length}`
                  : `${data.cases.length} case${data.cases.length === 1 ? "" : "s"}`}
              </Badge>
            )
          }
        />

        {/* Grid / Loading / Error / Empty states */}
        <AnimatePresence initial={false}>
          {loading ? (
            <motion.div
              key="loading"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.14 }}
            >
              <CatalogSkeleton view={viewMode} />
            </motion.div>
          ) : error ? (
            <motion.div
              key="error"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.14 }}
            >
              <EmptyState
                icon={<WarningCircle aria-hidden="true" weight="regular" />}
                title="Couldn't load the case library"
                description={error}
                action={
                  <Button variant="secondary" onClick={retryCatalog}>
                    Try again
                  </Button>
                }
              />
            </motion.div>
          ) : data.cases.length === 0 ? (
            <motion.div
              key="empty"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.14 }}
            >
              <EmptyState
                icon={<MagnifyingGlass aria-hidden="true" weight="regular" />}
                title={activeCount > 0 || query.q ? "No cases match these filters" : "No cases available yet"}
                description={
                  activeCount > 0 || query.q
                    ? "Try broadening your search terms or clearing one of the active filters."
                    : "New clinical cases are being added to the library. Check back shortly."
                }
                action={
                  activeCount > 0 || query.q ? (
                    <Button variant="secondary" onClick={clearAll}>
                      Clear all filters
                    </Button>
                  ) : (
                    <Link href="/practice">
                      <Button variant="secondary">Explore Practice &amp; Exams</Button>
                    </Link>
                  )
                }
              />
            </motion.div>
          ) : (
            <motion.div
              key="grid"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.14 }}
              className="flex flex-col gap-5"
            >
              <CaseCardGrid
                cases={visibleCases}
                authorById={authorById}
                view={viewMode}
              />

              {remainingCount > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-subtle bg-surface px-5 py-4 shadow-sm">
                  <p className="text-sm text-secondary tabular-nums">
                    Showing <span className="font-semibold text-primary">{visibleCases.length}</span>{" "}
                    of <span className="font-semibold text-primary">{data.cases.length}</span> cases
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        setVisibleCount((current) =>
                          Math.min(current + PAGE_SIZE, data.cases.length)
                        )
                      }
                    >
                      Load {Math.min(PAGE_SIZE, remainingCount)} more cases
                    </Button>
                    {remainingCount > PAGE_SIZE && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setVisibleCount((current) =>
                            remainingCount <= 96
                              ? data.cases.length
                              : Math.min(current + 100, data.cases.length)
                          )
                        }
                      >
                        {remainingCount <= 96
                          ? `Show all ${data.cases.length}`
                          : "Load 100 more"}
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {showRails && data.authors.length > 0 && (
        <TeachersRail
          id="teachers"
          authors={data.authors}
          caseCountByAuthor={caseCountByAuthor}
          courseCountByAuthor={courseCountByAuthor}
        />
      )}
    </div>
  );
}

function CatalogSkeleton({ view = "grid" }: { view?: "grid" | "list" }) {
  if (view === "list") {
    return (
      <ul className="flex flex-col gap-3" aria-busy="true" aria-label="Loading cases">
        {Array.from({ length: 6 }).map((_, i) => (
          <li
            key={i}
            className="grid grid-cols-[7.5rem_1fr_auto] items-center gap-4 rounded-2xl border border-subtle bg-surface p-3.5 sm:grid-cols-[10rem_1fr_auto]"
          >
            <Skeleton className="aspect-[16/10] w-full rounded-xl" />
            <div className="flex flex-col gap-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-3 w-1/3" />
            </div>
            <Skeleton className="h-8 w-24 rounded-lg" />
          </li>
        ))}
      </ul>
    );
  }

  return (
    <ul
      className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3"
      aria-busy="true"
      aria-label="Loading cases"
    >
      {Array.from({ length: 6 }).map((_, i) => (
        <li
          key={i}
          className="overflow-hidden rounded-2xl border border-subtle bg-surface shadow-sm"
        >
          <Skeleton className="aspect-[16/10] w-full rounded-none" />
          <div className="flex flex-col gap-2.5 p-4">
            <Skeleton className="h-3 w-1/3" />
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-3 w-full" />
          </div>
        </li>
      ))}
    </ul>
  );
}
