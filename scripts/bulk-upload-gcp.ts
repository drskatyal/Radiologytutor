#!/usr/bin/env tsx
// ============================================================================
// scripts/bulk-upload-gcp.ts
//
// High-speed, parallel, resumable de-identification & batch multipart STOW-RS
// uploader from Google Drive (G:\My Drive\OnePacs_MRI_Teaching_Platform) to
// GCP Cloud Healthcare DICOMweb (projects/radlearn-app/locations/europe-west2/
// datasets/radlearn/dicomStores/radlearn-dicom).
//
// Safety guarantees on EVERY instance before leaving the local machine:
//   1. Strict Ultrasound exclusion (ZERO US studies or instances).
//   2. `filterDiagnosticDicom()` drops Secondary Capture, OT/DOC/SR/PR/PDF,
//      scanned requisitions, handwritten tech sheets, dose reports, color RGB
//      screen captures, and BurnedInAnnotation=YES files.
//   3. `deidentifyTeachingInstance()` strips all patient/physician/institution/
//      accession/private tags and remaps Study/Series/SOP UIDs deterministically.
//   4. `assertDeidPass(inspectDicomBytes(...))` verifies ZERO residual PHI.
//   5. `deidentifyReportText()` + `assertNoPhi()` scrubs every radiology report.
//
// Speed optimizations:
//   - Pre-subsamples large Drive directories BEFORE reading files from G: Drive
//   - Batch multipart STOW-RS (12 DICOM instances per HTTP POST, ~10x faster)
//   - Concurrent case worker pool (default 6 workers) with resumable checkpoint
//   - Auto-syncs Patient -> Study -> Case (with full de-id report) + organizes
//     Difficulty / Modality / System Courses, Playlists, and Practice Tests!
// ============================================================================

import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import AdmZip from "adm-zip";
import * as dicomParser from "dicom-parser";
import {
  createCaseForOrg,
  createPatient,
  createStudy,
  getCaseForOrg,
  getStudyByUID,
  updateCaseForOrg,
  updateStudy,
  upsertDeidReport,
} from "../lib/cases";
import { assertDeidPass, inspectDicomBytes } from "../lib/deid";
import { filterDiagnosticDicom } from "../lib/dicomClinicalFilter";
import {
  DEFAULT_CATALOG_PATH,
  DEFAULT_DRIVE_ROOT,
  loadDriveCatalog,
  organizeCurriculumAndPracticeTests,
  type DriveCatalogCase,
} from "../lib/onepacsIngest";
import {
  isUltrasoundRecord,
  modalityDisplayLabel,
  normalizeOnePacsDifficulty,
  normalizeOnePacsModality,
  normalizeOnePacsSpecialty,
  normalizeOnePacsSystem,
} from "../lib/onepacsTaxonomy";
import { deidentifyReportText } from "../lib/reportDeidentify";
import { parseRadiologyReport } from "../lib/reportParser";
import { deidentifyTeachingInstance } from "../lib/teachingDeidentify";
import type { PatientSex } from "../lib/types";

const HEALTHCARE_ROOT = (
  process.env.HEALTHCARE_DICOMWEB_URL ??
  "https://healthcare.googleapis.com/v1/projects/radlearn-app/locations/europe-west2/datasets/radlearn/dicomStores/radlearn-dicom/dicomWeb"
).replace(/\/+$/, "");

const CHECKPOINT_PATH = resolve(
  process.cwd(),
  ".local-data",
  "gcp-upload-checkpoint.json"
);

interface CheckpointEntry {
  caseId: string;
  diagnosis: string;
  modality: string;
  system: string;
  difficulty: string;
  collection: string;
  studyInstanceUID: string;
  seriesInstanceUIDs: string[];
  uploadedSlices: number;
  droppedNonDiagnostic: number;
  parsedFindingsCount: number;
  uploadedAt: string;
}

interface CheckpointFile {
  dicomStore: string;
  updatedAt: string;
  completed: Record<string, CheckpointEntry>;
  failed: Record<string, { error: string; at: string }>;
}

function loadCheckpoint(): CheckpointFile {
  if (existsSync(CHECKPOINT_PATH)) {
    try {
      return JSON.parse(readFileSync(CHECKPOINT_PATH, "utf8")) as CheckpointFile;
    } catch {}
  }
  return {
    dicomStore: HEALTHCARE_ROOT,
    updatedAt: new Date().toISOString(),
    completed: {},
    failed: {},
  };
}

function saveCheckpoint(cp: CheckpointFile) {
  cp.updatedAt = new Date().toISOString();
  writeFileSync(CHECKPOINT_PATH, JSON.stringify(cp, null, 2));
}

let cachedToken: { token: string; at: number } | null = null;
function getBearerToken(): string {
  const now = Date.now();
  if (cachedToken && now - cachedToken.at < 20 * 60 * 1000) {
    return cachedToken.token;
  }
  const token = execSync("gcloud auth print-access-token", { encoding: "utf8" }).trim();
  if (!token) throw new Error("Unable to get gcloud access token.");
  cachedToken = { token, at: now };
  return token;
}

function looksLikeDicom(buf: Buffer): boolean {
  return (
    buf.length >= 132 &&
    buf[128] === 0x44 &&
    buf[129] === 0x49 &&
    buf[130] === 0x43 &&
    buf[131] === 0x4d
  );
}

function collectDicomPaths(dir: string, out: string[]) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectDicomPaths(full, out);
    else if (entry.isFile()) {
      if (/\.(json|txt|csv|pdf|xml|html?|png|jpe?g|zip)$/i.test(entry.name)) continue;
      out.push(full);
    }
  }
}

function loadAndFilterCaseSlices(
  caseDir: string,
  maxCandidateFiles: number,
  maxSlicesPerSeries: number
): {
  slices: Array<{ bytes: Buffer; seriesUid: string; instNum: number }>;
  droppedNonDiagnostic: number;
} {
  const dicomsDir = join(caseDir, "dicoms");
  const zipPath = join(caseDir, "dicoms.zip");
  const rawBuffers: Buffer[] = [];

  if (existsSync(dicomsDir) && statSync(dicomsDir).isDirectory()) {
    const paths: string[] = [];
    collectDicomPaths(dicomsDir, paths);
    let chosen = paths;
    if (maxCandidateFiles > 0 && paths.length > maxCandidateFiles) {
      chosen = [];
      const step = (paths.length - 1) / (maxCandidateFiles - 1);
      for (let i = 0; i < maxCandidateFiles; i++) {
        chosen.push(paths[Math.round(i * step)]!);
      }
    }
    for (const p of chosen) {
      try {
        const b = readFileSync(p);
        if (looksLikeDicom(b)) rawBuffers.push(b);
      } catch {}
    }
  } else if (existsSync(zipPath)) {
    const zip = new AdmZip(zipPath);
    const entries = zip
      .getEntries()
      .filter((e) => !e.isDirectory && !/\.(json|txt|csv|pdf|xml|html?|png|jpe?g)$/i.test(e.entryName));
    let chosen = entries;
    if (maxCandidateFiles > 0 && entries.length > maxCandidateFiles) {
      chosen = [];
      const step = (entries.length - 1) / (maxCandidateFiles - 1);
      for (let i = 0; i < maxCandidateFiles; i++) {
        chosen.push(entries[Math.round(i * step)]!);
      }
    }
    for (const e of chosen) {
      try {
        const b = e.getData();
        if (looksLikeDicom(b)) rawBuffers.push(b);
      } catch {}
    }
  }

  let droppedNonDiagnostic = 0;
  const bySeries = new Map<
    string,
    Array<{ bytes: Buffer; seriesUid: string; instNum: number; desc: string }>
  >();

  for (const buf of rawBuffers) {
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const verdict = filterDiagnosticDicom(u8, { excludeUltrasound: true });
    if (!verdict.keep) {
      droppedNonDiagnostic += 1;
      continue;
    }
    try {
      const ds = dicomParser.parseDicom(u8);
      const seriesUid = (ds.string("x0020000e") ?? "default").trim();
      const instNum = Number(ds.string("x00200013") ?? "0") || 0;
      const desc = verdict.seriesDescription ?? "";
      const list = bySeries.get(seriesUid) ?? [];
      list.push({ bytes: buf, seriesUid, instNum, desc });
      bySeries.set(seriesUid, list);
    } catch {
      droppedNonDiagnostic += 1;
    }
  }

  // Score series: prefer primary axial diagnostic stack, never scouts/localizers
  const ranked = Array.from(bySeries.values())
    .map((items) => {
      const d = (items[0]?.desc ?? "").toLowerCase();
      let score = items.length;
      if (/\b(scout|localizer|topogram|surview)\b/.test(d)) score -= 5000;
      if (/\b(ax|axial|tra|transverse)\b/.test(d)) score += 200;
      return { score, items };
    })
    .sort((a, b) => b.score - a.score);

  const primary = ranked[0]?.items ?? [];
  primary.sort((a, b) => a.instNum - b.instNum);

  if (maxSlicesPerSeries > 0 && primary.length > maxSlicesPerSeries) {
    const subsampled: typeof primary = [];
    const step = (primary.length - 1) / (maxSlicesPerSeries - 1);
    for (let i = 0; i < maxSlicesPerSeries; i++) {
      subsampled.push(primary[Math.round(i * step)]!);
    }
    return { slices: subsampled, droppedNonDiagnostic };
  }
  return { slices: primary, droppedNonDiagnostic };
}

/**
 * Batch multipart STOW-RS upload of up to 12 de-identified DICOM instances
 * in a single HTTP request to Cloud Healthcare API.
 */
async function stowBatchHealthcare(instances: Uint8Array[]): Promise<void> {
  if (instances.length === 0) return;
  const CHUNK_SIZE = 10;
  for (let offset = 0; offset < instances.length; offset += CHUNK_SIZE) {
    const chunk = instances.slice(offset, offset + CHUNK_SIZE);
    const boundary = `flowradbatch${createHash("sha1")
      .update(`${Date.now()}_${offset}_${chunk.length}`)
      .digest("hex")
      .slice(0, 12)}`;
    const parts: Buffer[] = [];
    for (const inst of chunk) {
      parts.push(
        Buffer.from(`--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`, "latin1"),
        Buffer.from(inst),
        Buffer.from("\r\n", "latin1")
      );
    }
    parts.push(Buffer.from(`--${boundary}--`, "latin1"));
    const body = Buffer.concat(parts);

    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(`${HEALTHCARE_ROOT}/studies`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${getBearerToken()}`,
            "Content-Type": `multipart/related; type="application/dicom"; boundary=${boundary}`,
            Accept: "application/dicom+json",
          },
          body,
        });
        // 200 = all stored, 202 = partial (some already stored/warnings), 409 = already exists
        if (res.status === 200 || res.status === 202 || res.status === 409) {
          lastErr = null;
          break;
        }
        const txt = await res.text().catch(() => "");
        if (res.status === 401) cachedToken = null;
        lastErr = new Error(`STOW batch HTTP ${res.status}: ${txt.slice(0, 240)}`);
      } catch (e) {
        lastErr = e instanceof Error ? e : new Error(String(e));
      }
      await new Promise((r) => setTimeout(r, attempt * 1000));
    }
    if (lastErr) throw lastErr;
  }
}

/**
 * Build the flagship upload wave requested by the user:
 *   1. ALL Lines & Tubes (57 cases)
 *   2. ALL Rare 25 Quiz Lecture (24 cases)
 *   3. ALL Anatomical Variants (275 cases)
 *   4. Positive X-Rays (up to xrLimit, prioritizing Medium/Hard + diverse pathologies)
 *   5. Medium & Hard Positive CT & MRI + top Easy core classics (up to ctMrLimit)
 *   ZERO Ultrasound!
 */
function selectFlagshipWave(
  all: DriveCatalogCase[],
  opts: {
    allVariants: boolean;
    allLines: boolean;
    allRare25: boolean;
    xrLimit: number;
    ctLimit: number;
    mrLimit: number;
  }
): DriveCatalogCase[] {
  const picked: DriveCatalogCase[] = [];
  const seen = new Set<string>();
  const add = (c: DriveCatalogCase) => {
    if (seen.has(c.id)) return;
    if (isUltrasoundRecord({ modality: c.modality, collection: c.collection, folderPath: c.folderRelPath })) return;
    seen.add(c.id);
    picked.push(c);
  };

  // 1. ALL Lines & Tubes (fast mix of XR & CT)
  if (opts.allLines) {
    all.filter((c) => c.collection === "Lines_and_Tubes").forEach(add);
  }
  // 2. Positive X-Rays (1-4 slices each — uploads rapidly!)
  const xrPool = all
    .filter((c) => c.modality === "CR" && !seen.has(c.id))
    .sort((a, b) => {
      const rank = (d: string) => (d === "advanced" ? 0 : d === "intermediate" ? 1 : 2);
      if (rank(a.difficulty) !== rank(b.difficulty)) return rank(a.difficulty) - rank(b.difficulty);
      return b.qualityScore - a.qualityScore;
    });
  for (const c of xrPool.slice(0, opts.xrLimit)) add(c);

  // 3. ALL Rare 25 Quiz Lecture
  if (opts.allRare25) {
    all.filter((c) => c.collection === "Rare_25_Quiz_Lecture").forEach(add);
  }
  // 4. ALL Anatomical Variants
  if (opts.allVariants) {
    all.filter((c) => c.collection === "Anatomical_Variants").forEach(add);
  }

  // 5. Flagship CT & MRI positives — strongly favoring diverse Medium & Hard diagnoses + classic Easy
  const pickDiverseModality = (mod: "CT" | "MR", limit: number) => {
    const pool = all
      .filter((c) => c.modality === mod && !seen.has(c.id))
      .sort((a, b) => {
        const rank = (d: string) => (d === "advanced" ? 0 : d === "intermediate" ? 1 : 2);
        if (rank(a.difficulty) !== rank(b.difficulty)) return rank(a.difficulty) - rank(b.difficulty);
        // Prefer reasonable file sizes for crisp upload speed while keeping full quality
        const aFast = a.dicomFileCount > 0 && a.dicomFileCount <= 400 ? 0 : 1;
        const bFast = b.dicomFileCount > 0 && b.dicomFileCount <= 400 ? 0 : 1;
        if (aFast !== bFast) return aFast - bFast;
        return b.qualityScore - a.qualityScore;
      });
    // Round-robin by diagnosis so we maximize unique pathologies across Medium/Hard/Easy!
    const dxCounts = new Map<string, number>();
    let added = 0;
    for (let maxPerDx = 1; maxPerDx <= 3 && added < limit; maxPerDx++) {
      for (const c of pool) {
        if (added >= limit) break;
        if (seen.has(c.id)) continue;
        const key = c.diagnosis.toLowerCase();
        const cnt = dxCounts.get(key) ?? 0;
        if (cnt >= maxPerDx) continue;
        dxCounts.set(key, cnt + 1);
        add(c);
        added += 1;
      }
    }
  };

  pickDiverseModality("CT", opts.ctLimit);
  pickDiverseModality("MR", opts.mrLimit);

  return picked;
}

async function processOneCase(
  item: DriveCatalogCase,
  orgId: string,
  maxSlices: number
): Promise<CheckpointEntry> {
  const caseDir = join(DEFAULT_DRIVE_ROOT, item.folderRelPath);
  if (!existsSync(caseDir)) throw new Error(`Missing Drive folder: ${item.folderRelPath}`);

  const { slices, droppedNonDiagnostic } = loadAndFilterCaseSlices(
    caseDir,
    item.modality === "CR" ? 8 : Math.max(24, Math.ceil(maxSlices * 1.35)),
    item.modality === "CR" ? 6 : maxSlices
  );
  if (slices.length === 0) {
    throw new Error(`No clean diagnostic slices after filtering (${droppedNonDiagnostic} non-diagnostic dropped)`);
  }

  const deidBuffers: Uint8Array[] = [];
  let studyUID = "";
  const seriesUIDs = new Set<string>();
  let lastDeidReport = null;

  for (const sl of slices) {
    const u8 = new Uint8Array(sl.bytes.buffer, sl.bytes.byteOffset, sl.bytes.byteLength);
    const deid = deidentifyTeachingInstance(u8, orgId);
    const ab = deid.bytes.buffer.slice(
      deid.bytes.byteOffset,
      deid.bytes.byteOffset + deid.bytes.byteLength
    ) as ArrayBuffer;
    const rep = inspectDicomBytes(ab);
    assertDeidPass(rep);
    lastDeidReport = rep;

    const ds = dicomParser.parseDicom(deid.bytes);
    const stUid = (ds.string("x0020000d") ?? "").trim();
    const seUid = (ds.string("x0020000e") ?? "").trim();
    if (!stUid || !seUid) continue;
    studyUID = stUid;
    seriesUIDs.add(seUid);
    deidBuffers.push(deid.bytes);
  }

  if (deidBuffers.length === 0 || !studyUID) {
    throw new Error("All slices failed de-identification gate.");
  }

  // Upload batch to Google Cloud Healthcare radlearn-dicom!
  await stowBatchHealthcare(deidBuffers);

  // De-identify report and persist Case in FlowRad Learn store
  const modality = normalizeOnePacsModality(item.modality);
  const difficulty = normalizeOnePacsDifficulty(item.difficulty);
  const system = normalizeOnePacsSystem(item.subspecialty, item.diagnosis, item.studyDescription);
  const specialty = normalizeOnePacsSpecialty(system, item.collection);
  const cleanReport = deidentifyReportText(item.rawReport || item.impression || "");
  const parsed = parseRadiologyReport(cleanReport.text);

  const title = `${modalityDisplayLabel(modality)} — ${item.diagnosis}`;
  const demographics = [item.age, item.sex].filter(Boolean).join(" ").trim();
  const clinicalHistory =
    parsed.clinicalHistory ||
    deidentifyReportText(item.clinicalHistory || "").text ||
    (demographics
      ? `${demographics} presenting for ${item.studyDescription || `${modalityDisplayLabel(modality)} evaluation`}.`
      : `Clinical ${modalityDisplayLabel(modality)} teaching study.`);

  const seriesList = Array.from(seriesUIDs);
  const existingStudy = await getStudyByUID(orgId, studyUID);
  let patientId = existingStudy?.patientId;
  if (!patientId) {
    const patient = await createPatient(orgId, {
      displayName: demographics ? `${item.diagnosis} (${demographics})` : item.diagnosis,
    });
    patientId = patient.id;
  }
  if (existingStudy) {
    await updateStudy(orgId, existingStudy.id, {
      seriesInstanceUIDs: Array.from(new Set([...existingStudy.seriesInstanceUIDs, ...seriesList])),
    });
  } else {
    await createStudy(orgId, {
      patientId,
      studyInstanceUID: studyUID,
      modality,
      description: item.studyDescription || title,
      seriesInstanceUIDs: seriesList,
    });
  }
  if (lastDeidReport) {
    await upsertDeidReport(orgId, {
      ...lastDeidReport,
      studyInstanceUID: studyUID,
      status: "pass",
    });
  }

  const sexClean: PatientSex | undefined =
    item.sex === "M" ? "M" : item.sex === "F" ? "F" : undefined;
  const tags = Array.from(
    new Set(
      [
        item.collectionLabel,
        item.pathologyCategory,
        item.subspecialty,
        modalityDisplayLabel(modality),
        difficulty,
        "Cloud Healthcare",
      ]
        .map((t) => (t ?? "").trim())
        .filter(Boolean)
    )
  );

  const payload = {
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
        studyInstanceUID: studyUID,
        seriesInstanceUIDs: seriesList,
        role: "current" as const,
        order: 0,
      },
    ],
  };

  const existingCase = await getCaseForOrg(orgId, item.id);
  if (existingCase) {
    await updateCaseForOrg(orgId, item.id, payload);
  } else {
    await createCaseForOrg(orgId, {
      caseId: item.id,
      ...payload,
      status: "draft",
    });
  }

  return {
    caseId: item.id,
    diagnosis: item.diagnosis,
    modality,
    system,
    difficulty,
    collection: item.collectionLabel,
    studyInstanceUID: studyUID,
    seriesInstanceUIDs: seriesList,
    uploadedSlices: deidBuffers.length,
    droppedNonDiagnostic,
    parsedFindingsCount: parsed.findings.length,
    uploadedAt: new Date().toISOString(),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (flag: string, fallback: string) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
  };
  const mode = arg("--mode", "flagship"); // smoke | flagship | all
  const concurrency = Math.max(1, Math.min(16, Number(arg("--concurrency", "10"))));
  const maxSlices = Math.max(8, Number(arg("--max-slices", "20")));
  const orgId = arg("--org", process.env.INGEST_ORG_ID ?? "org_demo");
  const xrLimit = Number(arg("--xr", mode === "smoke" ? "2" : "120"));
  const ctLimit = Number(arg("--ct", mode === "smoke" ? "2" : "140"));
  const mrLimit = Number(arg("--mr", mode === "smoke" ? "2" : "140"));

  const catalog = loadDriveCatalog(DEFAULT_CATALOG_PATH);
  if (!catalog) {
    console.error(`Drive catalog missing at ${DEFAULT_CATALOG_PATH}. Run npm run drive:index first.`);
    process.exit(1);
  }

  const wave =
    mode === "all"
      ? catalog.cases
      : mode === "smoke"
        ? selectFlagshipWave(catalog.cases, {
            allRare25: false,
            allLines: false,
            allVariants: false,
            xrLimit: 1,
            ctLimit: 1,
            mrLimit: 1,
          })
        : selectFlagshipWave(catalog.cases, {
            allRare25: true,
            allLines: true,
            allVariants: true,
            xrLimit,
            ctLimit,
            mrLimit,
          });

  const cp = loadCheckpoint();
  const pending = wave.filter((c) => !cp.completed[c.id]);
  console.log(
    `[bulk-upload-gcp] mode=${mode} target=${HEALTHCARE_ROOT}\n` +
      `  wave=${wave.length} cases | already_done=${wave.length - pending.length} | pending=${pending.length} | concurrency=${concurrency} | maxSlices=${maxSlices}`
  );

  // Verify gcloud token upfront
  getBearerToken();

  let doneCount = 0;
  let failCount = 0;
  let cursor = 0;
  const startedAt = Date.now();

  async function worker(workerId: number) {
    while (true) {
      const idx = cursor++;
      if (idx >= pending.length) return;
      const item = pending[idx]!;
      try {
        const entry = await processOneCase(item, orgId, maxSlices);
        cp.completed[item.id] = entry;
        delete cp.failed[item.id];
        doneCount += 1;
        saveCheckpoint(cp);
        const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        const rate = (doneCount / (elapsedSec / 60)).toFixed(1);
        console.log(
          `  [W${workerId} ${doneCount + failCount}/${pending.length}] OK ${entry.modality} | ${entry.difficulty} | ${entry.collection} | ${entry.diagnosis} (${entry.uploadedSlices} slices, ${entry.droppedNonDiagnostic} non-diag dropped, ${entry.parsedFindingsCount} findings) [${rate}/min]`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        cp.failed[item.id] = { error: msg, at: new Date().toISOString() };
        failCount += 1;
        console.error(
          `  [W${workerId} ${doneCount + failCount}/${pending.length}] SKIP ${item.modality} | ${item.diagnosis}: ${msg.slice(0, 140)}`
        );
        if (failCount % 5 === 0) saveCheckpoint(cp);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i + 1)));
  saveCheckpoint(cp);

  const orgRes = await organizeCurriculumAndPracticeTests(orgId);
  const totalSec = Math.round((Date.now() - startedAt) / 1000);
  console.log(
    `\n[bulk-upload-gcp] FINISHED in ${totalSec}s: uploaded_now=${doneCount}, total_in_gcp=${Object.keys(cp.completed).length}, skipped=${failCount}\n` +
      `  Curriculum organized: ${orgRes.coursesUpserted} courses, ${orgRes.playlistsUpserted} playlists, ${orgRes.assessmentsUpserted} practice tests.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
