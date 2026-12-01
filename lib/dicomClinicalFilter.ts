// ============================================================================
// lib/dicomClinicalFilter.ts
//
// Strict diagnostic-imaging filter for teaching-case uploads & Drive imports.
// Automatically drops scanned paperwork, handwritten tech sheets, requisition
// forms, patient demographic cards, dose reports, color screen captures,
// Secondary Capture (SC/OT/DOC), Structured Reports, Encapsulated PDFs,
// BurnedInAnnotation=YES instances, and Ultrasound (when excluded).
// ============================================================================

import * as dicomParser from "dicom-parser";

export interface DiagnosticFilterOptions {
  /** Exclude Ultrasound (US) studies/instances (default: false for manual upload, true for Drive batch). */
  excludeUltrasound?: boolean;
}

export interface DiagnosticFilterResult {
  keep: boolean;
  reason?: string;
  modality?: string;
  sopClassUID?: string;
  seriesDescription?: string;
}

const EXCLUDED_MODALITIES = new Set([
  "OT",
  "SC",
  "DOC",
  "SR",
  "PR",
  "KO",
  "REG",
  "SEG",
  "AU",
  "ECG",
  "HD",
  "FID",
  "PLAN",
  "RTSTRUCT",
  "RTDOSE",
]);

const EXCLUDED_SOP_CLASS_PREFIXES = [
  "1.2.840.10008.5.1.4.1.1.7", // Secondary Capture (single & multi-frame — scanned sheets, screenshots)
  "1.2.840.10008.5.1.4.1.1.104.", // Encapsulated PDF / CDA / STL
  "1.2.840.10008.5.1.4.1.1.88.", // Structured Reports / Radiation Dose SR / Key Object Selection
  "1.2.840.10008.5.1.4.1.1.11.", // Presentation States
  "1.2.840.10008.5.1.4.1.1.66.", // Raw Data / Spatial Registration / Fiducials
];

const NON_DIAGNOSTIC_DESC_RE =
  /\b(?:dose\s*(?:report|info|sheet|summary|record)|radiation\s*dose|ctdi|dlp\s*report|patient\s*(?:protocol|info|data|id|card|chart|sheet|demographics?|history|consent|intake)|exam\s*(?:summary|protocol|sheet)|screen\s*save|screensave|capture\s*screen|requisition|req\s*sheet|tech(?:nologist)?\s*(?:sheet|note|notes|worksheet|form)|work\s*sheet|worksheet|handwrit|scanned\s*(?:doc|form|sheet|note|paper|order|req)|document|paperwork|consent\s*form|order\s*(?:form|sheet)|fax(?:ed)?|referral|intake\s*form|questionnaire|phoenix\s*zip|phoenixzip|structured\s*report|report\s*page|summary\s*sheet|label\s*sheet|billing|insurance|sticker|wristband|id\s*card)\b/i;

const NON_DIAGNOSTIC_IMAGE_TYPE_RE = /\b(?:SCREEN\s*SAVE|DOSE|SECONDARY\s*CAPTURE|SCAN\s*DOC|REQUISITION)\b/i;

/**
 * Inspect a DICOM Part-10 buffer and decide whether it is genuine diagnostic
 * radiological imaging (keep=true) or a scanned form / handwritten note /
 * dose report / Secondary Capture / color screenshot / non-pixel object (keep=false).
 */
export function filterDiagnosticDicom(
  bytes: Uint8Array,
  options: DiagnosticFilterOptions = {}
): DiagnosticFilterResult {
  let ds: dicomParser.DataSet;
  try {
    ds = dicomParser.parseDicom(bytes);
  } catch {
    return { keep: false, reason: "unparseable DICOM" };
  }

  const modality = (ds.string("x00080060") ?? "").trim().toUpperCase();
  const sopClassUID = (ds.string("x00080016") ?? "").trim();
  const seriesDescription = (ds.string("x0008103e") ?? "").trim();
  const protocolName = (ds.string("x00181030") ?? "").trim();
  const imageComments = (ds.string("x00204000") ?? "").trim();
  const imageType = (ds.string("x00080008") ?? "").trim();
  const burnedIn = (ds.string("x00280301") ?? "").trim().toUpperCase();
  const photometric = (ds.string("x00280004") ?? "").trim().toUpperCase();
  const samples = ds.elements.x00280002 ? ds.uint16("x00280002") : 1;
  const rows = ds.elements.x00280010 ? ds.uint16("x00280010") : 0;
  const cols = ds.elements.x00280011 ? ds.uint16("x00280011") : 0;

  // 1. Must contain actual pixel data
  if (!ds.elements.x7fe00010) {
    return { keep: false, reason: "non-image DICOM object (no pixel data)", modality, sopClassUID, seriesDescription };
  }

  // 2. Reject Ultrasound when excluded
  if (options.excludeUltrasound && (modality === "US" || sopClassUID.startsWith("1.2.840.10008.5.1.4.1.1.6.") || sopClassUID.startsWith("1.2.840.10008.5.1.4.1.1.3."))) {
    return { keep: false, reason: "ultrasound excluded", modality, sopClassUID, seriesDescription };
  }

  // 3. Reject Secondary Capture / Document / OT / SR / PR / PDF SOP classes & modalities
  if (EXCLUDED_MODALITIES.has(modality)) {
    return {
      keep: false,
      reason: `non-diagnostic modality (${modality} — scanned sheet, note, or report)`,
      modality,
      sopClassUID,
      seriesDescription,
    };
  }
  if (
    sopClassUID &&
    EXCLUDED_SOP_CLASS_PREFIXES.some(
      (prefix) => sopClassUID === prefix || sopClassUID.startsWith(prefix)
    )
  ) {
    return {
      keep: false,
      reason: "Secondary Capture or document scan (potential handwritten/patient sheet)",
      modality,
      sopClassUID,
      seriesDescription,
    };
  }

  // 4. Reject explicit BurnedInAnnotation=YES (risk of burned-in patient ID / handwritten labels)
  if (burnedIn === "YES") {
    return {
      keep: false,
      reason: "burned-in annotation flag set (potential patient identifier on image)",
      modality,
      sopClassUID,
      seriesDescription,
    };
  }

  // 5. Reject color images (RGB / YBR / PALETTE COLOR) — standard CT/MR/XR are grayscale monochrome;
  //    color images in PACS studies are almost always scanned forms, 3D screenshots with patient banners, or dose maps.
  if (
    (typeof samples === "number" && samples > 1) ||
    (photometric && photometric !== "MONOCHROME1" && photometric !== "MONOCHROME2")
  ) {
    return {
      keep: false,
      reason: `color/non-monochrome image (${photometric || `${samples} samples`} — likely scanned document or screen capture)`,
      modality,
      sopClassUID,
      seriesDescription,
    };
  }

  // 6. Reject non-diagnostic series descriptions / protocol names / image types
  const combinedDesc = `${seriesDescription} ${protocolName} ${imageComments}`.trim();
  if (combinedDesc && NON_DIAGNOSTIC_DESC_RE.test(combinedDesc)) {
    return {
      keep: false,
      reason: `non-diagnostic document or protocol sheet ("${seriesDescription || protocolName}")`,
      modality,
      sopClassUID,
      seriesDescription,
    };
  }
  if (imageType && NON_DIAGNOSTIC_IMAGE_TYPE_RE.test(imageType)) {
    return {
      keep: false,
      reason: `non-diagnostic image type (${imageType})`,
      modality,
      sopClassUID,
      seriesDescription,
    };
  }

  // 7. Reject tiny icons/thumbnails
  if ((rows ?? 0) < 32 || (cols ?? 0) < 32) {
    return {
      keep: false,
      reason: "image dimensions too small for diagnostic study",
      modality,
      sopClassUID,
      seriesDescription,
    };
  }

  return { keep: true, modality, sopClassUID, seriesDescription };
}
