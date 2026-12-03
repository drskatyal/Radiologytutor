#!/usr/bin/env tsx
// ============================================================================
// scripts/codex-annotate-cases.ts
//
// Multimodal Vision + Report Radiology Annotator powered by local `codex exec`.
//
// For each GCP-verified case:
//   1. Calls `scripts/render-case-keyframes.py` to render zero-PHI, clinically
//      windowed multi-plane PNG keyframes (`axial`, `sagittal`, `coronal`, or
//      `frontal`) with slice badges (`S<idx>`) and cyan `0.2..0.8` coordinate grids.
//   2. Passes those rendered PNGs (`-i <img1> -i <img2> ...`) + ONLY the
//      de-identified report and metadata (zero PHI!) to `codex exec`
//      (default vision-specialized `gpt-6.1-terra`).
//   3. Codex VISUALLY inspects the actual medical images across all available
//      planes and returns pixel-accurate multi-plane `spots[]` (`plane`,
//      `sliceIndex`, `x_pct`, `y_pct`, `windowPreset`, `windowWidth`,
//      `windowCenter`, `zoom`) plus clinical `summary`, 3 `differentials`,
//      1-2 `pitfalls`, and crisp `teachingPoints`.
//   4. Compiles each finding via `compileGroundedFinding()` into playable
//      `Finding[]` (`anchors[]`, `track`, `teachingGuide`). Findings spanning
//      2+ distinct planes automatically use `layout: "1x2"` (`activePane: 0`
//      on the primary uploaded plane, `activePane: 1` on secondary planes) so
//      multi-plane cases open side-by-side automatically!
//   5. Checkpoints atomically after every case into
//      `.local-data/codex-annotations-checkpoint.json` (fully resumable, NEVER
//      overwrites manually pinned radiologist annotations) and optionally syncs
//      to production MongoDB Atlas `radlearn` every `--sync-every N` cases.
//
// Usage:
//   npx tsx scripts/codex-annotate-cases.ts --limit 3 --concurrency 1
//   npx tsx scripts/codex-annotate-cases.ts --all --concurrency 4 --sync-every 25
//   npx tsx scripts/codex-annotate-cases.ts --case-id op-ct-... --force
// ============================================================================

import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  hasManualAnnotations,
  selectCtWindowForText,
} from "../lib/reportAutoAnnotate";
import {
  compileGroundedFinding,
  type GroundedSpot,
  type ReportFindingDraft,
} from "../lib/reportParser";
import type { Case, Finding, FindingRole } from "../lib/types";
import {
  STAGE1_SCHEMA,
  STAGE2_SCHEMA,
  annotateCaseFullStack,
  loadFullStackCheckpoint,
  saveFullStackCheckpoint,
  writeSchemaFile,
  type CaseMeta as FullStackCaseMeta,
} from "./fullstack-pipeline";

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
const GCP_CHECKPOINT_PATH = resolve(
  process.env.GCP_CHECKPOINT_PATH ??
    join(process.cwd(), ".local-data", "gcp-upload-checkpoint.json")
);
const CODEX_CHECKPOINT_PATH = resolve(
  process.env.CODEX_CHECKPOINT_PATH ??
    join(process.cwd(), ".local-data", "codex-annotations-checkpoint.json")
);
const HAS_D_DRIVE = process.platform === "win32" && existsSync("D:\\");
const WORK_TMP_ROOT = resolve(
  process.env.CODEX_TMP_DIR ??
    (HAS_D_DRIVE ? "D:\\flowrad-codex-work" : tmpdir())
);
const FALLBACK_CHECKPOINT_PATH = HAS_D_DRIVE
  ? join(WORK_TMP_ROOT, "codex-annotations-checkpoint.json")
  : "";
const KEYFRAMES_CACHE_DIR = resolve(
  process.env.KEYFRAMES_CACHE_DIR ??
    join(WORK_TMP_ROOT, "keyframes")
);
const RENDERER_SCRIPT_PATH = resolve(
  process.cwd(),
  "scripts",
  "render-case-keyframes.py"
);

// Must contain "Auto-configured from report" so `hasManualAnnotations()` never
// mistakes Codex annotations for manually pinned radiologist annotations.
const CODEX_MARKER_PREFIX = "Auto-configured from report · Codex";

export type CodexWindowPreset =
  | "Lung"
  | "Bone"
  | "Brain"
  | "Subdural"
  | "Angio"
  | "Abdomen"
  | "Soft Tissue"
  | "DICOM";

export type AnatomicalPlane = "axial" | "sagittal" | "coronal" | "frontal";

const WINDOW_PRESET_MAP: Record<
  Exclude<CodexWindowPreset, "DICOM">,
  { name: string; ww: number; wc: number }
> = {
  Lung: { name: "Lung", ww: 1500, wc: -600 },
  Bone: { name: "Bone", ww: 2000, wc: 400 },
  Brain: { name: "Brain", ww: 80, wc: 40 },
  Subdural: { name: "Subdural", ww: 200, wc: 75 },
  Angio: { name: "Angio", ww: 700, wc: 200 },
  Abdomen: { name: "Abdomen", ww: 400, wc: 50 },
  "Soft Tissue": { name: "Soft Tissue", ww: 350, wc: 50 },
};

const VALID_ROLES = new Set<FindingRole>([
  "key",
  "secondary",
  "incidental",
  "pertinent_negative",
]);

const VALID_PRESETS = new Set<CodexWindowPreset>([
  "Lung",
  "Bone",
  "Brain",
  "Subdural",
  "Angio",
  "Abdomen",
  "Soft Tissue",
  "DICOM",
]);

const VALID_PLANES = new Set<AnatomicalPlane>([
  "axial",
  "sagittal",
  "coronal",
  "frontal",
]);

export interface RenderedPlaneInfo {
  plane: AnatomicalPlane;
  seriesInstanceUID: string;
  uploaded: boolean;
  sliceCount: number;
  windowPreset?: string;
  windowWidth?: number | null;
  windowCenter?: number | null;
  secondaryWindowPreset?: string | null;
  contactSheetSlices?: number[];
  keySlices?: Array<{
    role: string;
    sliceIndex: number;
    windowPreset?: string;
    windowWidth?: number | null;
    windowCenter?: number | null;
    path: string;
  }>;
  images: string[];
}

export interface RenderedKeyframesResult {
  caseId: string;
  modality: string;
  system: string;
  sliceCount: number;
  primaryPlane: AnatomicalPlane;
  windowPreset?: string;
  windowWidth?: number | null;
  windowCenter?: number | null;
  images: string[];
  planes: RenderedPlaneInfo[];
}

export interface CodexSpotRaw {
  plane: AnatomicalPlane;
  sliceIndex: number;
  x_pct: number;
  y_pct: number;
  zoom: number;
  windowPreset: CodexWindowPreset;
  windowWidth: number;
  windowCenter: number;
}

export interface CodexFindingRaw {
  label: string;
  reportLine: string;
  teachingPoints: string[];
  landmark: string;
  role: FindingRole;
  windowPreset: CodexWindowPreset;
  windowWidth?: number;
  windowCenter?: number;
  /** Multi-plane vision spots (preferred when visionVerified === true). */
  spots?: CodexSpotRaw[];
  /** Legacy single-plane fields kept for backward compatibility with older checkpoint entries. */
  zoom?: number;
  x_pct?: number;
  y_pct?: number;
  sliceFrac?: number;
}

export interface CodexAnnotationResponse {
  summary: string;
  differentials: string[];
  pitfalls: string[];
  findings: CodexFindingRaw[];
}

export interface CodexCheckpointEntry {
  caseId: string;
  annotatedAt: string;
  model: string;
  visionVerified?: boolean;
  imagesCount?: number;
  planesRendered?: Array<{
    plane: AnatomicalPlane;
    seriesInstanceUID: string;
    uploaded: boolean;
    sliceCount: number;
  }>;
  uploadedSlices: number;
  summary: string;
  differentials: string[];
  pitfalls: string[];
  rawFindings: CodexFindingRaw[];
  findings: Finding[];
}

export interface CodexCheckpointFile {
  version: number;
  updatedAt: string;
  completed: Record<string, CodexCheckpointEntry>;
  failed: Record<
    string,
    { caseId: string; error: string; failedAt: string }
  >;
}

interface GcpCheckpointEntry {
  caseId?: string;
  diagnosis?: string;
  modality?: string;
  system?: string;
  difficulty?: string;
  collection?: string;
  studyInstanceUID?: string;
  seriesInstanceUIDs?: string[];
  uploadedSlices?: number;
}

interface LocalCaseDoc extends Partial<Case> {
  id: string;
}

interface CliOptions {
  all: boolean;
  limit: number;
  concurrency: number;
  model: string;
  reasoning: "low" | "medium" | "high";
  vision: boolean;
  outDir: string;
  syncEvery: number;
  watchGcp: boolean;
  caseIds: Set<string> | null;
  modality?: string;
  tag?: string;
  force: boolean;
  retryFailed: boolean;
  timeoutMs: number;
  dryRun: boolean;
  fullStack: boolean;
  checkpoint?: string;
}

function parseArgs(argv: string[]): CliOptions {
  const hasAll = argv.includes("--all");
  const noVision = argv.includes("--no-vision");
  const opts: CliOptions = {
    all: hasAll,
    limit: hasAll ? Number.MAX_SAFE_INTEGER : 40,
    concurrency: hasAll ? 4 : 3,
    model:
      process.env.CODEX_ANNOTATE_MODEL?.trim() ||
      (noVision ? "gpt-6-luna" : "gpt-6.1-terra"),
    reasoning: "low",
    vision: !noVision && existsSync(RENDERER_SCRIPT_PATH),
    outDir: KEYFRAMES_CACHE_DIR,
    syncEvery: hasAll ? 20 : 0,
    watchGcp: false,
    caseIds: null,
    force: false,
    retryFailed: false,
    timeoutMs: 150_000,
    dryRun: false,
    fullStack: argv.includes("--full-stack"),
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--limit") {
      opts.limit = Math.max(1, Number.parseInt(next() ?? "40", 10) || 40);
    } else if (a === "--concurrency") {
      opts.concurrency = Math.max(
        1,
        Math.min(8, Number.parseInt(next() ?? "4", 10) || 4)
      );
    } else if (a === "--model") {
      const m = (next() ?? "").trim();
      if (m) opts.model = m;
    } else if (a === "--checkpoint") {
      const p = (next() ?? "").trim();
      if (p) opts.checkpoint = resolve(p);
    } else if (a === "--out-dir") {
      const d = (next() ?? "").trim();
      if (d) opts.outDir = resolve(d);
    } else if (a === "--reasoning") {
      const r = (next() ?? "low").trim().toLowerCase();
      if (r === "low" || r === "medium" || r === "high") opts.reasoning = r;
    } else if (a === "--sync-every") {
      opts.syncEvery = Math.max(0, Number.parseInt(next() ?? "25", 10) || 0);
    } else if (a === "--watch-gcp") {
      opts.watchGcp = true;
    } else if (a === "--vision") {
      opts.vision = true;
    } else if (a === "--no-vision") {
      opts.vision = false;
    } else if (a === "--case-id" || a === "--case-ids") {
      const ids = (next() ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (ids.length > 0) opts.caseIds = new Set(ids);
    } else if (a === "--modality") {
      opts.modality = (next() ?? "").trim().toUpperCase() || undefined;
    } else if (a === "--tag") {
      opts.tag = (next() ?? "").trim().toLowerCase() || undefined;
    } else if (a === "--timeout-ms") {
      opts.timeoutMs = Math.max(
        15_000,
        Number.parseInt(next() ?? "150000", 10) || 150_000
      );
    } else if (a === "--force") {
      opts.force = true;
    } else if (a === "--retry-failed") {
      opts.retryFailed = true;
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    }
  }
  return opts;
}

const VISION_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "differentials", "pitfalls", "findings"],
  properties: {
    summary: {
      type: "string",
      description:
        "2-sentence plain-English clinical overview for a radiology trainee.",
    },
    differentials: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      maxItems: 4,
      description: "3 concise differential diagnoses.",
    },
    pitfalls: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      maxItems: 3,
      description: "1-2 classic board/clinical pitfalls to avoid.",
    },
    findings: {
      type: "array",
      minItems: 1,
      maxItems: 6,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "label",
          "reportLine",
          "teachingPoints",
          "landmark",
          "role",
          "windowPreset",
          "windowWidth",
          "windowCenter",
          "spots",
        ],
        properties: {
          label: { type: "string" },
          reportLine: { type: "string" },
          teachingPoints: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: 4,
          },
          landmark: { type: "string" },
          role: {
            type: "string",
            enum: ["key", "secondary", "incidental", "pertinent_negative"],
          },
          windowPreset: {
            type: "string",
            enum: [
              "Lung",
              "Bone",
              "Brain",
              "Subdural",
              "Angio",
              "Abdomen",
              "Soft Tissue",
              "DICOM",
            ],
          },
          windowWidth: { type: "number" },
          windowCenter: { type: "number" },
          spots: {
            type: "array",
            minItems: 1,
            maxItems: 3,
            items: {
              type: "object",
              additionalProperties: false,
              required: [
                "plane",
                "sliceIndex",
                "x_pct",
                "y_pct",
                "zoom",
                "windowPreset",
                "windowWidth",
                "windowCenter",
              ],
              properties: {
                plane: {
                  type: "string",
                  enum: ["axial", "sagittal", "coronal", "frontal"],
                },
                sliceIndex: { type: "integer" },
                x_pct: { type: "number" },
                y_pct: { type: "number" },
                zoom: { type: "number" },
                windowPreset: {
                  type: "string",
                  enum: [
                    "Lung",
                    "Bone",
                    "Brain",
                    "Subdural",
                    "Angio",
                    "Abdomen",
                    "Soft Tissue",
                    "DICOM",
                  ],
                },
                windowWidth: { type: "number" },
                windowCenter: { type: "number" },
              },
            },
          },
        },
      },
    },
  },
};

function clamp(n: number, lo: number, hi: number, fallback: number): number {
  if (!Number.isFinite(n)) return fallback;
  return Number(Math.max(lo, Math.min(hi, n)).toFixed(3));
}

function scrubDefensivePhi(raw: string): string {
  return raw
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, "[date]")
    .replace(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g, "[date]")
    .replace(/\b(?:MRN|Accession|Acct|DOB)\s*[:#]?\s*[A-Z0-9-]{4,}\b/gi, "[redacted]")
    .trim();
}

function loadCodexCheckpoint(): CodexCheckpointFile {
  const candidates = [CODEX_CHECKPOINT_PATH, FALLBACK_CHECKPOINT_PATH].filter(
    (p) => Boolean(p) && existsSync(p)
  );
  let best: CodexCheckpointFile | null = null;
  for (const p of candidates) {
    try {
      const parsed = JSON.parse(
        readFileSync(p, "utf8")
      ) as Partial<CodexCheckpointFile>;
      const normalized: CodexCheckpointFile = {
        version: parsed.version ?? 2,
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
        completed: parsed.completed ?? {},
        failed: parsed.failed ?? {},
      };
      if (
        !best ||
        Object.keys(normalized.completed).length >
          Object.keys(best.completed).length
      ) {
        best = normalized;
      }
    } catch {
      // ignore corrupt candidate
    }
  }
  return (
    best ?? {
      version: 2,
      updatedAt: new Date().toISOString(),
      completed: {},
      failed: {},
    }
  );
}

function writeAtomicJson(targetPath: string, payload: string): void {
  const dir = resolve(targetPath, "..");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmpPath, payload, "utf8");
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

function saveCodexCheckpoint(cp: CodexCheckpointFile): void {
  cp.version = 2;
  cp.updatedAt = new Date().toISOString();
  // Compact JSON saves ~55% disk space and writes ~3x faster across 756 cases.
  const payload = JSON.stringify(cp);
  // Always persist safely to D:\flowrad-codex-work first when available (zero C: disk pressure).
  if (FALLBACK_CHECKPOINT_PATH) {
    writeAtomicJson(FALLBACK_CHECKPOINT_PATH, payload);
    try {
      writeAtomicJson(CODEX_CHECKPOINT_PATH, payload);
    } catch {
      // C: may be low on space; D: holds the authoritative resumable checkpoint.
    }
    return;
  }
  writeAtomicJson(CODEX_CHECKPOINT_PATH, payload);
}

function loadGcpCheckpoint(): Map<string, GcpCheckpointEntry> {
  const candidates = [
    GCP_CHECKPOINT_PATH,
    HAS_D_DRIVE ? join(WORK_TMP_ROOT, "gcp-upload-checkpoint.json") : "",
  ].filter((p) => Boolean(p) && existsSync(p));

  let bestMap = new Map<string, GcpCheckpointEntry>();
  for (const p of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as {
        completed?: Record<string, GcpCheckpointEntry>;
      };
      const map = new Map<string, GcpCheckpointEntry>();
      for (const entry of Object.values(parsed.completed ?? {})) {
        if (entry.caseId) map.set(entry.caseId, entry);
      }
      if (map.size > bestMap.size) bestMap = map;
    } catch {
      // ignore transient mid-write parse errors and try backup candidate
    }
  }
  if (bestMap.size === 0 && !existsSync(GCP_CHECKPOINT_PATH)) {
    throw new Error(`GCP upload checkpoint not found: ${GCP_CHECKPOINT_PATH}`);
  }
  return bestMap;
}

function loadLocalCases(gcpMap: Map<string, GcpCheckpointEntry>): LocalCaseDoc[] {
  const byId = new Map<string, LocalCaseDoc>();
  for (const dir of DATA_DIRS) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.startsWith("op-") || !name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(
          readFileSync(join(dir, name), "utf8")
        ) as LocalCaseDoc;
        if (parsed?.id && gcpMap.has(parsed.id)) {
          const prev = byId.get(parsed.id);
          if (!prev || String(parsed.updatedAt ?? "") >= String(prev.updatedAt ?? "")) {
            byId.set(parsed.id, parsed);
          }
        }
      } catch {
        // skip corrupt or mid-write file
      }
    }
  }
  return Array.from(byId.values());
}

function selectBalancedCases(
  candidates: LocalCaseDoc[],
  limit: number
): LocalCaseDoc[] {
  const buckets: Record<string, LocalCaseDoc[]> = {
    rare25: [],
    linesTubes: [],
    ct: [],
    mr: [],
    xr: [],
  };

  const sorted = [...candidates].sort((a, b) => a.id.localeCompare(b.id));
  for (const c of sorted) {
    const tags = (c.tags ?? []).map((t) => t.toLowerCase());
    const mod = (c.modality ?? "").toUpperCase();
    if (tags.some((t) => t.includes("rare 25"))) {
      buckets.rare25.push(c);
    } else if (tags.some((t) => t.includes("lines & tubes"))) {
      buckets.linesTubes.push(c);
    } else if (mod === "MR") {
      buckets.mr.push(c);
    } else if (mod === "CR" || mod === "DX") {
      buckets.xr.push(c);
    } else {
      buckets.ct.push(c);
    }
  }

  const spreadBySystem = (list: LocalCaseDoc[]): LocalCaseDoc[] => {
    const bySys = new Map<string, LocalCaseDoc[]>();
    for (const c of list) {
      const sys = c.system ?? "Other";
      const arr = bySys.get(sys) ?? [];
      arr.push(c);
      bySys.set(sys, arr);
    }
    const keys = [...bySys.keys()].sort();
    const out: LocalCaseDoc[] = [];
    let active = true;
    while (active) {
      active = false;
      for (const k of keys) {
        const arr = bySys.get(k)!;
        if (arr.length > 0) {
          out.push(arr.shift()!);
          active = true;
        }
      }
    }
    return out;
  };

  for (const k of Object.keys(buckets)) {
    buckets[k] = spreadBySystem(buckets[k]);
  }

  const order = ["rare25", "linesTubes", "ct", "mr", "xr"] as const;
  const selected: LocalCaseDoc[] = [];
  const seen = new Set<string>();
  let progressed = true;
  while (selected.length < limit && progressed) {
    progressed = false;
    for (const key of order) {
      if (selected.length >= limit) break;
      const item = buckets[key].shift();
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        selected.push(item);
        progressed = true;
      }
    }
  }
  return selected;
}

let cachedGcpToken: { token: string; fetchedAt: number } | null = null;

function getGcpAccessTokenSilently(): string | undefined {
  const now = Date.now();
  if (cachedGcpToken && now - cachedGcpToken.fetchedAt < 20 * 60 * 1000) {
    return cachedGcpToken.token;
  }
  try {
    const gcloudCmd = process.platform === "win32" ? "gcloud.cmd" : "gcloud";
    const tok = execFileSync(gcloudCmd, ["auth", "print-access-token"], {
      encoding: "utf8",
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    if (tok) {
      cachedGcpToken = { token: tok, fetchedAt: now };
      return tok;
    }
  } catch {
    // renderer will fall back to Drive or its own gcloud call
  }
  return undefined;
}

// Limit concurrent Python/NumPy renderer subprocesses to 2 so OpenBLAS never
// spikes virtual memory during parallel builds or Drive uploads.
let activeRenders = 0;
const renderWaiters: Array<() => void> = [];
async function withRenderSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeRenders >= 2) {
    await new Promise<void>((r) => renderWaiters.push(r));
  }
  activeRenders += 1;
  try {
    return await fn();
  } finally {
    activeRenders -= 1;
    const next = renderWaiters.shift();
    if (next) next();
  }
}

async function renderKeyframesForCase(
  caseId: string,
  outDir: string
): Promise<RenderedKeyframesResult | null> {
  if (!existsSync(RENDERER_SCRIPT_PATH)) return null;
  mkdirSync(outDir, { recursive: true });
  const gcpToken = getGcpAccessTokenSilently();

  return withRenderSlot(
    () =>
      new Promise((resolvePromise) => {
        const child = spawn(
          "python",
          [
            RENDERER_SCRIPT_PATH,
            "--case-id",
            caseId,
            "--out-dir",
            outDir,
          ],
          {
            cwd: process.cwd(),
            env: {
              ...process.env,
              TEMP: join(WORK_TMP_ROOT, "tmp"),
              TMP: join(WORK_TMP_ROOT, "tmp"),
              OPENBLAS_NUM_THREADS: "1",
              OMP_NUM_THREADS: "1",
              MKL_NUM_THREADS: "1",
              NUMEXPR_NUM_THREADS: "1",
              ...(gcpToken ? { GCP_ACCESS_TOKEN: gcpToken } : {}),
            },
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          }
        );

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      console.warn(`[render] timeout rendering keyframes for ${caseId}`);
      resolvePromise(null);
    }, 180_000);

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      console.warn(`[render] error launching renderer for ${caseId}: ${err.message}`);
      resolvePromise(null);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        console.warn(
          `[render] renderer exited ${code} for ${caseId}: ${(stderr || stdout).trim().slice(0, 240)}`
        );
        resolvePromise(null);
        return;
      }
      try {
        const parsed = extractJsonObject(stdout) as RenderedKeyframesResult;
        const validImages = (parsed.images ?? []).filter(
          (p) => typeof p === "string" && existsSync(p)
        );
        if (validImages.length === 0) {
          resolvePromise(null);
          return;
        }
        resolvePromise({ ...parsed, images: validImages });
      } catch (err) {
        console.warn(
          `[render] invalid JSON from renderer for ${caseId}: ${err instanceof Error ? err.message : String(err)}`
        );
        resolvePromise(null);
      }
    });
  })
  );
}

function buildVisionPrompt(input: {
  modality: string;
  system: string;
  difficulty: string;
  primaryDiagnosis: string;
  uploadedSlices: number;
  rawReport: string;
  rendered: RenderedKeyframesResult | null;
}): string {
  const isCt = input.modality.toUpperCase() === "CT";
  const planes = input.rendered?.planes ?? [];
  const hasMultiPlane = planes.length > 1;

  const planeLines: string[] = [];
  if (planes.length > 0) {
    planeLines.push("ATTACHED DE-IDENTIFIED DICOM KEYFRAME IMAGES (in order):");
    let imgNum = 1;
    for (const p of planes) {
      const winLabel =
        p.windowPreset && p.windowWidth && p.windowCenter != null
          ? `${p.windowPreset} (WW ${p.windowWidth}/WL ${p.windowCenter})`
          : p.windowPreset || "native DICOM contrast";
      planeLines.push(
        `  - Plane "${p.plane}" (${p.uploaded ? "PRIMARY" : "ADDITIONAL"}, ${p.sliceCount} slices, indices 0..${Math.max(0, p.sliceCount - 1)}, rendered with ${winLabel}):`
      );
      for (const imgPath of p.images) {
        const fname = imgPath.split(/[\\/]/).pop() ?? imgPath;
        planeLines.push(`      Image #${imgNum++}: ${fname}`);
      }
    }
  } else {
    planeLines.push(
      `No rendered images attached; estimate coordinates from the report (${input.uploadedSlices} slices).`
    );
  }

  return [
    "You are a board-certified attending radiologist visually inspecting real de-identified medical images alongside the radiology report to author pixel-accurate teaching annotations for a trainee PACS workstation.",
    "Do NOT run any shell commands or inspect any files. Answer directly from the attached images and de-identified report below, returning ONLY valid JSON matching the output schema.",
    "",
    "DE-IDENTIFIED CASE METADATA:",
    `- Modality: ${input.modality}`,
    `- Body System: ${input.system}`,
    `- Difficulty: ${input.difficulty}`,
    `- Primary Diagnosis: ${input.primaryDiagnosis}`,
    `- Primary Uploaded Slice Count: ${input.uploadedSlices}`,
    "",
    ...planeLines,
    "",
    "HOW TO READ COORDINATES FROM THE ATTACHED IMAGES:",
    "- Contact sheets show evenly spaced slices labeled with 0-based `S<index>` badges (e.g., `S0`, `S4`, `S11`) and subtle 0.25/0.50/0.75 tick marks.",
    "- Individual key slices have a thin cyan coordinate grid at 0.2, 0.4, 0.6, 0.8 labeled on the outer top (x_pct: left=0.0 -> right=1.0) and left (y_pct: top=0.0 -> bottom=1.0) borders.",
    "- VISUALLY LOCATE each finding directly on the attached images! Read the exact 0-based `sliceIndex` where the finding is best seen and read its exact `(x_pct, y_pct)` pixel position directly off the grid (do NOT default to 0.50, 0.50 unless the pathology is truly centered!).",
    "",
    "DE-IDENTIFIED RADIOLOGY REPORT:",
    input.rawReport.slice(0, 5500),
    "",
    "REQUIREMENTS:",
    "1. summary: Exactly 2 crisp plain-English clinical sentences explaining what this case demonstrates and why it matters to a trainee (no software/PACS jargon).",
    "2. differentials: Exactly 3 concise differential diagnoses relevant to the imaging appearance.",
    "3. pitfalls: 1-2 classic board exam or on-call clinical pitfalls to avoid.",
    "4. findings: 2 to 6 highest-yield findings grounded directly in the report AND visible on the attached images (start with key diagnostic findings, then important secondary findings, and at most 1 incidental or pertinent negative). For each finding:",
    "   - label: concise finding title (<= 72 chars).",
    "   - reportLine: verbatim or lightly cleaned sentence from the report.",
    "   - teachingPoints: 2-3 crisp, high-yield attending pearls (plain clinical English, board-relevant).",
    "   - landmark: anatomical level/landmark a trainee scrolls to before spotting the finding (e.g. 'carina', 'L4-L5 disc space', 'foramen of Monro') — do NOT give away the diagnosis in the landmark.",
    "   - role: 'key' | 'secondary' | 'incidental' | 'pertinent_negative'.",
    isCt
      ? "   - windowPreset / windowWidth / windowCenter: choose the EXACT best clinical CT window for this specific finding (Lung 1500/-600, Bone 2000/400 or 2500/500, Brain 80/40, Subdural 200/75, Angio 700/200, Abdomen 400/50, Soft Tissue 350/50)."
      : "   - windowPreset / windowWidth / windowCenter: use windowPreset='DICOM', windowWidth=0, windowCenter=0 to preserve native MR/X-Ray contrast.",
    hasMultiPlane
      ? `   - spots: ALWAYS include a spot on the PRIMARY plane "${planes[0].plane}" FIRST, AND also include a spot on every additional available plane (${planes.slice(1).map((p) => p.plane).join(", ")}) where the finding is visible! Multi-plane spots automatically open side-by-side in 1×2 layout so trainees see orthogonal correlation.`
      : `   - spots: Provide 1 spot on plane "${planes[0]?.plane ?? (input.modality === "CR" || input.modality === "DX" ? "frontal" : "axial")}".`,
    "   - Each spot MUST include exact visually verified `plane`, 0-based `sliceIndex` (within that plane's valid range), `x_pct` (0.05..0.95), `y_pct` (0.05..0.95), `zoom` (1.05..1.8; lean in 1.3-1.6 for focal lesions/tubes/fractures, 1.05-1.15 for global findings), and the finding's optimal `windowPreset`, `windowWidth`, `windowCenter`.",
  ].join("\n");
}

function resolveCodexLauncher(): {
  cmd: string;
  prefixArgs: string[];
  useShell: boolean;
} {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (appData) {
      const codexJs = join(
        appData,
        "npm",
        "node_modules",
        "@openai",
        "codex",
        "bin",
        "codex.js"
      );
      if (existsSync(codexJs)) {
        return { cmd: process.execPath, prefixArgs: [codexJs], useShell: false };
      }
    }
    return { cmd: "codex.cmd", prefixArgs: [], useShell: true };
  }
  return { cmd: "codex", prefixArgs: [], useShell: false };
}

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error(
      `Could not parse JSON from output (${trimmed.slice(0, 220)})`
    );
  }
}

async function runCodexExec(
  prompt: string,
  imagePaths: string[],
  schemaPath: string,
  workDir: string,
  opts: CliOptions
): Promise<{ payload: CodexAnnotationResponse; modelLabel: string }> {
  const launcher = resolveCodexLauncher();
  mkdirSync(WORK_TMP_ROOT, { recursive: true });
  const outPath = join(
    WORK_TMP_ROOT,
    `codex-radlearn-out-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
  );

  const args: string[] = [
    ...launcher.prefixArgs,
    "exec",
    "--ignore-user-config",
    "--ephemeral",
    "--skip-git-repo-check",
    "-s",
    "read-only",
    "-C",
    workDir,
    "--color",
    "never",
    "--output-schema",
    schemaPath,
    "-o",
    outPath,
    "-c",
    `model_reasoning_effort="${opts.reasoning}"`,
    "-m",
    opts.model,
  ];

  for (const img of imagePaths) {
    if (existsSync(img)) {
      args.push("-i", img);
    }
  }
  args.push("-");

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(launcher.cmd, args, {
      cwd: workDir,
      shell: launcher.useShell,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      try {
        rmSync(outPath, { force: true });
      } catch {}
      rejectPromise(new Error(`codex exec timed out after ${opts.timeoutMs}ms`));
    }, opts.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        rmSync(outPath, { force: true });
      } catch {}
      rejectPromise(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let rawOut = "";
      try {
        if (existsSync(outPath)) {
          rawOut = readFileSync(outPath, "utf8");
        }
      } finally {
        try {
          rmSync(outPath, { force: true });
        } catch {}
      }

      if (code !== 0) {
        rejectPromise(
          new Error(
            `codex exec exited with code ${code}: ${(stderr || stdout).trim().slice(0, 500)}`
          )
        );
        return;
      }

      const textToParse = rawOut.trim() || stdout.trim();
      if (!textToParse) {
        rejectPromise(
          new Error(
            `codex exec returned empty output. stderr: ${stderr.trim().slice(0, 400)}`
          )
        );
        return;
      }

      const modelMatch = /model:\s*([^\r\n]+)/i.exec(stderr);
      const modelLabel =
        opts.model || (modelMatch?.[1]?.trim() ?? "codex-default");

      try {
        const parsed = extractJsonObject(textToParse) as CodexAnnotationResponse;
        resolvePromise({ payload: parsed, modelLabel });
      } catch (err) {
        rejectPromise(err);
      }
    });

    child.stdin.write(prompt, "utf8");
    child.stdin.end();
  });
}

function sanitizeCodexResponse(
  raw: CodexAnnotationResponse,
  fallbackDiagnosis: string,
  modality: string,
  rendered: RenderedKeyframesResult | null
): CodexAnnotationResponse {
  const isCt = modality.toUpperCase() === "CT";
  const defaultPlane: AnatomicalPlane =
    rendered?.primaryPlane ??
    (modality.toUpperCase() === "CR" || modality.toUpperCase() === "DX"
      ? "frontal"
      : "axial");
  const planeByName = new Map<AnatomicalPlane, RenderedPlaneInfo>();
  for (const p of rendered?.planes ?? []) {
    planeByName.set(p.plane, p);
  }

  const summary =
    typeof raw.summary === "string" && raw.summary.trim().length > 10
      ? raw.summary.trim()
      : `This ${modality} study demonstrates ${fallbackDiagnosis}. Review the key findings carefully using appropriate windowing and systematic anatomical comparison.`;

  const differentials = Array.isArray(raw.differentials)
    ? raw.differentials
        .map((d) => String(d).trim())
        .filter(Boolean)
        .slice(0, 4)
    : [];

  const pitfalls = Array.isArray(raw.pitfalls)
    ? raw.pitfalls
        .map((p) => String(p).trim())
        .filter(Boolean)
        .slice(0, 3)
    : [];

  const rawList = Array.isArray(raw.findings) ? raw.findings.slice(0, 6) : [];
  const findings: CodexFindingRaw[] = rawList
    .map((f): CodexFindingRaw | null => {
      if (!f || typeof f !== "object") return null;
      const label = String(f.label ?? "").trim().slice(0, 78);
      const reportLine = String(f.reportLine ?? "").trim() || label;
      if (!label) return null;

      const teachingPoints = Array.isArray(f.teachingPoints)
        ? f.teachingPoints
            .map((t) => String(t).trim())
            .filter(Boolean)
            .slice(0, 3)
        : [];
      if (teachingPoints.length === 0) teachingPoints.push(reportLine);

      const landmark = String(f.landmark ?? "").trim().slice(0, 80);
      const role: FindingRole = VALID_ROLES.has(f.role) ? f.role : "secondary";
      const preset: CodexWindowPreset = !isCt
        ? "DICOM"
        : VALID_PRESETS.has(f.windowPreset)
          ? f.windowPreset
          : "Soft Tissue";

      const rawSpots = Array.isArray(f.spots) ? f.spots : [];
      const dedupByPlane = new Map<AnatomicalPlane, CodexSpotRaw>();
      for (const s of rawSpots) {
        if (!s || typeof s !== "object") continue;
        const plane: AnatomicalPlane = VALID_PLANES.has(s.plane)
          ? s.plane
          : defaultPlane;
        // Only keep planes actually present if renderer reported planes
        if (planeByName.size > 0 && !planeByName.has(plane)) continue;
        if (dedupByPlane.has(plane)) continue;

        const maxSlices = Math.max(
          1,
          planeByName.get(plane)?.sliceCount ?? rendered?.sliceCount ?? 1
        );
        const sliceIdxRaw = Number.isFinite(Number(s.sliceIndex))
          ? Math.round(Number(s.sliceIndex))
          : Math.floor((maxSlices - 1) / 2);
        const sliceIndex = Math.max(0, Math.min(maxSlices - 1, sliceIdxRaw));

        const spotPreset: CodexWindowPreset = !isCt
          ? "DICOM"
          : VALID_PRESETS.has(s.windowPreset)
            ? s.windowPreset
            : preset;
        const presetDefaults =
          spotPreset !== "DICOM" ? WINDOW_PRESET_MAP[spotPreset] : null;
        const wwNum = Number(s.windowWidth);
        const wcNum = Number(s.windowCenter);
        const windowWidth =
          isCt && Number.isFinite(wwNum) && wwNum >= 20 && wwNum <= 5000
            ? Math.round(wwNum)
            : presetDefaults?.ww ?? 0;
        const windowCenter =
          isCt && Number.isFinite(wcNum) && wcNum >= -1200 && wcNum <= 2000
            ? Math.round(wcNum)
            : presetDefaults?.wc ?? 0;

        dedupByPlane.set(plane, {
          plane,
          sliceIndex,
          x_pct: clamp(Number(s.x_pct), 0.05, 0.95, 0.5),
          y_pct: clamp(Number(s.y_pct), 0.05, 0.95, 0.5),
          zoom: clamp(Number(s.zoom), 1.05, 1.8, 1.3),
          windowPreset: spotPreset,
          windowWidth,
          windowCenter,
        });
      }

      // Ensure primary uploaded plane is always present & first
      const orderedSpots = [...dedupByPlane.values()].sort((a, b) => {
        const aPrimary = planeByName.get(a.plane)?.uploaded || a.plane === defaultPlane ? 0 : 1;
        const bPrimary = planeByName.get(b.plane)?.uploaded || b.plane === defaultPlane ? 0 : 1;
        return aPrimary - bPrimary;
      });

      if (orderedSpots.length === 0) {
        const fallbackMax = Math.max(
          1,
          planeByName.get(defaultPlane)?.sliceCount ?? rendered?.sliceCount ?? 1
        );
        const presetDefaults =
          isCt && preset !== "DICOM" ? WINDOW_PRESET_MAP[preset] : null;
        orderedSpots.push({
          plane: defaultPlane,
          sliceIndex: Math.floor((fallbackMax - 1) / 2),
          x_pct: clamp(Number(f.x_pct), 0.05, 0.95, 0.5),
          y_pct: clamp(Number(f.y_pct), 0.05, 0.95, 0.5),
          zoom: clamp(Number(f.zoom), 1.05, 1.8, 1.25),
          windowPreset: preset,
          windowWidth: presetDefaults?.ww ?? 0,
          windowCenter: presetDefaults?.wc ?? 0,
        });
      }

      return {
        label,
        reportLine,
        teachingPoints,
        landmark,
        role,
        windowPreset: preset,
        windowWidth: orderedSpots[0].windowWidth,
        windowCenter: orderedSpots[0].windowCenter,
        spots: orderedSpots,
      };
    })
    .filter((x): x is CodexFindingRaw => x !== null);

  if (findings.length === 0) {
    throw new Error("Codex returned 0 valid findings");
  }

  return { summary, differentials, pitfalls, findings };
}

export function compileCodexFindings(
  caseDoc: Pick<
    LocalCaseDoc,
    "id" | "modality" | "system" | "primaryDiagnosis" | "studyRefs"
  >,
  codex: CodexAnnotationResponse,
  ctx: {
    studyInstanceUID?: string;
    seriesInstanceUID?: string;
    uploadedSlices: number;
    visionVerified?: boolean;
    planesRendered?: Array<{
      plane: AnatomicalPlane;
      seriesInstanceUID: string;
      uploaded: boolean;
      sliceCount: number;
    }>;
    /** Optional ordered SOPInstanceUID[] per SeriesInstanceUID (from GCP QIDO-RS cache). */
    sopListBySeries?: Map<string, string[]>;
  }
): Finding[] {
  const modality = (caseDoc.modality ?? "CT").toUpperCase();
  const isCt = modality === "CT";
  const slices = Math.max(1, ctx.uploadedSlices || 1);
  const studyUID =
    ctx.studyInstanceUID || caseDoc.studyRefs?.[0]?.studyInstanceUID;
  const primarySeriesUID =
    ctx.seriesInstanceUID ||
    caseDoc.studyRefs?.[0]?.seriesInstanceUIDs?.[0];

  const planeLookup = new Map<
    AnatomicalPlane,
    { plane: AnatomicalPlane; seriesInstanceUID: string; uploaded: boolean; sliceCount: number }
  >();
  for (const p of ctx.planesRendered ?? []) {
    planeLookup.set(p.plane, p);
  }

  const tagPrefix = ctx.visionVerified
    ? `${CODEX_MARKER_PREFIX} Vision`
    : CODEX_MARKER_PREFIX;

  return codex.findings.map((item, idx) => {
    const rawSpots: CodexSpotRaw[] =
      Array.isArray(item.spots) && item.spots.length > 0
        ? item.spots
        : [
            {
              plane: modality === "CR" || modality === "DX" ? "frontal" : "axial",
              sliceIndex:
                slices <= 1
                  ? 0
                  : Math.max(
                      0,
                      Math.min(
                        slices - 1,
                        Math.round((item.sliceFrac ?? 0.5) * (slices - 1))
                      )
                    ),
              x_pct: clamp(Number(item.x_pct ?? 0.5), 0.05, 0.95, 0.5),
              y_pct: clamp(Number(item.y_pct ?? 0.5), 0.05, 0.95, 0.5),
              zoom: clamp(Number(item.zoom ?? 1.25), 1.05, 1.8, 1.25),
              windowPreset: item.windowPreset,
              windowWidth: item.windowWidth ?? 0,
              windowCenter: item.windowCenter ?? 0,
            },
          ];

    // Ensure primary uploaded plane is ALWAYS first (`spots[0]`) so primary anchor
    // resolves directly against GCP Cloud Healthcare.
    const sortedSpots = [...rawSpots].sort((a, b) => {
      const aUp = planeLookup.get(a.plane)?.uploaded ? 0 : 1;
      const bUp = planeLookup.get(b.plane)?.uploaded ? 0 : 1;
      return aUp - bUp;
    });

    const distinctPlanes = new Set(sortedSpots.map((s) => s.plane));
    const isMultiPlane = distinctPlanes.size >= 2;
    const layout = isMultiPlane ? "1x2" : "1x1";

    const spots: GroundedSpot[] = sortedSpots.map((s, sIdx) => {
      const pInfo = planeLookup.get(s.plane);
      const spotSeriesUID = pInfo?.seriesInstanceUID || primarySeriesUID;
      const seriesSops = spotSeriesUID
        ? ctx.sopListBySeries?.get(spotSeriesUID)
        : undefined;
      const planeSliceCount = Math.max(
        1,
        seriesSops?.length || pInfo?.sliceCount || slices
      );
      const clampedSlice = Math.max(
        0,
        Math.min(planeSliceCount - 1, Math.round(s.sliceIndex))
      );
      const sopInstanceUID = seriesSops?.[clampedSlice];

      let ctWin: { name: string; ww: number; wc: number } | null = null;
      if (isCt) {
        if (
          Number.isFinite(s.windowWidth) &&
          s.windowWidth >= 20 &&
          s.windowWidth <= 5000 &&
          Number.isFinite(s.windowCenter)
        ) {
          ctWin = {
            name: s.windowPreset !== "DICOM" ? s.windowPreset : "Custom",
            ww: Math.round(s.windowWidth),
            wc: Math.round(s.windowCenter),
          };
        } else if (s.windowPreset !== "DICOM") {
          ctWin = WINDOW_PRESET_MAP[s.windowPreset];
        } else {
          ctWin = selectCtWindowForText(
            `${item.label} ${item.reportLine} ${caseDoc.primaryDiagnosis ?? ""}`,
            caseDoc.system
          );
        }
      }

      const planeLabel = s.plane.charAt(0).toUpperCase() + s.plane.slice(1);
      return {
        id: `${caseDoc.id}_codex_spot_${idx}_${sIdx}`,
        studyInstanceUID: studyUID,
        seriesInstanceUID: spotSeriesUID,
        ...(sopInstanceUID ? { sopInstanceUID, frameNumber: 1 } : {}),
        seriesLabel: planeLabel,
        sliceIndex: clampedSlice,
        marker: {
          x_pct: clamp(s.x_pct, 0.05, 0.95, 0.5),
          y_pct: clamp(s.y_pct, 0.05, 0.95, 0.5),
          shape: "circle",
        },
        ...(ctWin ? { windowWidth: ctWin.ww, windowCenter: ctWin.wc } : {}),
        zoom: clamp(s.zoom, 1.05, 1.8, 1.25),
        pan: [0, 0],
        layout,
        activePane: isMultiPlane ? (sIdx === 0 ? 0 : 1) : 0,
        viewportRole: sIdx === 0 ? "primary" : "secondary",
        note: ctWin
          ? `${tagPrefix} [${s.plane}] (${ctWin.name} WW ${ctWin.ww}/WL ${ctWin.wc}, ${s.zoom.toFixed(2)}×)`
          : `${tagPrefix} [${s.plane}] (DICOM VOI LUT, ${s.zoom.toFixed(2)}×)`,
      };
    });

    const draft: ReportFindingDraft = {
      id: `${caseDoc.id}_codex_f_${idx + 1}`,
      findingId: `${caseDoc.id}_f_${idx + 1}`,
      label: item.label,
      reportLine: item.reportLine,
      authorContext: item.teachingPoints.join(" "),
      teachingPoints: item.teachingPoints,
      landmark: item.landmark || undefined,
      role: item.role,
      spots,
      included: true,
    };

    const built = compileGroundedFinding(draft, idx);
    return {
      ...built,
      id: `${caseDoc.id}_f_${idx + 1}`,
      label: built.label || item.label,
      description: built.description || item.reportLine || item.label,
      state: built.state || "{}",
      order: idx,
    } as Finding;
  });
}

let cachedMongoUri: string | null | undefined = undefined;

function getMongoUriSilently(): string | null {
  if (cachedMongoUri !== undefined) return cachedMongoUri;
  const fromEnv = process.env.MONGODB_URI?.trim();
  if (fromEnv) {
    cachedMongoUri = fromEnv;
    return cachedMongoUri;
  }
  try {
    const gcloudCmd = process.platform === "win32" ? "gcloud.cmd" : "gcloud";
    const secret = execFileSync(
      gcloudCmd,
      [
        "secrets",
        "versions",
        "access",
        "latest",
        "--secret=MONGODB_URI",
        "--project=radlearn-app",
      ],
      {
        encoding: "utf8",
        shell: process.platform === "win32",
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

async function runPeriodicMongoSync(reason: string, extraArgs: string[] = []): Promise<void> {
  const uri = getMongoUriSilently();
  if (!uri) {
    console.warn(`[sync] Skipping MongoDB sync (${reason}): MONGODB_URI unavailable.`);
    return;
  }
  console.log(`\n[sync] Syncing latest GCP + Codex annotations -> MongoDB Atlas (${reason})...`);
  const tsxBin =
    process.platform === "win32"
      ? join(process.cwd(), "node_modules", ".bin", "tsx.cmd")
      : join(process.cwd(), "node_modules", ".bin", "tsx");
  const cmd = existsSync(tsxBin) ? tsxBin : "npx";
  const args = existsSync(tsxBin)
    ? ["scripts/sync-local-store-to-mongo.ts", ...extraArgs]
    : ["tsx", "scripts/sync-local-store-to-mongo.ts", ...extraArgs];

  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, {
      cwd: process.cwd(),
      shell: process.platform === "win32",
      env: { ...process.env, MONGODB_URI: uri, MONGODB_DB: process.env.MONGODB_DB || "radlearn" },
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

function modalityMatches(spec: string, modality: string | undefined): boolean {
  const m = (modality ?? "").toUpperCase();
  const set = new Set(
    spec
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
      .flatMap((s) => (s === "CR" || s === "DX" || s === "XR" ? ["CR", "DX"] : [s]))
  );
  return set.has(m);
}

// ---------------------------------------------------------------------------
// FULL-STACK mode (--full-stack): two-stage sweep -> pinpoint over ALL series
// ---------------------------------------------------------------------------

const FULLSTACK_GCP_CHECKPOINT = join(WORK_TMP_ROOT, "gcp-fullstack-checkpoint.json");
const FULLSTACK_CODEX_CHECKPOINT = join(WORK_TMP_ROOT, "codex-fullstack-checkpoint.json");
const FULLSTACK_CLAUDE_CHECKPOINT = join(WORK_TMP_ROOT, "claude-fullstack-checkpoint.json");

/** Difficulty-tiered GPT routing (all IDs verified against this machine's `codex` CLI). */
export function modelsForDifficulty(difficulty: string): { stage1: string; stage2: string; tier: string } {
  const d = difficulty.toLowerCase();
  const env = (k: string, fb: string) => process.env[k]?.trim() || fb;
  if (d === "advanced") {
    const m = env("CODEX_MODEL_ADVANCED", "gpt-6.1-terra");
    return { stage1: m, stage2: m, tier: "advanced" };
  }
  if (d === "beginner") {
    const m = env("CODEX_MODEL_BEGINNER", "gpt-6-luna");
    return { stage1: m, stage2: m, tier: "beginner" };
  }
  return {
    stage1: env("CODEX_MODEL_INTERMEDIATE_SWEEP", "gpt-6.2-sol"),
    stage2: env("CODEX_MODEL_INTERMEDIATE_PINPOINT", "gpt-6.1-terra"),
    tier: "intermediate",
  };
}

function loadFullStackGcpMap(): Map<string, GcpCheckpointEntry & { fullStack?: boolean }> {
  const map = new Map<string, GcpCheckpointEntry & { fullStack?: boolean }>();
  if (!existsSync(FULLSTACK_GCP_CHECKPOINT)) return map;
  try {
    const parsed = JSON.parse(readFileSync(FULLSTACK_GCP_CHECKPOINT, "utf8")) as {
      completed?: Record<string, GcpCheckpointEntry & { fullStack?: boolean }>;
    };
    for (const e of Object.values(parsed.completed ?? {})) {
      if (e.caseId) map.set(e.caseId, { ...e, fullStack: true });
    }
  } catch {
    // mid-write; next loop picks it up
  }
  return map;
}

async function runFullStackMain(opts: CliOptions) {
  const workDir = join(WORK_TMP_ROOT, "codex-radlearn-workdir");
  const tmpDir = join(WORK_TMP_ROOT, "tmp");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });
  const schemaDir = join(WORK_TMP_ROOT, "schemas");
  const schema1 = writeSchemaFile(schemaDir, "fullstack-stage1.json", STAGE1_SCHEMA);
  const schema2 = writeSchemaFile(schemaDir, "fullstack-stage2.json", STAGE2_SCHEMA);
  const schemaPaths: Record<number, string> = { 1: schema1, 2: schema2 };

  // Parallel Codex daemons (e.g. CT + X-ray) each write their own checkpoint via --checkpoint.
  const ownPath = opts.checkpoint ? resolve(opts.checkpoint) : FULLSTACK_CODEX_CHECKPOINT;
  const siblingPaths = [
    FULLSTACK_CODEX_CHECKPOINT,
    join(WORK_TMP_ROOT, "codex-xr-fullstack-checkpoint.json"),
  ].filter((p) => resolve(p).toLowerCase() !== ownPath.toLowerCase());
  let ownCp = loadFullStackCheckpoint(ownPath);
  // Shard (per coordinator #124): Codex owns CT + X-Ray (incl. Lines & Tubes / Anatomical Variants);
  // Claude owns MR; Neon owns Rare 25. Override with --modality (e.g. `--modality MR` to take over).
  const modalitySpec = opts.modality ?? "CT,CR,DX";
  const includeRare25 = process.argv.includes("--include-rare25");
  let totalOk = 0;
  let totalFail = 0;
  let sinceSync = 0;
  let syncInFlight: Promise<void> | null = null;
  let idle = 0;
  const started = Date.now();

  const maybeSync = (force = false) => {
    if (!force && (opts.syncEvery <= 0 || sinceSync < opts.syncEvery)) return;
    if (syncInFlight || sinceSync === 0) return;
    sinceSync = 0;
    syncInFlight = runPeriodicMongoSync("full-stack batch", ["--only-fullstack"]).finally(() => {
      syncInFlight = null;
    });
  };

  while (true) {
    const fsMap = loadFullStackGcpMap();
    const claudeCp = loadFullStackCheckpoint(FULLSTACK_CLAUDE_CHECKPOINT);
    const neonCp = loadFullStackCheckpoint(join(WORK_TMP_ROOT, "neon-fullstack-checkpoint.json"));
    ownCp = { ...loadFullStackCheckpoint(ownPath), failed: ownCp.failed };
    const siblingDone = new Set<string>();
    for (const sp of siblingPaths) {
      for (const k of Object.keys(loadFullStackCheckpoint(sp).completed)) siblingDone.add(k);
    }
    const localCases = loadLocalCases(fsMap);
    const eligible = localCases.filter((c) => {
      if (opts.caseIds && !opts.caseIds.has(c.id)) return false;
      if (modalitySpec && !modalityMatches(modalitySpec, c.modality)) return false;
      if (hasManualAnnotations(c)) return false;
      if (!c.rawReport || c.rawReport.trim().length < 20) return false;
      if (!includeRare25 && (c.tags ?? []).some((t) => t.toLowerCase().includes("rare 25"))) return false;
      if (!opts.force && (ownCp.completed[c.id] || claudeCp.completed[c.id] || neonCp.completed[c.id] || siblingDone.has(c.id))) return false;
      if (!opts.force && !opts.retryFailed && ownCp.failed[c.id]) return false;
      return true;
    });
    const batch = opts.caseIds
      ? eligible.slice(0, opts.limit)
      : selectBalancedCases(eligible, Math.max(0, opts.all ? eligible.length : opts.limit - (totalOk + totalFail)));
    console.log(
      `[full-stack] fullstack-GCP: ${fsMap.size} | codex done: ${Object.keys(ownCp.completed).length} | claude done: ${Object.keys(claudeCp.completed).length} | eligible: ${eligible.length} | batch: ${batch.length} | shard: ${modalitySpec ?? "ALL"} | concurrency=${opts.concurrency}`
    );

    if (batch.length === 0) {
      if (opts.watchGcp && idle < 20_000) {
        idle += 1;
        maybeSync(true);
        await new Promise((r) => setTimeout(r, 30_000));
        continue;
      }
      break;
    }
    idle = 0;
    if (opts.dryRun) {
      for (const c of batch.slice(0, 20)) {
        const t = modelsForDifficulty(String(c.difficulty ?? "intermediate"));
        console.log(`  [dry-run] ${c.id} ${c.modality} ${c.difficulty} -> ${t.stage1}/${t.stage2}`);
      }
      break;
    }

    let next = 0;
    let done = 0;
    const worker = async (n: number) => {
      while (true) {
        const idx = next++;
        if (idx >= batch.length) return;
        const c = batch[idx];
        const fsEntry = fsMap.get(c.id)!;
        const t0 = Date.now();
        const route = modelsForDifficulty(String(c.difficulty ?? fsEntry.difficulty ?? "intermediate"));
        const caseOut = join(opts.outDir, c.id);
        try {
          const meta: FullStackCaseMeta = {
            id: c.id,
            modality: String(c.modality ?? fsEntry.modality ?? "CT"),
            system: String(c.system ?? fsEntry.system ?? "General"),
            difficulty: String(c.difficulty ?? fsEntry.difficulty ?? "intermediate"),
            primaryDiagnosis: String(c.primaryDiagnosis ?? fsEntry.diagnosis ?? c.title ?? "Radiology case"),
            rawReport: scrubDefensivePhi(String(c.rawReport ?? "")),
          };
          const gcpToken = getGcpAccessTokenSilently();
          const result = await annotateCaseFullStack({
            meta,
            studyInstanceUID: fsEntry.studyInstanceUID,
            renderer: {
              rendererScript: RENDERER_SCRIPT_PATH,
              outDir: caseOut, // renderer writes flat files: isolate per case so workers never collide
              env: {
                TEMP: tmpDir,
                TMP: tmpDir,
                ...(gcpToken ? { GCP_ACCESS_TOKEN: gcpToken } : {}),
              },
              timeoutMs: 420_000,
            },
            modelTag: `Codex ${route.tier}`,
            runModel: async ({ stage, prompt, images, schema }) => {
              void schema;
              const model = stage === 1 ? route.stage1 : route.stage2;
              const { payload, modelLabel } = await runCodexExec(prompt, images, schemaPaths[stage], workDir, {
                ...opts,
                model,
                timeoutMs: Math.max(opts.timeoutMs, stage === 1 ? 300_000 : 240_000),
              });
              return { payload, modelLabel };
            },
          });
          ownCp.completed[c.id] = {
            caseId: c.id,
            annotatedAt: new Date().toISOString(),
            model: result.modelLabel,
            provider: "codex",
            fullStackVerified: true,
            visionVerified: true,
            uploadedSlices: Math.max(1, fsEntry.uploadedSlices ?? 1),
            seriesMeta: result.seriesMeta,
            imagesStage1: result.imagesStage1,
            imagesStage2: result.imagesStage2,
            summary: result.summary,
            differentials: result.differentials,
            pitfalls: result.pitfalls,
            findings: result.findings,
          };
          delete ownCp.failed[c.id];
          saveFullStackCheckpoint(ownPath, ownCp);
          totalOk += 1;
          done += 1;
          sinceSync += 1;
          const anchors = result.findings.reduce((a, f) => a + (f.anchors?.length ?? 0), 0);
          const layouts = Array.from(new Set(result.findings.map((f) => f.anchors?.[0]?.layout ?? "1x1"))).join("/");
          console.log(
            `[w${n}] OK  (${done}/${batch.length}) ${c.id} [${meta.modality}/${route.tier}] ${result.seriesMeta.length} series, ${result.imagesStage1}+${result.imagesStage2} img -> ${result.findings.length} findings, ${anchors} anchors (${layouts}) (${((Date.now() - t0) / 1000).toFixed(0)}s, ${result.modelLabel})`
          );
          maybeSync(false);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          ownCp.failed[c.id] = { caseId: c.id, error: msg.slice(0, 500), failedAt: new Date().toISOString() };
          totalFail += 1;
          done += 1;
          console.error(`[w${n}] ERR (${done}/${batch.length}) ${c.id}: ${msg.slice(0, 300)} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
        } finally {
          try {
            rmSync(caseOut, { recursive: true, force: true });
          } catch {}
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(opts.concurrency, batch.length) }, (_, i) => worker(i + 1)));
    if (!opts.watchGcp) break;
  }

  if (syncInFlight) await syncInFlight;
  maybeSync(true);
  if (syncInFlight) await syncInFlight;
  console.log(
    `\nDONE full-stack Codex run in ${((Date.now() - started) / 1000).toFixed(0)}s | ok=${totalOk} | failed=${totalFail} | total_fullstack=${Object.keys(ownCp.completed).length} | checkpoint=${ownPath}`
  );
  if (totalOk === 0 && totalFail > 0) process.exit(1);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.fullStack) {
    await runFullStackMain(opts);
    return;
  }
  const checkpoint = loadCodexCheckpoint();

  const workDir = join(WORK_TMP_ROOT, "codex-radlearn-workdir");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(join(WORK_TMP_ROOT, "tmp"), { recursive: true });
  const schemaPath = join(
    WORK_TMP_ROOT,
    `codex-radlearn-vision-schema-${process.pid}.json`
  );
  writeFileSync(schemaPath, JSON.stringify(VISION_OUTPUT_SCHEMA, null, 2), "utf8");

  let totalOk = 0;
  let totalFail = 0;
  let sinceLastSync = 0;
  let syncInFlight: Promise<void> | null = null;
  let idleWatchRounds = 0;
  const startedAt = Date.now();

  const triggerSyncIfDue = (force = false, reason = "periodic") => {
    if (!force && (opts.syncEvery <= 0 || sinceLastSync < opts.syncEvery)) return;
    if (syncInFlight) return;
    sinceLastSync = 0;
    syncInFlight = runPeriodicMongoSync(reason).finally(() => {
      syncInFlight = null;
    });
  };

  try {
    while (true) {
      const gcpMap = loadGcpCheckpoint();
      const localCases = loadLocalCases(gcpMap);
      const visionDoneCount = Object.values(checkpoint.completed).filter(
        (e) => e.visionVerified
      ).length;

      let skippedManual = 0;
      let skippedDone = 0;
      let skippedNoReport = 0;
      let skippedPrevFailed = 0;

      const eligible = localCases.filter((c) => {
        if (opts.caseIds && !opts.caseIds.has(c.id)) return false;
        if (
          opts.modality &&
          !modalityMatches(opts.modality, c.modality)
        ) {
          return false;
        }
        if (
          opts.tag &&
          !(c.tags ?? []).some((t) => t.toLowerCase().includes(opts.tag!))
        ) {
          return false;
        }
        if (hasManualAnnotations(c)) {
          skippedManual += 1;
          return false;
        }
        if (!c.rawReport || c.rawReport.trim().length < 20) {
          skippedNoReport += 1;
          return false;
        }
        const existingEntry = checkpoint.completed[c.id];
        if (!opts.force && existingEntry) {
          // In vision mode, upgrade text-only entries (`visionVerified !== true`);
          // skip entries already vision-verified!
          if (!opts.vision || existingEntry.visionVerified) {
            skippedDone += 1;
            return false;
          }
        }
        if (!opts.force && !opts.retryFailed && checkpoint.failed[c.id]) {
          skippedPrevFailed += 1;
          return false;
        }
        return true;
      });

      const remainingLimit = opts.all
        ? eligible.length
        : Math.max(0, opts.limit - (totalOk + totalFail));
      const batch = opts.caseIds
        ? eligible.slice(0, remainingLimit)
        : selectBalancedCases(eligible, remainingLimit);

      console.log(
        `GCP-verified: ${gcpMap.size} | Matched: ${localCases.length} | Codex total: ${Object.keys(checkpoint.completed).length} (vision-verified: ${visionDoneCount}) | Eligible: ${eligible.length} (skipped: ${skippedDone} done, ${skippedManual} manual, ${skippedPrevFailed} prev-failed)`
      );
      console.log(
        `Batch: ${batch.length} cases | vision=${opts.vision} | concurrency=${opts.concurrency} | model=${opts.model} | reasoning=${opts.reasoning} | syncEvery=${opts.syncEvery}`
      );

      if (batch.length === 0) {
        if (opts.watchGcp && idleWatchRounds < 60) {
          idleWatchRounds += 1;
          if (syncInFlight) await syncInFlight;
          if (opts.syncEvery > 0 && sinceLastSync > 0) {
            sinceLastSync = 0;
            await runPeriodicMongoSync("idle watch flush");
          }
          console.log(
            `[watch-gcp] No newly eligible cases yet (idle ${idleWatchRounds}/60); waiting 30s for drive-uploader...`
          );
          await new Promise((r) => setTimeout(r, 30_000));
          continue;
        }
        break;
      }
      idleWatchRounds = 0;

      if (opts.dryRun) {
        for (const c of batch.slice(0, 20)) {
          console.log(
            `  [dry-run] ${c.id} | ${c.modality} | ${c.system} | tags=${(c.tags ?? []).slice(0, 2).join(", ")}`
          );
        }
        break;
      }

      let nextIdx = 0;
      let batchDone = 0;

      const worker = async (workerNum: number) => {
        while (true) {
          const idx = nextIdx++;
          if (idx >= batch.length) return;
          const c = batch[idx];
          const gcp = gcpMap.get(c.id);
          const uploadedSlices = Math.max(1, gcp?.uploadedSlices ?? 1);
          const t0 = Date.now();

          try {
            const rendered = opts.vision
              ? await renderKeyframesForCase(c.id, opts.outDir)
              : null;
            const imagePaths = rendered?.images ?? [];
            const visionUsed = imagePaths.length > 0;
            if (opts.vision && !visionUsed) {
              throw new Error(
                "Keyframe renderer returned 0 images (strict vision mode; skipping text-only fallback)"
              );
            }

            const prompt = buildVisionPrompt({
              modality: String(c.modality ?? gcp?.modality ?? "CT"),
              system: String(c.system ?? gcp?.system ?? "General"),
              difficulty: String(
                c.difficulty ?? gcp?.difficulty ?? "intermediate"
              ),
              primaryDiagnosis: String(
                c.primaryDiagnosis ?? gcp?.diagnosis ?? c.title ?? "Radiology case"
              ),
              uploadedSlices,
              rawReport: scrubDefensivePhi(String(c.rawReport ?? "")),
              rendered,
            });

            const { payload, modelLabel } = await runCodexExec(
              prompt,
              imagePaths,
              schemaPath,
              workDir,
              opts
            );
            const clean = sanitizeCodexResponse(
              payload,
              String(c.primaryDiagnosis ?? c.title ?? "Primary finding"),
              String(c.modality ?? "CT"),
              rendered
            );

            const planesRendered = (rendered?.planes ?? []).map((p) => ({
              plane: p.plane,
              seriesInstanceUID: p.seriesInstanceUID,
              uploaded: p.uploaded,
              sliceCount: p.sliceCount,
            }));

            const compiledFindings = compileCodexFindings(c, clean, {
              studyInstanceUID: gcp?.studyInstanceUID,
              seriesInstanceUID: gcp?.seriesInstanceUIDs?.[0],
              uploadedSlices,
              visionVerified: visionUsed,
              planesRendered,
            });

            checkpoint.completed[c.id] = {
              caseId: c.id,
              annotatedAt: new Date().toISOString(),
              model: modelLabel,
              visionVerified: visionUsed,
              imagesCount: imagePaths.length,
              planesRendered,
              uploadedSlices,
              summary: clean.summary,
              differentials: clean.differentials,
              pitfalls: clean.pitfalls,
              rawFindings: clean.findings,
              findings: compiledFindings,
            };
            delete checkpoint.failed[c.id];
            saveCodexCheckpoint(checkpoint);

            totalOk += 1;
            batchDone += 1;
            sinceLastSync += 1;

            const totalAnchors = compiledFindings.reduce(
              (acc, f) => acc + (f.anchors?.length ?? 0),
              0
            );
            const layouts = Array.from(
              new Set(
                compiledFindings
                  .map((f) => f.anchors?.[0]?.layout ?? "1x1")
              )
            ).join("/");
            const sec = ((Date.now() - t0) / 1000).toFixed(1);
            console.log(
              `[w${workerNum}] OK  (${batchDone}/${batch.length}) ${c.id} [${c.modality}/${c.system}] ${visionUsed ? `VISION(${imagePaths.length}img/${planesRendered.length}pl)` : "TEXT"} -> ${compiledFindings.length} findings, ${totalAnchors} anchors (${layouts}) (${sec}s, ${modelLabel})`
            );

            triggerSyncIfDue(false, `${totalOk} vision cases done`);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            checkpoint.failed[c.id] = {
              caseId: c.id,
              error: msg.slice(0, 500),
              failedAt: new Date().toISOString(),
            };
            saveCodexCheckpoint(checkpoint);
            totalFail += 1;
            batchDone += 1;
            const sec = ((Date.now() - t0) / 1000).toFixed(1);
            console.error(
              `[w${workerNum}] ERR (${batchDone}/${batch.length}) ${c.id}: ${msg} (${sec}s)`
            );
          } finally {
            // Reclaim rendered PNGs immediately after each case so 756-case runs stay near 0 disk overhead
            try {
              rmSync(join(opts.outDir, c.id), {
                recursive: true,
                force: true,
              });
            } catch {}
          }
        }
      };

      await Promise.all(
        Array.from(
          { length: Math.min(opts.concurrency, batch.length) },
          (_, i) => worker(i + 1)
        )
      );

      if (!opts.watchGcp) break;
    }

    if (syncInFlight) await syncInFlight;
    if (opts.syncEvery > 0 && sinceLastSync > 0) {
      await runPeriodicMongoSync("final batch sync");
    }
  } finally {
    try {
      rmSync(schemaPath, { force: true });
    } catch {}
  }

  const visionTotal = Object.values(checkpoint.completed).filter(
    (e) => e.visionVerified
  ).length;
  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `\nDONE Codex annotation run in ${totalSec}s | ok=${totalOk} | failed=${totalFail} | total_codex=${Object.keys(checkpoint.completed).length} | vision_verified=${visionTotal} | checkpoint=${CODEX_CHECKPOINT_PATH}`
  );
  if (totalOk === 0 && totalFail > 0) {
    process.exit(1);
  }
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]).toLowerCase().endsWith("codex-annotate-cases.ts");

if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
