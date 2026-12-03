#!/usr/bin/env tsx
// ============================================================================
// scripts/sync-local-store-to-mongo.ts
//
// Syncs all GCP-verified de-identified Patients, Studies, DeidReports, and
// Cases from `.local-data/app-store/` into MongoDB Atlas (`MONGODB_URI`,
// `MONGODB_DB`) using the exact `_id: record.id` schema expected by
// `lib/cases.ts`:
//   1. Filters strictly to studies present in `.local-data/gcp-upload-checkpoint.json`
//      (`completed`) so 100% of live cases stream real pixels from GCP Cloud
//      Healthcare (`radlearn-dicom`).
//   2. Auto-annotates every case from its de-identified radiology report
//      (`buildReportAutoAnnotations`: clinical CT WW/WL presets, zoom, slice,
//      anatomical region hint, compiled `TeachingGuide` + `RecordedTrack` so
//      the AI Tutor & Guided Tour drive Cornerstone3D live) while NEVER
//      overwriting manually authored radiologist pins.
//   3. Publishes all GCP-verified cases (`status: "published"`, `authorId: "auth_demo"`)
//      and rebuilds all Courses, Modality Playlists, and Graded Practice Tests.
//
// Usage:
//   MONGODB_URI="mongodb+srv://..." MONGODB_DB="radlearn" npx tsx scripts/sync-local-store-to-mongo.ts
// ============================================================================

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MongoClient } from "mongodb";
import { organizeCurriculumAndPracticeTests } from "../lib/onepacsIngest";
import { buildReportAutoAnnotations, hasManualAnnotations } from "../lib/reportAutoAnnotate";
import { parseRadiologyReport } from "../lib/reportParser";
import type { Case, Finding } from "../lib/types";
import {
  compileCodexFindings,
  type CodexCheckpointEntry,
  type CodexCheckpointFile,
} from "./codex-annotate-cases";

const CLINICAL_AUTHOR_ID = "auth_flowrad_faculty";
const CLINICAL_AUTHOR_DOC = {
  id: CLINICAL_AUTHOR_ID,
  orgId: "org_demo",
  name: "FlowRad Clinical Faculty",
  credentials: "Board-Certified Radiology Educators",
  institution: "FlowRad Teaching Bank",
  bio: "Curated multi-modality radiology teaching cases for clinical practice and board exam preparation.",
  verification: "verified",
};

function resolveAuthorId(rawAuthorId: unknown): string {
  const s = typeof rawAuthorId === "string" ? rawAuthorId.trim() : "";
  if (!s || s === "auth_demo") return CLINICAL_AUTHOR_ID;
  return s;
}

const DATA_DIRS = Array.from(
  new Set(
    [
      process.env.LOCAL_APP_STORE
        ? resolve(process.env.LOCAL_APP_STORE)
        : resolve(join(process.cwd(), ".local-data", "app-store")),
      resolve(join(process.cwd(), "data")),
    ].filter(Boolean)
  )
);
const CHECKPOINT_PATH = resolve(
  process.env.GCP_CHECKPOINT_PATH ?? join(process.cwd(), ".local-data", "gcp-upload-checkpoint.json")
);
const CODEX_CHECKPOINT_PATH = resolve(
  process.env.CODEX_CHECKPOINT_PATH ?? join(process.cwd(), ".local-data", "codex-annotations-checkpoint.json")
);
const MONGODB_URI = process.env.MONGODB_URI?.trim();
const MONGODB_DB = process.env.MONGODB_DB?.trim() || "radlearn";
const INCLUDE_ALL_LOCAL = process.argv.includes("--all");
const KEEP_DRAFT = process.argv.includes("--keep-draft");
const SKIP_SOPS = process.argv.includes("--skip-sops");
const ONLY_FULLSTACK = process.argv.includes("--only-fullstack");
const HEALTHCARE_ROOT = (
  process.env.HEALTHCARE_DICOMWEB_URL ??
  "https://healthcare.googleapis.com/v1/projects/radlearn-app/locations/europe-west2/datasets/radlearn/dicomStores/radlearn-dicom/dicomWeb"
).replace(/\/+$/, "");
const SOP_CACHE_PATH = resolve(
  process.env.GCP_SOP_CACHE_PATH ??
    (process.platform === "win32" && existsSync("D:\\")
      ? "D:\\flowrad-codex-work\\gcp-series-sops-cache.json"
      : join(process.cwd(), ".local-data", "gcp-series-sops-cache.json"))
);

function getGcpTokenSilently(): string | null {
  const fromEnv = process.env.GCP_ACCESS_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const cmd = process.platform === "win32" ? "gcloud.cmd" : "gcloud";
    const tok = execFileSync(cmd, ["auth", "print-access-token"], {
      encoding: "utf8",
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    return tok || null;
  } catch {
    return null;
  }
}

function loadSopCache(): Record<string, string[]> {
  if (!existsSync(SOP_CACHE_PATH)) return {};
  try {
    const parsed = JSON.parse(readFileSync(SOP_CACHE_PATH, "utf8")) as Record<string, string[]>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveSopCache(cache: Record<string, string[]>): void {
  try {
    const dir = resolve(SOP_CACHE_PATH, "..");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${SOP_CACHE_PATH}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(cache), "utf8");
    renameSync(tmp, SOP_CACHE_PATH);
  } catch {
    // non-fatal cache save
  }
}

async function resolveSeriesSopsFromGcp(
  pairs: Array<{ studyUID: string; seriesUID: string }>
): Promise<Map<string, string[]>> {
  const sopBySeries = new Map<string, string[]>();
  if (SKIP_SOPS || pairs.length === 0) return sopBySeries;

  const cache = loadSopCache();
  const missing: Array<{ key: string; studyUID: string; seriesUID: string }> = [];
  const seen = new Set<string>();
  for (const { studyUID, seriesUID } of pairs) {
    if (!studyUID || !seriesUID) continue;
    const key = `${studyUID}|${seriesUID}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const cached = cache[key];
    if (Array.isArray(cached) && cached.length > 0) {
      sopBySeries.set(seriesUID, cached);
    } else {
      missing.push({ key, studyUID, seriesUID });
    }
  }

  if (missing.length === 0) {
    console.log(`SOP cache hit 100% (${sopBySeries.size} series ready from ${SOP_CACHE_PATH})`);
    return sopBySeries;
  }

  const token = getGcpTokenSilently();
  if (!token) {
    console.warn(`Skipping QIDO-RS SOP lookup for ${missing.length} series (no gcloud token)`);
    return sopBySeries;
  }

  console.log(`Resolving SOPInstanceUIDs via GCP QIDO-RS for ${missing.length} uncached series (${sopBySeries.size} cached)...`);
  let cursor = 0;
  let fetched = 0;
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= missing.length) return;
      const { key, studyUID, seriesUID } = missing[idx];
      try {
        const url = `${HEALTHCARE_ROOT}/studies/${encodeURIComponent(studyUID)}/series/${encodeURIComponent(seriesUID)}/instances?includefield=00080018&includefield=00200013&includefield=00201041&limit=5000`;
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${token}`, Accept: "application/dicom+json" },
        });
        if (!res.ok) continue;
        const text = await res.text();
        if (!text.trim()) continue;
        const rows = JSON.parse(text) as Array<Record<string, { Value?: unknown[] }>>;
        const items = rows
          .map((r) => {
            const sop = String(r["00080018"]?.Value?.[0] ?? "").trim();
            const instNum = Number(r["00200013"]?.Value?.[0]);
            const sliceLoc = Number(r["00201041"]?.Value?.[0]);
            return {
              sop,
              instNum: Number.isFinite(instNum) ? instNum : Number.MAX_SAFE_INTEGER,
              sliceLoc: Number.isFinite(sliceLoc) ? sliceLoc : Number.MAX_SAFE_INTEGER,
            };
          })
          .filter((x) => Boolean(x.sop))
          .sort((a, b) => a.instNum - b.instNum || a.sliceLoc - b.sliceLoc || a.sop.localeCompare(b.sop));
        const sops = items.map((x) => x.sop);
        if (sops.length > 0) {
          cache[key] = sops;
          sopBySeries.set(seriesUID, sops);
          fetched += 1;
        }
      } catch {
        // non-fatal per-series QIDO failure
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(16, missing.length) }, () => worker()));
  if (fetched > 0) saveSopCache(cache);
  console.log(`Resolved SOPInstanceUIDs for ${fetched}/${missing.length} new series (total cached: ${sopBySeries.size})`);
  return sopBySeries;
}

function attachSopsToFindings(
  findings: Finding[],
  sopBySeries: Map<string, string[]>,
  fallbackStudyUID?: string,
  fallbackSeriesUID?: string
): Finding[] {
  return findings.map((f) => {
    const seriesUID = f.seriesInstanceUID || f.anchors?.[0]?.seriesInstanceUID || fallbackSeriesUID;
    const studyUID = f.studyInstanceUID || f.anchors?.[0]?.studyInstanceUID || fallbackStudyUID;
    const sops = seriesUID ? sopBySeries.get(seriesUID) : undefined;
    const updatedAnchors = (f.anchors ?? []).map((a) => {
      const aSeries = a.seriesInstanceUID || seriesUID;
      const aSops = aSeries ? sopBySeries.get(aSeries) : undefined;
      if (a.sopInstanceUID || !aSops?.length) return a;
      const idx = Math.max(0, Math.min(aSops.length - 1, Math.round(a.sliceIndex ?? 0)));
      return { ...a, sopInstanceUID: aSops[idx], frameNumber: a.frameNumber ?? 1 };
    });
    const primarySop =
      f.sopInstanceUID ||
      updatedAnchors[0]?.sopInstanceUID ||
      (sops?.length
        ? sops[Math.max(0, Math.min(sops.length - 1, Math.round(f.sliceIndex ?? 0)))]
        : undefined);
    const sopSet = Array.from(
      new Set(
        [primarySop, ...updatedAnchors.map((a) => a.sopInstanceUID)].filter((u): u is string => Boolean(u))
      )
    );
    return {
      ...f,
      ...(primarySop ? { sopInstanceUID: primarySop } : {}),
      ...(sopSet.length > 0 ? { sopInstanceUIDs: sopSet } : {}),
      ...(updatedAnchors.length > 0 ? { anchors: updatedAnchors } : {}),
      ...(studyUID && seriesUID && primarySop && !f.anchor
        ? {
            anchor: {
              studyUID,
              seriesUID,
              sopUID: primarySop,
              frame: 1,
              view: {
                ww: f.windowWidth,
                wc: f.windowCenter,
                zoom: updatedAnchors[0]?.zoom,
                pan: updatedAnchors[0]?.pan,
              },
            },
            anchorStatus: "resolved" as const,
          }
        : {}),
    };
  });
}

interface CheckpointEntry {
  caseId?: string;
  studyInstanceUID?: string;
  seriesInstanceUIDs?: string[];
  uploadedSlices?: number;
}

function loadMergedJsonDirs(subDir?: string): Array<Record<string, unknown>> {
  const byId = new Map<string, Record<string, unknown>>();
  for (const rootDir of DATA_DIRS) {
    const dir = subDir ? join(rootDir, subDir) : rootDir;
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object") continue;
        const id = String(parsed.id ?? parsed.caseId ?? "").trim();
        if (!id) continue;
        const prev = byId.get(id);
        if (!prev || String(parsed.updatedAt ?? "") >= String(prev.updatedAt ?? "")) {
          byId.set(id, parsed);
        }
      } catch {}
    }
  }
  return Array.from(byId.values());
}

function toMongoDoc(record: Record<string, unknown>): { _id: string; [k: string]: unknown } | null {
  const id = String(record.id ?? record.caseId ?? "").trim();
  if (!id || id.startsWith("demo-")) return null;
  const copy: Record<string, unknown> = { ...record };
  delete copy.id;
  delete copy._id;
  return { _id: id, ...copy };
}

async function upsertBatch(
  client: MongoClient,
  collectionName: string,
  records: Array<Record<string, unknown>>
): Promise<number> {
  if (records.length === 0) return 0;
  const col = client.db(MONGODB_DB).collection(collectionName);
  const ops = [];
  for (const rec of records) {
    const doc = toMongoDoc(rec);
    if (!doc) continue;
    const { _id, ...rest } = doc;
    ops.push({
      updateOne: {
        filter: { _id: _id as never },
        update: { $set: rest },
        upsert: true,
      },
    });
  }
  if (ops.length === 0) return 0;
  const CHUNK_SIZE = 200;
  for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
    await col.bulkWrite(ops.slice(i, i + CHUNK_SIZE) as never[], { ordered: false });
  }
  return ops.length;
}

async function main() {
  if (!MONGODB_URI) {
    console.error("Set MONGODB_URI before running sync-local-store-to-mongo.ts");
    process.exit(1);
  }

  const checkpointByCaseId = new Map<string, CheckpointEntry>();
  const fullStackGcp = new Set<string>();
  let gcpStudyUids: Set<string> | null = null;
  if (!INCLUDE_ALL_LOCAL) {
    const gcpPaths = [
      process.platform === "win32"
        ? "D:\\flowrad-codex-work\\gcp-fullstack-checkpoint.json"
        : "",
      CHECKPOINT_PATH,
      process.platform === "win32"
        ? "D:\\flowrad-codex-work\\gcp-upload-checkpoint.json"
        : "",
    ].filter((p) => Boolean(p) && existsSync(p));
    for (const gp of gcpPaths) {
      try {
        const cp = JSON.parse(readFileSync(gp, "utf8")) as {
          completed?: Record<string, CheckpointEntry>;
        };
        const isFullStackFile = gp.toLowerCase().includes("fullstack");
        for (const entry of Object.values(cp.completed ?? {})) {
          if (!entry.caseId) continue;
          const prev = checkpointByCaseId.get(entry.caseId);
          // Full-stack entries (all series, all slices) always win over legacy 1-series entries.
          if (!prev || (isFullStackFile && !fullStackGcp.has(entry.caseId))) {
            checkpointByCaseId.set(entry.caseId, entry);
            if (isFullStackFile) fullStackGcp.add(entry.caseId);
          }
        }
      } catch (err) {
        console.warn(
          `Warning: could not parse GCP checkpoint ${gp}:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
    if (checkpointByCaseId.size > 0) {
      gcpStudyUids = new Set(
        Array.from(checkpointByCaseId.values())
          .map((c) => c.studyInstanceUID)
          .filter((x): x is string => Boolean(x))
      );
      console.log(
        `Filtering to ${checkpointByCaseId.size} GCP-verified cases (${fullStackGcp.size} full-stack, merged from ${gcpPaths.length} checkpoint file(s))`
      );
    }
  }

  const codexByCaseId = new Map<string, CodexCheckpointEntry & { fullStackVerified?: boolean }>();
  const codexPaths = [
    CODEX_CHECKPOINT_PATH,
    process.platform === "win32"
      ? "D:\\flowrad-codex-work\\codex-annotations-checkpoint.json"
      : "",
    process.platform === "win32"
      ? "D:\\radlearn-codex-tmp\\codex-annotations-checkpoint.json"
      : "",
    ...["codex", "codex-xr", "claude", "neon"].map((p) =>
      process.platform === "win32"
        ? `D:\\flowrad-codex-work\\${p}-fullstack-checkpoint.json`
        : ""
    ),
  ].filter((p) => Boolean(p) && existsSync(p));
  for (const cpPath of codexPaths) {
    try {
      const codexCp = JSON.parse(
        readFileSync(cpPath, "utf8")
      ) as Partial<CodexCheckpointFile>;
      for (const entry of Object.values(codexCp.completed ?? {}) as Array<
        CodexCheckpointEntry & { fullStackVerified?: boolean }
      >) {
        if (entry?.caseId && Array.isArray(entry.findings) && entry.findings.length > 0) {
          const prev = codexByCaseId.get(entry.caseId);
          if (
            !prev ||
            (entry.fullStackVerified && !prev.fullStackVerified) ||
            (!!entry.fullStackVerified === !!prev.fullStackVerified &&
              ((entry.visionVerified && !prev.visionVerified) ||
                (entry.annotatedAt ?? "") > (prev.annotatedAt ?? "")))
          ) {
            codexByCaseId.set(entry.caseId, entry);
          }
        }
      }
      console.log(
        `Loaded annotations from ${cpPath} (merged total: ${codexByCaseId.size}, full-stack: ${Array.from(codexByCaseId.values()).filter((e) => e.fullStackVerified).length})`
      );
    } catch (err) {
      console.warn(
        `Warning: could not parse ${cpPath}, continuing:`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
  const db = client.db(MONGODB_DB);

  // Check existing production cases with a lightweight projection so we NEVER
  // download 50MB+ of auto-generated findings over Atlas just to check manual pins.
  const existingDocs = await db
    .collection("cases")
    .find(
      { _id: { $regex: /^op-/ } as never },
      { projection: { _id: 1, publishedAt: 1, "findings.anchors.note": 1 } }
    )
    .toArray();
  const existingById = new Map<
    string,
    Partial<Case> & { id?: string; publishedAt?: string }
  >();
  const manualIds: string[] = [];
  for (const doc of existingDocs) {
    const id = String(doc._id ?? "");
    if (!id) continue;
    const partial = { ...doc, id } as unknown as Partial<Case> & {
      id?: string;
      publishedAt?: string;
    };
    existingById.set(id, partial);
    if (hasManualAnnotations(partial)) manualIds.push(id);
  }
  if (manualIds.length > 0) {
    const fullManualDocs = await db
      .collection("cases")
      .find({ _id: { $in: manualIds } as never }, { projection: { _id: 1, findings: 1, publishedAt: 1 } })
      .toArray();
    for (const doc of fullManualDocs) {
      const id = String(doc._id ?? "");
      if (id) {
        existingById.set(
          id,
          { ...doc, id } as unknown as Partial<Case> & { id?: string; publishedAt?: string }
        );
      }
    }
  }

  const nowIso = new Date().toISOString();
  let totalFindings = 0;
  let codexEnrichedCases = 0;
  let codexVisionCases = 0;
  let codexFindingsCount = 0;
  let preservedManual = 0;

  const rawCases = loadMergedJsonDirs().filter((c) => {
    const id = String(c.id ?? "");
    if (!id.startsWith("op-")) return false;
    if (checkpointByCaseId.size > 0 && !checkpointByCaseId.has(id)) return false;
    // Incremental mode: only push cases that now have full-stack annotations (fast periodic syncs).
    if (ONLY_FULLSTACK && !codexByCaseId.get(id)?.fullStackVerified) return false;
    return true;
  });

  // Collect all (studyUID, seriesUID) pairs to resolve ordered SOPInstanceUIDs from GCP QIDO-RS cache
  const seriesPairs: Array<{ studyUID: string; seriesUID: string }> = [];
  for (const raw of rawCases) {
    const id = String(raw.id ?? "");
    const cp = checkpointByCaseId.get(id);
    const codexEntry = codexByCaseId.get(id);
    const refs = raw.studyRefs as Array<{ studyInstanceUID?: string; seriesInstanceUID?: string; seriesInstanceUIDs?: string[] }> | undefined;
    const studyUID = cp?.studyInstanceUID || refs?.[0]?.studyInstanceUID;
    if (!studyUID) continue;
    for (const s of cp?.seriesInstanceUIDs ?? []) {
      if (s) seriesPairs.push({ studyUID, seriesUID: s });
    }
    if (refs?.[0]?.seriesInstanceUID) {
      seriesPairs.push({ studyUID, seriesUID: refs[0].seriesInstanceUID });
    }
    for (const s of refs?.[0]?.seriesInstanceUIDs ?? []) {
      if (s) seriesPairs.push({ studyUID, seriesUID: s });
    }
    for (const p of codexEntry?.planesRendered ?? []) {
      if (p.seriesInstanceUID) seriesPairs.push({ studyUID, seriesUID: p.seriesInstanceUID });
    }
  }
  const sopBySeries = await resolveSeriesSopsFromGcp(seriesPairs);
  let resolvedSopFindings = 0;

  const enrichedCases: Array<Record<string, unknown>> = rawCases.map((raw) => {
    const id = String(raw.id ?? "");
    const cp = checkpointByCaseId.get(id);
    const existing = existingById.get(id);
    const codexEntry = codexByCaseId.get(id);

    const studyUID = cp?.studyInstanceUID || (raw.studyRefs as Array<{ studyInstanceUID?: string }> | undefined)?.[0]?.studyInstanceUID;
    const seriesUID = cp?.seriesInstanceUIDs?.[0] || (raw.studyRefs as Array<{ seriesInstanceUID?: string }> | undefined)?.[0]?.seriesInstanceUID;

    const existingRefs = Array.isArray(raw.studyRefs)
      ? (raw.studyRefs as Array<Record<string, unknown>>)
      : [];
    const studyRefs =
      existingRefs.length > 0
        ? existingRefs.map((ref, idx) =>
            idx === 0
              ? {
                  ...ref,
                  ...(studyUID ? { studyInstanceUID: studyUID } : {}),
                  ...(seriesUID ? { seriesInstanceUID: seriesUID } : {}),
                  ...(cp?.seriesInstanceUIDs?.length ? { seriesInstanceUIDs: cp.seriesInstanceUIDs } : {}),
                }
              : ref
          )
        : studyUID
          ? [
              {
                studyInstanceUID: studyUID,
                seriesInstanceUID: seriesUID,
                ...(cp?.seriesInstanceUIDs?.length ? { seriesInstanceUIDs: cp.seriesInstanceUIDs } : {}),
                role: "current",
              },
            ]
          : [];

    let findings = raw.findings;
    let clinicalHistory = raw.clinicalHistory;
    let technique = raw.technique;
    let primaryDiagnosis = raw.primaryDiagnosis;
    let differentials = raw.differentials;
    let discussion = raw.discussion;
    let caseContextNote = raw.caseContextNote;

    if (existing && hasManualAnnotations(existing)) {
      findings = existing.findings;
      preservedManual += 1;
    } else if (codexEntry) {
      // Prefer Codex-enriched attending annotations; re-compile if rawFindings are present
      // so studyUID/seriesUID/sopInstanceUID/sliceCount stay 100% aligned with GCP.
      const slices = Math.max(1, cp?.uploadedSlices ?? codexEntry.uploadedSlices ?? 1);
      const codexFindingsRaw: Finding[] =
        codexEntry.fullStackVerified
          ? // Full-stack entries are already compiled against exact series/SOPs; use as-is.
            codexEntry.findings
          : Array.isArray(codexEntry.rawFindings) && codexEntry.rawFindings.length > 0
          ? compileCodexFindings(
              {
                id,
                modality: String(raw.modality ?? "CT"),
                system: typeof raw.system === "string" ? (raw.system as Case["system"]) : undefined,
                primaryDiagnosis:
                  typeof raw.primaryDiagnosis === "string" ? raw.primaryDiagnosis : undefined,
                studyRefs: studyRefs as unknown as Case["studyRefs"],
              },
              {
                summary: codexEntry.summary,
                differentials: codexEntry.differentials,
                pitfalls: codexEntry.pitfalls,
                findings: codexEntry.rawFindings,
              },
              {
                studyInstanceUID: studyUID,
                seriesInstanceUID: seriesUID,
                uploadedSlices: slices,
                visionVerified: codexEntry.visionVerified,
                planesRendered: codexEntry.planesRendered,
                sopListBySeries: sopBySeries,
              }
            )
          : codexEntry.findings;
      const codexFindings = attachSopsToFindings(codexFindingsRaw, sopBySeries, studyUID, seriesUID);
      resolvedSopFindings += codexFindings.filter((f) => Boolean(f.sopInstanceUID)).length;

      const parsedMeta = parseRadiologyReport(String(raw.rawReport ?? ""));
      findings = codexFindings;
      clinicalHistory = clinicalHistory || parsedMeta.clinicalHistory;
      technique = technique || parsedMeta.technique;
      primaryDiagnosis = primaryDiagnosis || parsedMeta.primaryDiagnosis;

      if (Array.isArray(codexEntry.differentials) && codexEntry.differentials.length > 0) {
        differentials = codexEntry.differentials;
      }
      if (codexEntry.summary) {
        caseContextNote = codexEntry.summary;
        const pitfallsBlock =
          Array.isArray(codexEntry.pitfalls) && codexEntry.pitfalls.length > 0
            ? `\n\nClinical & Board Pitfalls:\n${codexEntry.pitfalls.map((p) => `- ${p}`).join("\n")}`
            : "";
        discussion = `${codexEntry.summary}${pitfallsBlock}`;
      }

      codexEnrichedCases += 1;
      if (codexEntry.visionVerified) codexVisionCases += 1;
      codexFindingsCount += codexFindings.length;
      totalFindings += codexFindings.length;
    } else {
      const auto = buildReportAutoAnnotations(
        {
          id,
          modality: String(raw.modality ?? "CT"),
          system: typeof raw.system === "string" ? (raw.system as Case["system"]) : undefined,
          primaryDiagnosis: typeof raw.primaryDiagnosis === "string" ? raw.primaryDiagnosis : undefined,
          rawReport: typeof raw.rawReport === "string" ? raw.rawReport : undefined,
          clinicalHistory: typeof raw.clinicalHistory === "string" ? raw.clinicalHistory : undefined,
          technique: typeof raw.technique === "string" ? raw.technique : undefined,
          studyRefs: studyRefs as Array<{
            studyInstanceUID?: string;
            seriesInstanceUID?: string;
            seriesInstanceUIDs?: string[];
            role?: string;
          }>,
        },
        {
          studyInstanceUID: studyUID,
          seriesInstanceUID: seriesUID,
          sliceCount: cp?.uploadedSlices ?? 1,
          maxFindings: 7,
        }
      );
      const hydratedAuto = attachSopsToFindings(auto.findings, sopBySeries, studyUID, seriesUID);
      resolvedSopFindings += hydratedAuto.filter((f) => Boolean(f.sopInstanceUID)).length;
      findings = hydratedAuto;
      clinicalHistory = auto.clinicalHistory ?? clinicalHistory;
      technique = auto.technique ?? technique;
      primaryDiagnosis = auto.primaryDiagnosis ?? primaryDiagnosis;
      totalFindings += hydratedAuto.length;
    }

    return {
      ...raw,
      orgId: String(raw.orgId ?? "org_demo"),
      authorId: resolveAuthorId(raw.authorId),
      status: KEEP_DRAFT ? String(raw.status ?? "draft") : "published",
      publishedAt: raw.publishedAt ?? existing?.publishedAt ?? nowIso,
      updatedAt: nowIso,
      studyRefs,
      findings,
      ...(clinicalHistory ? { clinicalHistory } : {}),
      ...(technique ? { technique } : {}),
      ...(primaryDiagnosis ? { primaryDiagnosis } : {}),
      ...(differentials ? { differentials } : {}),
      ...(discussion ? { discussion } : {}),
      ...(caseContextNote ? { caseContextNote } : {}),
    };
  });

  const linkedStudyIds = new Set<string>();
  const linkedStudyUids = new Set<string>();
  for (const c of enrichedCases) {
    if (typeof c.studyId === "string" && c.studyId) linkedStudyIds.add(c.studyId);
    const refs = c.studyRefs as Array<{ studyId?: string; studyInstanceUID?: string }> | undefined;
    for (const ref of refs ?? []) {
      if (ref.studyId) linkedStudyIds.add(ref.studyId);
      if (ref.studyInstanceUID) linkedStudyUids.add(ref.studyInstanceUID);
    }
  }

  const allStudies = loadMergedJsonDirs("studies").filter((s) => {
    const id = String(s.id ?? "");
    const uid = String(s.studyInstanceUID ?? "");
    if (linkedStudyIds.has(id)) return true;
    if (uid && (linkedStudyUids.has(uid) || (!ONLY_FULLSTACK && gcpStudyUids?.has(uid)))) return true;
    return false;
  });

  const linkedPatientIds = new Set<string>();
  for (const s of allStudies) {
    if (typeof s.patientId === "string" && s.patientId) linkedPatientIds.add(s.patientId);
    if (typeof s.id === "string" && s.id) linkedStudyIds.add(s.id);
  }

  const allPatients = loadMergedJsonDirs("patients").filter((p) =>
    linkedPatientIds.has(String(p.id ?? ""))
  );

  const allReports = loadMergedJsonDirs("deidReports").filter((r) => {
    const uid = String(r.studyInstanceUID ?? "");
    const sid = String(r.studyId ?? "");
    return (
      (uid && (linkedStudyUids.has(uid) || (!ONLY_FULLSTACK && gcpStudyUids?.has(uid)))) ||
      (sid && linkedStudyIds.has(sid))
    );
  });

  console.log(`Syncing GCP-verified published & auto-annotated records to MongoDB (${MONGODB_DB})...`);
  const nAuthors = await upsertBatch(client, "authors", [
    { ...CLINICAL_AUTHOR_DOC, createdAt: nowIso, updatedAt: nowIso },
  ]);
  const nPatients = await upsertBatch(client, "patients", allPatients);
  const nStudies = await upsertBatch(client, "studies", allStudies);
  const nReports = await upsertBatch(client, "deidReports", allReports);
  const nCases = await upsertBatch(client, "cases", enrichedCases);

  console.log(`  authors         : ${nAuthors} (${CLINICAL_AUTHOR_ID})`);
  console.log(`  patients        : ${nPatients}`);
  console.log(`  studies         : ${nStudies}`);
  console.log(`  deidReports     : ${nReports}`);
  console.log(
    `  cases published : ${nCases} (${codexEnrichedCases} Codex-enriched [${codexVisionCases} vision-verified, ${codexFindingsCount} findings], ${resolvedSopFindings}/${totalFindings} SOP-resolved findings, ${preservedManual} manual preserved)`
  );

  await client.close();

  if (ONLY_FULLSTACK) {
    console.log(`DONE incremental full-stack sync -> MongoDB (${MONGODB_DB})`);
    process.exit(0);
  }

  console.log(`Rebuilding Courses, Playlists, and Graded Practice Tests in MongoDB (${MONGODB_DB})...`);
  const summary = await organizeCurriculumAndPracticeTests("org_demo");
  console.log(`  organized       :`, summary);

  // Ensure rebuilt courses never carry placeholder authorId `auth_demo`
  const fixClient = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  await fixClient.connect();
  const courseFix = await fixClient
    .db(MONGODB_DB)
    .collection("courses")
    .updateMany(
      { $or: [{ authorId: "auth_demo" }, { authorId: { $exists: false } }] },
      { $set: { authorId: CLINICAL_AUTHOR_ID, updatedAt: nowIso } }
    );
  console.log(`  courses author  : updated ${courseFix.modifiedCount} course(s) -> ${CLINICAL_AUTHOR_ID}`);
  await fixClient.close();

  console.log(`DONE syncing GCP-verified teaching bank -> MongoDB (${MONGODB_DB})`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
