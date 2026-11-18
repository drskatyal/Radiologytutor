// Small formatting helpers for the admin console.

import type { CaseStatus } from "./types";

const STUDY_DATE_FMT = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

const UPDATED_DATE_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

/** Format a DICOM "YYYYMMDD" or ISO date for display; passthrough otherwise. */
export function formatStudyDate(date?: string): string {
  if (!date) return "Undated";
  const dicom = /^(\d{4})(\d{2})(\d{2})$/.exec(date);
  if (dicom) return `${dicom[1]}-${dicom[2]}-${dicom[3]}`;
  const d = new Date(date);
  if (!Number.isNaN(d.getTime())) {
    return STUDY_DATE_FMT.format(d);
  }
  return date;
}

/** Deterministic UTC date label so SSR and client never diverge. */
export function formatUpdated(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return UPDATED_DATE_FMT.format(d);
}

export const STATUS_BADGE: Record<CaseStatus, "success" | "neutral"> = {
  published: "success",
  draft: "neutral",
};
