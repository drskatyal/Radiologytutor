"use client";

import Link from "next/link";
import { motion, useReducedMotion } from "framer-motion";
import { ArrowRight, Layers } from "lucide-react";
import { Badge, VerifiedBadge } from "@/components/ui";
import { FilmPlane } from "@/components/brand/FilmPlane";
import { difficultyBadgeVariant, difficultyLabel } from "@/lib/taxonomy";
import type { Author, Case } from "./types";

export interface CaseCardProps {
  data: Case;
  author?: Author;
  index?: number;
}

/**
 * High-craft clinical case row — authentic DICOM scan plate, clean metadata
 * hierarchy, clinical stem preview, and tactile open action.
 */
export function CaseCard({ data, author, index }: CaseCardProps) {
  return (
    <Link
      href={`/case/${data.caseId}`}
      className="group grid grid-cols-[6.25rem_1fr_auto] items-center gap-4 border-b border-subtle bg-surface px-4 py-4 transition-[background-color,border-color] duration-150 ease-draw last:border-b-0 hover:bg-canvas/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent sm:grid-cols-[8rem_1fr_auto] sm:gap-5 sm:px-5"
    >
      <FilmPlane
        modality={data.modality}
        system={data.system}
        className="h-[4.5rem] w-[6.25rem] sm:h-[5.25rem] sm:w-32"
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
          {data.status === "draft" && <Badge variant="warning">Draft</Badge>}
        </div>

        {data.clinicalHistory && (
          <p className="mt-1 line-clamp-1 text-xs leading-relaxed text-secondary">
            {data.clinicalHistory}
          </p>
        )}

        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted">
          {data.system && (
            <span className="rounded bg-overlay/85 px-1.5 py-0.5 text-[11px] font-medium text-secondary">
              {data.system}
            </span>
          )}
          {data.difficulty && (
            <Badge variant={difficultyBadgeVariant(data.difficulty)}>
              {difficultyLabel(data.difficulty)}
            </Badge>
          )}
          <span className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-secondary">
            <Layers className="h-3 w-3 text-muted" aria-hidden="true" />
            {data.findings.length} finding{data.findings.length === 1 ? "" : "s"}
          </span>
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
      <span className="hidden items-center gap-1.5 rounded-lg border border-subtle bg-elevated px-3 py-1.5 text-xs font-semibold text-secondary shadow-sm transition-[border-color,color,background-color] duration-150 ease-draw group-hover:border-accent/40 group-hover:bg-accent-muted/30 group-hover:text-accent sm:inline-flex">
        Open study
        <ArrowRight className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5" aria-hidden="true" />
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

/** Framed architectural case list. */
export function CaseCardGrid({
  cases,
  authorById = {},
}: {
  cases: Case[];
  authorById?: Record<string, Author>;
}) {
  const reduce = useReducedMotion();
  return (
    <motion.ul
      className="flex flex-col overflow-hidden rounded-2xl border border-subtle bg-surface shadow-sm"
      initial={false}
      animate="show"
      variants={{
        show: { transition: { staggerChildren: reduce ? 0 : 0.025 } },
      }}
    >
      {cases.map((c) => (
        <motion.li
          key={c.caseId}
          variants={{
            show: { opacity: 1, y: 0 },
          }}
          transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
        >
          <CaseCard data={c} author={c.authorId ? authorById[c.authorId] : undefined} />
        </motion.li>
      ))}
    </motion.ul>
  );
}
