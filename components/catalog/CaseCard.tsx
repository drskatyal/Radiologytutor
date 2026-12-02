"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { motion, useReducedMotion } from "framer-motion";
import { ArrowRight, Layers } from "lucide-react";
import { Badge, VerifiedBadge } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { FilmPlane } from "@/components/brand/FilmPlane";
import { warmCaseIntent } from "@/components/viewer/caseWarmIntent";
import { difficultyBadgeVariant, difficultyLabel } from "@/lib/taxonomy";
import { firstTeacherSlice, seriesHintFromCase } from "@/lib/viewerLoad";
import type { Author, BodySystem, Case, CatalogCaseSummary, Difficulty } from "./types";

function modalityLabel(modality: string): string {
  const m = modality.toUpperCase();
  if (m === "MR") return "MRI";
  if (m === "CR" || m === "DX") return "X-Ray";
  return m || "CT";
}

function difficultyOverlayClasses(difficulty: Difficulty): string {
  switch (difficulty) {
    case "beginner":
      return "bg-emerald-950/80 text-emerald-200 ring-emerald-400/30";
    case "intermediate":
      return "bg-amber-950/80 text-amber-200 ring-amber-400/30";
    case "advanced":
      return "bg-rose-950/80 text-rose-200 ring-rose-400/30";
  }
}

/**
 * Pure-black 16:10 clinical scan frame rendering the exact case's windowed JPEG
 * thumbnail from `/api/cases/[caseId]/thumbnail`. Shows a subtle loading shimmer
 * and falls back gracefully to `FilmPlane` only on error.
 */
export function CaseThumbnail({
  caseId,
  title,
  modality,
  system,
  difficulty,
  showBadges = true,
  priority = false,
  className,
}: {
  caseId: string;
  title: string;
  modality: string;
  system?: BodySystem;
  difficulty?: Difficulty;
  showBadges?: boolean;
  priority?: boolean;
  className?: string;
}) {
  const imgRef = useRef<HTMLImageElement>(null);
  const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading");
  const src = `/api/cases/${encodeURIComponent(caseId)}/thumbnail.jpg`;

  useEffect(() => {
    setStatus("loading");
    const img = imgRef.current;
    if (img && img.complete) {
      setStatus(img.naturalWidth > 0 ? "loaded" : "error");
    }
  }, [src]);

  return (
    <div className={cn("relative aspect-[16/10] w-full overflow-hidden bg-imaging", className)}>
      {status === "error" ? (
        <FilmPlane
          modality={modality}
          system={system}
          className="h-full w-full rounded-none border-0"
        />
      ) : (
        <>
          {status === "loading" && (
            <div
              aria-hidden="true"
              className="absolute inset-0 animate-pulse bg-gradient-to-br from-white/[0.04] via-white/[0.09] to-white/[0.03]"
            />
          )}
          <img
            ref={imgRef}
            src={src}
            alt={title}
            loading={priority ? "eager" : "lazy"}
            fetchPriority={priority ? "high" : undefined}
            decoding="async"
            onLoad={() => setStatus("loaded")}
            onError={() => setStatus("error")}
            className={cn(
              "h-full w-full object-cover transition-[transform,opacity] duration-300 ease-draw group-hover:scale-[1.03]",
              status === "loaded" ? "opacity-100" : "opacity-0"
            )}
          />
        </>
      )}

      {/* Subtle bottom vignette for crisp framing */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-black/50 to-transparent"
      />

      {showBadges && (
        <>
          <span className="pointer-events-none absolute left-2.5 top-2.5 rounded-md bg-black/75 px-2 py-0.5 font-mono text-[11px] font-semibold tracking-wide text-white ring-1 ring-white/15 backdrop-blur-sm">
            {modalityLabel(modality)}
          </span>
          {difficulty && (
            <span
              className={cn(
                "pointer-events-none absolute right-2.5 top-2.5 rounded-md px-2 py-0.5 text-[11px] font-semibold ring-1 backdrop-blur-sm",
                difficultyOverlayClasses(difficulty)
              )}
            >
              {difficultyLabel(difficulty)}
            </span>
          )}
        </>
      )}
    </div>
  );
}

export interface CaseCardProps {
  data: CatalogCaseSummary | Case;
  author?: Author;
  index?: number;
  layout?: "row" | "card";
  priority?: boolean;
}

function getFindingCount(data: CatalogCaseSummary | Case): number {
  if ("findingCount" in data && typeof data.findingCount === "number") return data.findingCount;
  if ("findings" in data && Array.isArray(data.findings)) return data.findings.length;
  return 0;
}

function getClinicalHistory(data: CatalogCaseSummary | Case): string | undefined {
  return "clinicalHistory" in data ? data.clinicalHistory : undefined;
}

/**
 * Clinical case card — real case-exact scan thumbnail, clear metadata
 * hierarchy, clinical stem preview, and 1-click Open Case action.
 */
export function CaseCard({ data, author, index, layout = "row", priority = false }: CaseCardProps) {
  const findingCount = getFindingCount(data);
  const clinicalHistory = getClinicalHistory(data);
  const findings = "findings" in data ? data.findings : undefined;
  const studyRefs = "studyRefs" in data ? data.studyRefs : undefined;

  const onWarmIntent = useCallback(() => {
    const firstSeries = seriesHintFromCase(
      { modality: data.modality, findings, studyRefs },
      "/api/dicomweb"
    )[0];
    if (!firstSeries) {
      warmCaseIntent(null);
      return;
    }
    const open = findings ? firstTeacherSlice(findings, firstSeries.seriesInstanceUID) : null;
    warmCaseIntent({
      studyInstanceUID: firstSeries.studyInstanceUID,
      seriesInstanceUID: firstSeries.seriesInstanceUID,
      ...(open?.sopInstanceUID ? { sopInstanceUID: open.sopInstanceUID } : {}),
      ...(open?.sliceIndex != null ? { sliceIndex: open.sliceIndex } : {}),
    });
  }, [data.modality, findings, studyRefs]);

  if (layout === "card") {
    return (
      <Link
        href={`/case/${encodeURIComponent(data.caseId)}`}
        onPointerEnter={onWarmIntent}
        onFocus={onWarmIntent}
        className="group flex h-full flex-col overflow-hidden rounded-2xl border border-subtle bg-surface shadow-sm transition-[border-color,box-shadow,transform] duration-200 ease-draw hover:-translate-y-0.5 hover:border-accent/50 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <CaseThumbnail
          caseId={data.caseId}
          title={data.title}
          modality={data.modality}
          system={data.system}
          difficulty={data.difficulty}
          priority={priority}
        />

        <div className="flex flex-1 flex-col p-4">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
            {data.system && (
              <span className="rounded-md bg-overlay px-2 py-0.5 text-[11px] font-semibold text-primary">
                {data.system}
              </span>
            )}
            {findingCount > 0 && (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-secondary">
                <Layers className="h-3 w-3 text-muted" aria-hidden="true" />
                {findingCount} finding{findingCount === 1 ? "" : "s"}
              </span>
            )}
          </div>

          <h3 className="mt-2.5 line-clamp-2 text-[15px] font-semibold leading-snug tracking-tight text-primary transition-colors duration-150 group-hover:text-accent">
            {typeof index === "number" && (
              <span className="mr-1.5 font-mono text-xs tabular-nums text-muted">
                {String(index).padStart(2, "0")}.
              </span>
            )}
            {data.title}
          </h3>

          {clinicalHistory && (
            <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-secondary">
              {clinicalHistory}
            </p>
          )}

          <div className="mt-auto flex items-center justify-between gap-2 border-t border-subtle/80 pt-3 mt-4">
            <span className="truncate text-xs font-medium text-muted">
              {data.specialty || (author ? author.name : "Full-volume scan")}
            </span>
            <span className="inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-accent">
              Open Case
              <ArrowRight
                className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5"
                aria-hidden="true"
              />
            </span>
          </div>
        </div>
      </Link>
    );
  }

  return (
    <Link
      href={`/case/${encodeURIComponent(data.caseId)}`}
      onPointerEnter={onWarmIntent}
      onFocus={onWarmIntent}
      className="group grid grid-cols-[7.5rem_1fr_auto] items-center gap-4 rounded-2xl border border-subtle bg-surface p-3 shadow-sm transition-[background-color,border-color,box-shadow] duration-150 ease-draw hover:border-accent/45 hover:bg-canvas/40 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:grid-cols-[10rem_1fr_auto] sm:gap-5 sm:p-3.5"
    >
      <CaseThumbnail
        caseId={data.caseId}
        title={data.title}
        modality={data.modality}
        system={data.system}
        showBadges={false}
        priority={priority}
        className="rounded-xl"
      />
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold tracking-tight text-primary text-balance transition-colors duration-150 group-hover:text-accent sm:text-base">
            {typeof index === "number" && (
              <span className="mr-1.5 font-mono text-xs tabular-nums text-muted">
                {String(index).padStart(2, "0")}.
              </span>
            )}
            {data.title}
          </h3>
        </div>

        {clinicalHistory && (
          <p className="mt-1 line-clamp-1 text-xs leading-relaxed text-secondary">
            {clinicalHistory}
          </p>
        )}

        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted">
          <span className="rounded bg-imaging px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
            {modalityLabel(data.modality)}
          </span>
          {data.system && (
            <span className="rounded bg-overlay px-1.5 py-0.5 text-[11px] font-medium text-primary">
              {data.system}
            </span>
          )}
          {data.difficulty && (
            <Badge variant={difficultyBadgeVariant(data.difficulty)}>
              {difficultyLabel(data.difficulty)}
            </Badge>
          )}
          {findingCount > 0 && (
            <span className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-secondary">
              <Layers className="h-3 w-3 text-muted" aria-hidden="true" />
              {findingCount} finding{findingCount === 1 ? "" : "s"}
            </span>
          )}
          {author && (
            <span className="inline-flex items-center gap-1.5 text-muted">
              <span aria-hidden="true">·</span>
              <span className="truncate font-medium text-secondary">{author.name}</span>
              {author.verification === "verified" && (
                <VerifiedBadge status="verified" className="shrink-0" />
              )}
            </span>
          )}
        </div>
      </div>
      <span className="hidden items-center gap-1.5 rounded-lg border border-subtle bg-elevated px-3 py-1.5 text-xs font-semibold text-primary shadow-sm transition-[border-color,color,background-color] duration-150 ease-draw group-hover:border-accent/40 group-hover:bg-accent-muted/40 group-hover:text-accent sm:inline-flex">
        Open Case
        <ArrowRight
          className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5"
          aria-hidden="true"
        />
      </span>
    </Link>
  );
}

export function AuthorChip({ author }: { author: Author }) {
  const initials = author.name
    .split(/\s+/)
    .map((w) => w[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted">
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-elevated font-mono text-[10px] font-semibold text-secondary ring-1 ring-inset ring-subtle">
        {initials}
      </span>
      <span className="truncate font-medium text-secondary">{author.name}</span>
      {author.verification === "verified" && (
        <VerifiedBadge status="verified" className="shrink-0" />
      )}
    </span>
  );
}

/** Visual scan card grid (or compact list view) for the Case Library. */
export function CaseCardGrid({
  cases,
  authorById = {},
  view = "grid",
}: {
  cases: (CatalogCaseSummary | Case)[];
  authorById?: Record<string, Author>;
  view?: "grid" | "list";
}) {
  const reduce = useReducedMotion();

  if (view === "list") {
    return (
      <motion.ul
        className="flex flex-col gap-3"
        initial={false}
        animate="show"
        variants={{
          show: { transition: { staggerChildren: reduce ? 0 : 0.02 } },
        }}
      >
        {cases.map((c, idx) => (
          <motion.li
            key={c.caseId}
            variants={{ show: { opacity: 1, y: 0 } }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
          >
            <CaseCard
              data={c}
              author={c.authorId ? authorById[c.authorId] : undefined}
              layout="row"
              priority={idx < 6}
            />
          </motion.li>
        ))}
      </motion.ul>
    );
  }

  return (
    <motion.ul
      className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3"
      initial={false}
      animate="show"
      variants={{
        show: { transition: { staggerChildren: reduce ? 0 : 0.02 } },
      }}
    >
      {cases.map((c, idx) => (
        <motion.li
          key={c.caseId}
          variants={{ show: { opacity: 1, y: 0 } }}
          transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
        >
          <CaseCard
            data={c}
            author={c.authorId ? authorById[c.authorId] : undefined}
            layout="card"
            priority={idx < 6}
          />
        </motion.li>
      ))}
    </motion.ul>
  );
}
