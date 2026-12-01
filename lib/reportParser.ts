/**
 * Deterministic radiology report parser & multi-spot grounding compiler.
 *
 * Zero LLM dependency: splits clinical radiology reports into editable
 * finding cards immediately on the client or server, giving the radiologist
 * full manual control before they click spots on the DICOM scan and record
 * optional voice context.
 */

import { commitAnnotatedFinding } from "./teachingGuide";
import type {
  Finding,
  FindingAnchor,
  FindingRole,
  Marker,
  MarkerShape,
} from "./types";

export interface GroundedSpot extends FindingAnchor {
  id: string;
  /** Normalized [0,1] marker on the clicked image. */
  marker: Marker;
  /** Optional series label for human-readable chip display. */
  seriesLabel?: string;
}

export interface ReportFindingDraft {
  id: string;
  /** Existing Finding.id if hydrated from a saved case finding. */
  findingId?: string;
  /** Short, scan-friendly finding title (editable). */
  label: string;
  /** Original report sentence / gold standard line. */
  reportLine: string;
  /** Extra spoken/typed teaching pearls or clinical context for this finding. */
  authorContext: string;
  /** Structured teaching points (one per line). */
  teachingPoints: string[];
  /** Anatomical landmark hint (e.g. "carina", "L4-L5 disc space"). */
  landmark?: string;
  role: FindingRole;
  /** Zero, one, or many pinned DICOM spots with full viewport state. */
  spots: GroundedSpot[];
  /** Whether the author wants to include this card when saving the teaching map. */
  included: boolean;
}

export interface ParsedRadiologyReport {
  clinicalHistory?: string;
  technique?: string;
  impressionLines: string[];
  primaryDiagnosis?: string;
  findings: ReportFindingDraft[];
}

const SECTION_PATTERNS: Array<{
  key: "history" | "technique" | "comparison" | "findings" | "impression";
  regex: RegExp;
}> = [
  {
    key: "history",
    regex:
      /^(?:clinical\s+(?:history|information|indication)|indication|history|reason\s+for\s+exam)\s*:?\s*(.*)$/i,
  },
  {
    key: "technique",
    regex: /^(?:technique|protocol|procedure|method|exam)\s*:?\s*(.*)$/i,
  },
  {
    key: "comparison",
    regex: /^(?:comparison|prior(?:s)?)\s*:?\s*(.*)$/i,
  },
  {
    key: "findings",
    regex: /^(?:findings|observations|body|report)\s*:?\s*(.*)$/i,
  },
  {
    key: "impression",
    regex: /^(?:impression|conclusion|summary|opinion|diagnosis)\s*:?\s*(.*)$/i,
  },
];

const PERTINENT_NEGATIVE_RE =
  /^(?:no\b|none\b|without\b|negative\s+for\b|normal\b|unremarkable\b|clear\b|intact\b|patent\b|preserved\b|within\s+normal\s+limits\b|there\s+is\s+no\b|no\s+evidence\s+of\b|no\s+acute\b)/i;

const PERTINENT_NEGATIVE_TAIL_RE =
  /\b(?:is|are)\s+(?:normal|unremarkable|clear|intact|patent|preserved|within\s+normal\s+limits)\.?$/i;

const INCIDENTAL_RE = /\b(?:incidental|benign\s+appearing|simple\s+(?:cyst|renal\s+cyst|hepatic\s+cyst)|granuloma|hemangioma|variant)\b/i;

function makeId(prefix: string, index: number): string {
  return `${prefix}_${Date.now().toString(36)}_${index}_${Math.random().toString(36).slice(2, 6)}`;
}

function cleanSpaces(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function stripBulletPrefix(line: string): string {
  return line
    .replace(/^\s*(?:[-*•▪▫◦–—]+|\d+[.)]|\([a-z0-9]+\)|[a-z][.)])\s+/i, "")
    .trim();
}

/** Split a paragraph into clinical sentences without breaking decimal numbers (e.g. 1.8 cm). */
function splitClinicalSentences(paragraph: string): string[] {
  const normalized = cleanSpaces(paragraph);
  if (!normalized) return [];
  const parts: string[] = [];
  let current = "";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    current += ch;
    if (ch === "." || ch === ";" || ch === "!" || ch === "?") {
      const prev = normalized[i - 1] ?? "";
      const next = normalized[i + 1] ?? "";
      const next2 = normalized[i + 2] ?? "";
      // Preserve decimals like "1.8 cm", "0.5 mm", or abbreviations like "Dr.", "e.g.", "vs."
      const isDecimal = ch === "." && /\d/.test(prev) && /\d/.test(next);
      const tail = current.slice(-5).toLowerCase();
      const isAbbrev =
        ch === "." &&
        /(?:\bdr\.|\bvs\.|\be\.g\.|\bi\.e\.|\bno\.|\bfig\.|\bcm\.|\bmm\.|\bhu\.|\bst\.)$/.test(
          tail
        );
      if (!isDecimal && !isAbbrev && (!next || (/\s/.test(next) && (!next2 || /[A-Z0-9"'(]/.test(next2))))) {
        const trimmed = current.trim();
        if (trimmed) parts.push(trimmed);
        current = "";
      }
    }
  }
  const rest = current.trim();
  if (rest) parts.push(rest);
  return parts;
}

/** Build a concise card title (<= 78 chars) from a full finding sentence. */
export function summarizeFindingLabel(sentence: string, maxLen = 78): string {
  const stripped = stripBulletPrefix(cleanSpaces(sentence)).replace(/[.]+$/, "");
  if (!stripped) return "Untitled finding";
  // Strip verbose lead-ins ("There is a ...", "Interval demonstration of ...")
  const tightened = stripped
    .replace(/^(?:there\s+(?:is|are)\s+(?:a|an|the)?\s*)/i, "")
    .replace(/^(?:demonstration\s+of\s+(?:a|an)?\s*)/i, "")
    .replace(/^(?:evidence\s+of\s+(?:a|an)?\s*)/i, "")
    .trim();
  const base = tightened
    ? tightened.charAt(0).toUpperCase() + tightened.slice(1)
    : stripped;
  if (base.length <= maxLen) return base;
  const cut = base.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 24 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

function isPertinentNegative(text: string): boolean {
  const withoutHeader = text.replace(/^[A-Za-z][A-Za-z0-9 /\-]{1,28}:\s*/, "").trim();
  if (!withoutHeader) return false;
  if (PERTINENT_NEGATIVE_RE.test(withoutHeader)) {
    // Watch out for "No pneumothorax, however there is a large pleural effusion."
    if (/\b(?:however|but|except|although)\b/i.test(withoutHeader)) return false;
    return true;
  }
  if (PERTINENT_NEGATIVE_TAIL_RE.test(withoutHeader)) {
    if (/\b(?:however|but|except|although|with\s+(?:a|an)?\s*(?:mass|nodule|lesion|tear|fracture|effusion|hemorrhage))\b/i.test(withoutHeader)) {
      return false;
    }
    return true;
  }
  return false;
}

function contentKeywords(text: string): string[] {
  const stop = new Set([
    "there",
    "which",
    "within",
    "about",
    "right",
    "left",
    "small",
    "large",
    "mild",
    "moderate",
    "severe",
    "acute",
    "chronic",
    "without",
    "evidence",
    "noted",
    "seen",
    "present",
    "measuring",
    "approximately",
    "likely",
    "consistent",
  ]);
  return (text.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !stop.has(w));
}

function matchesImpression(findingText: string, impressionKeywords: Set<string>): boolean {
  if (impressionKeywords.size === 0) return false;
  const words = contentKeywords(findingText);
  if (!words.length) return false;
  let hits = 0;
  for (const w of words) {
    if (impressionKeywords.has(w)) hits += 1;
  }
  return hits >= 2 || (words.length <= 3 && hits >= 1);
}

/**
 * Parse raw radiology report text into structured, manually editable finding cards.
 * Supports structured sections, organ-headed lines, numbered/bulleted lists, or plain prose.
 */
export function parseRadiologyReport(rawText: string): ParsedRadiologyReport {
  const normalized = rawText.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    return { impressionLines: [], findings: [] };
  }

  // Optional JSON array input (e.g. pre-curated list of finding strings/objects)
  if (normalized.startsWith("[") || normalized.startsWith("{")) {
    try {
      const parsed = JSON.parse(normalized) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { findings?: unknown[] }).findings)
          ? (parsed as { findings: unknown[] }).findings
          : null;
      if (list && list.length > 0) {
        const findings: ReportFindingDraft[] = [];
        list.forEach((item, idx) => {
          if (typeof item === "string" && item.trim()) {
            const line = cleanSpaces(item);
            const neg = isPertinentNegative(line);
            findings.push({
              id: makeId("rf", idx),
              label: summarizeFindingLabel(line),
              reportLine: line,
              authorContext: "",
              teachingPoints: [],
              role: neg ? "pertinent_negative" : idx === 0 ? "key" : "secondary",
              spots: [],
              included: !neg,
            });
          } else if (item && typeof item === "object") {
            const obj = item as Record<string, unknown>;
            const rawLine =
              (typeof obj.reportLine === "string" && obj.reportLine) ||
              (typeof obj.description === "string" && obj.description) ||
              (typeof obj.label === "string" && obj.label) ||
              "";
            const label =
              (typeof obj.label === "string" && obj.label.trim()) ||
              summarizeFindingLabel(rawLine);
            if (!label) return;
            const role: FindingRole =
              obj.role === "key" ||
              obj.role === "secondary" ||
              obj.role === "incidental" ||
              obj.role === "pertinent_negative"
                ? obj.role
                : isPertinentNegative(rawLine || label)
                  ? "pertinent_negative"
                  : idx === 0
                    ? "key"
                    : "secondary";
            findings.push({
              id: makeId("rf", idx),
              label,
              reportLine: cleanSpaces(rawLine || label),
              authorContext: typeof obj.authorContext === "string" ? obj.authorContext.trim() : "",
              teachingPoints: Array.isArray(obj.teachingPoints)
                ? obj.teachingPoints.map((x) => String(x).trim()).filter(Boolean)
                : [],
              landmark: typeof obj.landmark === "string" ? obj.landmark.trim() : undefined,
              role,
              spots: [],
              included: role !== "pertinent_negative",
            });
          }
        });
        if (findings.length > 0) {
          return {
            clinicalHistory:
              !Array.isArray(parsed) && typeof (parsed as { clinicalHistory?: unknown }).clinicalHistory === "string"
                ? ((parsed as { clinicalHistory: string }).clinicalHistory).trim()
                : undefined,
            primaryDiagnosis:
              !Array.isArray(parsed) && typeof (parsed as { primaryDiagnosis?: unknown }).primaryDiagnosis === "string"
                ? ((parsed as { primaryDiagnosis: string }).primaryDiagnosis).trim()
                : undefined,
            impressionLines: [],
            findings,
          };
        }
      }
    } catch {
      // Fall through to plain-text parsing
    }
  }

  const sections: Record<"preamble" | "history" | "technique" | "comparison" | "findings" | "impression", string[]> = {
    preamble: [],
    history: [],
    technique: [],
    comparison: [],
    findings: [],
    impression: [],
  };

  let currentSection: keyof typeof sections = "preamble";
  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      sections[currentSection].push("");
      continue;
    }
    let matched = false;
    for (const { key, regex } of SECTION_PATTERNS) {
      const m = regex.exec(line);
      if (m) {
        currentSection = key;
        if (m[1]?.trim()) sections[currentSection].push(m[1].trim());
        matched = true;
        break;
      }
    }
    if (!matched) {
      sections[currentSection].push(line);
    }
  }

  const clinicalHistory = cleanSpaces(sections.history.join(" ")) || undefined;
  const technique = cleanSpaces(sections.technique.join(" ")) || undefined;

  const impressionRawLines = sections.impression
    .map((l) => stripBulletPrefix(l))
    .filter(Boolean);
  const impressionLines = impressionRawLines.flatMap((line) => {
    const sentences = splitClinicalSentences(line);
    return sentences.length ? sentences : [line];
  });
  const primaryDiagnosis = impressionLines[0]
    ? summarizeFindingLabel(impressionLines[0], 110)
    : undefined;

  const impressionKeywordSet = new Set<string>();
  for (const imp of impressionLines) {
    for (const kw of contentKeywords(imp)) impressionKeywordSet.add(kw);
  }

  // Source lines for findings: prefer explicit FINDINGS section; fall back to preamble or impression.
  const sourceLines =
    sections.findings.filter(Boolean).length > 0
      ? sections.findings
      : sections.preamble.filter(Boolean).length > 0
        ? sections.preamble
        : sections.impression;

  const rawItems: string[] = [];
  let paragraphBuf: string[] = [];
  const flushParagraph = () => {
    if (!paragraphBuf.length) return;
    const joined = cleanSpaces(paragraphBuf.join(" "));
    paragraphBuf = [];
    if (!joined) return;
    rawItems.push(...splitClinicalSentences(joined));
  };

  for (const line of sourceLines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushParagraph();
      continue;
    }
    const isBulletOrNumbered = /^(?:[-*•▪▫◦–—]+|\d+[.)]|\([a-z0-9]+\))\s+/i.test(trimmed);
    const organHeaderMatch = /^([A-Z][A-Za-z0-9 /\-]{1,28}):\s*(.+)$/.exec(trimmed);
    if (isBulletOrNumbered) {
      flushParagraph();
      const cleaned = stripBulletPrefix(trimmed);
      if (cleaned) rawItems.push(cleaned);
    } else if (organHeaderMatch) {
      flushParagraph();
      const organ = organHeaderMatch[1].trim();
      const body = organHeaderMatch[2].trim();
      const sentences = splitClinicalSentences(body);
      if (sentences.length <= 1) {
        rawItems.push(`${organ}: ${body}`);
      } else {
        sentences.forEach((s, idx) => {
          rawItems.push(idx === 0 ? `${organ}: ${s}` : s);
        });
      }
    } else {
      paragraphBuf.push(trimmed);
    }
  }
  flushParagraph();

  // Deduplicate exact normalized items while preserving clinical order.
  const seen = new Set<string>();
  const deduped = rawItems.filter((item) => {
    const key = cleanSpaces(item).toLowerCase();
    if (!key || key.length < 3 || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const findings: ReportFindingDraft[] = deduped.map((item, idx) => {
    const neg = isPertinentNegative(item);
    let role: FindingRole = "secondary";
    if (neg) {
      role = "pertinent_negative";
    } else if (matchesImpression(item, impressionKeywordSet)) {
      role = "key";
    } else if (INCIDENTAL_RE.test(item)) {
      role = "incidental";
    }
    return {
      id: makeId("rf", idx),
      label: summarizeFindingLabel(item),
      reportLine: cleanSpaces(item),
      authorContext: "",
      teachingPoints: [],
      role,
      spots: [],
      included: !neg,
    };
  });

  // If no finding matched impression and there are positive findings, promote the first positive finding to "key".
  if (!findings.some((f) => f.role === "key")) {
    const firstPositive = findings.find((f) => f.role !== "pertinent_negative");
    if (firstPositive) firstPositive.role = "key";
  }

  return {
    clinicalHistory,
    technique,
    impressionLines,
    primaryDiagnosis,
    findings,
  };
}

/** Hydrate existing saved case findings into interactive ReportFindingDraft cards. */
export function draftsFromSavedFindings(findings: readonly Finding[]): ReportFindingDraft[] {
  return [...findings]
    .sort((a, b) => a.order - b.order)
    .map((f, idx) => {
      const anchors = f.anchors?.length
        ? f.anchors
        : f.marker
          ? [
              {
                studyInstanceUID: f.studyInstanceUID,
                seriesInstanceUID: f.seriesInstanceUID,
                sopInstanceUID: f.sopInstanceUID,
                sliceIndex: f.sliceIndex,
                marker: f.marker,
                windowWidth: f.windowWidth,
                windowCenter: f.windowCenter,
                zoom: f.anchor?.view?.zoom,
                pan: f.anchor?.view?.pan,
                viewportRole: "primary" as const,
                studyRole: "current" as const,
              },
            ]
          : [];

      const spots: GroundedSpot[] = anchors
        .filter((a): a is FindingAnchor & { marker: Marker } => Boolean(a.marker))
        .map((a, sIdx) => ({
          ...a,
          id: `spot_${f.id}_${sIdx}`,
          marker: a.marker,
        }));

      return {
        id: f.id || makeId("rf", idx),
        findingId: f.id,
        label: f.label,
        reportLine: f.reportGold || f.description || f.label,
        authorContext: f.authorContext || (f.reportGold && f.description !== f.reportGold ? f.description : ""),
        teachingPoints: [...(f.teachingPoints ?? [])],
        landmark: f.landmark,
        role: f.role ?? (idx === 0 ? "key" : "secondary"),
        spots,
        included: true,
      };
    });
}

export function createBlankReportFinding(index = 0): ReportFindingDraft {
  return {
    id: makeId("rf", index),
    label: "",
    reportLine: "",
    authorContext: "",
    teachingPoints: [],
    role: "key",
    spots: [],
    included: true,
  };
}

export function splitReportFinding(draft: ReportFindingDraft): [ReportFindingDraft, ReportFindingDraft] {
  const sentences = splitClinicalSentences(draft.reportLine || draft.label);
  if (sentences.length >= 2) {
    const mid = Math.ceil(sentences.length / 2);
    const leftText = sentences.slice(0, mid).join(" ");
    const rightText = sentences.slice(mid).join(" ");
    return [
      {
        ...draft,
        label: summarizeFindingLabel(leftText),
        reportLine: leftText,
      },
      {
        id: makeId("rf", 1),
        label: summarizeFindingLabel(rightText),
        reportLine: rightText,
        authorContext: "",
        teachingPoints: [],
        role: isPertinentNegative(rightText) ? "pertinent_negative" : draft.role,
        spots: [],
        included: !isPertinentNegative(rightText),
      },
    ];
  }
  return [
    draft,
    {
      id: makeId("rf", 1),
      label: `${draft.label} (part 2)`.trim(),
      reportLine: draft.reportLine,
      authorContext: "",
      teachingPoints: [],
      role: draft.role,
      spots: [],
      included: true,
    },
  ];
}

export function mergeReportFindings(
  first: ReportFindingDraft,
  second: ReportFindingDraft
): ReportFindingDraft {
  const reportLine = cleanSpaces([first.reportLine, second.reportLine].filter(Boolean).join(" "));
  const authorContext = cleanSpaces(
    [first.authorContext, second.authorContext].filter(Boolean).join(" ")
  );
  const teachingPoints = [...first.teachingPoints, ...second.teachingPoints]
    .map((p) => p.trim())
    .filter(Boolean);
  const role: FindingRole =
    first.role === "key" || second.role === "key"
      ? "key"
      : first.role !== "pertinent_negative"
        ? first.role
        : second.role;

  return {
    ...first,
    label: first.label || second.label,
    reportLine,
    authorContext,
    teachingPoints,
    role,
    spots: [...first.spots, ...second.spots],
    included: first.included || second.included,
  };
}

/**
 * Compile one grounded ReportFindingDraft (with 1..N pinned DICOM spots + optional
 * spoken/typed author context) into a complete Finding payload ready for persistence
 * and immediate AI tutor / Viva Exam / Guided Tour playback.
 */
export function compileGroundedFinding(
  draft: ReportFindingDraft,
  order: number
): Partial<Finding> {
  const spots = draft.spots;
  const primary = spots[0];
  if (!primary) {
    throw new Error(`Finding "${draft.label || "Untitled"}" needs at least one pinned spot on the scan.`);
  }

  const label = (draft.label || summarizeFindingLabel(draft.reportLine)).trim() || "Untitled finding";
  const reportGold = cleanSpaces(draft.reportLine) || undefined;
  const authorContext = cleanSpaces(draft.authorContext) || undefined;

  const descriptionParts = [reportGold, authorContext].filter(Boolean);
  const description = descriptionParts.join("\n\n") || label;

  const basePoints = draft.teachingPoints.map((p) => p.trim()).filter(Boolean);
  const teachingPoints =
    basePoints.length > 0
      ? basePoints
      : authorContext
        ? splitClinicalSentences(authorContext).slice(0, 4)
        : reportGold
          ? [reportGold]
          : [label];

  const anchors: FindingAnchor[] = spots.map((spot, idx) => ({
    studyInstanceUID: spot.studyInstanceUID,
    seriesInstanceUID: spot.seriesInstanceUID,
    sopInstanceUID: spot.sopInstanceUID,
    frameNumber: spot.frameNumber,
    sliceIndex: spot.sliceIndex,
    marker: {
      x_pct: spot.marker.x_pct,
      y_pct: spot.marker.y_pct,
      shape: (spot.marker.shape ?? "circle") as MarkerShape,
    },
    windowWidth: spot.windowWidth,
    windowCenter: spot.windowCenter,
    zoom: spot.zoom,
    pan: spot.pan,
    layout: spot.layout,
    activePane: spot.activePane,
    note: spot.note,
    viewportRole: idx === 0 ? "primary" : "secondary",
    studyRole:
      idx === 0 || !spot.studyInstanceUID || spot.studyInstanceUID === primary.studyInstanceUID
        ? "current"
        : "prior",
  }));

  const statePayload = JSON.stringify({
    source: "report-grounding",
    seriesInstanceUID: primary.seriesInstanceUID,
    sopInstanceUID: primary.sopInstanceUID,
    sliceIndex: primary.sliceIndex,
    ww: primary.windowWidth,
    wc: primary.windowCenter,
    zoom: primary.zoom,
    pan: primary.pan,
    layout: primary.layout,
  });

  const base: Partial<Finding> = {
    ...(draft.findingId ? { id: draft.findingId } : {}),
    label,
    description,
    teachingPoints,
    landmark: draft.landmark?.trim() || undefined,
    reportGold,
    role: draft.role,
    authorContext,
    order,
    state: statePayload,
    marker: anchors[0].marker,
    studyInstanceUID: primary.studyInstanceUID,
    seriesInstanceUID: primary.seriesInstanceUID,
    sopInstanceUID: primary.sopInstanceUID,
    sopInstanceUIDs: Array.from(
      new Set(spots.map((s) => s.sopInstanceUID).filter((u): u is string => Boolean(u)))
    ),
    sliceIndex: primary.sliceIndex,
    windowWidth: primary.windowWidth,
    windowCenter: primary.windowCenter,
    anchors,
    ...(primary.studyInstanceUID && primary.seriesInstanceUID && primary.sopInstanceUID
      ? {
          anchor: {
            studyUID: primary.studyInstanceUID,
            seriesUID: primary.seriesInstanceUID,
            sopUID: primary.sopInstanceUID,
            frame: primary.frameNumber ?? 1,
            view: {
              ww: primary.windowWidth,
              wc: primary.windowCenter,
              zoom: primary.zoom,
              pan: primary.pan,
            },
          },
          anchorStatus: "resolved" as const,
        }
      : {}),
  };

  const { finding } = commitAnnotatedFinding(base, {
    sliceIndex: primary.sliceIndex,
    windowWidth: primary.windowWidth,
    windowCenter: primary.windowCenter,
    zoom: primary.zoom,
    pan: primary.pan,
    seriesInstanceUID: primary.seriesInstanceUID,
  });

  if (finding.track && primary.layout) {
    finding.track = {
      ...finding.track,
      start: { ...finding.track.start, layout: primary.layout },
    };
  }
  if (finding.teachingGuide && primary.layout) {
    finding.teachingGuide = {
      ...finding.teachingGuide,
      start: { ...finding.teachingGuide.start, layout: primary.layout },
    };
  }

  return finding;
}
