import type { Finding } from "./types";

export interface OfflineTutorGuideOptions {
  caseTitle: string;
  modality?: string;
  clinicalHistory?: string;
  primaryDiagnosis?: string;
  findings: readonly Finding[];
  currentFindingId?: string;
  examMode: boolean;
  revealedIds: ReadonlySet<string>;
  question: string;
}

/**
 * Deterministic, fail-safe client fallback when /api/tutor returns 503
 * (e.g. local/offline setups without GEMINI_API_KEY). In exam mode,
 * unrevealed findings and the case diagnosis are strictly withheld.
 */
export function buildOfflineTutorGuide(opts: OfflineTutorGuideOptions): string {
  const {
    caseTitle,
    modality,
    clinicalHistory,
    primaryDiagnosis,
    findings,
    currentFindingId,
    examMode,
    revealedIds,
    question,
  } = opts;

  const historyLine = clinicalHistory?.trim()
    ? `Clinical context: ${clinicalHistory.trim()}`
    : undefined;
  const currentFinding = currentFindingId
    ? findings.find((f) => f.id === currentFindingId)
    : undefined;
  const currentRevealed = Boolean(
    currentFinding && (!examMode || revealedIds.has(currentFinding.id))
  );

  if (examMode && !currentRevealed) {
    const index = currentFinding
      ? findings.findIndex((f) => f.id === currentFinding.id)
      : -1;
    const stepLabel =
      index >= 0 ? `Focus ${index + 1} of ${findings.length}` : "this study";
    return [
      `Socratic prompt (${modality ? `${modality} · ` : ""}${stepLabel}):`,
      historyLine,
      "Describe the primary abnormality you observe — begin with anatomic location, margins, attenuation or signal characteristics, and symmetry relative to normal adjacent structures.",
      "Click directly on the scan to place your localization, or choose Reveal when you are ready to compare with the authored finding.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (!examMode && question.trim().toLowerCase().startsWith("tour complete")) {
    const summaryLines = findings.map((f, idx) => {
      const desc = f.description?.trim();
      return desc ? `${idx + 1}. ${f.label} — ${desc}` : `${idx + 1}. ${f.label}`;
    });
    const impression = primaryDiagnosis?.trim()
      ? `Impression: ${primaryDiagnosis.trim()}`
      : `Case summary: ${caseTitle}`;
    return [
      impression,
      summaryLines.length > 0
        ? `Key findings:\n${summaryLines.join("\n")}`
        : "Review the active series and correlated window levels.",
      "Switch to the Report tab anytime to practice dictating or typing structured Findings and check your coverage.",
    ].join("\n\n");
  }

  if (currentFinding && currentRevealed) {
    const points = (currentFinding.teachingPoints ?? [])
      .map((p) => p.trim())
      .filter(Boolean);
    return [
      `${currentFinding.label}${modality ? ` (${modality})` : ""}`,
      currentFinding.description?.trim() || undefined,
      points.length > 0
        ? `Teaching pearls:\n${points.map((p) => `• ${p}`).join("\n")}`
        : undefined,
      examMode
        ? "Advance to the next focus or click Reveal on uninspected items to continue."
        : "Use Findings above to step through each finding, or open the Report tab to practice reporting this case.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  const visibleFindings = examMode
    ? findings.filter((f) => revealedIds.has(f.id))
    : findings;
  return [
    `Authored Teaching Guide · ${caseTitle}${modality ? ` (${modality})` : ""}`,
    historyLine,
    visibleFindings.length > 0
      ? `This case covers ${visibleFindings.length} peer-reviewed ${visibleFindings.length === 1 ? "finding" : "findings"} (${visibleFindings.map((f) => f.label).join("; ")}).`
      : "Explore the scan stack using scroll, window/level presets, and compare viewports.",
    !examMode && primaryDiagnosis?.trim()
      ? `Primary diagnosis: ${primaryDiagnosis.trim()}.`
      : undefined,
    "Select any step in Findings or open the Report tab to draft a structured radiology report.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
