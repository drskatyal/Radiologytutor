"use client";

import { CheckCircle2, Circle } from "lucide-react";
import { cn } from "@/components/ui";
import type { AdminCaseRow } from "@/components/admin/types";

export interface CaseReadinessState {
  studyLinked: boolean;
  captured: boolean;
  approved: boolean;
  published: boolean;
  nextStepLabel: string;
}

/** Derive the 4 authoring pipeline stages from an enriched case row. */
export function caseReadiness(c: AdminCaseRow): CaseReadinessState {
  const studyLinked =
    c.studyCount > 0 ||
    (c.studyRefs?.length ?? 0) > 0 ||
    Boolean(c.pacsbinBaseUrl?.trim());
  const findings = c.findings ?? [];
  const captured = c.findingCount > 0 || (c.captureSessions?.length ?? 0) > 0;
  const approved =
    findings.length > 0 &&
    findings.every(
      (f) =>
        f.status === "approved" &&
        f.approvedVersion != null &&
        (f.currentVersion === undefined || f.approvedVersion === f.currentVersion)
    );
  const published = c.status === "published";

  let nextStepLabel = "Live in library";
  if (!studyLinked) nextStepLabel = "Link a study";
  else if (!captured) nextStepLabel = "Record walk-through";
  else if (!approved) nextStepLabel = "Approve findings";
  else if (!published) nextStepLabel = "Ready to publish";

  return { studyLinked, captured, approved, published, nextStepLabel };
}

export function CaseReadinessPills({ c }: { c: AdminCaseRow }) {
  const state = caseReadiness(c);
  const steps = [
    { key: "study", label: "Study", done: state.studyLinked },
    { key: "captured", label: "Captured", done: state.captured },
    { key: "approved", label: "Approved", done: state.approved },
    { key: "published", label: "Published", done: state.published },
  ];

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1" aria-label="Case readiness pipeline">
        {steps.map((step) => (
          <span
            key={step.key}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium",
              step.done
                ? "border-success/30 bg-success/10 text-success"
                : "border-subtle bg-surface text-muted"
            )}
          >
            {step.done ? (
              <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            ) : (
              <Circle className="h-3 w-3 shrink-0 opacity-60" aria-hidden="true" />
            )}
            {step.label}
          </span>
        ))}
      </div>
      <p className="text-[11px] text-muted">Next: {state.nextStepLabel}</p>
    </div>
  );
}
