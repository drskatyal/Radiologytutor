// ============================================================================
// lib/onepacsIngest.ts
//
// End-to-end OnePacs Google Drive → FlowRad Learn ingestion engine:
//   1. Reads the de-identified Drive catalog (.local-data/onepacs-drive-catalog.json)
//      strictly excluding Ultrasound (US).
//   2. Loads real DICOMs from `dicoms/` or `dicoms.zip`, picks the primary
//      diagnostic series (skipping SR/PR/KO/dose reports & tiny scouts),
//      strips ALL patient identifiers via `deidentifyTeachingInstance()`,
//      and enforces `assertDeidPass()` before a single byte leaves disk.
//   3. Uploads de-identified DICOMs via STOW to either local Orthanc-compatible
//      DICOMweb (`http://127.0.0.1:8042`) or GCP Cloud Healthcare (`radlearn-dicom`).
//   4. Scrubs & verifies full radiology report text (`deidentifyReportText()`),
//      persists Patient → Study → Case (with full `rawReport` so Studio's
//      Report & Pin lists every finding card automatically!).
//   5. Organizes cases into Modality × System Courses, Difficulty Tracks,
//      Specialty Collections, and Graded Practice Tests (MCQ + Report + Locate).
// ============================================================================

import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import AdmZip from "adm-zip";
import * as dicomParser from "dicom-parser";
import {
  createCaseForOrg,
  createCourse,
  createPatient,
  createPlaylist,
  createStudy,
  getCaseForOrg,
  getStudyByUID,
  listCasesForOrg,
  listCourses,
  listPlaylists,
  updateCaseForOrg,
  updateCourse,
  updatePlaylist,
  updateStudy,
  upsertAssessment,
  upsertDeidReport,
} from "./cases";
import { assertDeidPass, inspectDicomBytes } from "./deid";
import { filterDiagnosticDicom } from "./dicomClinicalFilter";
import {
  isUltrasoundRecord,
  modalityDisplayLabel,
  normalizeOnePacsDifficulty,
  normalizeOnePacsModality,
  normalizeOnePacsSpecialty,
  normalizeOnePacsSystem,
  type Modality,
} from "./onepacsTaxonomy";
import { deidentifyReportText } from "./reportDeidentify";
import { parseRadiologyReport } from "./reportParser";
import { deidentifyTeachingInstance } from "./teachingDeidentify";
import type { BodySystem, Case, Difficulty, PatientSex, Question } from "./types";

export const DEFAULT_DRIVE_ROOT =
  process.env.ONEPACS_DRIVE_ROOT ?? "G:\\My Drive\\OnePacs_MRI_Teaching_Platform";

export const DEFAULT_CATALOG_PATH = resolve(
  process.env.ONEPACS_CATALOG_PATH ??
    join(process.cwd(), ".local-data", "onepacs-drive-catalog.json")
);

export interface DriveCatalogCase {
  id: string;
  collection: string;
  collectionLabel: string;
  diagnosis: string;
  modality: string;
  subspecialty: string;
  pathologyCategory: string;
  difficulty: string;
  qualityScore: number;
  age: string;
  sex: string;
  dicomFileCount: number;
  studyDescription: string;
  clinicalHistory: string;
  impression: string;
  hasFullReport: boolean;
  rawReport: string;
  folderRelPath: string;
  dicomSource: "dicoms.zip" | "dicoms";
}

export interface DriveCatalogFile {
  generatedAt: string;
  driveRoot: string;
  totalCases: number;
  matchedFullReports: number;
  cases: DriveCatalogCase[];
}

export function loadDriveCatalog(catalogPath = DEFAULT_CATALOG_PATH): DriveCatalogFile | null {
  if (!existsSync(catalogPath)) return null;
  const parsed = JSON.parse(readFileSync(catalogPath, "utf8")) as DriveCatalogFile;
  return {
    ...parsed,
    cases: (parsed.cases ?? []).filter(
      (c) =>
        !isUltrasoundRecord({
          modality: c.modality,
          collection: c.collection,
          folderPath: c.folderRelPath,
        })
    ),
  };
}

export interface DicomUploadTarget {
  kind: "orthanc" | "healthcare";
  /** Orthanc base URL, e.g. http://127.0.0.1:8042 */
  orthancUrl?: string;
  orthancUser?: string;
  orthancPassword?: string;
  /** Cloud Healthcare DICOMweb root */
  healthcareDicomwebUrl?: string;
  /** Optional explicit bearer token; otherwise minted via `gcloud auth print-access-token` */
  bearerToken?: string;
}

export interface IngestOnePacsOptions {
  orgId: string;
  authorId?: string;
  driveRoot?: string;
  target: DicomUploadTarget;
  /** Cap slices per selected series (e.g. 60 for fast starter sync; 0 = unlimited). */
  maxSlicesPerSeries?: number;
  /** Max number of series per study to upload (default 2: best diagnostic series). */
  maxSeriesPerStudy?: number;
  /** Leave as draft (for teacher pinning) or publish directly. */
  status?: "draft" | "published";
}

export interface IngestOnePacsResult {
  caseId: string;
  title: string;
  modality: Modality;
  system: BodySystem;
  difficulty: Difficulty;
  studyInstanceUID: string;
  seriesCount: number;
  uploadedSlices: number;
  skippedFiles: number;
  parsedFindingsCount: number;
  alreadyExisted: boolean;
}

interface RawDicomCandidate {
  name: string;
  bytes: Buffer;
  seriesUid: string;
  sopClassUid: string;
  modality: string;
  seriesDescription: string;
  instanceNumber: number;
  rows: number;
  cols: number;
}

const NON_IMAGE_MODALITIES = new Set(["SR", "PR", "KO", "REG", "SEG", "DOC", "OT", "AU"]);

function looksLikeDicomPart10(buf: Buffer): boolean {
  return (
    buf.length >= 132 &&
    buf[128] === 0x44 &&
    buf[129] === 0x49 &&
    buf[130] === 0x43 &&
    buf[131] === 0x4d
  );
}

function collectDicomPathsFromDir(dirPath: string, out: string[]): void {
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectDicomPathsFromDir(full, out);
    } else if (entry.isFile()) {
      if (/\.(json|txt|csv|pdf|xml|html?|png|jpe?g|zip)$/i.test(entry.name)) continue;
      out.push(full);
    }
  }
}

function loadCaseDicomFiles(
  caseDir: string,
  maxCandidateFiles = 120
): Array<{ name: string; bytes: Buffer }> {
  const zipPath = join(caseDir, "dicoms.zip");
  const dicomsDir = join(caseDir, "dicoms");
  const out: Array<{ name: string; bytes: Buffer }> = [];

  if (existsSync(dicomsDir) && statSync(dicomsDir).isDirectory()) {
    const paths: string[] = [];
    collectDicomPathsFromDir(dicomsDir, paths);
    // Avoid pulling thousands of Drive cloud files when subsampling a large CT/MR study.
    let chosenPaths = paths;
    if (maxCandidateFiles > 0 && paths.length > maxCandidateFiles) {
      chosenPaths = [];
      const step = (paths.length - 1) / (maxCandidateFiles - 1);
      for (let i = 0; i < maxCandidateFiles; i++) {
        chosenPaths.push(paths[Math.round(i * step)]);
      }
    }
    for (const full of chosenPaths) {
      try {
        const buf = readFileSync(full);
        if (looksLikeDicomPart10(buf)) {
          out.push({ name: full.split(/[\\/]/).pop() ?? full, bytes: buf });
        }
      } catch {
        // skip unreadable file
      }
    }
  }
  if (out.length === 0 && existsSync(zipPath)) {
    const zip = new AdmZip(zipPath);
    const entries = zip
      .getEntries()
      .filter((e) => !e.isDirectory && !/\.(json|txt|csv|pdf|xml|html?|png|jpe?g)$/i.test(e.entryName));
    let chosenEntries = entries;
    if (maxCandidateFiles > 0 && entries.length > maxCandidateFiles) {
      chosenEntries = [];
      const step = (entries.length - 1) / (maxCandidateFiles - 1);
      for (let i = 0; i < maxCandidateFiles; i++) {
        chosenEntries.push(entries[Math.round(i * step)]);
      }
    }
    for (const entry of chosenEntries) {
      const buf = entry.getData();
      if (looksLikeDicomPart10(buf)) {
        out.push({ name: entry.entryName, bytes: buf });
      }
    }
  }
  return out;
}

/**
 * Group DICOMs by series and pick the primary diagnostic imaging series
 * (preferring axial/multi-slice diagnostic series over scouts/localizers/dose reports).
 */
function selectDiagnosticSeries(
  files: Array<{ name: string; bytes: Buffer }>,
  maxSeries = 2,
  maxSlicesPerSeries = 80
): RawDicomCandidate[] {
  const bySeries = new Map<string, RawDicomCandidate[]>();

  for (const f of files) {
    try {
      const u8 = new Uint8Array(f.bytes.buffer, f.bytes.byteOffset, f.bytes.byteLength);
      const verdict = filterDiagnosticDicom(u8, { excludeUltrasound: true });
      if (!verdict.keep) continue; // drop scanned requisitions, handwritten notes, dose reports, SC/OT, RGB, US, BurnedIn=YES

      const ds = dicomParser.parseDicom(u8);
      const modality = (ds.string("x00080060") ?? "").trim().toUpperCase();
      if (NON_IMAGE_MODALITIES.has(modality) || modality === "US") continue;
      const seriesUid = (ds.string("x0020000e") ?? "default").trim();
      const sopClassUid = (ds.string("x00080016") ?? "").trim();
      const seriesDescription = (ds.string("x0008103e") ?? "").trim();
      const instanceNumber = Number(ds.string("x00200013") ?? "0") || 0;
      const rows = ds.uint16("x00280010") ?? 0;
      const cols = ds.uint16("x00280011") ?? 0;
      if (rows < 32 || cols < 32) continue;

      const list = bySeries.get(seriesUid) ?? [];
      list.push({
        name: f.name,
        bytes: f.bytes,
        seriesUid,
        sopClassUid,
        modality,
        seriesDescription,
        instanceNumber,
        rows,
        cols,
      });
      bySeries.set(seriesUid, list);
    } catch {
      // skip corrupt or non-standard file
    }
  }

  const scored = Array.from(bySeries.entries()).map(([, items]) => {
    const desc = (items[0]?.seriesDescription ?? "").toLowerCase();
    const isScout = /\b(scout|localizer|topogram|surview|dose|summary|report|screen\s*save|protocol)\b/.test(desc);
    const isAxial = /\b(ax|axial|tra|transverse)\b/.test(desc);
    const isStandardMod = items[0]?.modality === "CT" || items[0]?.modality === "MR" || items[0]?.modality === "CR" || items[0]?.modality === "DX";
    let score = items.length;
    if (isScout) score -= 5000;
    if (isAxial) score += 200;
    if (isStandardMod) score += 100;
    // Prefer practical diagnostic slice counts (20..180) over massive 1500-slice thin MIPs
    if (items.length >= 16 && items.length <= 180) score += 300;
    if (items.length > 400) score -= 120;
    return { score, items };
  });

  scored.sort((a, b) => b.score - a.score);
  const chosen = scored.slice(0, Math.max(1, maxSeries));

  const selected: RawDicomCandidate[] = [];
  for (const group of chosen) {
    const sorted = [...group.items].sort((a, b) => a.instanceNumber - b.instanceNumber);
    if (maxSlicesPerSeries > 0 && sorted.length > maxSlicesPerSeries) {
      // Evenly subsample across the full anatomical z-range so the entire organ is preserved
      const step = (sorted.length - 1) / (maxSlicesPerSeries - 1);
      for (let i = 0; i < maxSlicesPerSeries; i++) {
        selected.push(sorted[Math.round(i * step)]);
      }
    } else {
      selected.push(...sorted);
    }
  }
  return selected;
}

let cachedGcloudToken: { token: string; fetchedAt: number } | null = null;
function getGcloudBearerToken(explicit?: string): string {
  if (explicit) return explicit;
  const now = Date.now();
  if (cachedGcloudToken && now - cachedGcloudToken.fetchedAt < 25 * 60 * 1000) {
    return cachedGcloudToken.token;
  }
  const token = execSync("gcloud auth print-access-token", { encoding: "utf8" }).trim();
  if (!token) throw new Error("Failed to mint gcloud access token.");
  cachedGcloudToken = { token, fetchedAt: now };
  return token;
}

async function stowOneInstance(
  bytes: Uint8Array,
  target: DicomUploadTarget
): Promise<{ studyUID: string; seriesUID: string; sopUID: string; orthancStudyId?: string }> {
  const ds = dicomParser.parseDicom(bytes);
  const studyUID = (ds.string("x0020000d") ?? "").trim();
  const seriesUID = (ds.string("x0020000e") ?? "").trim();
  const sopUID = (ds.string("x00080018") ?? "").trim();
  if (!studyUID || !seriesUID || !sopUID) {
    throw new Error("De-identified DICOM missing UIDs.");
  }

  if (target.kind === "healthcare") {
    const root = (
      target.healthcareDicomwebUrl ??
      "https://healthcare.googleapis.com/v1/projects/radlearn-app/locations/europe-west2/datasets/radlearn/dicomStores/radlearn-dicom/dicomWeb"
    ).replace(/\/+$/, "");
    const token = getGcloudBearerToken(target.bearerToken);
    const boundary = `flowradstow${createHash("sha1").update(sopUID).digest("hex").slice(0, 12)}`;
    const head = Buffer.from(
      `--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`,
      "latin1"
    );
    const tail = Buffer.from(`\r\n--${boundary}--`, "latin1");
    const body = Buffer.concat([head, Buffer.from(bytes), tail]);
    const res = await fetch(`${root}/studies`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/related; type="application/dicom"; boundary=${boundary}`,
        Accept: "application/dicom+json",
      },
      body,
    });
    if (!res.ok && res.status !== 409) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Healthcare STOW failed (${res.status}): ${txt.slice(0, 200)}`);
    }
    return { studyUID, seriesUID, sopUID };
  }

  // Local Orthanc-compatible REST ingest
  const base = (target.orthancUrl ?? process.env.ORTHANC_URL ?? "http://127.0.0.1:8042").replace(
    /\/+$/,
    ""
  );
  const user = target.orthancUser ?? process.env.ORTHANC_USER ?? "flowrad";
  const pass = target.orthancPassword ?? process.env.ORTHANC_PASSWORD ?? "flowrad";
  const auth = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
  const res = await fetch(`${base}/instances`, {
    method: "POST",
    headers: {
      Authorization: auth,
      "Content-Type": "application/dicom",
    },
    body: Buffer.from(bytes),
  });
  if (!res.ok && res.status !== 409) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Local DICOM archive store failed (${res.status}): ${txt.slice(0, 200)}`);
  }
  const json = (await res.json().catch(() => ({}))) as { ParentStudy?: string };
  return { studyUID, seriesUID, sopUID, orthancStudyId: json.ParentStudy };
}

/**
 * Ingest a single non-US OnePacs Drive case end-to-end:
 * De-identify DICOMs → verify zero PHI → STOW to archive → de-identify full report
 * → persist Patient, Study, and Case ready for Studio Report & Pin!
 */
export async function ingestOnePacsCase(
  item: DriveCatalogCase,
  opts: IngestOnePacsOptions
): Promise<IngestOnePacsResult> {
  if (
    isUltrasoundRecord({
      modality: item.modality,
      collection: item.collection,
      folderPath: item.folderRelPath,
    })
  ) {
    throw new Error(`Refused Ultrasound case (${item.id}): ultrasound is excluded.`);
  }

  const driveRoot = opts.driveRoot ?? DEFAULT_DRIVE_ROOT;
  const caseDir = join(driveRoot, item.folderRelPath);
  if (!existsSync(caseDir)) {
    throw new Error(`Case folder not found on Drive: ${caseDir}`);
  }

  const modality = normalizeOnePacsModality(item.modality);
  const difficulty = normalizeOnePacsDifficulty(item.difficulty);
  const system = normalizeOnePacsSystem(item.subspecialty, item.diagnosis, item.studyDescription);
  const specialty = normalizeOnePacsSpecialty(system, item.collection);

  const rawFiles = loadCaseDicomFiles(caseDir);
  if (rawFiles.length === 0) {
    throw new Error(`No DICOM files found in ${caseDir}`);
  }

  const chosen = selectDiagnosticSeries(
    rawFiles,
    opts.maxSeriesPerStudy ?? 2,
    opts.maxSlicesPerSeries ?? 60
  );
  if (chosen.length === 0) {
    throw new Error(`No diagnostic imaging series found in ${caseDir}`);
  }

  const seriesUidSet = new Set<string>();
  let remappedStudyUid = "";
  let orthancStudyId: string | undefined;
  let uploadedSlices = 0;
  let skippedFiles = 0;
  let lastDeidReport = null;
  let lastSliceErr = "";

  for (const cand of chosen) {
    try {
      const u8 = new Uint8Array(
        cand.bytes.buffer,
        cand.bytes.byteOffset,
        cand.bytes.byteLength
      );
      const deid = deidentifyTeachingInstance(u8, opts.orgId);
      const outAb = deid.bytes.buffer.slice(
        deid.bytes.byteOffset,
        deid.bytes.byteOffset + deid.bytes.byteLength
      ) as ArrayBuffer;
      const report = inspectDicomBytes(outAb);
      assertDeidPass(report);
      lastDeidReport = report;

      const stored = await stowOneInstance(deid.bytes, opts.target);
      remappedStudyUid = stored.studyUID;
      if (stored.orthancStudyId) orthancStudyId = stored.orthancStudyId;
      seriesUidSet.add(stored.seriesUID);
      uploadedSlices += 1;
    } catch (sliceErr) {
      skippedFiles += 1;
      if (!lastSliceErr) {
        lastSliceErr = sliceErr instanceof Error ? sliceErr.message : String(sliceErr);
      }
    }
  }

  if (uploadedSlices === 0 || !remappedStudyUid) {
    throw new Error(
      `All ${chosen.length} candidate slices failed de-id or archive upload (${lastSliceErr || "unknown"}).`
    );
  }

  const seriesUIDs = Array.from(seriesUidSet);
  const cleanReport = deidentifyReportText(item.rawReport || item.impression || "");
  const parsed = parseRadiologyReport(cleanReport.text);

  const title = `${modalityDisplayLabel(modality)} — ${item.diagnosis}`;
  const demographics = [item.age, item.sex].filter(Boolean).join(" ").trim();
  const clinicalHistory =
    parsed.clinicalHistory ||
    deidentifyReportText(item.clinicalHistory || "").text ||
    (demographics
      ? `${demographics} presenting for ${item.studyDescription || `${modalityDisplayLabel(modality)} evaluation`}.`
      : `Clinical ${modalityDisplayLabel(modality)} study for systematic interpretation.`);

  // 1. Persist Study & De-id report
  const existingStudy = await getStudyByUID(opts.orgId, remappedStudyUid);
  let patientId = existingStudy?.patientId;
  if (!patientId) {
    const patient = await createPatient(opts.orgId, {
      displayName: demographics ? `${item.diagnosis} (${demographics})` : item.diagnosis,
    });
    patientId = patient.id;
  }

  if (existingStudy) {
    await updateStudy(opts.orgId, existingStudy.id, {
      orthancStudyId: orthancStudyId ?? existingStudy.orthancStudyId,
      seriesInstanceUIDs: Array.from(new Set([...existingStudy.seriesInstanceUIDs, ...seriesUIDs])),
    });
  } else {
    await createStudy(opts.orgId, {
      patientId,
      studyInstanceUID: remappedStudyUid,
      orthancStudyId,
      modality,
      description: item.studyDescription || title,
      seriesInstanceUIDs: seriesUIDs,
    });
  }

  if (lastDeidReport) {
    await upsertDeidReport(opts.orgId, {
      ...lastDeidReport,
      studyInstanceUID: remappedStudyUid,
      status: "pass",
    });
  }

  // 2. Build tags (collection, pathology category, modality, difficulty)
  const tags = Array.from(
    new Set(
      [
        item.collectionLabel,
        item.pathologyCategory,
        item.subspecialty,
        modalityDisplayLabel(modality),
        difficulty,
      ]
        .map((t) => (t ?? "").trim())
        .filter(Boolean)
    )
  );

  // 3. Create or update Case with full de-identified report ready for Studio Report & Pin!
  const existingCase = await getCaseForOrg(opts.orgId, item.id);
  const sexClean: PatientSex | undefined =
    item.sex === "M" ? "M" : item.sex === "F" ? "F" : undefined;
  const casePayload = {
    title,
    modality,
    pacsbinBaseUrl: "",
    specialty,
    system,
    difficulty,
    clinicalHistory,
    patientAge: item.age || undefined,
    patientSex: sexClean,
    technique: parsed.technique || item.studyDescription || undefined,
    primaryDiagnosis: item.diagnosis,
    rawReport: cleanReport.text || undefined,
    tags,
    patientId,
    studyRefs: [
      {
        studyInstanceUID: remappedStudyUid,
        seriesInstanceUIDs: seriesUIDs,
        role: "current" as const,
        order: 0,
      },
    ],
    ...(opts.authorId ? { authorId: opts.authorId } : {}),
  };

  if (existingCase) {
    await updateCaseForOrg(opts.orgId, item.id, {
      ...casePayload,
      ...(opts.status ? { status: opts.status } : {}),
    });
  } else {
    await createCaseForOrg(opts.orgId, {
      caseId: item.id,
      ...casePayload,
      status: opts.status ?? "draft",
    });
  }

  return {
    caseId: item.id,
    title,
    modality,
    system,
    difficulty,
    studyInstanceUID: remappedStudyUid,
    seriesCount: seriesUIDs.length,
    uploadedSlices,
    skippedFiles,
    parsedFindingsCount: parsed.findings.length,
    alreadyExisted: Boolean(existingCase),
  };
}

/**
 * Organize all ingested cases in an org into:
 *   - Modality × System Courses (CT, MRI, X-Ray tracks)
 *   - Difficulty & Specialty Playlists (Beginner, Intermediate, Advanced, Rare 25, Lines & Tubes, Variants)
 *   - Practice Tests / Assessments (MCQ + Report-Writing Rubric + Click-to-Locate when pinned)
 */
export async function organizeCurriculumAndPracticeTests(
  orgId: string,
  authorId?: string
): Promise<{ coursesUpserted: number; playlistsUpserted: number; assessmentsUpserted: number }> {
  const allCases = await listCasesForOrg(orgId);
  const cases = allCases.filter((c) => !c.caseId.startsWith("demo-") && c.modality !== "US");
  if (cases.length === 0) {
    return { coursesUpserted: 0, playlistsUpserted: 0, assessmentsUpserted: 0 };
  }

  const existingCourses = await listCourses(orgId);
  const existingPlaylists = await listPlaylists(orgId);

  const courseSpecs: Array<{
    key: string;
    title: string;
    description: string;
    system?: BodySystem;
    difficulty: Difficulty;
    specialty: string;
    cases: Case[];
  }> = [];

  // 1. Modality × System courses
  const byModSys = new Map<string, Case[]>();
  for (const c of cases) {
    const sys = c.system ?? "Abdominal";
    const key = `${c.modality}::${sys}`;
    const arr = byModSys.get(key) ?? [];
    arr.push(c);
    byModSys.set(key, arr);
  }
  for (const [key, list] of Array.from(byModSys.entries())) {
    const [mod, sys] = key.split("::") as [Modality, BodySystem];
    const modLabel = modalityDisplayLabel(mod);
    const diffs = list.map((x) => x.difficulty ?? "intermediate");
    const avgDiff: Difficulty = diffs.includes("advanced")
      ? "advanced"
      : diffs.includes("intermediate")
        ? "intermediate"
        : "beginner";
    courseSpecs.push({
      key: `course-${mod.toLowerCase()}-${sys.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      title: `${modLabel} ${sys} — Core Teaching Track`,
      description: `Curated de-identified ${modLabel} ${sys.toLowerCase()} cases with full report finding maps, viva exam mode, and board-style practice test.`,
      system: sys,
      difficulty: avgDiff,
      specialty: normalizeOnePacsSpecialty(sys),
      cases: list,
    });
  }

  // 2. Difficulty Mastery Courses (Beginner / Intermediate / Advanced)
  const diffMeta: Record<Difficulty, { title: string; desc: string }> = {
    beginner: {
      title: "Foundations Track — Beginner High-Yield Cases",
      desc: "Classic must-not-miss CT, MRI, and X-Ray diagnoses designed to lock in systematic search patterns.",
    },
    intermediate: {
      title: "Core Rotation Track — Intermediate Cases",
      desc: "Everyday registrar and board-level cases across Chest, Neuro, Abdomen, and MSK requiring careful multi-slice correlation.",
    },
    advanced: {
      title: "Board & Viva Mastery — Advanced & Rare 25 Cases",
      desc: "Subtle, high-stakes, and classic Rare 25 board cases for fellowship-level viva preparation.",
    },
  };
  for (const diff of ["beginner", "intermediate", "advanced"] as const) {
    const list = cases.filter((c) => c.difficulty === diff);
    if (list.length === 0) continue;
    courseSpecs.push({
      key: `course-difficulty-${diff}`,
      title: diffMeta[diff].title,
      description: diffMeta[diff].desc,
      difficulty: diff,
      specialty: "Multi-System Board Prep",
      cases: list,
    });
  }

  // 3. Specialty Collections (Rare 25, Lines & Tubes, Anatomical Variants)
  const collections: Array<{ tag: string; title: string; desc: string; diff: Difficulty }> = [
    {
      tag: "Rare 25 Quiz",
      title: "Rare 25 Board Quiz Lecture",
      desc: "High-yield zebra diagnoses across Neuro, Body, and MSK — test yourself in Blind Exam mode before viewing the teaching map.",
      diff: "advanced",
    },
    {
      tag: "Lines & Tubes",
      title: "Lines, Tubes & Critical Devices",
      desc: "Essential on-call recognition of normal vs malpositioned ET tubes, enteric tubes, central lines, VP shunts, and vascular stents.",
      diff: "intermediate",
    },
    {
      tag: "Anatomical Variants",
      title: "Anatomical Variants & Do-Not-Touch Pitfalls",
      desc: "Classic normal variants that mimic acute pathology on CT and MRI — avoid overcalling incidental findings.",
      diff: "intermediate",
    },
  ];
  for (const col of collections) {
    const list = cases.filter((c) => (c.tags ?? []).includes(col.tag));
    if (list.length === 0) continue;
    courseSpecs.push({
      key: `course-collection-${col.tag.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      title: col.title,
      description: col.desc,
      difficulty: col.diff,
      specialty: col.tag,
      cases: list,
    });
  }

  // Upsert Courses + auto-generate Graded Practice Test (Assessment) for each Course!
  const allDiagnoses = Array.from(
    new Set(cases.map((c) => c.primaryDiagnosis || c.title).filter(Boolean))
  );
  let coursesUpserted = 0;
  let assessmentsUpserted = 0;

  for (const spec of courseSpecs) {
    const caseIds = spec.cases.map((c) => c.caseId);
    const match = existingCourses.find((c) => c.title === spec.title);
    let courseId: string;
    if (match) {
      await updateCourse(orgId, match.id, {
        description: spec.description,
        caseIds,
        system: spec.system,
        difficulty: spec.difficulty,
        status: "published",
      });
      courseId = match.id;
    } else {
      const created = await createCourse(orgId, {
        title: spec.title,
        description: spec.description,
        caseIds,
        system: spec.system,
        difficulty: spec.difficulty,
        authorId,
        status: "published",
      });
      courseId = created.id;
    }
    coursesUpserted += 1;

    // Generate deterministic Practice Test (MCQ + Report-writing + Click-finding if grounded)
    const questions: Question[] = [];
    for (let i = 0; i < Math.min(spec.cases.length, 8); i++) {
      const c = spec.cases[i];
      const correctDx = c.primaryDiagnosis || c.title;
      const distractors = allDiagnoses
        .filter((d) => d.toLowerCase() !== correctDx.toLowerCase())
        .slice(0, 3);
      while (distractors.length < 3) {
        const fallbacks = [
          "Normal anatomical variant",
          "Acute ischemic infarction",
          "Unremarkable baseline study",
          "Chronic degenerative change",
        ];
        const next = fallbacks.find(
          (f) => f.toLowerCase() !== correctDx.toLowerCase() && !distractors.includes(f)
        );
        distractors.push(next ?? `Differential diagnosis ${distractors.length + 1}`);
      }
      const options = [...distractors];
      const correctIndex = i % 4;
      options.splice(correctIndex, 0, correctDx);

      const modLabel = modalityDisplayLabel(c.modality as Modality);
      questions.push({
        id: `q_mcq_${courseId}_${c.caseId}`,
        kind: "mcq",
        prompt: `${modLabel} (${c.system ?? "Radiology"}): ${c.clinicalHistory || "Review the clinical presentation."} Which primary diagnosis best fits this study?`,
        options,
        correctIndex,
      });

      // Add a click-to-locate question if the case already has a pinned finding!
      const pinned = c.findings.find((f) => f.marker);
      if (pinned && pinned.marker) {
        questions.push({
          id: `q_loc_${courseId}_${c.caseId}`,
          kind: "click_finding",
          prompt: `Locate "${pinned.label}" directly on the ${modLabel} image.`,
          caseId: c.caseId,
          findingId: pinned.id,
          targetMarker: pinned.marker,
        });
      }

      // Add a concise report-writing rubric question for key cases
      if (i < 2) {
        const keywords = correctDx
          .replace(/[()/,.-]+/g, " ")
          .split(/\s+/)
          .map((w) => w.trim().toLowerCase())
          .filter((w) => w.length >= 4 && !["with", "from", "acute", "type", "left", "right"].includes(w))
          .slice(0, 2);
        if (keywords.length > 0) {
          questions.push({
            id: `q_rep_${courseId}_${c.caseId}`,
            kind: "report",
            prompt: `Dictate or type a concise 1–2 sentence impression for this ${modLabel} ${c.system ?? ""} case (${c.clinicalHistory || "teaching study"}).`,
            caseId: c.caseId,
            rubric: keywords,
          });
        }
      }
    }

    if (questions.length > 0) {
      const now = new Date().toISOString();
      await upsertAssessment(orgId, {
        id: `assess_${courseId}`,
        courseId,
        title: `${spec.title} — Practice Test`,
        description: `Board-style timed practice test covering ${spec.cases.length} case${spec.cases.length === 1 ? "" : "s"} (diagnosis MCQs, report writing, and spatial localization).`,
        passingScore: 70,
        cmeEligible: false,
        questions,
        createdAt: now,
        updatedAt: now,
      });
      assessmentsUpserted += 1;
    }
  }

  // Upsert Modality Playlists (CT Bank, MRI Bank, X-Ray Bank)
  let playlistsUpserted = 0;
  const modPlaylists: Array<{ mod: Modality; title: string; desc: string }> = [
    { mod: "CT", title: "CT Positive Teaching Bank", desc: "High-yield de-identified CT pathology across Chest, Abdomen, Neuro, and Spine." },
    { mod: "MR", title: "MRI Positive Teaching Bank", desc: "Curated multi-sequence MRI teaching studies across Neuro, MSK, Body, and Pelvis." },
    { mod: "CR", title: "X-Ray Positive Teaching Bank", desc: "Rapid-fire Chest, Trauma, KUB, and Lines & Tubes plain radiographs." },
  ];
  for (const mp of modPlaylists) {
    const list = cases.filter((c) => c.modality === mp.mod);
    if (list.length === 0) continue;
    const match = existingPlaylists.find((p) => p.title === mp.title);
    if (match) {
      await updatePlaylist(orgId, match.id, {
        description: mp.desc,
        caseIds: list.map((c) => c.caseId),
      });
    } else {
      await createPlaylist(orgId, {
        title: mp.title,
        description: mp.desc,
        caseIds: list.map((c) => c.caseId),
      });
    }
    playlistsUpserted += 1;
  }

  return { coursesUpserted, playlistsUpserted, assessmentsUpserted };
}
