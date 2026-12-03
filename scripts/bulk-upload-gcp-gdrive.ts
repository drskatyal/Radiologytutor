#!/usr/bin/env tsx
// ============================================================================
// scripts/bulk-upload-gcp-gdrive.ts
//
// Resumable, disk-safe, rate-limit-resilient Google Drive API (`gdrive readonly`)
// -> local D:\ staging -> strict clinical de-identification -> batch multipart
// STOW-RS uploader to GCP Cloud Healthcare (`radlearn-dicom`).
//
// Zero `G:\My Drive` mount needed. Zero large temp files on C:\ drive:
//   - All staging downloads, Drive folder index cache, and backup checkpoints
//     live under `D:\flowrad-codex-work\`.
//   - Each case's `D:\flowrad-codex-work\drive-staging\<caseId>` folder is
//     deleted IMMEDIATELY in `finally {}` right after uploading.
//
// Safety guarantees on EVERY instance before leaving the local machine:
//   1. Strict Ultrasound exclusion (ZERO US studies or instances).
//   2. `filterDiagnosticDicom()` drops Secondary Capture, OT/DOC/SR/PR/PDF,
//      scanned requisitions, handwritten tech sheets, dose reports, color RGB
//      screen captures, and BurnedInAnnotation=YES files.
//   3. `deidentifyTeachingInstance()` strips all PHI/private tags and remaps
//      Study/Series/SOP UIDs deterministically.
//   4. `assertDeidPass(inspectDicomBytes(...))` verifies ZERO residual PHI.
//   5. `deidentifyReportText()` scrubs every radiology report.
//   6. ONLY uses `gdrive readonly ...` commands (NEVER `mutate`).
//
// Usage:
//   npx tsx scripts/bulk-upload-gcp-gdrive.ts --limit 3 --concurrency 3 --sync-every 0
//   npx tsx scripts/bulk-upload-gcp-gdrive.ts --concurrency 4 --sync-every 25
// ============================================================================

import { execSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  promises as fsp,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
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

const ROOT_DRIVE_FOLDER_ID =
  process.env.ONEPACS_DRIVE_FOLDER_ID?.trim() || "10n1eNW3F_--41KjDZox4QQvb2hm_gtiC";

const GDRIVE_ACCOUNT = process.env.AGY_ACCOUNT?.trim() || "drskatyal@gmail.com";

const HAS_D_DRIVE = process.platform === "win32" && existsSync("D:\\");
const WORK_ROOT = resolve(
  process.env.DRIVE_WORK_DIR ??
    (HAS_D_DRIVE ? "D:\\flowrad-codex-work" : join(process.cwd(), ".local-data", "drive-work"))
);
const STAGING_ROOT = join(WORK_ROOT, "drive-staging");
const GDRIVE_INDEX_PATH = join(WORK_ROOT, "gdrive-file-index.json");
const BACKUP_CHECKPOINT_PATH = join(WORK_ROOT, "gcp-upload-checkpoint.json");
const FULLSTACK_CHECKPOINT_PATH = join(WORK_ROOT, "gcp-fullstack-checkpoint.json");

// Parallel multipart STOW-RS batches per study (tunable via --batch-concurrency / env).
let BATCH_CONCURRENCY = Math.max(1, Number(process.env.STOW_BATCH_CONCURRENCY ?? "3"));

function createUploadPool(limit: number) {
  const inflight = new Set<Promise<void>>();
  let firstErr: Error | null = null;
  return {
    async submit(fn: () => Promise<void>): Promise<void> {
      if (firstErr) throw firstErr;
      while (inflight.size >= limit) await Promise.race(Array.from(inflight));
      if (firstErr) throw firstErr;
      const p: Promise<void> = fn()
        .catch((e) => {
          if (!firstErr) firstErr = e instanceof Error ? e : new Error(String(e));
        })
        .finally(() => {
          inflight.delete(p);
        });
      inflight.add(p);
    },
    async drain(): Promise<void> {
      await Promise.all(Array.from(inflight));
      if (firstErr) throw firstErr;
    },
  };
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolveP, rejectP) => {
    const t = setTimeout(
      () => rejectP(new Error(`case watchdog timeout after ${Math.round(ms / 60000)} min: ${label}`)),
      ms
    );
    p.then(
      (v) => {
        clearTimeout(t);
        resolveP(v);
      },
      (e) => {
        clearTimeout(t);
        rejectP(e);
      }
    );
  });
}
const CHECKPOINT_PATH = resolve(
  process.env.GCP_CHECKPOINT_PATH ??
    join(process.cwd(), ".local-data", "gcp-upload-checkpoint.json")
);

const FOLDER_MIME = "application/vnd.google-apps.folder";
const NON_DICOM_EXT_RE = /\.(json|txt|csv|pdf|xml|html?|png|jpe?g|gif|bmp|webp|md|zip|rar|7z)$/i;

type SeriesPlane = "axial" | "coronal" | "sagittal" | "frontal" | "scout" | "other";

interface SeriesMetaEntry {
  seriesInstanceUID: string;
  description: string;
  plane: SeriesPlane;
  sliceCount: number;
}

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
  fullStack?: boolean;
  seriesMeta?: SeriesMetaEntry[];
}

interface CheckpointFile {
  dicomStore: string;
  updatedAt: string;
  completed: Record<string, CheckpointEntry>;
  failed: Record<string, { error: string; at: string }>;
}

interface DriveEntry {
  id: string;
  name: string;
  mimeType: string;
  size?: number;
  modifiedTime?: string;
}

interface DriveFileIndex {
  rootFolderId: string;
  updatedAt: string;
  folderChildren: Record<string, DriveEntry[]>;
}

// ---------------------------------------------------------------------------
// Atomic JSON persistence
// ---------------------------------------------------------------------------

function atomicWriteJson(targetPath: string, data: unknown): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const payload = JSON.stringify(data, null, 2);
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmpPath, payload, "utf8");
    renameSync(tmpPath, targetPath);
  } catch {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
    writeFileSync(targetPath, payload, "utf8");
  }
}

function loadCheckpoint(): CheckpointFile {
  for (const p of [CHECKPOINT_PATH, BACKUP_CHECKPOINT_PATH]) {
    if (existsSync(p)) {
      try {
        const parsed = JSON.parse(readFileSync(p, "utf8")) as CheckpointFile;
        if (parsed && typeof parsed === "object") {
          parsed.completed = parsed.completed ?? {};
          parsed.failed = parsed.failed ?? {};
          return parsed;
        }
      } catch {}
    }
  }
  return {
    dicomStore: HEALTHCARE_ROOT,
    updatedAt: new Date().toISOString(),
    completed: {},
    failed: {},
  };
}

function saveCheckpoint(cp: CheckpointFile): void {
  cp.updatedAt = new Date().toISOString();
  atomicWriteJson(CHECKPOINT_PATH, cp);
  if (BACKUP_CHECKPOINT_PATH !== CHECKPOINT_PATH) {
    try {
      atomicWriteJson(BACKUP_CHECKPOINT_PATH, cp);
    } catch (err) {
      console.warn(
        `[checkpoint] Backup write failed (${BACKUP_CHECKPOINT_PATH}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }
}

function loadFullStackCheckpoint(): CheckpointFile {
  if (existsSync(FULLSTACK_CHECKPOINT_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(FULLSTACK_CHECKPOINT_PATH, "utf8")) as CheckpointFile;
      if (parsed && typeof parsed === "object") {
        parsed.completed = parsed.completed ?? {};
        parsed.failed = parsed.failed ?? {};
        return parsed;
      }
    } catch {}
  }
  return {
    dicomStore: HEALTHCARE_ROOT,
    updatedAt: new Date().toISOString(),
    completed: {},
    failed: {},
  };
}

function saveFullStackCheckpoint(fcp: CheckpointFile): void {
  fcp.updatedAt = new Date().toISOString();
  atomicWriteJson(FULLSTACK_CHECKPOINT_PATH, fcp);
}

// ---------------------------------------------------------------------------
// Drive file index cache (D:\flowrad-codex-work\gdrive-file-index.json)
// ---------------------------------------------------------------------------

let driveIndex: DriveFileIndex = {
  rootFolderId: ROOT_DRIVE_FOLDER_ID,
  updatedAt: new Date().toISOString(),
  folderChildren: {},
};
let dirtyIndexWrites = 0;

function loadDriveIndex(): void {
  if (!existsSync(GDRIVE_INDEX_PATH)) return;
  try {
    const parsed = JSON.parse(readFileSync(GDRIVE_INDEX_PATH, "utf8")) as Partial<DriveFileIndex>;
    if (
      parsed &&
      parsed.rootFolderId === ROOT_DRIVE_FOLDER_ID &&
      parsed.folderChildren &&
      typeof parsed.folderChildren === "object"
    ) {
      driveIndex = {
        rootFolderId: ROOT_DRIVE_FOLDER_ID,
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
        folderChildren: parsed.folderChildren,
      };
      console.log(
        `[gdrive-index] Loaded ${Object.keys(driveIndex.folderChildren).length} cached Drive folders from ${GDRIVE_INDEX_PATH}`
      );
    }
  } catch {}
}

function saveDriveIndex(force = false): void {
  if (!force && dirtyIndexWrites < 8) return;
  dirtyIndexWrites = 0;
  driveIndex.updatedAt = new Date().toISOString();
  try {
    atomicWriteJson(GDRIVE_INDEX_PATH, driveIndex);
  } catch (err) {
    console.warn(
      `[gdrive-index] Save failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

// ---------------------------------------------------------------------------
// Rate-limit-resilient `gdrive readonly` runner
// ---------------------------------------------------------------------------

let globalBackoffUntil = 0;
let activeGdriveCalls = 0;
const MAX_CONCURRENT_GDRIVE = Math.max(2, Number(process.env.GDRIVE_MAX_CONCURRENT ?? "14"));
const gdriveWaitQueue: Array<() => void> = [];

async function acquireGdriveSlot(): Promise<void> {
  while (activeGdriveCalls >= MAX_CONCURRENT_GDRIVE) {
    await new Promise<void>((res) => gdriveWaitQueue.push(res));
  }
  activeGdriveCalls += 1;
}

function releaseGdriveSlot(): void {
  activeGdriveCalls = Math.max(0, activeGdriveCalls - 1);
  const next = gdriveWaitQueue.shift();
  if (next) next();
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

function isRetryableGdriveError(msg: string): { retryable: boolean; rateLimited: boolean } {
  const rateLimited =
    /RATE_LIMIT_EXCEEDED|rateLimitExceeded|userRateLimitExceeded|Quota exceeded|Error 429|Too Many Requests/i.test(
      msg
    );
  const memPressure =
    /cannot allocate memory|spawn UNKNOWN|ENOMEM|0xc0000005|out of memory|The system cannot execute|3221225773|exit 9020/i.test(
      msg
    );
  const transient =
    rateLimited ||
    memPressure ||
    /Error 50[0234]|Internal Error|backendError|ECONNRESET|ETIMEDOUT|ENOTFOUND|EOF|TLS|socket hang up|timeout/i.test(
      msg
    );
  return { retryable: transient, rateLimited: rateLimited || memPressure };
}

async function runGdriveReadonly(
  args: string[],
  timeoutMs = 120_000
): Promise<string> {
  if (args[0] !== "readonly") {
    throw new Error(`Safety guard: refusing non-readonly gdrive command: ${args[0]}`);
  }

  let lastErr: Error | null = null;
  const maxAttempts = 8;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const now = Date.now();
    if (globalBackoffUntil > now) {
      await sleep(globalBackoffUntil - now + Math.floor(Math.random() * 500));
    }

    await acquireGdriveSlot();
    try {
      const stdout = await new Promise<string>((resolveOut, rejectOut) => {
        const isWin = process.platform === "win32";
        const quoteWinArg = (a: string) =>
          /[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
        const child = isWin
          ? spawn(`gdrive ${args.map(quoteWinArg).join(" ")}`, {
              shell: true,
              env: { ...process.env, AGY_ACCOUNT: GDRIVE_ACCOUNT },
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
            })
          : spawn("gdrive", args, {
              shell: false,
              env: { ...process.env, AGY_ACCOUNT: GDRIVE_ACCOUNT },
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
            });

        let out = "";
        let err = "";
        let timedOut = false;

        const timer = setTimeout(() => {
          timedOut = true;
          try {
            child.kill("SIGKILL");
          } catch {}
        }, timeoutMs);

        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        child.on("error", (spawnErr) => {
          clearTimeout(timer);
          rejectOut(spawnErr);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (timedOut) {
            rejectOut(new Error(`gdrive timeout after ${timeoutMs}ms: gdrive ${args.join(" ")}`));
            return;
          }
          if (code === 0) {
            resolveOut(out);
            return;
          }
          rejectOut(
            new Error(
              `gdrive exit ${code}: ${(err || out).trim().slice(0, 400)}`
            )
          );
        });
      });
      return stdout;
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
      const { retryable, rateLimited } = isRetryableGdriveError(lastErr.message);
      if (!retryable || attempt === maxAttempts) {
        throw lastErr;
      }
      const baseWait = rateLimited
        ? Math.min(60_000, 3500 * Math.pow(1.75, attempt - 1))
        : Math.min(25_000, 1500 * Math.pow(1.6, attempt - 1));
      const jitter = Math.floor(Math.random() * 2000);
      const waitMs = Math.round(baseWait + jitter);
      if (rateLimited) {
        globalBackoffUntil = Math.max(globalBackoffUntil, Date.now() + waitMs);
        if (attempt === 1 || attempt === 3 || attempt === 6) {
          console.warn(
            `[gdrive] Rate limit hit (attempt ${attempt}/${maxAttempts}), cooling down ${(waitMs / 1000).toFixed(1)}s...`
          );
        }
      }
      await sleep(waitMs);
    } finally {
      releaseGdriveSlot();
    }
  }

  throw lastErr ?? new Error("gdrive command failed");
}

const inFlightLs = new Map<string, Promise<DriveEntry[]>>();

async function lsDriveFolder(folderId: string, forceRefresh = false): Promise<DriveEntry[]> {
  if (!forceRefresh && driveIndex.folderChildren[folderId]) {
    return driveIndex.folderChildren[folderId]!;
  }
  const cacheKey = `${folderId}:${forceRefresh ? "1" : "0"}`;
  const existing = inFlightLs.get(cacheKey);
  if (existing) return existing;

  const p = (async () => {
    const raw = (await runGdriveReadonly(["readonly", "ls", folderId, "--max", "0", "--json"], 120_000)).trim();
    let parsed: Array<Record<string, unknown>> = [];
    if (raw && raw !== "null") {
      try {
        const json = JSON.parse(raw);
        if (Array.isArray(json)) parsed = json as Array<Record<string, unknown>>;
      } catch (err) {
        throw new Error(
          `Failed to parse gdrive ls JSON for ${folderId}: ${
            err instanceof Error ? err.message : String(err)
          } (raw: ${raw.slice(0, 160)})`
        );
      }
    }
    const entries: DriveEntry[] = parsed
      .filter((r) => typeof r?.id === "string" && typeof r?.name === "string")
      .map((r) => ({
        id: String(r.id),
        name: String(r.name),
        mimeType: String(r.mimeType ?? ""),
        size: r.size !== undefined ? Number(r.size) || 0 : undefined,
        modifiedTime: typeof r.modifiedTime === "string" ? r.modifiedTime : undefined,
      }));
    driveIndex.folderChildren[folderId] = entries;
    dirtyIndexWrites += 1;
    saveDriveIndex(false);
    return entries;
  })().finally(() => {
    inFlightLs.delete(cacheKey);
  });

  inFlightLs.set(cacheKey, p);
  return p;
}

async function downloadDriveFile(
  fileId: string,
  outPath: string,
  sizeBytes?: number
): Promise<void> {
  mkdirSync(dirname(outPath), { recursive: true });
  // Hard per-download timeout: 180s floor, scaled by size (~3s/MB), capped at 30 min.
  const mb = (sizeBytes ?? 0) / (1024 * 1024);
  const timeoutMs = Math.min(30 * 60_000, Math.max(180_000, 60_000 + Math.round(mb * 3000)));
  await runGdriveReadonly(["readonly", "download", fileId, "--out", outPath], timeoutMs);
  if (!existsSync(outPath) || statSync(outPath).size === 0) {
    throw new Error(`Downloaded file missing or empty: ${outPath}`);
  }
}

// ---------------------------------------------------------------------------
// Drive path resolution (handles duplicate Drive names & Windows ` (1)` suffix)
// ---------------------------------------------------------------------------

function normalizeSegmentKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/\s+\(\d+\)$/, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function matchFolderSegment(children: DriveEntry[], seg: string): DriveEntry[] {
  const folders = children.filter((c) => c.mimeType === FOLDER_MIME);
  if (folders.length === 0) return [];

  // 1. Exact match
  const exact = folders.filter((f) => f.name === seg);
  if (exact.length > 0) return exact;

  // 2. Case-insensitive match
  const segLower = seg.toLowerCase();
  const ci = folders.filter((f) => f.name.toLowerCase() === segLower);
  if (ci.length > 0) return ci;

  // 3. Windows Drive File Stream duplicate suffix: "<name> (1)", "<name> (2)"
  const dupMatch = seg.match(/^(.+?)\s+\((\d+)\)$/);
  if (dupMatch) {
    const base = dupMatch[1]!.toLowerCase();
    const dupNum = Number(dupMatch[2]!) || 1;
    const baseMatches = folders.filter((f) => f.name.toLowerCase() === base);
    if (baseMatches.length > 0) {
      // Sort deterministically by modifiedTime desc, then put requested index first
      const sorted = [...baseMatches].sort((a, b) =>
        (b.modifiedTime ?? "").localeCompare(a.modifiedTime ?? "")
      );
      if (dupNum < sorted.length) {
        const picked = sorted.splice(dupNum, 1)[0]!;
        return [picked, ...sorted];
      }
      return sorted;
    }
  }

  // 4. Normalized punctuation / whitespace match
  const normSeg = normalizeSegmentKey(seg);
  if (normSeg.length >= 4) {
    const normMatches = folders.filter((f) => normalizeSegmentKey(f.name) === normSeg);
    if (normMatches.length > 0) return normMatches;
  }

  // 5. Long-name prefix match (handles OS path truncation)
  if (normSeg.length >= 28) {
    const prefix = normSeg.slice(0, 28);
    const prefixMatches = folders.filter((f) => normalizeSegmentKey(f.name).startsWith(prefix));
    if (prefixMatches.length > 0) return prefixMatches;
  }

  return [];
}

async function resolveDriveCaseFolderIds(folderRelPath: string): Promise<string[]> {
  const segments = folderRelPath
    .split(/[/\\]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return [];

  let currentIds = [ROOT_DRIVE_FOLDER_ID];

  for (const seg of segments) {
    const nextEntries: DriveEntry[] = [];
    for (const parentId of currentIds) {
      let children = await lsDriveFolder(parentId, false);
      let matched = matchFolderSegment(children, seg);
      if (matched.length === 0) {
        // Refresh once in case cache was stale
        children = await lsDriveFolder(parentId, true);
        matched = matchFolderSegment(children, seg);
      }
      for (const m of matched) nextEntries.push(m);
    }
    if (nextEntries.length === 0) return [];
    // Deduplicate by id, preserving newest first
    const byId = new Map<string, DriveEntry>();
    for (const e of nextEntries) {
      if (!byId.has(e.id)) byId.set(e.id, e);
    }
    currentIds = Array.from(byId.values())
      .sort((a, b) => (b.modifiedTime ?? "").localeCompare(a.modifiedTime ?? ""))
      .map((e) => e.id);
  }

  return currentIds;
}

async function collectDriveFilesRecursive(
  folderId: string,
  prefix = "",
  depth = 0
): Promise<Array<{ entry: DriveEntry; sortKey: string }>> {
  const children = await lsDriveFolder(folderId, false);
  const files: Array<{ entry: DriveEntry; sortKey: string }> = [];
  const subFolders: DriveEntry[] = [];

  for (const ch of children) {
    if (ch.mimeType === FOLDER_MIME) {
      if (depth < 3) subFolders.push(ch);
      continue;
    }
    if (NON_DICOM_EXT_RE.test(ch.name)) continue;
    if (ch.size !== undefined && ch.size === 0) continue;
    files.push({
      entry: ch,
      sortKey: prefix ? `${prefix}/${ch.name}` : ch.name,
    });
  }

  subFolders.sort((a, b) => a.name.localeCompare(b.name));
  for (const sf of subFolders) {
    const subPrefix = prefix ? `${prefix}/${sf.name}` : sf.name;
    const subFiles = await collectDriveFilesRecursive(sf.id, subPrefix, depth + 1);
    files.push(...subFiles);
  }

  return files;
}

function selectEvenlySpaced<T>(items: T[], maxCount: number): { chosen: T[]; remaining: T[] } {
  if (maxCount <= 0 || items.length <= maxCount) {
    return { chosen: [...items], remaining: [] };
  }
  const chosenIndices = new Set<number>();
  const step = (items.length - 1) / (maxCount - 1);
  for (let i = 0; i < maxCount; i++) {
    chosenIndices.add(Math.round(i * step));
  }
  const chosen: T[] = [];
  const remaining: T[] = [];
  for (let i = 0; i < items.length; i++) {
    if (chosenIndices.has(i)) chosen.push(items[i]!);
    else remaining.push(items[i]!);
  }
  return { chosen, remaining };
}

async function downloadFileBatch(
  files: Array<{ entry: DriveEntry; sortKey: string }>,
  outDir: string,
  startIndex = 0,
  perCaseConcurrency = 2
): Promise<string[]> {
  mkdirSync(outDir, { recursive: true });
  const downloaded: string[] = [];
  let cursor = 0;

  async function dlWorker() {
    while (true) {
      const idx = cursor++;
      if (idx >= files.length) return;
      const item = files[idx]!;
      const num = String(startIndex + idx).padStart(4, "0");
      const safeId = item.entry.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16);
      const outPath = join(outDir, `${num}_${safeId}.dcm`);
      try {
        await downloadDriveFile(item.entry.id, outPath, item.entry.size);
        downloaded.push(outPath);
      } catch {
        // Ignore single corrupt/unreadable file; remaining slices will carry the case
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(perCaseConcurrency, files.length) }, () => dlWorker())
  );
  return downloaded;
}

// ---------------------------------------------------------------------------
// Clinical DICOM filtering, de-id, and batch STOW-RS (exact parity w/ bulk-upload-gcp.ts)
// ---------------------------------------------------------------------------

let cachedToken: { token: string; at: number } | null = null;
function getBearerToken(): string {
  const now = Date.now();
  if (cachedToken && now - cachedToken.at < 20 * 60 * 1000) {
    return cachedToken.token;
  }
  const token = execSync("gcloud auth print-access-token", {
    encoding: "utf8",
    windowsHide: true,
  }).trim();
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

function collectLocalDicomPaths(dir: string, out: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectLocalDicomPaths(full, out);
    else if (entry.isFile()) {
      if (NON_DICOM_EXT_RE.test(entry.name)) continue;
      out.push(full);
    }
  }
}

function filterAndRankRawBuffers(
  rawBuffers: Buffer[],
  maxSlicesPerSeries: number
): {
  slices: Array<{ bytes: Buffer; seriesUid: string; instNum: number }>;
  droppedNonDiagnostic: number;
} {
  let droppedNonDiagnostic = 0;
  const bySeries = new Map<
    string,
    Array<{ bytes: Buffer; seriesUid: string; instNum: number; desc: string }>
  >();

  for (const buf of rawBuffers) {
    if (!looksLikeDicom(buf)) continue;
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

function loadRawBuffersFromZip(zipPath: string, maxCandidateFiles: number): Buffer[] {
  const zip = new AdmZip(zipPath);
  const entries = zip
    .getEntries()
    .filter((e) => !e.isDirectory && !NON_DICOM_EXT_RE.test(e.entryName))
    .sort((a, b) => a.entryName.localeCompare(b.entryName));

  // For zips we already downloaded locally, cap candidate entries to keep RAM
  // low on 16 GB hosts while retaining full primary-series visibility.
  const zipSampleCap = Math.max(maxCandidateFiles, 48);
  const { chosen } = selectEvenlySpaced(entries, zipSampleCap);
  const rawBuffers: Buffer[] = [];
  for (const e of chosen) {
    try {
      const b = e.getData();
      if (looksLikeDicom(b)) rawBuffers.push(b);
    } catch {}
  }
  return rawBuffers;
}

function loadRawBuffersFromLocalDir(dir: string): Buffer[] {
  const paths: string[] = [];
  collectLocalDicomPaths(dir, paths);
  const rawBuffers: Buffer[] = [];
  for (const p of paths) {
    try {
      const b = readFileSync(p);
      if (looksLikeDicom(b)) rawBuffers.push(b);
    } catch {}
  }
  return rawBuffers;
}

async function stowBatchHealthcare(
  instances: Uint8Array[],
  maxChunkSize = 15
): Promise<void> {
  if (instances.length === 0) return;
  const MAX_BATCH_BYTES = 24 * 1024 * 1024; // stay safely below Cloud Healthcare POST size limits
  let offset = 0;
  while (offset < instances.length) {
    const chunk: Uint8Array[] = [];
    let chunkBytes = 0;
    while (offset < instances.length && chunk.length < maxChunkSize) {
      const next = instances[offset]!;
      if (chunk.length > 0 && chunkBytes + next.byteLength > MAX_BATCH_BYTES) {
        break;
      }
      chunk.push(next);
      chunkBytes += next.byteLength;
      offset += 1;
    }

    const boundary = `flowradbatch${createHash("sha1")
      .update(`${Date.now()}_${offset}_${chunk.length}_${Math.random()}`)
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
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        const res = await fetch(`${HEALTHCARE_ROOT}/studies`, {
          method: "POST",
          signal: AbortSignal.timeout(90_000),
          headers: {
            Authorization: `Bearer ${getBearerToken()}`,
            "Content-Type": `multipart/related; type="application/dicom"; boundary=${boundary}`,
            Accept: "application/dicom+json",
          },
          body,
        });
        if (res.status === 200 || res.status === 202 || res.status === 409) {
          lastErr = null;
          break;
        }
        const txt = await res.text().catch(() => "");
        if (res.status === 401 || res.status === 403) cachedToken = null;
        lastErr = new Error(`STOW batch HTTP ${res.status}: ${txt.slice(0, 240)}`);
      } catch (e) {
        lastErr = e instanceof Error ? e : new Error(String(e));
      }
      const backoffMs =
        Math.min(30_000, 1500 * Math.pow(1.8, attempt - 1)) + Math.floor(Math.random() * 1000);
      await sleep(backoffMs);
    }
    if (lastErr) throw lastErr;
  }
}

function inferSeriesPlane(
  modality: string,
  seriesDescription: string,
  iopRaw: string
): SeriesPlane {
  const d = seriesDescription.toLowerCase();
  if (/\b(scout|localizer|topogram|surview)\b/.test(d)) return "scout";
  const mod = modality.toUpperCase();
  if (mod === "CR" || mod === "DX") return "frontal";
  if (iopRaw) {
    const nums = iopRaw
      .split("\\")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n));
    if (nums.length >= 6) {
      const [rx, ry, rz, cx, cy, cz] = nums as [
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      const nx = Math.abs(ry * cz - rz * cy);
      const ny = Math.abs(rz * cx - rx * cz);
      const nz = Math.abs(rx * cy - ry * cx);
      if (nz >= nx && nz >= ny) return "axial";
      if (ny >= nx && ny >= nz) return "coronal";
      if (nx >= ny && nx >= nz) return "sagittal";
    }
  }
  if (/\b(ax|axial|tra|transverse)\b/.test(d)) return "axial";
  if (/\b(cor|coronal)\b/.test(d)) return "coronal";
  if (/\b(sag|sagittal)\b/.test(d)) return "sagittal";
  return "other";
}

interface FullStudySliceRef {
  kind: "zip" | "file";
  zipEntry?: { getData: () => Buffer; entryName: string };
  filePath?: string;
  key: string;
  rawSeriesUid: string;
  instNum: number;
  sliceLoc: number;
  desc: string;
  iop: string;
  mod: string;
}

function inspectSliceHeaderForFullStudy(
  buf: Buffer,
  refBase: Omit<FullStudySliceRef, "rawSeriesUid" | "instNum" | "sliceLoc" | "desc" | "iop" | "mod">
): { ok: true; ref: FullStudySliceRef } | { ok: false } {
  if (!looksLikeDicom(buf)) return { ok: false };
  const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  // Strict clinical filter (drops US, SC, OT, SR, PR, PDF, RGB, BurnedInAnnotation=YES, dose/req sheets)
  // while KEEPING scouts/localizers per user requirement so Series rail matches hospital PACS!
  const verdict = filterDiagnosticDicom(u8, { excludeUltrasound: true });
  if (!verdict.keep) return { ok: false };
  try {
    const ds = dicomParser.parseDicom(u8);
    const rawSeriesUid = (ds.string("x0020000e") ?? "default").trim();
    const instNum = Number(ds.string("x00200013") ?? "0") || 0;
    const sliceLoc = Number(ds.string("x00201041") ?? "0") || 0;
    const desc = (verdict.seriesDescription ?? ds.string("x0008103e") ?? "").trim();
    const iop = (ds.string("x00200037") ?? "").trim();
    const mod = (verdict.modality ?? ds.string("x00080060") ?? "").trim().toUpperCase();
    return {
      ok: true,
      ref: { ...refBase, rawSeriesUid, instNum, sliceLoc, desc, iop, mod },
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Full-study, all-diagnostic-series, zero-slice-cap streaming uploader.
 * - Keeps EVERY clean diagnostic series (axial/coronal/sagittal/MRI sequences/XR views)
 *   AND keeps CT/MR scouts/localizers (ordered after primary diagnostic stacks).
 * - Streams 15-slice de-id + STOW-RS batches so even 5,000+ slice CTs stay low-RAM.
 * - Immediately deletes `D:\flowrad-codex-work\drive-staging\<caseId>` in `finally {}`.
 */
async function processOneCaseFullStudy(
  item: DriveCatalogCase,
  orgId: string,
  noGDrive: boolean
): Promise<CheckpointEntry> {
  if (
    isUltrasoundRecord({
      modality: item.modality,
      collection: item.collection,
      folderPath: item.folderRelPath,
    }) ||
    item.modality.toUpperCase() === "US"
  ) {
    throw new Error("Ultrasound excluded by policy");
  }

  const safeCaseDirName = item.id.replace(/[^a-zA-Z0-9_-]/g, "_");
  const caseStageDir = join(STAGING_ROOT, safeCaseDirName);

  try {
    rmSync(caseStageDir, { recursive: true, force: true });
    mkdirSync(caseStageDir, { recursive: true });

    let droppedNonDiagnostic = 0;
    const byRawSeries = new Map<string, FullStudySliceRef[]>();
    let activeZip: AdmZip | null = null;

    const addRef = (ref: FullStudySliceRef) => {
      let arr = byRawSeries.get(ref.rawSeriesUid);
      if (!arr) {
        arr = [];
        byRawSeries.set(ref.rawSeriesUid, arr);
      }
      arr.push(ref);
    };

    const inspectLocalDirectory = async (
      srcDir: string,
      copyCleanToLocalDir: string | null
    ): Promise<void> => {
      const paths: string[] = [];
      collectLocalDicomPaths(srcDir, paths);
      if (paths.length === 0) return;
      if (copyCleanToLocalDir) mkdirSync(copyCleanToLocalDir, { recursive: true });

      const BATCH = 20;
      let cleanIdx = 0;
      for (let i = 0; i < paths.length; i += BATCH) {
        const slicePaths = paths.slice(i, i + BATCH);
        await Promise.all(
          slicePaths.map(async (p) => {
            try {
              const buf = await fsp.readFile(p);
              if (!looksLikeDicom(buf)) return;
              const check = inspectSliceHeaderForFullStudy(buf, {
                kind: "file",
                filePath: p,
                key: p,
              });
              if (!check.ok) {
                droppedNonDiagnostic += 1;
                return;
              }
              if (copyCleanToLocalDir) {
                const idxNum = cleanIdx++;
                const localPath = join(
                  copyCleanToLocalDir,
                  `${String(idxNum).padStart(6, "0")}.dcm`
                );
                await fsp.writeFile(localPath, buf);
                check.ref.filePath = localPath;
              }
              addRef(check.ref);
            } catch {
              // skip unreadable file
            }
          })
        );
      }
    };

    // Strategy 1: Inspect Drive folder (prefer dicoms.zip — 1 fast download -> D:\ staging, 0 C:\ cache!)
    const folderIds = await resolveDriveCaseFolderIds(item.folderRelPath);
    let sourceFound = false;

    for (const caseFolderId of folderIds) {
      const children = await lsDriveFolder(caseFolderId, false);
      const zips = children
        .filter((c) => c.mimeType !== FOLDER_MIME && /\.zip$/i.test(c.name) && (c.size ?? 1) > 100)
        .sort((a, b) => {
          const aExact = /^dicoms\.zip$/i.test(a.name) ? 0 : 1;
          const bExact = /^dicoms\.zip$/i.test(b.name) ? 0 : 1;
          if (aExact !== bExact) return aExact - bExact;
          const tCmp = (b.modifiedTime ?? "").localeCompare(a.modifiedTime ?? "");
          if (tCmp !== 0) return tCmp;
          return (b.size ?? 0) - (a.size ?? 0);
        });
      const dicomsSubFolder = children.find(
        (c) => c.mimeType === FOLDER_MIME && /^dicoms$/i.test(c.name)
      );

      // Always prefer full dicoms.zip in --full-study mode (single API call -> full study!)
      if (zips[0]) {
        const zipPath = join(caseStageDir, "dicoms.zip");
        await downloadDriveFile(zips[0].id, zipPath, zips[0].size);
        activeZip = new AdmZip(zipPath);
        const entries = activeZip
          .getEntries()
          .filter((e) => !e.isDirectory && !NON_DICOM_EXT_RE.test(e.entryName))
          .sort((a, b) => a.entryName.localeCompare(b.entryName));
        for (const e of entries) {
          try {
            const buf = e.getData();
            if (!looksLikeDicom(buf)) continue;
            const check = inspectSliceHeaderForFullStudy(buf, {
              kind: "zip",
              zipEntry: e,
              key: e.entryName,
            });
            if (!check.ok) {
              droppedNonDiagnostic += 1;
              continue;
            }
            addRef(check.ref);
          } catch {
            droppedNonDiagnostic += 1;
          }
        }
        if (byRawSeries.size > 0) {
          sourceFound = true;
          break;
        }
      }

      if (dicomsSubFolder) {
        // For loose dicoms/ folders (potentially hundreds/thousands of .dcm files),
        // read from mounted G:\ if available (staging clean files once to D:\ SSD),
        // else download ALL files via `gdrive readonly download` (zero 24-file cap!).
        const localGDriveDicoms = join(DEFAULT_DRIVE_ROOT, item.folderRelPath, "dicoms");
        if (!noGDrive && existsSync(localGDriveDicoms)) {
          await inspectLocalDirectory(localGDriveDicoms, join(caseStageDir, "clean"));
          if (byRawSeries.size > 0) {
            sourceFound = true;
            break;
          }
        }

        const allFiles = await collectDriveFilesRecursive(dicomsSubFolder.id);
        allFiles.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
        if (allFiles.length > 0) {
          const localDicomsDir = join(caseStageDir, "dicoms");
          await downloadFileBatch(allFiles, localDicomsDir, 0, 4);
          await inspectLocalDirectory(localDicomsDir, null);
          if (byRawSeries.size > 0) {
            sourceFound = true;
            break;
          }
        }
      }

      // Direct .dcm files inside case folder
      const directFiles = children
        .filter(
          (c) =>
            c.mimeType !== FOLDER_MIME &&
            !NON_DICOM_EXT_RE.test(c.name) &&
            (c.size === undefined || c.size > 0)
        )
        .map((entry) => ({ entry, sortKey: entry.name }))
        .sort((a, b) => a.sortKey.localeCompare(b.sortKey));
      if (directFiles.length > 0) {
        const directDir = join(caseStageDir, "direct");
        await downloadFileBatch(directFiles, directDir, 0, 4);
        await inspectLocalDirectory(directDir, null);
        if (byRawSeries.size > 0) {
          sourceFound = true;
          break;
        }
      }
    }

    // Fallback if Drive folder lookup returned empty but local G:\ exists
    if (!sourceFound && !noGDrive) {
      const localCaseDir = join(DEFAULT_DRIVE_ROOT, item.folderRelPath);
      const localZip = join(localCaseDir, "dicoms.zip");
      const localDicoms = join(localCaseDir, "dicoms");
      if (existsSync(localZip)) {
        const stagedZip = join(caseStageDir, "dicoms.zip");
        await fsp.copyFile(localZip, stagedZip);
        activeZip = new AdmZip(stagedZip);
        for (const e of activeZip
          .getEntries()
          .filter((en) => !en.isDirectory && !NON_DICOM_EXT_RE.test(en.entryName))) {
          try {
            const buf = e.getData();
            if (!looksLikeDicom(buf)) continue;
            const check = inspectSliceHeaderForFullStudy(buf, {
              kind: "zip",
              zipEntry: e,
              key: e.entryName,
            });
            if (!check.ok) {
              droppedNonDiagnostic += 1;
              continue;
            }
            addRef(check.ref);
          } catch {
            droppedNonDiagnostic += 1;
          }
        }
      } else if (existsSync(localDicoms)) {
        await inspectLocalDirectory(localDicoms, join(caseStageDir, "clean"));
      }
    }

    if (byRawSeries.size === 0) {
      throw new Error(
        `No clean diagnostic slices after filtering (${droppedNonDiagnostic} non-diagnostic dropped)`
      );
    }

    // Rank ALL series: primary axial diagnostic stack FIRST, other diagnostic planes/sequences next,
    // scouts/localizers KEPT at the end of the Series rail!
    const rankedSeries = Array.from(byRawSeries.values())
      .map((items) => {
        const first = items[0]!;
        const plane = inferSeriesPlane(first.mod || item.modality, first.desc, first.iop);
        let score = items.length;
        if (plane === "scout") score -= 100_000;
        else if (plane === "axial") score += 200;
        else if (plane === "coronal" || plane === "sagittal") score += 50;
        items.sort((a, b) => {
          if (a.instNum !== b.instNum) return a.instNum - b.instNum;
          if (a.sliceLoc !== b.sliceLoc) return a.sliceLoc - b.sliceLoc;
          return a.key.localeCompare(b.key);
        });
        return { score, plane, desc: first.desc, items };
      })
      .sort((a, b) => b.score - a.score);

    // Pass 2: Stream-deidentify & upload EVERY series in 15-slice multipart STOW-RS batches!
    let studyUID = "";
    const orderedSeriesUIDs: string[] = [];
    const seenSeriesUIDs = new Set<string>();
    const seriesMeta: SeriesMetaEntry[] = [];
    let totalUploadedSlices = 0;
    let lastDeidReport = null;

    const STOW_SLICE_BATCH = 15;
    const uploadPool = createUploadPool(BATCH_CONCURRENCY);
    for (const sGroup of rankedSeries) {
      let mappedSeriesUid = "";
      let uploadedInSeries = 0;

      for (let offset = 0; offset < sGroup.items.length; offset += STOW_SLICE_BATCH) {
        const batchRefs = sGroup.items.slice(offset, offset + STOW_SLICE_BATCH);
        const deidChunk: Uint8Array[] = [];

        for (const ref of batchRefs) {
          let buf: Buffer | null = null;
          if (ref.kind === "zip" && ref.zipEntry) {
            buf = ref.zipEntry.getData();
          } else if (ref.kind === "file" && ref.filePath) {
            buf = await fsp.readFile(ref.filePath);
          }
          if (!buf) continue;

          const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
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
          mappedSeriesUid = seUid;
          deidChunk.push(deid.bytes);
        }

        if (deidChunk.length > 0) {
          const chunkToUpload = deidChunk;
          await uploadPool.submit(() => stowBatchHealthcare(chunkToUpload, STOW_SLICE_BATCH));
          uploadedInSeries += chunkToUpload.length;
          totalUploadedSlices += chunkToUpload.length;
        }
      }

      if (mappedSeriesUid && uploadedInSeries > 0) {
        if (!seenSeriesUIDs.has(mappedSeriesUid)) {
          seenSeriesUIDs.add(mappedSeriesUid);
          orderedSeriesUIDs.push(mappedSeriesUid);
        }
        seriesMeta.push({
          seriesInstanceUID: mappedSeriesUid,
          description: sGroup.desc || sGroup.plane,
          plane: sGroup.plane,
          sliceCount: uploadedInSeries,
        });
      }
    }

    // Wait for every in-flight parallel STOW-RS batch (throws if any batch ultimately failed)
    await uploadPool.drain();

    if (totalUploadedSlices === 0 || !studyUID || orderedSeriesUIDs.length === 0) {
      throw new Error("All slices failed de-identification gate.");
    }

    // Persist updated full-study metadata (ALL seriesInstanceUIDs!) into local store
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
        seriesInstanceUIDs: Array.from(
          new Set([...orderedSeriesUIDs, ...existingStudy.seriesInstanceUIDs])
        ),
      });
    } else {
      await createStudy(orgId, {
        patientId,
        studyInstanceUID: studyUID,
        modality,
        description: item.studyDescription || title,
        seriesInstanceUIDs: orderedSeriesUIDs,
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
          "Full Study",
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
          seriesInstanceUIDs: orderedSeriesUIDs,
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
      seriesInstanceUIDs: orderedSeriesUIDs,
      uploadedSlices: totalUploadedSlices,
      droppedNonDiagnostic,
      parsedFindingsCount: parsed.findings.length,
      uploadedAt: new Date().toISOString(),
      fullStack: true,
      seriesMeta,
    };
  } finally {
    // CRITICAL DISK CONSTRAINT: delete staged DICOMs immediately after every case!
    try {
      rmSync(caseStageDir, { recursive: true, force: true });
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// Per-case end-to-end processor (always cleans up staging dir in finally!)
// ---------------------------------------------------------------------------

async function processOneCaseFromDrive(
  item: DriveCatalogCase,
  orgId: string,
  maxSlices: number,
  maxCandidates: number
): Promise<CheckpointEntry> {
  if (
    isUltrasoundRecord({
      modality: item.modality,
      collection: item.collection,
      folderPath: item.folderRelPath,
    }) ||
    item.modality.toUpperCase() === "US"
  ) {
    throw new Error("Ultrasound excluded by policy");
  }

  const folderIds = await resolveDriveCaseFolderIds(item.folderRelPath);
  if (folderIds.length === 0) {
    throw new Error(`Drive folder not found: ${item.folderRelPath}`);
  }

  const safeCaseDirName = item.id.replace(/[^a-zA-Z0-9_-]/g, "_");
  const caseStageDir = join(STAGING_ROOT, safeCaseDirName);
  const targetCandidates = item.modality === "CR" ? Math.min(8, maxCandidates) : maxCandidates;
  const targetSlices = item.modality === "CR" ? Math.min(6, maxSlices) : maxSlices;

  try {
    rmSync(caseStageDir, { recursive: true, force: true });
    mkdirSync(caseStageDir, { recursive: true });

    let slices: Array<{ bytes: Buffer; seriesUid: string; instNum: number }> = [];
    let droppedNonDiagnostic = 0;

    // Try candidate case folder IDs (usually 1; handles Drive duplicate folders gracefully)
    for (const caseFolderId of folderIds) {
      const children = await lsDriveFolder(caseFolderId, false);
      const zips = children
        .filter((c) => c.mimeType !== FOLDER_MIME && /\.zip$/i.test(c.name) && (c.size ?? 1) > 100)
        .sort((a, b) => {
          const aExact = /^dicoms\.zip$/i.test(a.name) ? 0 : 1;
          const bExact = /^dicoms\.zip$/i.test(b.name) ? 0 : 1;
          if (aExact !== bExact) return aExact - bExact;
          const tCmp = (b.modifiedTime ?? "").localeCompare(a.modifiedTime ?? "");
          if (tCmp !== 0) return tCmp;
          return (b.size ?? 0) - (a.size ?? 0);
        });
      const dicomsSubFolder = children.find(
        (c) => c.mimeType === FOLDER_MIME && /^dicoms$/i.test(c.name)
      );

      // Prefer dicoms.zip when <= 500 MB (1 API download + full series visibility);
      // otherwise subsample loose dicoms/ folder (up to 24 evenly spaced .dcm files).
      const bestZip = zips[0];
      const useZip =
        Boolean(bestZip) && (!dicomsSubFolder || (bestZip!.size ?? 0) <= 500 * 1024 * 1024);

      if (useZip && bestZip) {
        const zipPath = join(caseStageDir, "dicoms.zip");
        await downloadDriveFile(bestZip.id, zipPath, bestZip.size);
        const rawBuffers = loadRawBuffersFromZip(zipPath, targetCandidates);
        const res = filterAndRankRawBuffers(rawBuffers, targetSlices);
        slices = res.slices;
        droppedNonDiagnostic += res.droppedNonDiagnostic;
        if (slices.length > 0) break;
      }

      if (dicomsSubFolder) {
        const allFiles = await collectDriveFilesRecursive(dicomsSubFolder.id);
        allFiles.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
        const { chosen, remaining } = selectEvenlySpaced(allFiles, targetCandidates);
        const localDicomsDir = join(caseStageDir, "dicoms");
        await downloadFileBatch(chosen, localDicomsDir, 0, 2);
        let rawBuffers = loadRawBuffersFromLocalDir(localDicomsDir);
        let res = filterAndRankRawBuffers(rawBuffers, targetSlices);
        slices = res.slices;
        droppedNonDiagnostic += res.droppedNonDiagnostic;

        // Fallback pass if initial evenly-spaced sample hit only scouts/non-diagnostic files
        if (slices.length === 0 && remaining.length > 0) {
          const preferredRem = remaining.filter((f) => (f.entry.size ?? 65536) >= 16384);
          const pool = preferredRem.length > 0 ? preferredRem : remaining;
          const { chosen: extraChosen } = selectEvenlySpaced(pool, targetCandidates);
          const extraDir = join(caseStageDir, "dicoms_extra");
          await downloadFileBatch(extraChosen, extraDir, chosen.length, 2);
          rawBuffers = loadRawBuffersFromLocalDir(extraDir);
          res = filterAndRankRawBuffers(rawBuffers, targetSlices);
          slices = res.slices;
          droppedNonDiagnostic += res.droppedNonDiagnostic;
        }
        if (slices.length > 0) break;
      }

      // Direct .dcm files inside caseFolderId (no dicoms.zip or dicoms/ folder)
      const directFiles = children
        .filter(
          (c) =>
            c.mimeType !== FOLDER_MIME &&
            !NON_DICOM_EXT_RE.test(c.name) &&
            (c.size === undefined || c.size > 0)
        )
        .map((entry) => ({ entry, sortKey: entry.name }))
        .sort((a, b) => a.sortKey.localeCompare(b.sortKey));

      if (directFiles.length > 0) {
        const { chosen } = selectEvenlySpaced(directFiles, targetCandidates);
        const directDir = join(caseStageDir, "direct");
        await downloadFileBatch(chosen, directDir, 0, 2);
        const rawBuffers = loadRawBuffersFromLocalDir(directDir);
        const res = filterAndRankRawBuffers(rawBuffers, targetSlices);
        slices = res.slices;
        droppedNonDiagnostic += res.droppedNonDiagnostic;
        if (slices.length > 0) break;
      }
    }

    if (slices.length === 0) {
      throw new Error(
        `No clean diagnostic slices after filtering (${droppedNonDiagnostic} non-diagnostic dropped)`
      );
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

    // Upload batch to Google Cloud Healthcare `radlearn-dicom`!
    await stowBatchHealthcare(deidBuffers);

    // De-identify report and persist Patient -> Study -> DeidReport -> Case in `.local-data/app-store`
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
        seriesInstanceUIDs: Array.from(
          new Set([...existingStudy.seriesInstanceUIDs, ...seriesList])
        ),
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
  } finally {
    // CRITICAL DISK CONSTRAINT: delete staged DICOMs immediately after every case!
    try {
      rmSync(caseStageDir, { recursive: true, force: true });
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// Priority Queue Construction (Wave 1 Flagship FIRST, then full 2,584 bank)
// ---------------------------------------------------------------------------

function diffRank(d: string): number {
  if (d === "advanced") return 0;
  if (d === "intermediate") return 1;
  return 2;
}

function sortByDifficultyAndQuality(cases: DriveCatalogCase[]): DriveCatalogCase[] {
  return [...cases].sort((a, b) => {
    const dr = diffRank(a.difficulty) - diffRank(b.difficulty);
    if (dr !== 0) return dr;
    const aFast = a.dicomFileCount > 0 && a.dicomFileCount <= 400 ? 0 : 1;
    const bFast = b.dicomFileCount > 0 && b.dicomFileCount <= 400 ? 0 : 1;
    if (aFast !== bFast) return aFast - bFast;
    return (b.qualityScore ?? 0) - (a.qualityScore ?? 0);
  });
}

function roundRobinByDiagnosis(cases: DriveCatalogCase[]): DriveCatalogCase[] {
  const sorted = sortByDifficultyAndQuality(cases);
  const buckets = new Map<string, DriveCatalogCase[]>();
  const keyOrder: string[] = [];
  for (const c of sorted) {
    const k = `${diffRank(c.difficulty)}::${c.diagnosis.toLowerCase()}`;
    let arr = buckets.get(k);
    if (!arr) {
      arr = [];
      buckets.set(k, arr);
      keyOrder.push(k);
    }
    arr.push(c);
  }
  const out: DriveCatalogCase[] = [];
  let added = true;
  while (added) {
    added = false;
    for (const k of keyOrder) {
      const arr = buckets.get(k)!;
      if (arr.length > 0) {
        out.push(arr.shift()!);
        added = true;
      }
    }
  }
  return out;
}

interface QueuedCase {
  item: DriveCatalogCase;
  wave:
    | "P1-Specialty"
    | "P1-XRay"
    | "P1-Top500"
    | "P2-AdvInt"
    | "P2-Beginner"
    | "FS-Rare25"
    | "FS-Lines"
    | "FS-MRTop500"
    | "FS-CTTop500"
    | "FS-XRay"
    | "FS-Variants"
    | "FS-MasterCT"
    | "FS-Custom";
}

function buildPriorityQueue(
  allCases: DriveCatalogCase[],
  completedIds: Set<string>,
  skipFailedIds: Set<string> | null
): QueuedCase[] {
  const queue: QueuedCase[] = [];
  const seen = new Set<string>();

  const eligible = allCases.filter((c) => {
    if (completedIds.has(c.id)) return false;
    if (skipFailedIds && skipFailedIds.has(c.id)) return false;
    if (
      isUltrasoundRecord({
        modality: c.modality,
        collection: c.collection,
        folderPath: c.folderRelPath,
      }) ||
      c.modality.toUpperCase() === "US"
    ) {
      return false;
    }
    return true;
  });

  const push = (c: DriveCatalogCase, wave: QueuedCase["wave"]) => {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    queue.push({ item: c, wave });
  };

  // Priority 1A: Finish remaining specialty flagship collections
  // Seed 1 from each of Lines_and_Tubes, Anatomical_Variants, Rare_25_Quiz_Lecture first
  // so `--limit 3` naturally verifies all 3 specialty collections!
  const lines = sortByDifficultyAndQuality(
    eligible.filter((c) => c.collection === "Lines_and_Tubes")
  );
  const variants = sortByDifficultyAndQuality(
    eligible.filter((c) => c.collection === "Anatomical_Variants")
  );
  const rare25 = sortByDifficultyAndQuality(
    eligible.filter((c) => c.collection === "Rare_25_Quiz_Lecture")
  );

  if (lines[0]) push(lines[0], "P1-Specialty");
  if (variants[0]) push(variants[0], "P1-Specialty");
  if (rare25[0]) push(rare25[0], "P1-Specialty");
  for (const c of lines) push(c, "P1-Specialty");
  for (const c of variants) push(c, "P1-Specialty");
  for (const c of rare25) push(c, "P1-Specialty");

  // Priority 1B: All remaining X-Rays (fast 1-4 slice uploads!)
  const xrays = sortByDifficultyAndQuality(
    eligible.filter(
      (c) =>
        !seen.has(c.id) &&
        (c.collection === "XRay_Teaching_Cases" ||
          c.collection === "Master_XR_Teaching" ||
          c.modality === "CR")
    )
  );
  for (const c of xrays) push(c, "P1-XRay");

  // Priority 1C: Flagship advanced + intermediate from Teaching_Cases_Top500 (MRI) & CT_Teaching_Cases_Top500 (CT)
  const top500MrAdvInt = roundRobinByDiagnosis(
    eligible.filter(
      (c) =>
        !seen.has(c.id) &&
        (c.collection === "Teaching_Cases_Top500" ||
          c.collection === "Master_MR_Teaching" ||
          c.collection === "Teaching_Cases_Extra") &&
        (c.difficulty === "advanced" || c.difficulty === "intermediate")
    )
  );
  const top500CtAdvInt = roundRobinByDiagnosis(
    eligible.filter(
      (c) =>
        !seen.has(c.id) &&
        c.collection === "CT_Teaching_Cases_Top500" &&
        (c.difficulty === "advanced" || c.difficulty === "intermediate")
    )
  );
  const maxTop500 = Math.max(top500MrAdvInt.length, top500CtAdvInt.length);
  for (let i = 0; i < maxTop500; i++) {
    if (top500MrAdvInt[i]) push(top500MrAdvInt[i]!, "P1-Top500");
    if (top500CtAdvInt[i]) push(top500CtAdvInt[i]!, "P1-Top500");
  }

  // Priority 2A: All remaining advanced & intermediate cases (e.g. Master_CT_Teaching)
  const remainingAdvInt = roundRobinByDiagnosis(
    eligible.filter(
      (c) =>
        !seen.has(c.id) && (c.difficulty === "advanced" || c.difficulty === "intermediate")
    )
  );
  for (const c of remainingAdvInt) push(c, "P2-AdvInt");

  // Priority 2B: All remaining beginner cases across all non-US collections
  const remainingBeginner = roundRobinByDiagnosis(eligible.filter((c) => !seen.has(c.id)));
  for (const c of remainingBeginner) push(c, "P2-Beginner");

  return queue;
}

/**
 * Full-study upgrade priority order across all 2,556 non-US GCP-verified cases:
 *   1. Rare 25 (with `op-ct-aast-grade-v-renal-trauma-with-active-extrava-779829` first)
 *   2. Lines & Tubes
 *   3. MRI Top 500 (`advanced -> intermediate -> beginner`) + Master MR / Extra
 *   4. CT Top 500 (`advanced -> intermediate -> beginner`)
 *   5. X-Rays (`advanced -> intermediate -> beginner`)
 *   6. Anatomical Variants
 *   7. Master CT (`advanced -> intermediate -> beginner`)
 */
function buildFullStudyQueue(
  allCases: DriveCatalogCase[],
  mainCompletedIds: Set<string>,
  fullStackCompletedIds: Set<string>,
  skipFailedIds: Set<string> | null,
  explicitCaseIds: string[] | null,
  force: boolean
): QueuedCase[] {
  const queue: QueuedCase[] = [];
  const seen = new Set<string>();

  if (explicitCaseIds && explicitCaseIds.length > 0) {
    const byId = new Map(allCases.map((c) => [c.id, c]));
    for (const id of explicitCaseIds) {
      const c = byId.get(id);
      if (!c) continue;
      if (!force && fullStackCompletedIds.has(c.id)) continue;
      if (
        isUltrasoundRecord({
          modality: c.modality,
          collection: c.collection,
          folderPath: c.folderRelPath,
        }) ||
        c.modality.toUpperCase() === "US"
      ) {
        continue;
      }
      seen.add(c.id);
      queue.push({ item: c, wave: "FS-Custom" });
    }
    return queue;
  }

  const eligible = allCases.filter((c) => {
    if (!force && fullStackCompletedIds.has(c.id)) return false;
    if (skipFailedIds && skipFailedIds.has(c.id)) return false;
    // Focus on the clean 2,556 non-US bank (skip the 28 already-verified clinical-filter rejections)
    if (mainCompletedIds.size > 0 && !mainCompletedIds.has(c.id)) return false;
    if (
      isUltrasoundRecord({
        modality: c.modality,
        collection: c.collection,
        folderPath: c.folderRelPath,
      }) ||
      c.modality.toUpperCase() === "US"
    ) {
      return false;
    }
    return true;
  });

  const push = (c: DriveCatalogCase, wave: QueuedCase["wave"]) => {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    queue.push({ item: c, wave });
  };

  // 1. Rare 25 Quiz Lecture (AAST Grade V Renal Trauma first!)
  const renalTrauma = eligible.find(
    (c) => c.id === "op-ct-aast-grade-v-renal-trauma-with-active-extrava-779829"
  );
  if (renalTrauma) push(renalTrauma, "FS-Rare25");
  for (const c of sortByDifficultyAndQuality(
    eligible.filter((x) => x.collection === "Rare_25_Quiz_Lecture")
  )) {
    push(c, "FS-Rare25");
  }

  // 2. Lines & Tubes
  for (const c of sortByDifficultyAndQuality(
    eligible.filter((x) => x.collection === "Lines_and_Tubes")
  )) {
    push(c, "FS-Lines");
  }

  // 3. MRI Top 500 (advanced -> intermediate -> beginner) + Master MR / Extra
  for (const c of roundRobinByDiagnosis(
    eligible.filter(
      (x) =>
        !seen.has(x.id) &&
        (x.collection === "Teaching_Cases_Top500" ||
          x.collection === "Master_MR_Teaching" ||
          x.collection === "Teaching_Cases_Extra")
    )
  )) {
    push(c, "FS-MRTop500");
  }

  // 4. CT Top 500 (advanced -> intermediate -> beginner)
  for (const c of roundRobinByDiagnosis(
    eligible.filter((x) => !seen.has(x.id) && x.collection === "CT_Teaching_Cases_Top500")
  )) {
    push(c, "FS-CTTop500");
  }

  // 5. X-Rays
  for (const c of sortByDifficultyAndQuality(
    eligible.filter(
      (x) =>
        !seen.has(x.id) &&
        (x.collection === "XRay_Teaching_Cases" ||
          x.collection === "Master_XR_Teaching" ||
          x.modality === "CR")
    )
  )) {
    push(c, "FS-XRay");
  }

  // 6. Anatomical Variants
  for (const c of sortByDifficultyAndQuality(
    eligible.filter((x) => !seen.has(x.id) && x.collection === "Anatomical_Variants")
  )) {
    push(c, "FS-Variants");
  }

  // 7. Master CT (advanced -> intermediate -> beginner) + any remainder
  for (const c of roundRobinByDiagnosis(eligible.filter((x) => !seen.has(x.id)))) {
    push(c, "FS-MasterCT");
  }

  return queue;
}

// ---------------------------------------------------------------------------
// Periodic MongoDB sync (non-overlapping, mirrors scripts/codex-annotate-cases.ts)
// ---------------------------------------------------------------------------

let cachedMongoUri: string | null | undefined = undefined;

function getMongoUriSilently(): string | null {
  if (cachedMongoUri !== undefined) return cachedMongoUri;
  const fromEnv = process.env.MONGODB_URI?.trim();
  if (fromEnv) {
    cachedMongoUri = fromEnv;
    return cachedMongoUri;
  }
  try {
    const secret = execSync(
      "gcloud secrets versions access latest --secret=MONGODB_URI --project=radlearn-app",
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      }
    ).trim();
    cachedMongoUri = secret || null;
  } catch {
    cachedMongoUri = null;
  }
  return cachedMongoUri;
}

async function runPeriodicMongoSync(reason: string, fullStudy = false): Promise<void> {
  const uri = getMongoUriSilently();
  if (!uri) {
    console.warn(`[sync] Skipping MongoDB sync (${reason}): MONGODB_URI unavailable.`);
    return;
  }
  console.log(`\n[sync] Syncing local store -> MongoDB Atlas (${reason})...`);
  const tsxCli = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
  const useNodeDirect = existsSync(tsxCli);
  const syncArgs = fullStudy
    ? ["scripts/sync-local-store-to-mongo.ts", "--only-fullstack"]
    : ["scripts/sync-local-store-to-mongo.ts"];

  return new Promise((resolvePromise) => {
    const child = useNodeDirect
      ? spawn(process.execPath, [tsxCli, ...syncArgs], {
          cwd: process.cwd(),
          shell: false,
          env: {
            ...process.env,
            MONGODB_URI: uri,
            MONGODB_DB: process.env.MONGODB_DB || "radlearn",
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        })
      : spawn(`npx tsx ${syncArgs.join(" ")}`, {
          cwd: process.cwd(),
          shell: true,
          env: {
            ...process.env,
            MONGODB_URI: uri,
            MONGODB_DB: process.env.MONGODB_DB || "radlearn",
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString("utf8");
    });
    child.on("close", (code) => {
      if (code === 0) {
        const lines = out
          .trim()
          .split(/\r?\n/)
          .filter((l) => /Filtering|Loaded|cases published|organized|DONE/.test(l));
        console.log(`[sync] OK:\n  ${lines.join("\n  ")}\n`);
      } else {
        console.warn(`[sync] Failed (exit ${code}): ${(err || out).trim().slice(0, 300)}`);
      }
      resolvePromise();
    });
  });
}

// ---------------------------------------------------------------------------
// Main CLI Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const arg = (flag: string, fallback: string) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
  };
  const hasFlag = (flag: string) => args.includes(flag);

  const fullStudy = hasFlag("--full-study");
  const force = hasFlag("--force");
  // G:\ (Drive File Stream) fast-path is OPT-IN only (`--use-g-drive`). A hung G:\ mount blocks
  // synchronous fs calls (existsSync/readdirSync) forever and silently freezes the whole daemon.
  const noGDrive = !hasFlag("--use-g-drive");
  const caseIdsArg = arg("--case-ids", "").trim();
  const explicitCaseIds = caseIdsArg
    ? caseIdsArg
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : null;

  const concurrency = Math.max(1, Math.min(8, Number(arg("--concurrency", fullStudy ? "3" : "4"))));
  const maxSlices = fullStudy ? 0 : Math.max(6, Number(arg("--max-slices", "20")));
  const maxCandidates = fullStudy ? 0 : Math.max(8, Number(arg("--max-candidates", "24")));
  const limit = Number(arg("--limit", "0")); // 0 = all pending
  const syncEvery = Math.max(0, Number(arg("--sync-every", fullStudy ? "15" : "25")));
  const orgId = arg("--org", process.env.INGEST_ORG_ID ?? "org_demo");
  const wave1Only = hasFlag("--wave1-only");
  const skipFailed = hasFlag("--skip-failed");
  const dryRun = hasFlag("--dry-run");

  // Parallel multipart STOW-RS batches per study + 3-lane interleaved modality queues
  BATCH_CONCURRENCY = Math.max(1, Math.min(8, Number(arg("--batch-concurrency", String(BATCH_CONCURRENCY)))));
  const interleave = fullStudy && !hasFlag("--no-interleave");
  const laneArg = arg("--lane-concurrency", "ct=4,mr=4,cr=4");
  const laneConc: Record<"ct" | "mr" | "cr", number> = { ct: 4, mr: 4, cr: 4 };
  for (const part of laneArg.split(",")) {
    const [k, v] = part.split("=");
    const n = Math.max(0, Math.min(8, Number(v)));
    if ((k === "ct" || k === "mr" || k === "cr") && Number.isFinite(n)) laneConc[k] = n;
  }
  const caseTimeoutMs = Math.max(10, Number(arg("--case-timeout-min", "120"))) * 60_000;

  mkdirSync(WORK_ROOT, { recursive: true });
  mkdirSync(STAGING_ROOT, { recursive: true });

  const catalog = loadDriveCatalog(DEFAULT_CATALOG_PATH);
  if (!catalog) {
    console.error(`Drive catalog missing at ${DEFAULT_CATALOG_PATH}.`);
    process.exit(1);
  }

  loadDriveIndex();
  const cp = loadCheckpoint();
  const fcp = fullStudy ? loadFullStackCheckpoint() : null;
  const completedIds = new Set(Object.keys(cp.completed));
  const fullStackCompletedIds = new Set(Object.keys(fcp?.completed ?? {}));
  const skipFailedIds = skipFailed
    ? new Set(Object.keys(fullStudy ? fcp?.failed ?? {} : cp.failed))
    : null;

  let queue = fullStudy
    ? buildFullStudyQueue(
        catalog.cases,
        completedIds,
        fullStackCompletedIds,
        skipFailedIds,
        explicitCaseIds,
        force
      )
    : buildPriorityQueue(catalog.cases, completedIds, skipFailedIds);
  if (!fullStudy && wave1Only) {
    queue = queue.filter((q) => q.wave.startsWith("P1-"));
  }
  if (limit > 0) {
    queue = queue.slice(0, limit);
  }

  const waveCounts: Record<string, number> = {};
  for (const q of queue) {
    waveCounts[q.wave] = (waveCounts[q.wave] ?? 0) + 1;
  }

  console.log(
    `[bulk-upload-gcp-gdrive] mode=${fullStudy ? "FULL-STUDY (all diagnostic series + scouts, 0 slice cap)" : "standard"} target=${HEALTHCARE_ROOT}\n` +
      `  account=${GDRIVE_ACCOUNT} | rootFolder=${ROOT_DRIVE_FOLDER_ID} | gDriveFastPath=${!noGDrive}\n` +
      `  staging=${STAGING_ROOT} | index=${GDRIVE_INDEX_PATH}` +
      (fullStudy ? ` | fullstackCp=${FULLSTACK_CHECKPOINT_PATH}` : "") +
      `\n  catalog=${catalog.cases.length} | main_in_gcp=${completedIds.size}` +
      (fullStudy ? ` | fullstack_done=${fullStackCompletedIds.size}` : "") +
      ` | queued=${queue.length} | concurrency=${concurrency} | maxSlices=${maxSlices} | maxCandidates=${maxCandidates} | syncEvery=${syncEvery}\n` +
      `  queue breakdown: ${JSON.stringify(waveCounts)}`
  );

  if (queue.length === 0) {
    console.log("[bulk-upload-gcp-gdrive] Nothing pending to upload.");
    return;
  }

  if (dryRun) {
    console.log("First 15 queued cases:");
    for (const q of queue.slice(0, 15)) {
      console.log(
        `  [${q.wave}] ${q.item.id} | ${q.item.modality} | ${q.item.difficulty} | files=${q.item.dicomFileCount} | ${q.item.folderRelPath}`
      );
    }
    return;
  }

  // Verify gcloud token upfront
  getBearerToken();

  // Flush caches cleanly on SIGINT/SIGTERM
  const handleExitSignal = (sig: string) => {
    console.warn(`\n[bulk-upload-gcp-gdrive] Received ${sig}, saving checkpoint & Drive index...`);
    saveCheckpoint(cp);
    if (fcp) saveFullStackCheckpoint(fcp);
    saveDriveIndex(true);
    process.exit(0);
  };
  process.on("SIGINT", () => handleExitSignal("SIGINT"));
  process.on("SIGTERM", () => handleExitSignal("SIGTERM"));

  let doneCount = 0;
  let failCount = 0;
  let consecutiveAuthErrors = 0;
  let abortedForAuth = false;
  let sinceLastSync = 0;
  let syncInFlight: Promise<void> | null = null;
  const startedAt = Date.now();

  const triggerSyncIfDue = (reason: string) => {
    if (syncEvery <= 0 || sinceLastSync < syncEvery) return;
    if (syncInFlight) return;
    sinceLastSync = 0;
    syncInFlight = runPeriodicMongoSync(reason, fullStudy).finally(() => {
      syncInFlight = null;
    });
  };

  async function worker(
    workerId: number,
    lane: { name: string; items: QueuedCase[]; cursor: number }
  ): Promise<void> {
    while (true) {
      if (abortedForAuth) return;
      const idx = lane.cursor++;
      if (idx >= lane.items.length) return;
      const { item, wave } = lane.items[idx]!;
      const t0 = Date.now();
      try {
        const entry = fullStudy
          ? await withTimeout(
              processOneCaseFullStudy(item, orgId, noGDrive),
              caseTimeoutMs,
              item.id
            )
          : await processOneCaseFromDrive(item, orgId, maxSlices, maxCandidates);
        consecutiveAuthErrors = 0;
        cp.completed[item.id] = entry;
        delete cp.failed[item.id];
        saveCheckpoint(cp);
        if (fcp) {
          fcp.completed[item.id] = entry;
          delete fcp.failed[item.id];
          saveFullStackCheckpoint(fcp);
        }
        doneCount += 1;
        sinceLastSync += 1;

        const elapsedMin = Math.max(1 / 60, (Date.now() - startedAt) / 60_000);
        const rate = (doneCount / elapsedMin).toFixed(1);
        const caseSec = ((Date.now() - t0) / 1000).toFixed(1);
        const seriesSummary = fullStudy
          ? `${entry.seriesInstanceUIDs.length} series, ${entry.uploadedSlices} slices`
          : `${entry.uploadedSlices} slices`;
        const totalLabel = fullStudy
          ? `fullstack=${Object.keys(fcp!.completed).length}/${completedIds.size}`
          : `total=${Object.keys(cp.completed).length}`;
        console.log(
          `  [W${workerId} ${doneCount + failCount}/${queue.length} ${wave}] OK ${entry.modality} | ${entry.difficulty} | ${entry.collection} | ${entry.diagnosis} (${seriesSummary}, ${entry.droppedNonDiagnostic} non-diag dropped, ${entry.parsedFindingsCount} findings) [${caseSec}s | ${rate}/min | ${totalLabel}]`
        );

        triggerSyncIfDue(
          fullStudy
            ? `${doneCount} full-study upgraded (fullstack=${Object.keys(fcp!.completed).length})`
            : `${doneCount} uploaded (total ${Object.keys(cp.completed).length} in GCP)`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isAuthOrShim =
          /no credentials found|needs authentication|The system cannot find the path specified|is not recognized as an internal or external command/i.test(
            msg
          );
        const caseSec = ((Date.now() - t0) / 1000).toFixed(1);
        if (isAuthOrShim) {
          consecutiveAuthErrors += 1;
          console.error(
            `  [W${workerId} AUTH-BREAKER ${consecutiveAuthErrors}/3] ${item.id}: ${msg.slice(0, 180)} [${caseSec}s]`
          );
          if (consecutiveAuthErrors >= 3) {
            abortedForAuth = true;
            console.error(
              `[bulk-upload-gcp-gdrive] Aborting cleanly after ${consecutiveAuthErrors} consecutive gdrive auth/shim errors (checkpoint preserved without polluting failed list).`
            );
            return;
          }
          continue;
        }
        consecutiveAuthErrors = 0;
        if (fcp) {
          fcp.failed[item.id] = { error: msg.slice(0, 400), at: new Date().toISOString() };
          saveFullStackCheckpoint(fcp);
        } else {
          cp.failed[item.id] = { error: msg.slice(0, 400), at: new Date().toISOString() };
          saveCheckpoint(cp);
        }
        failCount += 1;
        console.error(
          `  [W${workerId} ${doneCount + failCount}/${queue.length} ${wave}] SKIP ${item.modality} | ${item.diagnosis} (${item.id}): ${msg.slice(0, 180)} [${caseSec}s]`
        );
      }
    }
  }

  const laneOf = (c: DriveCatalogCase): "ct" | "mr" | "cr" => {
    const m = c.modality.toUpperCase();
    if (m === "MR") return "mr";
    if (m === "CR" || m === "DX") return "cr";
    return "ct";
  };
  const GIANT_FILE_COUNT = Number(process.env.GIANT_STUDY_FILES ?? "2500");

  // Classify every queued case: studies that ship a `dicoms.zip` need ONE Drive call and stream
  // fast; loose `dicoms/` folders need one `gdrive download` process per file (~2.5s each, the
  // real throughput limiter). Process zip studies FIRST, loose studies last.
  const zipCaseIds = new Set<string>();
  if (interleave) {
    // The catalog already records the source type per case (`dicomSource`: "dicoms.zip" | "dicoms"),
    // so no extra Drive API calls are needed to classify.
    for (const q of queue) {
      if (/zip/i.test(String((q.item as { dicomSource?: string }).dicomSource ?? ""))) {
        zipCaseIds.add(q.item.id);
      }
    }
    console.log(
      `[bulk-upload-gcp-gdrive] classified: ${zipCaseIds.size} zip studies (fast, first) / ${queue.length - zipCaseIds.size} loose-file studies (late)`
    );
  }

  const lanes: Array<{ name: string; items: QueuedCase[]; cursor: number; workers: number }> =
    interleave
      ? (["ct", "mr", "cr"] as const)
          .map((name) => {
            const laneItems = queue.filter((q) => laneOf(q.item) === name);
            const zips = laneItems.filter((q) => zipCaseIds.has(q.item.id));
            const loose = laneItems.filter((q) => !zipCaseIds.has(q.item.id));
            const small = loose.filter((q) => (q.item.dicomFileCount ?? 0) <= GIANT_FILE_COUNT);
            const giant = loose.filter((q) => (q.item.dicomFileCount ?? 0) > GIANT_FILE_COUNT);
            return {
              name,
              items: [...zips, ...small, ...giant],
              cursor: 0,
              workers: laneConc[name],
            };
          })
          .filter((l) => l.items.length > 0 && l.workers > 0)
      : [{ name: "all", items: queue, cursor: 0, workers: concurrency }];
  console.log(
    `[bulk-upload-gcp-gdrive] lanes: ${lanes
      .map((l) => `${l.name}=${l.items.length} cases x${l.workers}`)
      .join(" | ")} | batchConcurrency=${BATCH_CONCURRENCY} | caseTimeout=${Math.round(caseTimeoutMs / 60000)}min`
  );
  let workerSeq = 0;
  await Promise.all(
    lanes.flatMap((lane) =>
      Array.from({ length: lane.workers }, () => worker(++workerSeq, lane))
    )
  );

  saveCheckpoint(cp);
  if (fcp) saveFullStackCheckpoint(fcp);
  saveDriveIndex(true);

  if (syncInFlight) await syncInFlight;
  if (syncEvery > 0 && sinceLastSync > 0) {
    await runPeriodicMongoSync(
      fullStudy
        ? `final full-study batch (${doneCount} upgraded, total fullstack=${Object.keys(fcp!.completed).length})`
        : `final batch (${doneCount} uploaded this run)`,
      fullStudy
    );
  }

  if (abortedForAuth) {
    process.exit(2);
  }

  if (doneCount > 0) {
    const orgRes = await organizeCurriculumAndPracticeTests(orgId);
    const totalSec = Math.round((Date.now() - startedAt) / 1000);
    console.log(
      `\n[bulk-upload-gcp-gdrive] FINISHED (${fullStudy ? "FULL-STUDY" : "standard"}) in ${totalSec}s: uploaded_now=${doneCount}, ` +
        (fullStudy ? `fullstack_done=${Object.keys(fcp!.completed).length}, ` : "") +
        `total_in_gcp=${Object.keys(cp.completed).length}, skipped=${failCount}\n` +
        `  Curriculum organized: ${orgRes.coursesUpserted} courses, ${orgRes.playlistsUpserted} playlists, ${orgRes.assessmentsUpserted} practice tests.`
    );
  } else {
    const totalSec = Math.round((Date.now() - startedAt) / 1000);
    console.log(
      `\n[bulk-upload-gcp-gdrive] FINISHED in ${totalSec}s: uploaded_now=0, total_in_gcp=${Object.keys(cp.completed).length}, skipped=${failCount}`
    );
    if (failCount > 0) process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
