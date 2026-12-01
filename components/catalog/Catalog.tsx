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
  Funnel,
  MagnifyingGlass,
  SlidersHorizontal,
  SquaresFour,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { TeachMotif } from "@/components/brand/TeachMotif";
import { TeachStage } from "@/components/marketing/TeachStage";
import { DemoEntryButton } from "@/components/auth/AuthButtons";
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
import { DIFFICULTIES, BODY_SYSTEMS } from "@/lib/types";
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
  teachHref = "/sign-up",
  uploadHref = "/sign-up",
  demoEntry = false,
}: {
  initial: CatalogResponse;
  teachHref?: string;
  uploadHref?: string;
  /** Signed out, and demo auth is on. Passed from the server — never assumed here. */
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
    }, 300);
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
  const libraryBare =
    showRails &&
    data.courses.length === 0 &&
    data.authors.length === 0 &&
    data.playlists.length === 0 &&
    data.cases.length === 0;

  if (libraryBare && !loading && !error) {
    return (
      <LibraryStart teachHref={teachHref} uploadHref={uploadHref} demoEntry={demoEntry} />
    );
  }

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
      {/* Quick clinical navigation bar: Modality & Difficulty pills + Practice & Anatomy Atlas */}
      <div className="flex flex-col gap-3 rounded-2xl border border-subtle bg-surface p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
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
                  onClick={() =>
                    setFilter("difficulty", active ? undefined : d.value)
                  }
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
                    active
                      ? "border-accent bg-accent-muted text-accent font-semibold"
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

        {/* One-click body system chips for fast subspecialty browsing */}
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
                      ? "border-accent bg-accent text-accent-foreground"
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
      </div>

      {showRails && (
        <>
          {data.courses.length > 0 && (
            <CoursesRail id="courses" courses={data.courses} authorById={authorById} />
          )}
          <PlaylistsRail playlists={data.playlists} />
        </>
      )}

      {/* Search & Detailed Filter bar */}
      <div className="flex flex-col gap-3 rounded-2xl border border-subtle bg-surface p-3.5 shadow-sm sm:p-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-[220px] flex-1">
            <MagnifyingGlass
              aria-hidden="true"
              weight="regular"
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
            />
            <Input
              type="search"
              name="q"
              autoComplete="off"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="Search by diagnosis, finding, anatomy, or specialty…"
              aria-label="Search cases"
              className={cn("pl-9", searchText && "pr-9")}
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
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-muted" weight="regular" aria-hidden="true" />
            <Select
              value={query.sort ?? "recent"}
              onChange={(e) => setFilter("sort", e.target.value === "recent" ? undefined : e.target.value)}
              aria-label="Sort cases"
              className="h-10 w-44"
            >
              {SORTS.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </Select>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted">
            <Funnel className="h-3.5 w-3.5" weight="regular" aria-hidden="true" />
            Refine
          </span>
          <FilterSelect
            label="System"
            value={query.system}
            onChange={(v) => setFilter("system", v)}
            options={BODY_SYSTEMS as readonly string[]}
          />
          <FilterSelect
            label="Difficulty"
            value={query.difficulty}
            onChange={(v) => setFilter("difficulty", v)}
            options={DIFFICULTIES as readonly string[]}
            renderLabel={(v) => difficultyLabel(v as (typeof DIFFICULTIES)[number])}
          />
          <FilterSelect
            label="Modality"
            value={query.modality}
            onChange={(v) => setFilter("modality", v)}
            options={facets.modalities}
            renderLabel={modalityDisplay}
          />
          <FilterSelect
            label="Specialty"
            value={query.specialty}
            onChange={(v) => setFilter("specialty", v)}
            options={facets.specialties}
          />
          <FilterSelect
            label="Faculty"
            value={query.author}
            onChange={(v) => setFilter("author", v)}
            options={data.authors.map((a) => a.id)}
            renderLabel={(id) => authorById[id]?.name ?? id}
          />
          {activeCount > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={clearAll}
              leadingIcon={<X className="h-4 w-4" weight="regular" aria-hidden="true" />}
            >
              Clear all
            </Button>
          )}
        </div>

        {activeFilters.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-subtle/70 pt-2.5">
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
          </div>
        )}
      </div>

      {/* Case Results Section */}
      <div id="cases" className="flex scroll-mt-24 flex-col gap-4">
        <SectionHeading
          icon={<SquaresFour aria-hidden="true" weight="regular" />}
          title={activeCount > 0 || query.q ? "Matching cases" : "All published cases"}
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
              <CatalogSkeleton />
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
                title={activeCount > 0 || query.q ? "No cases match these filters" : "No published cases yet"}
                description={
                  activeCount > 0 || query.q
                    ? "Try broadening your search terms or clearing one of the active filters."
                    : "Upload an anonymized teaching study and record your first guided walkthrough. Once published, it will appear here."
                }
                action={
                  activeCount > 0 || query.q ? (
                    <Button variant="secondary" onClick={clearAll}>
                      Clear all filters
                    </Button>
                  ) : (
                    <TeacherEntry demoEntry={demoEntry} href={teachHref}>
                      Start teaching
                    </TeacherEntry>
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
              className="flex flex-col gap-4"
            >
              <CaseCardGrid cases={visibleCases} authorById={authorById} />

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

/** A labelled filter dropdown with an "All" option. */
function FilterSelect({
  label,
  value,
  onChange,
  options,
  renderLabel,
}: {
  label: string;
  value?: string;
  onChange: (value: string | undefined) => void;
  options: readonly string[];
  renderLabel?: (value: string) => string;
}) {
  const active = !!value;
  return (
    <Select
      value={value ?? ""}
      onChange={(e) => onChange(e.target.value || undefined)}
      aria-label={`Filter by ${label.toLowerCase()}`}
      className={cn(
        "h-9 w-auto min-w-[8rem]",
        active ? "border-accent/60 bg-accent-muted/45 font-medium text-accent" : "text-secondary"
      )}
    >
      <option value="">{label}: All</option>
      {options.map((o) => (
        <option key={o} value={o}>
          {renderLabel ? renderLabel(o) : o}
        </option>
      ))}
    </Select>
  );
}

function TeacherEntry({
  demoEntry,
  href,
  next,
  variant = "primary",
  children,
}: {
  demoEntry: boolean;
  href: string;
  next?: string;
  variant?: "primary" | "secondary";
  children: React.ReactNode;
}) {
  if (demoEntry) {
    return (
      <DemoEntryButton role="author" next={next} variant={variant}>
        {children}
      </DemoEntryButton>
    );
  }
  return (
    <Link href={href}>
      <Button variant={variant}>{children}</Button>
    </Link>
  );
}

function LibraryStart({
  teachHref,
  uploadHref,
  demoEntry,
}: {
  teachHref: string;
  uploadHref: string;
  demoEntry: boolean;
}) {
  return (
    <section className="grid items-center gap-8 py-8 md:grid-cols-2" aria-label="Empty library">
      <TeachStage compact />
      <div className="flex flex-col gap-6">
        <EmptyState
          icon={<TeachMotif kind="stack" />}
          title="Upload a teaching scan"
          description="Start with an anonymized CT, MRI, or X-Ray study you have permission to teach from. It stays private until you choose to publish it."
          action={
            <TeacherEntry demoEntry={demoEntry} href={uploadHref} next="/studio/new" variant="secondary">
              Upload a study
            </TeacherEntry>
          }
        />
        <EmptyState
          icon={<TeachMotif kind="voice" />}
          title="Record your first walkthrough"
          description="Scroll, adjust windows, and narrate your key clinical pearls once. Trainees can review the full study anytime."
          action={
            <TeacherEntry demoEntry={demoEntry} href={teachHref}>
              Start teaching
            </TeacherEntry>
          }
        />
      </div>
    </section>
  );
}

function CatalogSkeleton() {
  return (
    <ul className="flex flex-col overflow-hidden rounded-2xl border border-subtle bg-surface" aria-busy="true" aria-label="Loading cases">
      {Array.from({ length: 6 }).map((_, i) => (
        <li
          key={i}
          className="grid grid-cols-[5.5rem_1fr_auto] items-center gap-4 border-b border-subtle px-4 py-4 last:border-b-0 sm:grid-cols-[7rem_1fr_auto] sm:px-5"
        >
          <Skeleton className="aspect-[4/3] w-full rounded-lg" />
          <div className="flex flex-col gap-2">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-3 w-1/3" />
          </div>
          <Skeleton className="h-7 w-20 rounded-lg" />
        </li>
      ))}
    </ul>
  );
}
