"use client";

// Report coach — Technique / Findings / Impression with rubric always visible.
// "Model this" asks the attending tutor (viewer + speech) to demonstrate the
// section; Grade scores the registrar's attempt against authored findings only.

import { useState } from "react";
import { Crosshair } from "lucide-react";
import {
  Badge,
  Button,
  EmptyState,
  Field,
  Spinner,
  Tabs,
  Textarea,
  useToast,
} from "@/components/ui";
import type { Finding } from "@/lib/types";
import {
  buildReportRubric,
  type ReportGrade,
  type ReportVerdict,
} from "@/lib/reportGrade";

type Section = "technique" | "findings" | "impression";

const SECTION_HINT: Record<Section, string> = {
  technique:
    "Model a Technique line for this study (modality, sequences, contrast) in report language — one or two sentences. Do not invent findings.",
  findings:
    "Walk Findings in tour order. For each authored finding, drive the viewer (show_finding / set_window / point_to) and dictate how a registrar should report it. Short spoken sentences.",
  impression:
    "Model a concise Impression from the authored findings only, numbered in speech. Then invite the registrar to try dictating their own.",
};

export function ReportCoach({
  caseId,
  findings,
  onAskTutor,
  compact = false,
  onSelectFinding,
}: {
  caseId: string;
  findings: Finding[];
  /** Send a coaching prompt to the live tutor (drives viewer + speech). */
  onAskTutor?: (text: string) => void;
  compact?: boolean;
  /** Jump the scan to the selected authored finding. */
  onSelectFinding?: (findingId: string) => void;
}) {
  const { toast } = useToast();
  const rubric = buildReportRubric(findings);
  const [section, setSection] = useState<Section>("findings");
  const [technique, setTechnique] = useState("");
  const [findingsText, setFindingsText] = useState("");
  const [impression, setImpression] = useState("");
  const [busy, setBusy] = useState(false);
  const [grade, setGrade] = useState<ReportGrade | null>(null);

  const reportBody = [
    technique.trim() && `Technique:\n${technique.trim()}`,
    findingsText.trim() && `Findings:\n${findingsText.trim()}`,
    impression.trim() && `Impression:\n${impression.trim()}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  async function onGrade() {
    if (busy) return;
    if (!reportBody.trim()) {
      toast({
        title: "Nothing to grade",
        description: "Write or dictate at least one section first.",
        variant: "warning",
      });
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/grade-report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ caseId, report: reportBody }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.fallback && data.grade) {
          setGrade(data.grade as ReportGrade);
          toast({
            title: "Graded from the rubric phrases",
            description: "The model is offline. This pass checks the authored lines only.",
            variant: "warning",
          });
          return;
        }
        if (data.grade) setGrade(data.grade as ReportGrade);
        throw new Error(data.error || "Grader unavailable");
      }
      setGrade(data as ReportGrade);
    } catch (e) {
      toast({
        title: "Couldn't grade report",
        description: e instanceof Error ? e.message : undefined,
        variant: "danger",
      });
    } finally {
      setBusy(false);
    }
  }

  function modelSection() {
    onAskTutor?.(SECTION_HINT[section]);
  }

  if (findings.length === 0) {
    return (
      <div className={compact ? "p-3" : "p-4"}>
        <EmptyState
          title="No findings to report"
          description="This case has no authored findings, so there is nothing to grade against."
        />
      </div>
    );
  }

  const value =
    section === "technique"
      ? technique
      : section === "findings"
        ? findingsText
        : impression;
  const setValue =
    section === "technique"
      ? setTechnique
      : section === "findings"
        ? setFindingsText
        : setImpression;

  return (
    <div
      className={
        compact
          ? "flex flex-col gap-3 border-b border-subtle p-3"
          : "flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4"
      }
    >
      <div>
        <h3 className="text-sm font-semibold text-primary">Practice the report</h3>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          Watch the attending model each section on the viewer, then write your
          own. Grades only use authored findings — never a bare score.
        </p>
      </div>

      <Tabs
        items={[
          { value: "technique", label: "Technique" },
          { value: "findings", label: "Findings" },
          { value: "impression", label: "Impression" },
        ]}
        value={section}
        onValueChange={(v) => setSection(v as Section)}
      />

      <div className="flex flex-wrap gap-2">
        {onAskTutor && (
          <Button size="sm" variant="secondary" onClick={modelSection}>
            Model this section
          </Button>
        )}
        <Button size="sm" onClick={onGrade} disabled={busy} loading={busy}>
          {busy ? "Grading…" : "Grade report"}
        </Button>
      </div>

      <Field label={`Your ${section}`}>
        {(p) => (
          <Textarea
            {...p}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            rows={compact ? 4 : 6}
            placeholder={
              section === "technique"
                ? "Technique: …"
                : section === "findings"
                  ? "Findings: …"
                  : "Impression: …"
            }
          />
        )}
      </Field>

      <ul className={compact ? "flex max-h-40 flex-col gap-1.5 overflow-y-auto" : "flex flex-col gap-1.5"}>
        <li className="text-[10px] font-semibold uppercase tracking-wide text-muted">
          Rubric
        </li>
        {rubric.map((item, i) => (
          <li
            key={item.findingId}
            className="rounded-lg border border-subtle bg-elevated px-2.5 py-2"
          >
            <div className="flex items-start justify-between gap-2">
              <p className="text-xs font-medium text-primary">
                <span className="tabular-nums text-muted">{i + 1}.</span> {item.label}
              </p>
              {onSelectFinding && item.findingId && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="shrink-0 px-2 text-xs"
                  leadingIcon={<Crosshair className="h-3 w-3" aria-hidden="true" />}
                  onClick={() => onSelectFinding(item.findingId)}
                >
                  Show on scan
                </Button>
              )}
            </div>
            {item.gold && (
              <p className="mt-0.5 text-[11px] leading-snug text-secondary">{item.gold}</p>
            )}
            {item.mustMention.some((phrase) => phrase !== item.gold) && (
              <p className="mt-0.5 text-[11px] leading-snug text-muted">
                Must mention: {item.mustMention.filter((phrase) => phrase !== item.gold).join(" · ")}
              </p>
            )}
          </li>
        ))}
      </ul>

      {busy && !grade && (
        <div className="flex items-center gap-2 text-xs text-secondary">
          <Spinner size="sm" label="Grading report" />
          Comparing against the rubric…
        </div>
      )}

      {grade && (
        <div className="rounded-lg border border-subtle bg-surface p-3">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-muted">
            Against the gold
          </p>
          <ul className="mt-2 flex flex-col gap-2">
            {(grade.items ?? []).map((item) => {
              const gold = grade.rubric.find((row) => row.findingId === item.findingId)?.gold;
              return (
                <li key={item.findingId}>
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-medium text-primary">{item.label}</p>
                    <div className="flex shrink-0 items-center gap-1">
                      {onSelectFinding && item.findingId && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="shrink-0 px-2 text-xs"
                          leadingIcon={<Crosshair className="h-3 w-3" aria-hidden="true" />}
                          onClick={() => onSelectFinding(item.findingId)}
                        >
                          Show on scan
                        </Button>
                      )}
                      <Badge variant={verdictVariant(item.verdict)}>{verdictLabel(item.verdict)}</Badge>
                    </div>
                  </div>
                  {item.gap && (
                    <p className="mt-0.5 text-[11px] leading-snug text-secondary">{item.gap}</p>
                  )}
                  {gold && item.verdict !== "hit" && !item.gap.includes(gold) && (
                    <p className="mt-0.5 text-[11px] leading-snug text-muted">Gold: {gold}</p>
                  )}
                </li>
              );
            })}
          </ul>
          <div className="mb-2 mt-3 flex items-center gap-2">
            <Badge variant="accent" className="tabular-nums">
              {grade.overall}/100
            </Badge>
            <span className="text-xs text-muted">Score with the line-by-line comparison</span>
          </div>
          <ul className="flex flex-col gap-2">
            {grade.bands.map((b) => (
              <li key={b.name}>
                <p className="text-xs font-medium text-primary">
                  {b.name}{" "}
                  <span className="tabular-nums text-muted">
                    {b.score}/{b.max}
                  </span>
                </p>
                <p className="text-[11px] leading-snug text-secondary">{b.comment}</p>
              </li>
            ))}
          </ul>
          {grade.modelImpression && (
            <p className="mt-2 text-[11px] leading-snug text-secondary">
              <span className="font-medium text-primary">Model impression. </span>
              {grade.modelImpression}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function verdictLabel(verdict: ReportVerdict): string {
  if (verdict === "hit") return "Covered";
  if (verdict === "partial") return "Incomplete";
  if (verdict === "wrong") return "Contradicts";
  return "Missing";
}

function verdictVariant(verdict: ReportVerdict): "success" | "warning" | "danger" {
  if (verdict === "hit") return "success";
  if (verdict === "partial") return "warning";
  return "danger";
}
