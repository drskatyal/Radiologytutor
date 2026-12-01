"use client";

// The filterable case library (CLAUDE.md §2). Filters live in the URL
// (?system=&difficulty=&modality=&specialty=&author=&q=&sort=) so a filtered
// view is shareable and survives reload/back-forward. The component owns:
//   - reading the active filter from the URL (single source of truth),
//   - debounced search,
//   - fetching /api/catalog on every filter change (loading/empty/error states),
//   - rendering the Courses/Continue rails + the filtered, animated grid.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import {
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
import { difficultyLabel } from "@/lib/taxonomy";
import { CaseCardGrid } from "./CaseCard";
import { CoursesRail, PlaylistsRail, TeachersRail } from "./Rails";
import {
  fetchCatalog,
  type Author,
  type CatalogQuery,
  type CatalogResponse,
} from "./types";

/** The filter keys we persist in the URL. */
const FILTER_KEYS = ["system", "difficulty", "modality", "specialty", "author", "q", "sort"] as const;
type FilterKey = (typeof FILTER_KEYS)[number];

const SORTS: { value: string; label: string }[] = [
  { value: "recent", label: "Most recent" },
  { value: "title", label: "Title (A–Z)" },
  { value: "difficulty", label: "Difficulty" },
];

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
  // Local, immediately-responsive search box mirrored into the URL (debounced).
  const [searchText, setSearchText] = useState(query.q ?? "");

  const authorById = useMemo<Record<string, Author>>(
    () => Object.fromEntries(data.authors.map((a) => [a.id, a])),
    [data.authors]
  );

  // Keep the search box in sync if the URL changes externally (e.g. back button).
  useEffect(() => {
    setSearchText(query.q ?? "");
  }, [query.q]);

  // Fetch whenever the URL-derived query changes. Skip the very first render —
  // we already have server-rendered `initial` for the unfiltered view.
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      // Only skip when the initial URL has no filters (matches `initial`).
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

  return (
    <div className="flex flex-col gap-8">
      {/* Quick navigation strip: Modality & Difficulty pills + Practice & Normal Anatomy links */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-subtle bg-surface px-4 py-3 shadow-sm">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { value: undefined, label: "All" },
              { value: "CT", label: "CT" },
              { value: "MR", label: "MRI" },
              { value: "CR", label: "X-Ray" },
            ] as const
          ).map((m) => (
            <button
              key={m.label}
              type="button"
              onClick={() => setFilter("modality", m.value)}
              className={cn(
                "rounded-lg border px-2.5 py-1 text-xs font-semibold transition-colors",
                query.modality === m.value
                  ? "border-accent bg-accent text-accent-foreground"
                  : "border-subtle bg-elevated text-secondary hover:border-strong hover:text-primary"
              )}
            >
              {m.label}
            </button>
          ))}
          <span className="mx-1 hidden h-4 w-px bg-subtle sm:inline-block" aria-hidden="true" />
          {(
            [
              { value: "beginner", label: "Beginner" },
              { value: "intermediate", label: "Intermediate" },
              { value: "advanced", label: "Advanced" },
            ] as const
          ).map((d) => (
            <button
              key={d.value}
              type="button"
              onClick={() =>
                setFilter("difficulty", query.difficulty === d.value ? undefined : d.value)
              }
              className={cn(
                "rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                query.difficulty === d.value
                  ? "border-accent bg-accent-muted text-accent"
                  : "border-subtle bg-surface text-secondary hover:border-strong hover:text-primary"
              )}
            >
              {d.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            href="/practice"
            className="inline-flex items-center gap-1.5 rounded-lg border border-accent/30 bg-accent-muted/40 px-3 py-1.5 text-xs font-semibold text-accent transition-colors hover:bg-accent-muted"
          >
            Practice Tests &amp; Exams →
          </Link>
          <a
            href="https://anatomy.flowrad.ai"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-subtle bg-elevated px-3 py-1.5 text-xs font-semibold text-secondary transition-colors hover:border-strong hover:text-primary"
          >
            Normal Anatomy Atlas ↗
          </a>
        </div>
      </div>

      {showRails && (
        <>
          {data.courses.length > 0 && (
            <CoursesRail id="courses" courses={data.courses} authorById={authorById} />
          )}
          <PlaylistsRail playlists={data.playlists} />
        </>
      )}

      {/* Filter bar */}
      <div className="flex flex-col gap-3 rounded-2xl border border-subtle bg-surface p-3 shadow-sm sm:p-4">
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
              placeholder="Search cases, tags, specialties…"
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
          <span className="inline-flex items-center gap-2 text-xs font-medium text-muted">
            <Funnel className="h-4 w-4" weight="regular" aria-hidden="true" />
            Filter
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
          />
          <FilterSelect
            label="Specialty"
            value={query.specialty}
            onChange={(v) => setFilter("specialty", v)}
            options={facets.specialties}
          />
          <FilterSelect
            label="Author"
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
              Clear
            </Button>
          )}
        </div>
      </div>

      {/* Result count */}
      <div id="cases" className="flex scroll-mt-24 flex-col gap-4">
      <SectionHeading
        icon={<SquaresFour aria-hidden="true" weight="regular" />}
        title={activeCount > 0 || query.q ? "Results" : "All cases"}
        aside={
          loading ? (
            <Skeleton className="h-5 w-16 rounded-md" />
          ) : (
            <Badge variant="neutral" className="tabular-nums">
              {data.cases.length} case{data.cases.length === 1 ? "" : "s"}
            </Badge>
          )
        }
      />

      {/* Grid / states */}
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
              title="Couldn't load the library"
              description={error}
              action={
                <Button variant="secondary" onClick={retryCatalog}>
                  Retry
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
                  ? "Widen the search, or clear a filter."
                  : "Upload a study and record the teach. It appears here when you publish it."
              }
              action={
                activeCount > 0 || query.q ? (
                  <Button variant="secondary" onClick={clearAll}>
                    Clear filters
                  </Button>
                ) : (
                  <TeacherEntry demoEntry={demoEntry} href={teachHref}>
                    Record your first teach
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
          >
            <CaseCardGrid cases={data.cases} authorById={authorById} />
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
          title="Upload a study"
          description="Start with a DICOM study you are allowed to teach from. It stays private until you publish the teach."
          action={
            <TeacherEntry demoEntry={demoEntry} href={uploadHref} next="/studio/new" variant="secondary">
              Upload a study
            </TeacherEntry>
          }
        />
        <EmptyState
          icon={<TeachMotif kind="voice" />}
          title="Record your first teach"
          description="Scroll, window, and narrate the finding. Registrars replay that path with the tutor on the same study."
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
    <ul className="flex flex-col border-t border-subtle" aria-busy="true" aria-label="Loading cases">
      {Array.from({ length: 5 }).map((_, i) => (
        <li
          key={i}
          className="grid grid-cols-[5.5rem_1fr_auto] items-center gap-4 border-b border-subtle py-4 sm:grid-cols-[7rem_1fr_auto]"
        >
          <Skeleton className="aspect-[4/3] w-full rounded-lg" />
          <div className="flex flex-col gap-2">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-3 w-1/3" />
          </div>
          <Skeleton className="h-6 w-16 rounded-md" />
        </li>
      ))}
    </ul>
  );
}
