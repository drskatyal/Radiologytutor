// Staged-study model used by the create-case flow (CreateCaseFlow). A "staged
// study" is one DICOM study assembled
// from one or more upload batches: grouped by StudyInstanceUID and SeriesInstance
// UID so re-uploading the same study/series accumulates instead of duplicating.

import type { SeriesOption } from "./SeriesPicker";
import type { StudyRole, UploadResult } from "@/components/admin/types";

export type PixelPhiRiskReason = "US" | "SC" | "BurnedInAnnotation";

export interface PixelPhiProbe {
  modality?: string;
  burnedInAnnotation?: string;
  sopClassUID?: string;
  imageType?: string;
  seriesDescription?: string;
}

/**
 * Identify modalities/SOP classes/tags with high risk of burned-in pixel PHI
 * that automated header scrubbing cannot remove.
 */
export function detectPixelPhiRisk(input: PixelPhiProbe): PixelPhiRiskReason[] {
  const reasons: PixelPhiRiskReason[] = [];
  const modality = input.modality?.trim().toUpperCase();
  const burned = input.burnedInAnnotation?.trim().toUpperCase();
  const sopClass = input.sopClassUID?.trim();
  const imageType = input.imageType?.trim().toUpperCase() ?? "";

  if (modality === "US") reasons.push("US");
  if (
    modality === "SC" ||
    sopClass?.startsWith("1.2.840.10008.5.1.4.1.1.7") ||
    /(?:^|\\)SECONDARY(?:\\|$)/.test(imageType)
  ) {
    reasons.push("SC");
  }
  if (burned === "YES") reasons.push("BurnedInAnnotation");
  return reasons;
}

export type UploadSeriesWithRisk = UploadResult["series"][number] & {
  burnedInAnnotation?: string;
  sopClassUID?: string;
  imageType?: string;
};

export type UploadResultWithPhi = UploadResult & {
  pixelPhiConfirmed?: boolean;
  series: UploadSeriesWithRisk[];
};

/** One uploaded study staged for the case (grouped from upload result[s]). */
export interface StagedStudy {
  key: string;
  studyInstanceUID: string;
  description: string;
  modality?: string;
  studyDate?: string;
  orthancStudyId?: string;
  series: SeriesOption[];
  /** Series UIDs the case uses (first = primary). */
  selected: string[];
  primary?: string;
  role: StudyRole;
  /** Series UID -> burned-in pixel PHI risk reasons ("US" | "SC" | "BurnedInAnnotation"). */
  flaggedSeries?: Record<string, PixelPhiRiskReason[]>;
  /** Explicit teacher confirmation that flagged pixel-PHI series contain no burned-in PHI. */
  pixelPhiConfirmed?: boolean;
}

export function studyRequiresPixelPhiConfirmation(study: StagedStudy): boolean {
  return Boolean(study.flaggedSeries && Object.keys(study.flaggedSeries).length > 0 && !study.pixelPhiConfirmed);
}

export function confirmStudyPixelPhi(
  studies: StagedStudy[],
  key: string,
  confirmed: boolean
): StagedStudy[] {
  return studies.map((s) => (s.key === key ? { ...s, pixelPhiConfirmed: confirmed } : s));
}

/**
 * Merge an upload result (one batch) into the staged-studies list, grouping by
 * StudyInstanceUID and by SeriesInstanceUID so multiple batches of the SAME
 * study/series accumulate instead of duplicating. Returns the next list plus the
 * first newly-seen study (for metadata auto-fill).
 */
export function mergeUpload(
  prev: StagedStudy[],
  result: UploadResult | UploadResultWithPhi
): { next: StagedStudy[]; firstNewStudy?: StagedStudy } {
  const confirmedInBatch = (result as UploadResultWithPhi).pixelPhiConfirmed === true;
  // Copy the series objects too: counts are added in place below, and React
  // may run a state updater twice (StrictMode), which double-counted batches.
  const next = prev.map((s) => ({
    ...s,
    series: s.series.map((x) => ({ ...x })),
    selected: [...s.selected],
    ...(s.flaggedSeries ? { flaggedSeries: { ...s.flaggedSeries } } : {}),
  }));
  const byUid = new Map(next.map((s) => [s.studyInstanceUID, s]));
  let firstNewStudy: StagedStudy | undefined;

  for (const s of result.series as UploadSeriesWithRisk[]) {
    let study = byUid.get(s.studyInstanceUID);
    if (!study) {
      study = {
        key: s.studyInstanceUID,
        studyInstanceUID: s.studyInstanceUID,
        description: s.studyDescription || "Uploaded study",
        modality: s.modality,
        studyDate: s.studyDate,
        orthancStudyId: s.orthancStudyId,
        series: [],
        selected: [],
        // First study uploaded is "current"; later ones default to "prior".
        role: next.length === 0 ? "current" : "prior",
      };
      byUid.set(s.studyInstanceUID, study);
      next.push(study);
      if (!firstNewStudy) firstNewStudy = study;
    }
    if (!study.orthancStudyId && s.orthancStudyId) study.orthancStudyId = s.orthancStudyId;
    if (!study.modality && s.modality) study.modality = s.modality;
    if (!study.studyDate && s.studyDate) study.studyDate = s.studyDate;

    const reasons = detectPixelPhiRisk({
      modality: s.modality,
      burnedInAnnotation: s.burnedInAnnotation,
      sopClassUID: s.sopClassUID,
      imageType: s.imageType,
      seriesDescription: s.seriesDescription,
    });
    if (reasons.length > 0) {
      const merged = new Set([...(study.flaggedSeries?.[s.seriesInstanceUID] ?? []), ...reasons]);
      study.flaggedSeries = { ...(study.flaggedSeries ?? {}), [s.seriesInstanceUID]: [...merged] };
      if (!confirmedInBatch) study.pixelPhiConfirmed = false;
      else if (study.pixelPhiConfirmed !== false) study.pixelPhiConfirmed = true;
    }

    const existing = study.series.find((x) => x.seriesInstanceUID === s.seriesInstanceUID);
    if (existing) {
      existing.instanceCount = (existing.instanceCount ?? 0) + s.instances;
      if (!existing.modality && s.modality) existing.modality = s.modality;
      if (!existing.firstInstanceUID && s.firstInstanceUID)
        existing.firstInstanceUID = s.firstInstanceUID;
    } else {
      study.series.push({
        seriesInstanceUID: s.seriesInstanceUID,
        label:
          s.seriesDescription ||
          s.studyDescription ||
          `Series …${s.seriesInstanceUID.slice(-6)}`,
        modality: s.modality,
        instanceCount: s.instances,
        studyInstanceUID: s.studyInstanceUID,
        firstInstanceUID: s.firstInstanceUID,
      });
      const isSecondaryRisk = reasons.includes("SC") || reasons.includes("BurnedInAnnotation");
      const hasUnflagged = study.series.some(
        (opt) => opt.seriesInstanceUID !== s.seriesInstanceUID && !study!.flaggedSeries?.[opt.seriesInstanceUID]
      );
      if (!isSecondaryRisk || !hasUnflagged) {
        study.selected.push(s.seriesInstanceUID);
      }
    }
  }

  // Prefer a non-flagged series as primary; drop auto-selected SC/BurnedInAnnotation when clean series exist.
  for (const study of next) {
    const cleanSelected = study.selected.filter((uid) => !study.flaggedSeries?.[uid]?.length);
    if (cleanSelected.length > 0) {
      study.selected = study.selected.filter(
        (uid) =>
          !study.flaggedSeries?.[uid]?.includes("SC") &&
          !study.flaggedSeries?.[uid]?.includes("BurnedInAnnotation")
      );
    }
    if (
      (!study.primary || study.flaggedSeries?.[study.primary]?.length) &&
      cleanSelected.length > 0
    ) {
      study.primary = cleanSelected[0];
    } else if (!study.primary && study.series[0]) {
      study.primary = study.series[0].seriesInstanceUID;
    }
  }
  return { next, firstNewStudy };
}

/** Total uploaded images across every staged study. */
export function totalStagedImages(studies: StagedStudy[]): number {
  return studies.reduce(
    (n, s) => n + s.series.reduce((m, x) => m + (x.instanceCount ?? 0), 0),
    0
  );
}

/** Build the API study payload from staged studies (primary series first). */
export function toStudyPayload(studies: StagedStudy[]) {
  if (studies.some(studyRequiresPixelPhiConfirmation)) {
    throw new Error(
      "Confirm burned-in pixel PHI review for US, SC, or BurnedInAnnotation series before staging."
    );
  }
  return studies.map((s) => {
    const ordered = s.primary
      ? [s.primary, ...s.selected.filter((u) => u !== s.primary)]
      : s.selected;
    return {
      studyInstanceUID: s.studyInstanceUID,
      seriesInstanceUIDs: s.series.map((x) => x.seriesInstanceUID),
      description: s.description,
      modality: s.modality,
      studyDate: s.studyDate,
      orthancStudyId: s.orthancStudyId,
      caseSeriesInstanceUIDs: ordered,
      role: s.role,
    };
  });
}
