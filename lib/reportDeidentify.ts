// ============================================================================
// lib/reportDeidentify.ts
//
// Deterministic, zero-LLM PHI scrubber for clinical radiology reports imported
// into FlowRad Learn teaching cases. Strips administrative headers, physician
// signatures, dates, phone numbers, MRNs, accession numbers, and DICOM-style
// patient names while preserving CLINICAL HISTORY, TECHNIQUE, FINDINGS, and
// IMPRESSION for the Report-First Interactive Finding Grounder.
// ============================================================================

import { assertNoPhi } from "./phiGuard";

export interface ReportDeidOptions {
  /** Known accession number(s) to scrub verbatim if present in prose. */
  accessionNumbers?: string[];
  /** Known study/patient IDs to scrub verbatim if present in prose. */
  extraIdentifiers?: string[];
}

export interface ReportDeidResult {
  text: string;
  removedCount: number;
  passedPhiGuard: boolean;
}

const DROP_LINE_PATTERNS: RegExp[] = [
  /^\s*(?:patient\s*(?:name|id|dob|birth\s*date|address|phone|mrn)|mrn|medical\s*record(?:\s*number)?|dob|date\s*of\s*birth)\s*[:=#]/i,
  /^\s*(?:accession(?:\s*(?:no|num|number|#))?|order(?:\s*(?:no|num|number|#))?|exam\s*id|study\s*id|visit\s*#?)\s*[:=#]/i,
  /^\s*(?:exam\s*date|study\s*date|report\s*date|dictation\s*date|service\s*date|date\s*of\s*(?:exam|service|study))\s*[:=#]/i,
  /^\s*(?:referring|ordering|attending|performing|reading|interpreting|signing)\s*(?:physician|doctor|provider|clinician|md|radiologist)?\s*[:=#]/i,
  /^\s*(?:electronically\s+signed|signed\s+by|dictated\s+by|transcribed\s+by|verified\s+by|approved\s+by|finalized\s+by|interpreted\s+by|read\s+by|radiologist)\s*[:=#]/i,
  /^\s*(?:facility|institution|hospital|clinic|site|location|department\s+address|phone|fax)\s*[:=#]/i,
  /^\s*(?:electronically\s+signed|report\s+signed|dictated|verified)\b.*\b(?:m\.?d\.?|d\.?o\.?|m\.?b\.?b\.?s\.?|f\.?r\.?c\.?r\.?|gmt|utc|est|pst|cst|mst)\b/i,
  /^\s*critical\s+(?:results?|findings?)\s+(?:were\s+)?(?:communicated|called|discussed|relayed)\b/i,
];

const INLINE_SCRUB_RULES: Array<[RegExp, string]> = [
  // DICOM-formatted names (LAST^FIRST or LAST^FIRST^MIDDLE)
  [/\b(?!SYNTHETIC\^TEST\b)[A-Z][A-Z'-]{1,24}\^[A-Z][A-Z'-]{1,24}(?:\^[A-Z][A-Z'-]{0,24})?\b/g, ""],
  // Inline "Dr. First Last" / "Doctor First Last"
  [/\b(?:Dr\.?|Doctor)\s+[A-Z][a-z]+(?:\s+[A-Z]\.?)?(?:\s+[A-Z][a-z'-]+){0,2}\b/g, "the clinician"],
  // Inline credentialed names like "WINSTON D. IRVING, M.D." or "John Smith, MD"
  [/\b[A-Z][A-Za-z'-]+(?:\s+[A-Z]\.?)?\s+[A-Z][A-Za-z'-]+,\s*(?:M\.?D\.?|D\.?O\.?|P\.?A\.?-?C?|N\.?P\.?|M\.?B\.?B\.?S\.?|F\.?R\.?C\.?R\.?)\b/g, "[Clinician]"],
  // Explicit dates: Month DD, YYYY or DD Month YYYY
  [/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b/gi, "[date]"],
  [/\b\d{1,2}\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{4}\b/gi, "[date]"],
  // Numeric dates: MM/DD/YYYY, MM-DD-YYYY, YYYY-MM-DD, MM/DD/YY
  [/\b\d{4}-\d{1,2}-\d{1,2}\b/g, "[date]"],
  [/\b(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])[/-](?:19|20)?\d{2}\b/g, "[date]"],
  // Timestamps like "11:23:15 AM GMT" or "at 14:30"
  [/\b(?:at\s+)?\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?(?:\s*(?:GMT|UTC|EST|EDT|CST|CDT|MST|MDT|PST|PDT|IST))?\b/gi, ""],
  // Phone / fax numbers
  [/\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/g, "[phone]"],
  // Email addresses
  [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email]"],
  // SSN-like numbers
  [/\b\d{3}-\d{2}-\d{4}\b/g, "[id]"],
  // Inline labeled identifiers ("MRN: 12345", "Accession # ABC123", "Patient Name: ...")
  [/\b(?:patient\s*(?:name|id|birth\s*date)|mrn|accession(?:\s*number)?|referring\s*physician)\s*[:=#]\s*[^\n,;]+/gi, ""],
];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Scrub patient, physician, accession, and date identifiers from a radiology
 * report while preserving structured clinical headings and findings.
 */
export function deidentifyReportText(
  raw: string,
  options: ReportDeidOptions = {}
): ReportDeidResult {
  if (!raw || !raw.trim()) {
    return { text: "", removedCount: 0, passedPhiGuard: true };
  }

  let removedCount = 0;
  let working = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  // 1. Scrub known accession numbers and explicit identifiers verbatim first.
  const explicitIds = [
    ...(options.accessionNumbers ?? []),
    ...(options.extraIdentifiers ?? []),
  ]
    .map((x) => x.trim())
    .filter((x) => x.length >= 4);

  for (const id of explicitIds) {
    const rx = new RegExp(escapeRegex(id), "gi");
    working = working.replace(rx, () => {
      removedCount += 1;
      return "";
    });
  }

  // 2. Drop administrative / signature / critical-result communication lines.
  const keptLines: string[] = [];
  for (const line of working.split("\n")) {
    if (DROP_LINE_PATTERNS.some((rx) => rx.test(line))) {
      removedCount += 1;
      continue;
    }
    keptLines.push(line);
  }
  working = keptLines.join("\n");

  // 3. Apply inline scrub rules.
  for (const [rx, replacement] of INLINE_SCRUB_RULES) {
    working = working.replace(rx, () => {
      removedCount += 1;
      return replacement;
    });
  }

  // 4. Clean up dangling boilerplate & excessive blank lines.
  working = working
    .replace(/\bon\s+\[date\]\s*/gi, "")
    .replace(/\bdated\s+\[date\]/gi, "from prior exam")
    .replace(/\[date\]/g, "prior")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // 5. Verify against the platform's strict PHI guard.
  let passedPhiGuard = true;
  try {
    assertNoPhi(working);
  } catch {
    passedPhiGuard = false;
  }

  return { text: working, removedCount, passedPhiGuard };
}
