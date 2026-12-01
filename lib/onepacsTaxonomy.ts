// ============================================================================
// lib/onepacsTaxonomy.ts
//
// Deterministic mapping between OnePacs Google Drive teaching bank metadata
// (Modality_Group, System_Module/Subspecialty, Difficulty, Pathology_Category)
// and FlowRad Learn's canonical catalog taxonomy (Modality, BodySystem,
// Difficulty, specialty, tags). Strictly excludes Ultrasound (US).
// ============================================================================

import type { BodySystem, Difficulty } from "./types";

export type Modality = "CT" | "MR" | "CR" | "DX" | "PT";

export function isUltrasoundRecord(input: {
  modality?: string;
  modalityGroup?: string;
  collection?: string;
  folderPath?: string;
}): boolean {
  const fields = [
    input.modality ?? "",
    input.modalityGroup ?? "",
    input.collection ?? "",
    input.folderPath ?? "",
  ]
    .join(" ")
    .toUpperCase();
  if (/\b(?:US|ULTRASOUND|SONOGRAM|DOPPLER\s+US)\b/.test(fields)) return true;
  if (/US_TEACHING|US_NORMAL|US_ATLAS/i.test(fields)) return true;
  return false;
}

export function normalizeOnePacsModality(raw?: string): Modality {
  const upper = (raw ?? "").toUpperCase();
  const tokens = upper.split(/[\\/,;\s]+/).filter(Boolean);
  if (tokens.includes("MR") || tokens.includes("MRI") || tokens.includes("MRA")) return "MR";
  if (tokens.includes("CT") || tokens.includes("CTA")) return "CT";
  if (
    tokens.includes("XR") ||
    tokens.includes("CR") ||
    tokens.includes("DX") ||
    tokens.includes("XRAY") ||
    tokens.includes("X-RAY")
  ) {
    return "CR";
  }
  if (tokens.includes("PT") || tokens.includes("PET")) return "PT";
  return "CT";
}

export function normalizeOnePacsDifficulty(raw?: string): Difficulty {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "easy" || s === "beginner" || s === "basic" || s === "foundational") {
    return "beginner";
  }
  if (s === "hard" || s === "advanced" || s === "expert" || s === "rare" || s === "zebra") {
    return "advanced";
  }
  return "intermediate";
}

export function normalizeOnePacsSystem(
  rawSystem?: string,
  diagnosis?: string,
  studyDescription?: string
): BodySystem {
  const hay = `${rawSystem ?? ""} ${diagnosis ?? ""} ${studyDescription ?? ""}`.toLowerCase();
  if (/\b(?:brain|neuro|spine|cervical|thoracic\s+spine|lumbar|stroke|glioma|meningioma|herniation|syrinx|cord|cauda|chiari|dandy|sclerosis|pituitary|aneurysm|subdural|epidural|subarachnoid|cvst)\b/.test(hay)) {
    return "Neuro";
  }
  if (/\b(?:head\s*&\s*neck|sinus|orbit|parotid|sial|temporal\s+bone|cholesteatoma|neck\s+cyst|retropharyngeal|peritonsillar|tmj|mastoid|larynx|pharynx|thyroid)\b/.test(hay)) {
    return "Head & Neck";
  }
  if (/\b(?:cardiac|heart|pericard|myocard|coronary|tamponade|lvad|pacemaker)\b/.test(hay)) {
    return "Cardiac";
  }
  if (/\b(?:vascular|aort|carotid|dissection|embol|endoleak|ivc\s+filter|nutcracker|may-thurner|cta\s+runoff)\b/.test(hay)) {
    return "Vascular";
  }
  if (/\b(?:chest|lung|pulmonary|pleura|pneumothorax|mediastin|bronchiect|pneumonia|empyema|tuberculosis|sarcoid|boerhaave|et\s+tube|chest\s+tube|breast)\b/.test(hay)) {
    return "Chest";
  }
  if (/\b(?:renal|kidney|ureter|bladder|prostate|ovarian|uter|pelvis|gyn|endometri|adenomyosis|hydrosalpinx|pyelonephritis|bosniak|pi-rads|horseshoe)\b/.test(hay)) {
    return "GU";
  }
  if (/\b(?:msk|bone|joint|knee|shoulder|hip|ankle|wrist|hand|elbow|foot|menisc|acl|rotator|labral|fracture|osteomyelitis|sarcoma|avn|osteonecrosis|arthritis|tendon|ligament|skeletal)\b/.test(hay)) {
    return "MSK";
  }
  if (/\b(?:pediatric|paediatric|child|infant|neonat)\b/.test(hay)) {
    return "Paediatric";
  }
  return "Abdominal";
}

export function normalizeOnePacsSpecialty(system: BodySystem, collection?: string): string {
  if (collection === "Lines_and_Tubes") return "Emergency & Critical Care";
  if (collection === "Anatomical_Variants") return "Anatomical Variants";
  if (collection === "Rare_25_Quiz_Lecture") return "Rare 25 Board Quiz";
  switch (system) {
    case "Neuro":
      return "Neuroradiology";
    case "Chest":
      return "Thoracic Radiology";
    case "Abdominal":
      return "Abdominal Imaging";
    case "MSK":
      return "Musculoskeletal";
    case "GU":
      return "Genitourinary & Pelvis";
    case "Head & Neck":
      return "Head & Neck";
    case "Cardiac":
      return "Cardiothoracic";
    case "Vascular":
      return "Vascular & Interventional";
    case "Paediatric":
      return "Pediatric Radiology";
  }
}

export function modalityDisplayLabel(modality: Modality): string {
  switch (modality) {
    case "CT":
      return "CT";
    case "MR":
      return "MRI";
    case "CR":
    case "DX":
      return "X-Ray";
    case "PT":
      return "PET";
    default:
      return modality;
  }
}
