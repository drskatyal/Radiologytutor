"use client";

import Link from "next/link";
import { ArrowRight, BookOpen, Building2, GraduationCap, ListMusic, Layers, Users } from "lucide-react";
import { Badge, SectionHeading, VerifiedBadge } from "@/components/ui";
import { FilmPlane } from "@/components/brand/FilmPlane";
import { difficultyBadgeVariant, difficultyLabel } from "@/lib/taxonomy";
import type { Author, CatalogCourseSummary, CatalogPlaylistSummary } from "./types";

function Rail({
  id,
  title,
  description,
  icon,
  aside,
  showHeading = true,
  children,
}: {
  id?: string;
  title: string;
  description?: string;
  icon: React.ReactNode;
  aside?: React.ReactNode;
  showHeading?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="flex scroll-mt-24 flex-col gap-3">
      {showHeading && (
        <SectionHeading icon={icon} title={title} description={description} aside={aside} />
      )}
      {children}
    </section>
  );
}

/** Courses — architectural 2-column course cards with clinical scan headers. */
export function CoursesRail({
  id,
  courses,
  authorById,
  showHeading = true,
  title = "Courses",
  description = "Structured multi-case teaching curricula, taught end to end.",
  aside,
}: {
  id?: string;
  courses: CatalogCourseSummary[];
  authorById: Record<string, Author>;
  showHeading?: boolean;
  title?: string;
  description?: string;
  aside?: React.ReactNode;
}) {
  if (courses.length === 0) return null;
  return (
    <Rail
      id={id}
      title={title}
      description={description}
      icon={<GraduationCap aria-hidden="true" />}
      showHeading={showHeading}
      aside={aside}
    >
      <div className="grid gap-4 md:grid-cols-2">
        {courses.map((course) => {
          const author = course.authorId ? authorById[course.authorId] : undefined;
          return (
            <Link
              key={course.id}
              href={`/course/${course.id}`}
              className="group flex flex-col overflow-hidden rounded-2xl border border-subtle bg-surface p-4 shadow-sm transition-[transform,border-color,box-shadow] duration-200 ease-draw [@media(hover:hover)]:hover:-translate-y-0.5 hover:border-accent/45 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 focus-visible:ring-offset-2 focus-visible:ring-offset-canvas sm:p-5"
            >
              <div className="flex items-start gap-4">
                <FilmPlane
                  modality={course.system?.toLowerCase().includes("neuro") ? "MR" : "CT"}
                  system={course.system}
                  className="h-20 w-24 shrink-0"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {course.difficulty && (
                      <Badge variant={difficultyBadgeVariant(course.difficulty)}>
                        {difficultyLabel(course.difficulty)}
                      </Badge>
                    )}
                    {course.system && <Badge variant="neutral">{course.system}</Badge>}
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-muted">
                      <Layers className="h-3 w-3" aria-hidden="true" />
                      {course.caseCount ?? course.caseIds.length} case
                      {(course.caseCount ?? course.caseIds.length) === 1 ? "" : "s"}
                    </span>
                  </div>
                  <h3 className="mt-2 font-display text-base font-semibold tracking-tight text-primary transition-colors duration-150 group-hover:text-accent sm:text-lg">
                    {course.title}
                  </h3>
                  {course.description && (
                    <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-secondary sm:text-sm">
                      {course.description}
                    </p>
                  )}
                </div>
              </div>
              <div className="mt-4 flex items-center justify-between gap-3 border-t border-subtle/80 pt-3 text-xs">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-secondary">
                  <BookOpen className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                  <span className="truncate font-medium">
                    {author ? author.name : "Curated curriculum"}
                  </span>
                  {author?.verification === "verified" && (
                    <VerifiedBadge status="verified" className="shrink-0" />
                  )}
                </span>
                <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-accent">
                  Open course
                  <ArrowRight className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5" aria-hidden="true" />
                </span>
              </div>
            </Link>
          );
        })}
      </div>
    </Rail>
  );
}

/** Teachers — compact, credential-forward faculty cards. */
export function TeachersRail({
  id,
  authors,
  caseCountByAuthor = {},
  courseCountByAuthor = {},
  showHeading = true,
  title = "Faculty",
  description = "Verified radiologists curating interactive teaching cases.",
  aside,
}: {
  id?: string;
  authors: Author[];
  caseCountByAuthor?: Record<string, number>;
  courseCountByAuthor?: Record<string, number>;
  showHeading?: boolean;
  title?: string;
  description?: string;
  aside?: React.ReactNode;
}) {
  if (authors.length === 0) return null;
  return (
    <Rail
      id={id}
      title={title}
      description={description}
      icon={<Users aria-hidden="true" />}
      showHeading={showHeading}
      aside={aside}
    >
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {authors.map((author) => {
          const cases = caseCountByAuthor[author.id] ?? 0;
          const courses = courseCountByAuthor[author.id] ?? 0;
          const initials = author.name
            .split(/\s+/)
            .map((w) => w[0])
            .slice(0, 2)
            .join("")
            .toUpperCase();
          return (
            <Link
              key={author.id}
              href={`/authors/${author.id}`}
              className="group flex flex-col justify-between gap-3 rounded-2xl border border-subtle bg-surface p-4 shadow-sm transition-[transform,border-color,box-shadow] duration-200 ease-draw [@media(hover:hover)]:hover:-translate-y-0.5 hover:border-accent/45 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
            >
              <div className="flex items-start gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-accent/25 bg-accent-muted/45 font-mono text-xs font-semibold text-accent">
                  {initials}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <h3 className="truncate font-display text-sm font-semibold tracking-tight text-primary transition-colors duration-150 group-hover:text-accent">
                      {author.name}
                    </h3>
                    <VerifiedBadge status={author.verification} />
                  </div>
                  {author.credentials && (
                    <p className="mt-0.5 font-mono text-[11px] text-muted">{author.credentials}</p>
                  )}
                </div>
              </div>
              {author.bio && (
                <p className="line-clamp-2 text-xs leading-relaxed text-secondary">
                  {author.bio}
                </p>
              )}
              <div className="flex items-center justify-between gap-2 border-t border-subtle/80 pt-2.5 text-[11px] text-muted">
                <span className="inline-flex min-w-0 items-center gap-1 truncate">
                  {author.institution && (
                    <>
                      <Building2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="truncate">{author.institution}</span>
                    </>
                  )}
                </span>
                <span className="shrink-0 font-mono tabular-nums text-secondary">
                  {cases} {cases === 1 ? "case" : "cases"}
                  {courses > 0 ? ` · ${courses}c` : ""}
                </span>
              </div>
            </Link>
          );
        })}
      </div>
    </Rail>
  );
}

/** Playlists — compact 2-column reading-list cards. */
export function PlaylistsRail({
  id,
  playlists,
  showHeading = true,
  title = "Continue",
  description = "Curated sequences to pick up where you left off.",
  aside,
}: {
  id?: string;
  playlists: CatalogPlaylistSummary[];
  showHeading?: boolean;
  title?: string;
  description?: string;
  aside?: React.ReactNode;
}) {
  if (playlists.length === 0) return null;
  return (
    <Rail
      id={id}
      title={title}
      description={description}
      icon={<ListMusic aria-hidden="true" />}
      showHeading={showHeading}
      aside={aside}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {playlists.map((pl) => (
          <Link
            key={pl.id}
            href={`/playlist/${pl.id}`}
            className="group flex items-center gap-3.5 rounded-2xl border border-subtle bg-surface p-4 shadow-sm transition-[border-color,box-shadow] duration-150 ease-draw hover:border-accent/45 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent">
              <ListMusic className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <h3 className="truncate font-display text-sm font-semibold tracking-tight text-primary group-hover:text-accent">
                {pl.title}
              </h3>
              {pl.description && (
                <p className="mt-0.5 line-clamp-1 text-xs text-muted">{pl.description}</p>
              )}
              <p className="mt-1 inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-muted">
                <Layers className="h-3 w-3" aria-hidden="true" />
                {pl.caseCount ?? pl.caseIds.length} case
                {(pl.caseCount ?? pl.caseIds.length) === 1 ? "" : "s"}
              </p>
            </div>
            <ArrowRight className="h-4 w-4 shrink-0 text-muted transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-accent" aria-hidden="true" />
          </Link>
        ))}
      </div>
    </Rail>
  );
}
