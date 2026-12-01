// Classify, de-identify, and STOW one upload batch.
//
// POST /api/upload calls this only after requireAuthorOrg. Each DICOM instance
// is rewritten by lib/teachingDeidentify.ts (identity tags blanked, UIDs
// remapped) before orthancIngestInstance. The gate still refuses residual
// PatientName/ID/DOB, so a rewrite that leaves PHI does not reach the archive.
// Pixel OCR is not claimed. Curated public imports do not use this module.

import AdmZip from "adm-zip";
import { createStudy, getStudyByUID, updateStudy, upsertDeidReport } from "./cases";
import { createHash } from "node:crypto";
import { DeidFailError, type DeidReport } from "./deid";
import { filterDiagnosticDicom } from "./dicomClinicalFilter";
import { scheduleSeriesBundle } from "./dicomCdn/jobs";
import { looksLikeDicomUid, readDicomUids } from "./healthcareDicom";
import { imagingStudySummary, orthancIngestInstance, orthancSeriesMeta } from "./orthanc";
import { TeachingDeidError, deidentifyTeachingInstance } from "./teachingDeidentify";
import { assertDurableStorageConfigured } from "./envSchema";
import { persistUploadReceipt } from "./importObjects";
import { forEachLimited } from "./pool";

/** Instances stored at once per upload request (archive round trips in flight). */
const STORE_CONCURRENCY = 6;

/** Cover-ready metadata for one uploaded series (mirrors UploadedSeries). */
export interface UploadSeriesOut {
  studyInstanceUID: string;
  seriesInstanceUID: string;
  studyDescription: string;
  seriesDescription?: string;
  modality?: string;
  studyDate?: string;
  orthancStudyId?: string;
  firstInstanceUID?: string;
  instances: number;
}

export interface UploadSkipped {
  name: string;
  reason: string;
}

export interface UploadIngestOk {
  stored: number;
  /** Instances already stored (same remapped SOP) and not counted again. */
  duplicates: number;
  /** Instances whose identity tags were blanked before STOW. */
  deidentified: number;
  series: UploadSeriesOut[];
  failed: UploadSkipped[];
  skipped: UploadSkipped[];
}

export type UploadIngestResult =
  | { status: 400; body: { error: string } }
  | { status: 200; body: UploadIngestOk };

interface Candidate {
  name: string;
  bytes: ArrayBuffer;
}

const JUNK_NAMES = new Set(["dicomdir", ".ds_store", "thumbs.db", "desktop.ini"]);
const NON_DICOM_EXT =
  /\.(jpe?g|png|gif|bmp|tiff?|pdf|txt|xml|html?|json|csv|xlsx?|docx?|mp4|mov|zip)$/i;

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** Heuristic: does this buffer look like a DICOM Part-10 file? */
function looksLikeDicom(bytes: ArrayBuffer): boolean {
  if (bytes.byteLength < 132) return false;
  const magic = new Uint8Array(bytes, 128, 4);
  return (
    magic[0] === 0x44 && magic[1] === 0x49 && magic[2] === 0x43 && magic[3] === 0x4d
  );
}

function classify(name: string, bytes: ArrayBuffer): { skip?: string } {
  const base = baseName(name).toLowerCase();
  if (JUNK_NAMES.has(base)) return { skip: "system file" };
  if (base.startsWith(".")) return { skip: "hidden file" };
  if (NON_DICOM_EXT.test(base)) return { skip: "not a DICOM file" };
  if (!looksLikeDicom(bytes)) return { skip: "not a DICOM file" };
  // Drop scanned requisitions, handwritten sheets, dose reports, color captures,
  // Secondary Capture (OT/SC/DOC), SR/PR/PDF, and BurnedInAnnotation=YES files.
  const clinical = filterDiagnosticDicom(new Uint8Array(bytes));
  if (!clinical.keep && clinical.reason && clinical.reason !== "unparseable DICOM") {
    return { skip: clinical.reason };
  }
  return {};
}

/** Turn an archive error into something a radiologist can act on. */
function friendlyStoreError(e: unknown): string {
  if (e instanceof TeachingDeidError) return e.userMessage;
  if (e instanceof DeidFailError || (e instanceof Error && e.message.startsWith("DEID_FAIL"))) {
    return "patient identifiers were still present after automatic de-identification";
  }
  const msg = e instanceof Error ? e.message : String(e);
  if (/-> 401\b|-> 403\b/.test(msg)) return "imaging archive rejected the server credential";
  if (/-> 4\d\d/.test(msg)) return "not a valid DICOM file";
  if (/ECONNREFUSED|fetch failed|ENOTFOUND|timeout/i.test(msg)) {
    return "imaging archive unreachable";
  }
  return "couldn't be stored";
}

/**
 * Expand zips, skip junk, and STOW each DICOM instance that passes the de-id gate.
 */
export async function ingestUpload(orgId: string, form: FormData): Promise<UploadIngestResult> {
  assertDurableStorageConfigured();
  const uploaded = form.getAll("files").filter((f): f is File => f instanceof File);
  if (uploaded.length === 0) {
    return { status: 400, body: { error: "No files were uploaded." } };
  }

  const skipped: UploadSkipped[] = [];
  const candidates: Candidate[] = [];

  for (const file of uploaded) {
    const name = baseName(file.name) || "file";
    if (/\.zip$/i.test(name)) {
      try {
        const zip = new AdmZip(Buffer.from(await file.arrayBuffer()));
        for (const entry of zip.getEntries()) {
          if (entry.isDirectory) continue;
          const entryName = baseName(entry.entryName);
          const data = entry.getData();
          const buf = data.buffer.slice(
            data.byteOffset,
            data.byteOffset + data.byteLength
          ) as ArrayBuffer;
          const { skip } = classify(entryName, buf);
          if (skip) skipped.push({ name: `${name} › ${entryName}`, reason: skip });
          else candidates.push({ name: `${name} › ${entryName}`, bytes: buf });
        }
      } catch {
        skipped.push({ name, reason: "couldn't open zip archive" });
      }
      continue;
    }

    const bytes = await file.arrayBuffer();
    const { skip } = classify(name, bytes);
    if (skip) skipped.push({ name, reason: skip });
    else candidates.push({ name, bytes });
  }

  // firstSop: an instance this upload just stored — the picker's thumbnail
  // (the Orthanc series lookup does not name one).
  const seriesMap = new Map<string, { studyId: string; count: number; firstSop?: string }>();
  const deidByStudy = new Map<string, DeidReport>();
  const seenSop = new Set<string>();
  let stored = 0;
  let duplicates = 0;
  let deidentified = 0;
  const failed: UploadSkipped[] = [];

  // Stores run STORE_CONCURRENCY at a time: one archive round trip per
  // instance, awaited serially, made a 1,000-image MR take minutes. Each
  // SOP is claimed before its await so a duplicate in the same upload is
  // still skipped.
  await forEachLimited(candidates, STORE_CONCURRENCY, async (c) => {
    let bytes = c.bytes;
    try {
      const cleaned = deidentifyTeachingInstance(new Uint8Array(c.bytes), orgId);
      if (cleaned.removed.length > 0) deidentified++;
      bytes = toArrayBuffer(cleaned.bytes);
    } catch (e) {
      failed.push({ name: c.name, reason: friendlyStoreError(e) });
      return;
    }

    const uids = readDicomUids(bytes);
    if (uids && seenSop.has(uids.sop)) {
      duplicates++;
      return;
    }
    if (uids) seenSop.add(uids.sop);

    try {
      const res = await orthancIngestInstance(bytes);
      if (!deidByStudy.has(res.ParentStudy)) {
        deidByStudy.set(res.ParentStudy, res.deidReport);
      }
      // A re-upload is all "AlreadyStored": still count it toward its series
      // (the picker would show "0 images" and no cover); `stored` stays new-only.
      if (res.Status === "AlreadyStored") duplicates++;
      else stored++;
      const existing = seriesMap.get(res.ParentSeries);
      if (existing) {
        existing.count++;
        existing.firstSop ??= uids?.sop;
      } else seriesMap.set(res.ParentSeries, { studyId: res.ParentStudy, count: 1, firstSop: uids?.sop });
    } catch (e) {
      // A failed store may be retried by a later copy of the same SOP.
      if (uids) seenSop.delete(uids.sop);
      failed.push({ name: c.name, reason: friendlyStoreError(e) });
    }
  });

  const series: UploadSeriesOut[] = [];
  const studyCache = new Map<
    string,
    { studyInstanceUID: string; studyDescription: string; studyDate?: string }
  >();
  const persistedDeidStudies = new Set<string>();
  for (const [seriesId, info] of seriesMap) {
    let resolved: { studyInstanceUID: string; out: UploadSeriesOut } | undefined;
    try {
      let study = studyCache.get(info.studyId);
      if (!study) {
        study = await imagingStudySummary(info.studyId);
        studyCache.set(info.studyId, study);
      }
      const meta = await orthancSeriesMeta(seriesId);
      resolved = {
        studyInstanceUID: study.studyInstanceUID,
        out: {
          studyInstanceUID: study.studyInstanceUID,
          seriesInstanceUID: meta.seriesInstanceUID,
          studyDescription: study.studyDescription,
          seriesDescription: meta.seriesDescription,
          modality: meta.modality,
          studyDate: study.studyDate,
          orthancStudyId: info.studyId,
          firstInstanceUID: meta.firstInstanceUID ?? info.firstSop,
          // Trust our own per-batch tally over the archive's count (which would be
          // global across multiple batches of the same series).
          instances: info.count,
        },
      };
    } catch (e) {
      // Healthcare ids are the DICOM UIDs we already parsed at STOW time.
      // If QIDO lags the store, still return the series so the case can be created.
      if (looksLikeDicomUid(seriesId) && looksLikeDicomUid(info.studyId)) {
        const report = deidByStudy.get(info.studyId);
        resolved = {
          studyInstanceUID: report?.studyInstanceUID || info.studyId,
          out: {
            studyInstanceUID: info.studyId,
            seriesInstanceUID: seriesId,
            studyDescription: "Study",
            orthancStudyId: info.studyId,
            firstInstanceUID: info.firstSop,
            instances: info.count,
          },
        };
      } else {
        failed.push({
          name: `series ${seriesId.slice(0, 8)}`,
          reason: friendlyStoreError(e),
        });
      }
    }
    if (resolved) {
      const report = deidByStudy.get(info.studyId);
      if (report && !persistedDeidStudies.has(info.studyId)) {
        await upsertDeidReport(orgId, {
          ...report,
          studyInstanceUID: resolved.studyInstanceUID,
          studyId: info.studyId,
        });
        persistedDeidStudies.add(info.studyId);
      }
      series.push(resolved.out);
    }
  }

  if (stored > 0 || duplicates > 0) await persistUploadReceipt(orgId, series, { stored, duplicates });

  // The org owns what it just uploaded — now, not when the case is saved.
  // Until then the access gate (lib/studyAccess.ts) 404'd the series picker's
  // covers. The case route attaches the patient later.
  await registerUploadedStudies(orgId, series);

  // Convert each touched series to HTJ2K + previews once the upload settles
  // (lib/dicomCdn/jobs.ts). Reads the de-identified bytes back from the
  // archive, so it never sees anything the gate above did not pass. No-op
  // unless the shared GCS bucket or a legacy/local bundle store is set.
  if (stored > 0) {
    for (const s of series) scheduleSeriesBundle(s.studyInstanceUID, s.seriesInstanceUID);
  }

  return { status: 200, body: { stored, duplicates, deidentified, series, failed, skipped } };
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * One Study record per uploaded StudyInstanceUID for this org, with no patient
 * yet. The id is derived from org + UID, so concurrent upload batches write the
 * same record instead of duplicates. Series UIDs are merged in.
 */
async function registerUploadedStudies(orgId: string, series: readonly UploadSeriesOut[]): Promise<void> {
  const byStudy = new Map<string, UploadSeriesOut[]>();
  for (const s of series) {
    if (!looksLikeDicomUid(s.studyInstanceUID)) continue;
    byStudy.set(s.studyInstanceUID, [...(byStudy.get(s.studyInstanceUID) ?? []), s]);
  }
  for (const [studyInstanceUID, rows] of byStudy) {
    const uids = rows.map((r) => r.seriesInstanceUID);
    try {
      const existing = await getStudyByUID(orgId, studyInstanceUID);
      if (existing) {
        const merged = [...new Set([...existing.seriesInstanceUIDs, ...uids])];
        if (merged.length !== existing.seriesInstanceUIDs.length) {
          await updateStudy(orgId, existing.id, { seriesInstanceUIDs: merged });
        }
        continue;
      }
      const first = rows[0]!;
      await createStudy(orgId, {
        id: `stu_up_${createHash("sha256").update(`${orgId}\u0000${studyInstanceUID}`).digest("hex").slice(0, 24)}`,
        patientId: "",
        studyInstanceUID,
        studyDate: first.studyDate,
        modality: first.modality,
        description: first.studyDescription,
        orthancStudyId: first.orthancStudyId,
        seriesInstanceUIDs: uids,
      });
    } catch {
      // The upload stands; the case route still creates the record on save.
    }
  }
}
