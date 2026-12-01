/**
 * Clinical Report-Driven Auto-Annotator (V1 Browser PACS Driver)
 *
 * Deterministically parses a case's de-identified radiology report into
 * structured Findings complete with:
 *   - Finding-specific CT Window/Level presets (Lung, Bone, Brain, Subdural,
 *     Angio, Abdomen, Soft Tissue — while preserving DICOM VOI LUT on MR/XR)
 *   - In-bounds seriesInstanceUID & sliceIndex based on actual uploaded slices
 *   - Smooth zoom level (lean-in 1.35x on focal findings, 1.1x on regional)
 *   - Radiologic-orientation anatomical region hint (patient Right = viewer Left)
 *   - Full `anchors`, `track`, and `teachingGuide` (via `compileGroundedFinding`)
 *     so the AI Tutor and Guided Walkthrough can immediately drive Cornerstone3D
 *     while allowing the radiologist to refine exact pixel coordinates in Studio.
 */

import {
  compileGroundedFinding,
  parseRadiologyReport,
  type GroundedSpot,
  type ReportFindingDraft,
} from "./reportParser";
import type { Case, Finding } from "./types";

export interface AutoAnnotateStudyRef {
  studyInstanceUID?: string;
  seriesInstanceUID?: string;
  seriesInstanceUIDs?: string[];
  role?: string;
}

export interface AutoAnnotateCaseInput {
  id: string;
  modality: string;
  system?: string;
  primaryDiagnosis?: string;
  rawReport?: string;
  clinicalHistory?: string;
  technique?: string;
  studyRefs?: AutoAnnotateStudyRef[];
}

export interface ClinicalWindowPreset {
  name: string;
  ww: number;
  wc: number;
}

export function selectCtWindowForText(
  text: string,
  system?: string
): ClinicalWindowPreset {
  const t = text.toLowerCase();
  const sys = (system ?? "").toLowerCase();

  // Lung & airway / pleural / lines in chest
  if (
    /\b(pneumothorax|pneumomediastinum|emphysema|bullae|pulmonary\s+nodule|lung\s+nodule|ground[\s-]*glass|ggo|consolidation|airspace|atelectasis|interstitial|bronchiectasis|honeycombing|cavitary|airway|trachea|carina|endotracheal|et\s+tube|chest\s+tube|pigtail|lung\s+parenchyma|lungs?\s+are|pulmonary\s+edema|infiltrate)\b/.test(
      t
    )
  ) {
    return { name: "Lung", ww: 1500, wc: -600 };
  }

  // Subdural / epidural / SAH blood window
  if (/\b(subdural|epidural|subarachnoid|extra[\s-]*axial\s+hemorrhage|sah)\b/.test(t)) {
    return { name: "Subdural", ww: 200, wc: 75 };
  }

  // Brain parenchyma / stroke / neuro
  if (
    /\b(hemorrhage|hematoma|infarct|ischemi|ventricle|hydrocephalus|midline\s+shift|herniation|cistern|parenchyma|cortex|cerebell|brainstem|basal\s+ganglia|sulci|gyri|gray[\s-]*white|glioma|meningioma|intracranial)\b/.test(
      t
    ) ||
    sys === "neuro"
  ) {
    if (/\b(calvari|skull|fracture|sinus|mastoid|temporal\s+bone|orbit|sella|clivus)\b/.test(t)) {
      return { name: "Bone", ww: 2500, wc: 500 };
    }
    return { name: "Brain", ww: 80, wc: 40 };
  }

  // Bone / fracture / spine / MSK / hardware
  if (
    /\b(fracture|dislocation|subluxation|vertebr|spine|spinal|pedicle|lamina|facet|disc|spondyl|lytic|sclerotic|osseous|bone|cortical|periosteal|osteo|rib|clavicle|scapula|humerus|femur|pelvic\s+ring|sacrum|acetabulum|hardware|screw|plate|rod|prosthes|calcif|sinus|mastoid|calvari)\b/.test(
      t
    ) ||
    sys === "msk"
  ) {
    return { name: "Bone", ww: 2000, wc: 400 };
  }

  // Vascular / CTA / contrast vessels / stents
  if (
    /\b(aorta|aortic|dissection|aneurysm|endoleak|stent[\s-]*graft|pulmonary\s+embol|saddle\s+embol|carotid|artery|arterial|ivc\s+filter|venous\s+thromb|dvt|angiogram|vascular\s+stent|pseudoaneurysm|avm|fistula)\b/.test(
      t
    ) ||
    sys === "vascular"
  ) {
    return { name: "Angio", ww: 700, wc: 200 };
  }

  // Abdomen & Pelvis organs
  if (
    /\b(liver|hepatic|spleen|splenic|kidney|renal|hydronephrosis|nephrolith|calculus|stone|pancrea|gallbladder|cholecyst|biliary|bowel|colon|appendix|appendic|diverticul|ascites|abscess|retroperiton|adrenal|bladder|uterus|ovary|prostate|mesenter|periton)\b/.test(
      t
    ) ||
    sys === "abdomen" ||
    sys === "gi" ||
    sys === "gu"
  ) {
    return { name: "Abdomen", ww: 400, wc: 50 };
  }

  // Default chest / neck / soft tissue
  return { name: "Soft Tissue", ww: 350, wc: 50 };
}

/**
 * Estimate an anatomical region hint in normalized [0, 1] viewport coordinates
 * following standard radiologic orientation (patient's RIGHT = viewer's LEFT).
 */
export function estimateAnatomicalRegion(
  text: string,
  modality: string,
  index: number
): { x_pct: number; y_pct: number; sliceFrac: number; zoom: number } {
  const t = text.toLowerCase();

  // Horizontal (radiologic orientation: Right side of patient is Left side of image)
  let x = 0.5;
  const mentionsRight = /\b(right|rt\b|rll|rul|rml|ruq|rlq|right[\s-]*sided)\b/.test(t);
  const mentionsLeft = /\b(left|lt\b|lll|lul|luq|llq|left[\s-]*sided)\b/.test(t);
  if (mentionsRight && !mentionsLeft) {
    x = 0.34;
  } else if (mentionsLeft && !mentionsRight) {
    x = 0.66;
  } else if (/\b(liver|hepatic|gallbladder|appendix|cecum|ivc|svc|azygos)\b/.test(t)) {
    x = 0.35;
  } else if (/\b(spleen|splenic|stomach|gastric|descending\s+aorta|sigmoid|cardiac\s+apex|heart)\b/.test(t)) {
    x = 0.63;
  } else {
    // Slight gentle stagger around center so markers never stack identically
    const offsets = [0, -0.06, 0.06, -0.04, 0.04];
    x = 0.5 + offsets[index % offsets.length];
  }

  // Vertical & slice fraction
  let y = 0.5;
  let sliceFrac = 0.5;
  if (/\b(apex|apical|upper\s+lobe|rul|lul|superior|cranial|vertex|high|cervical|clavicle|trachea|carina|aortic\s+arch|ruq|luq|dome|subdiaphragmatic)\b/.test(t)) {
    y = 0.34;
    sliceFrac = 0.28;
  } else if (/\b(base|basilar|lower\s+lobe|rll|lll|inferior|caudal|pelvis|pelvic|bladder|rectum|rlq|llq|sacrum|acetabulum|costophrenic|diaphragm|lumbar)\b/.test(t)) {
    y = 0.66;
    sliceFrac = 0.72;
  } else if (/\b(hilum|hilar|mediastin|heart|cardiac|pericard|mid[\s-]*lung|middle\s+lobe|rml|pancrea|renal|kidney|aorta|midline|ventricle)\b/.test(t)) {
    y = 0.5;
    sliceFrac = 0.48;
  } else {
    const fracs = [0.5, 0.38, 0.62, 0.3, 0.7, 0.45, 0.55];
    sliceFrac = fracs[index % fracs.length];
    const ys = [0.48, 0.42, 0.56, 0.38, 0.62];
    y = ys[index % ys.length];
  }

  // Zoom: lean in gently on focal findings, stay wider on global / overview
  const isFocal =
    /\b(nodule|mass|lesion|fracture|tip|catheter|tube|stent|filter|aneurysm|dissection|stenosis|thromb|embol|calculus|stone|tear|cyst|abscess|hemorrhage|hematoma|infarct|calcif|tumor|carcinoma|metastas|malposition|coiled|displaced|pneumothorax)\b/.test(
      t
    );
  const zoom = modality === "CR" || modality === "DX" ? (isFocal ? 1.25 : 1.05) : isFocal ? 1.35 : 1.12;

  return {
    x_pct: Number(Math.max(0.15, Math.min(0.85, x)).toFixed(3)),
    y_pct: Number(Math.max(0.15, Math.min(0.85, y)).toFixed(3)),
    sliceFrac,
    zoom,
  };
}

export interface AutoAnnotateContext {
  studyInstanceUID?: string;
  seriesInstanceUID?: string;
  sliceCount?: number;
  maxFindings?: number;
}

const AI_PRESET_MARKER_TAG = "Auto-configured from report";

export function hasManualAnnotations(record: Partial<Case> & { findings?: Finding[] }): boolean {
  const existing = record.findings ?? [];
  if (existing.length === 0) return false;
  return existing.some((f) => {
    const anchors = f.anchors ?? [];
    if (anchors.length === 0) return false;
    return anchors.some((a) => !(a.note ?? "").includes(AI_PRESET_MARKER_TAG));
  });
}

/**
 * Parse the case's de-identified `rawReport` into compiled `Finding[]` ready
 * to drive the Cornerstone3D browser PACS (WW/WL, zoom, slice, teaching guide)
 * while staying 100% editable in Studio's Report & Pin workspace.
 */
export function buildReportAutoAnnotations(
  record: AutoAnnotateCaseInput,
  ctx: AutoAnnotateContext = {}
): {
  findings: Finding[];
  clinicalHistory?: string;
  technique?: string;
  primaryDiagnosis?: string;
} {
  const rawReport = (record.rawReport ?? "").trim();
  const parsed = parseRadiologyReport(rawReport);

  const studyUID =
    ctx.studyInstanceUID ||
    record.studyRefs?.[0]?.studyInstanceUID ||
    undefined;
  const seriesUID =
    ctx.seriesInstanceUID ||
    record.studyRefs?.[0]?.seriesInstanceUID ||
    record.studyRefs?.[0]?.seriesInstanceUIDs?.[0] ||
    undefined;
  const slices = Math.max(1, ctx.sliceCount ?? 1);
  const isCt = (record.modality ?? "").toUpperCase() === "CT";
  const maxFindings = ctx.maxFindings ?? 7;

  // Prioritize key findings -> secondary -> up to 1 incidental -> up to 1 pertinent negative
  const keys = parsed.findings.filter((f) => f.role === "key");
  const secondaries = parsed.findings.filter((f) => f.role === "secondary");
  const incidentals = parsed.findings.filter((f) => f.role === "incidental").slice(0, 1);
  const negatives = parsed.findings.filter((f) => f.role === "pertinent_negative").slice(0, 1);

  let selected: ReportFindingDraft[] = [...keys, ...secondaries, ...incidentals, ...negatives].slice(
    0,
    maxFindings
  );

  // Fallback: if report had no structured finding sentences, create a primary diagnostic finding card
  if (selected.length === 0) {
    const diag = (record.primaryDiagnosis || parsed.primaryDiagnosis || "Primary teaching finding").trim();
    selected = [
      {
        id: `${record.id}_f0`,
        label: diag.slice(0, 78),
        reportLine: parsed.impressionLines[0] || diag,
        authorContext: `Focus on the classic ${record.modality} imaging features of ${diag}.`,
        teachingPoints: [parsed.impressionLines[0] || diag],
        role: "key",
        spots: [],
        included: true,
      },
    ];
  }

  const compiled: Finding[] = selected.map((draft, idx) => {
    const combinedText = `${draft.label} ${draft.reportLine} ${record.primaryDiagnosis ?? ""}`;
    const region = estimateAnatomicalRegion(combinedText, record.modality, idx);
    const sliceIndex =
      slices <= 1 ? 0 : Math.max(0, Math.min(slices - 1, Math.round(region.sliceFrac * (slices - 1))));
    const ctWin = isCt ? selectCtWindowForText(combinedText, record.system) : null;

    const spot: GroundedSpot = {
      id: `${record.id}_spot_${idx}`,
      studyInstanceUID: studyUID,
      seriesInstanceUID: seriesUID,
      sliceIndex,
      marker: {
        x_pct: region.x_pct,
        y_pct: region.y_pct,
        shape: "circle",
      },
      ...(ctWin ? { windowWidth: ctWin.ww, windowCenter: ctWin.wc } : {}),
      zoom: region.zoom,
      pan: [0, 0],
      layout: "1x1",
      activePane: 0,
      note: ctWin
        ? `${AI_PRESET_MARKER_TAG} (${ctWin.name} WW ${ctWin.ww}/WL ${ctWin.wc}, ${region.zoom.toFixed(2)}×)`
        : `${AI_PRESET_MARKER_TAG} (DICOM VOI LUT, ${region.zoom.toFixed(2)}×)`,
    };

    const hydratedDraft: ReportFindingDraft = {
      ...draft,
      findingId: `${record.id}_f_${idx + 1}`,
      spots: [spot],
      included: true,
    };

    const built = compileGroundedFinding(hydratedDraft, idx);
    return {
      ...built,
      id: `${record.id}_f_${idx + 1}`,
      label: built.label || draft.label,
      description: built.description || draft.reportLine || draft.label,
      state: built.state || "{}",
      order: idx,
    } as Finding;
  });

  return {
    findings: compiled,
    clinicalHistory: record.clinicalHistory || parsed.clinicalHistory,
    technique: record.technique || parsed.technique,
    primaryDiagnosis: record.primaryDiagnosis || parsed.primaryDiagnosis,
  };
}
