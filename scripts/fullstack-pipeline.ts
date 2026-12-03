// ============================================================================
// scripts/fullstack-pipeline.ts
//
// Shared two-stage FULL-STACK vision annotation pipeline used by BOTH
// `scripts/codex-annotate-cases.ts --full-stack` (GPT via `codex exec`) and
// `scripts/claude-annotate-cases.ts` (Claude Sonnet) so the two annotators emit
// byte-identical `Finding[]` schemas and checkpoint shapes.
//
//   Stage 1 (sweep):    render-case-keyframes.py --mode sweep
//                       -> every diagnostic series, 0%..100% of every stack as
//                          labeled full-volume contact sheets -> model picks the
//                          exact (seriesIndex, sliceIndex, windowPreset) targets.
//   Stage 2 (pinpoint): render-case-keyframes.py --mode pinpoint --targets ...
//                       -> crisp 768px coordinate-gridded slices of those exact
//                          pathology slices -> model locks true (x_pct, y_pct,
//                          zoom, WW/WL) per series/plane.
//   Compile:            `compileGroundedFinding()` -> Finding[] with anchors[],
//                       track, teachingGuide, exact sopInstanceUID, and
//                       layout "1x2" whenever the finding is shown in 2+ series.
//
// The model runner is injected (`runModel`) so any vision CLI can drive it.
// ============================================================================

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { selectCtWindowForText } from "../lib/reportAutoAnnotate";
import {
  compileGroundedFinding,
  type GroundedSpot,
  type ReportFindingDraft,
} from "../lib/reportParser";
import type { Finding, FindingRole } from "../lib/types";

export const FULLSTACK_MARKER = "Auto-configured from report · Full-stack Vision";

export type WindowPreset =
  | "Lung"
  | "Bone"
  | "Brain"
  | "Subdural"
  | "Angio"
  | "Abdomen"
  | "Soft Tissue"
  | "DICOM";

export const WINDOW_PRESETS: Record<
  Exclude<WindowPreset, "DICOM">,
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

const PRESET_NAMES: WindowPreset[] = [
  "Lung",
  "Bone",
  "Brain",
  "Subdural",
  "Angio",
  "Abdomen",
  "Soft Tissue",
  "DICOM",
];
const ROLES: FindingRole[] = ["key", "secondary", "incidental", "pertinent_negative"];

// ---------------------------------------------------------------------------
// Renderer contract (scripts/render-case-keyframes.py --mode sweep|pinpoint)
// ---------------------------------------------------------------------------

export interface SweepSeries {
  seriesInstanceUID: string;
  seriesIndex: number;
  description?: string;
  plane?: string;
  sliceCount: number;
  windowPreset?: string;
  windowWidth?: number | null;
  windowCenter?: number | null;
  sweepImages: string[];
}

export interface SweepResult {
  caseId: string;
  modality?: string;
  system?: string;
  studyInstanceUID?: string;
  series: SweepSeries[];
}

export interface PinpointImage {
  path: string;
  studyInstanceUID?: string;
  seriesInstanceUID: string;
  sopInstanceUID?: string;
  sliceIndex: number;
  columns?: number;
  rows?: number;
  windowPreset?: string;
  windowWidth?: number | null;
  windowCenter?: number | null;
}

export interface PinpointResult {
  caseId: string;
  images: PinpointImage[];
}

export interface RendererEnv {
  rendererScript: string;
  outDir: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

let activeRenders = 0;
const renderWaiters: Array<() => void> = [];
async function withRenderSlot<T>(
  fn: () => Promise<T>,
  max = Number(process.env.FULLSTACK_RENDER_SLOTS) || 3
): Promise<T> {
  if (activeRenders >= max) await new Promise<void>((r) => renderWaiters.push(r));
  activeRenders += 1;
  try {
    return await fn();
  } finally {
    activeRenders -= 1;
    renderWaiters.shift()?.();
  }
}

function parseJsonLoose(text: string): unknown {
  const t = text.trim();
  try {
    return JSON.parse(t);
  } catch {
    const s = t.indexOf("{");
    const e = t.lastIndexOf("}");
    if (s >= 0 && e > s) return JSON.parse(t.slice(s, e + 1));
    throw new Error(`No JSON in output: ${t.slice(0, 200)}`);
  }
}

export function runRendererJson(
  args: string[],
  cfg: RendererEnv
): Promise<Record<string, unknown>> {
  mkdirSync(cfg.outDir, { recursive: true });
  return withRenderSlot(
    () =>
      new Promise((resolvePromise, reject) => {
        const child = spawn("python", [cfg.rendererScript, ...args, "--out-dir", cfg.outDir], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            OPENBLAS_NUM_THREADS: "1",
            OMP_NUM_THREADS: "1",
            MKL_NUM_THREADS: "1",
            NUMEXPR_NUM_THREADS: "1",
            ...(cfg.env ?? {}),
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let out = "";
        let err = "";
        let done = false;
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          try {
            child.kill("SIGKILL");
          } catch {}
          reject(new Error(`renderer timeout (${args.join(" ").slice(0, 80)})`));
        }, cfg.timeoutMs ?? 300_000);
        child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
        child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
        child.on("error", (e) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          reject(e);
        });
        child.on("close", (code) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (code !== 0) {
            reject(new Error(`renderer exit ${code}: ${(err || out).trim().slice(-300)}`));
            return;
          }
          try {
            resolvePromise(parseJsonLoose(out) as Record<string, unknown>);
          } catch (e) {
            reject(e);
          }
        });
      })
  );
}

export async function renderSweep(caseId: string, cfg: RendererEnv): Promise<SweepResult> {
  const raw = await runRendererJson(["--case-id", caseId, "--mode", "sweep"], cfg);
  const rows = (Array.isArray(raw.series) ? raw.series : []) as Array<Record<string, unknown>>;
  const series: SweepSeries[] = rows
    .map((s, i) => {
      const imgs = (
        (Array.isArray(s.sweepImages) ? s.sweepImages : Array.isArray(s.images) ? s.images : []) as unknown[]
      )
        .map(String)
        .filter((p) => existsSync(p));
      return {
        seriesInstanceUID: String(s.seriesInstanceUID ?? ""),
        seriesIndex: Number.isFinite(Number(s.seriesIndex)) ? Number(s.seriesIndex) : i,
        description: s.description ? String(s.description) : undefined,
        plane: s.plane ? String(s.plane) : undefined,
        sliceCount: Math.max(1, Number(s.sliceCount) || 1),
        windowPreset: s.windowPreset ? String(s.windowPreset) : undefined,
        windowWidth: s.windowWidth == null ? null : Number(s.windowWidth),
        windowCenter: s.windowCenter == null ? null : Number(s.windowCenter),
        sweepImages: imgs,
      };
    })
    .filter((s) => s.seriesInstanceUID && s.sweepImages.length > 0);
  if (series.length === 0) throw new Error("sweep renderer returned 0 usable series/images");
  // Re-index densely so the model's `seriesIndex` always maps 1:1 to this array.
  series.forEach((s, i) => (s.seriesIndex = i));
  return {
    caseId,
    modality: raw.modality ? String(raw.modality) : undefined,
    system: raw.system ? String(raw.system) : undefined,
    studyInstanceUID: raw.studyInstanceUID ? String(raw.studyInstanceUID) : undefined,
    series,
  };
}

export async function renderPinpoint(
  caseId: string,
  targets: Array<{ seriesInstanceUID: string; sliceIndex: number; windowPreset?: string }>,
  cfg: RendererEnv
): Promise<PinpointResult> {
  const raw = await runRendererJson(
    ["--case-id", caseId, "--mode", "pinpoint", "--targets", JSON.stringify(targets)],
    cfg
  );
  const rows = (
    Array.isArray(raw.targets) && raw.targets.length > 0
      ? raw.targets
      : Array.isArray(raw.images) && raw.images.some((x) => x && typeof x === "object")
        ? raw.images
        : []
  ) as Array<Record<string, unknown>>;
  const images: PinpointImage[] = rows
    .map((r) => ({
      path: String(r.path ?? r.image ?? ""),
      studyInstanceUID: r.studyInstanceUID ? String(r.studyInstanceUID) : undefined,
      seriesInstanceUID: String(r.seriesInstanceUID ?? ""),
      sopInstanceUID: r.sopInstanceUID ? String(r.sopInstanceUID) : undefined,
      sliceIndex: Number(r.sliceIndex) || 0,
      columns: r.columns == null ? undefined : Number(r.columns),
      rows: r.rows == null ? undefined : Number(r.rows),
      windowPreset: r.windowPreset ? String(r.windowPreset) : undefined,
      windowWidth: r.windowWidth == null ? null : Number(r.windowWidth),
      windowCenter: r.windowCenter == null ? null : Number(r.windowCenter),
    }))
    .filter((r) => r.path && existsSync(r.path) && r.seriesInstanceUID);
  if (images.length === 0) throw new Error("pinpoint renderer returned 0 images");
  return { caseId, images };
}

// ---------------------------------------------------------------------------
// Model I/O schemas + prompts
// ---------------------------------------------------------------------------

const presetEnum = { type: "string", enum: PRESET_NAMES };
const roleEnum = { type: "string", enum: ROLES };

export const STAGE1_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "differentials", "pitfalls", "findings"],
  properties: {
    summary: { type: "string" },
    differentials: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 4 },
    pitfalls: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 },
    findings: {
      type: "array",
      minItems: 1,
      maxItems: 6,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["label", "reportLine", "teachingPoints", "landmark", "role", "targets"],
        properties: {
          label: { type: "string" },
          reportLine: { type: "string" },
          teachingPoints: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 4 },
          landmark: { type: "string" },
          role: roleEnum,
          targets: {
            type: "array",
            minItems: 1,
            maxItems: 3,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["seriesIndex", "sliceIndex", "windowPreset"],
              properties: {
                seriesIndex: { type: "integer" },
                sliceIndex: { type: "integer" },
                windowPreset: presetEnum,
              },
            },
          },
        },
      },
    },
  },
};

export const STAGE2_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["findings"],
  properties: {
    findings: {
      type: "array",
      minItems: 1,
      maxItems: 6,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["findingIndex", "spots"],
        properties: {
          findingIndex: { type: "integer" },
          spots: {
            type: "array",
            minItems: 1,
            maxItems: 3,
            items: {
              type: "object",
              additionalProperties: false,
              required: [
                "seriesIndex",
                "sliceIndex",
                "x_pct",
                "y_pct",
                "zoom",
                "windowPreset",
                "windowWidth",
                "windowCenter",
              ],
              properties: {
                seriesIndex: { type: "integer" },
                sliceIndex: { type: "integer" },
                x_pct: { type: "number" },
                y_pct: { type: "number" },
                zoom: { type: "number" },
                windowPreset: presetEnum,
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

export interface CaseMeta {
  id: string;
  modality: string;
  system: string;
  difficulty: string;
  primaryDiagnosis: string;
  rawReport: string;
}

function seriesListing(series: SweepSeries[]): string[] {
  return series.map(
    (s) =>
      `  - seriesIndex ${s.seriesIndex}: ${s.description || "series"}${s.plane ? ` (${s.plane})` : ""}, ${s.sliceCount} slices (valid sliceIndex 0..${s.sliceCount - 1})${
        s.windowPreset ? `, rendered ${s.windowPreset}${s.windowWidth ? ` WW ${s.windowWidth}/WL ${s.windowCenter}` : ""}` : ""
      }`
  );
}

export function buildStage1Prompt(meta: CaseMeta, sweep: SweepResult): string {
  const isCt = meta.modality.toUpperCase() === "CT";
  return [
    "You are a board-certified attending radiologist visually reviewing the COMPLETE de-identified study (every diagnostic series, slice 0% to 100% of each stack) plus its radiology report, to author a precise teaching annotation map for trainees.",
    "Do NOT run commands or read files. Use only the attached images and report. Return ONLY JSON matching the schema.",
    "",
    "CASE (de-identified):",
    `- Modality: ${meta.modality} | System: ${meta.system} | Difficulty: ${meta.difficulty}`,
    `- Teaching diagnosis: ${meta.primaryDiagnosis}`,
    "",
    "SERIES ATTACHED (each series is shown as contact sheets of evenly spaced slices; every tile carries an `S<n>` badge = exact 0-based sliceIndex in THAT series):",
    ...seriesListing(sweep.series),
    "",
    "REPORT:",
    meta.rawReport.slice(0, 5500),
    "",
    "TASK (Stage 1 - locate): For each high-yield finding (2-6, key first, at most 1 incidental / pertinent negative) give label (<=72 chars), reportLine, 2-3 teachingPoints (plain clinical English, board-relevant), landmark (anatomical level to scroll to; do NOT reveal the diagnosis), role, and `targets` = 1-3 exact (seriesIndex, sliceIndex, windowPreset) where the finding is BEST SEEN by you on the images.",
    "- Look across ALL series/sequences/planes. Prefer 2 targets in DIFFERENT series (e.g. axial + coronal, or T2 + post-contrast) when the finding is visible in both.",
    "- sliceIndex must be read from the S<n> badge of the tile where the finding is visible (nearest tile is fine; Stage 2 will refine).",
    isCt
      ? "- windowPreset: choose the best CT window for that finding (Lung, Bone, Brain, Subdural, Angio, Abdomen, Soft Tissue)."
      : "- windowPreset: use DICOM (native MR / radiograph contrast).",
    "Also return summary (exactly 2 plain-English sentences), 3 differentials, 1-2 classic pitfalls.",
  ].join("\n");
}

export function buildStage2Prompt(
  meta: CaseMeta,
  sweep: SweepResult,
  stage1: Stage1Response,
  pinpoint: PinpointResult
): string {
  const isCt = meta.modality.toUpperCase() === "CT";
  const bySeries = new Map(sweep.series.map((s) => [s.seriesInstanceUID, s]));
  const imgLines = pinpoint.images.map((p, i) => {
    const s = bySeries.get(p.seriesInstanceUID);
    return `  - Image #${i + 1}: seriesIndex ${s?.seriesIndex ?? "?"} (${s?.description || "series"}${s?.plane ? `, ${s.plane}` : ""}), sliceIndex ${p.sliceIndex}${p.windowPreset ? `, ${p.windowPreset}` : ""}`;
  });
  const findingLines = stage1.findings.map(
    (f, i) =>
      `  - findingIndex ${i}: ${f.label} [${f.role}] - ${f.reportLine.slice(0, 160)} (candidates: ${f.targets
        .map((t) => `series ${t.seriesIndex} slice ${t.sliceIndex}`)
        .join("; ")})`
  );
  return [
    "You are a board-certified attending radiologist. Below are crisp high-resolution slices (768 px) of the exact candidate slices you chose, each with a thin cyan coordinate grid at 0.2 / 0.4 / 0.6 / 0.8 labeled on the outer top (x_pct: left 0 -> right 1) and left (y_pct: top 0 -> bottom 1) borders.",
    "Do NOT run commands or read files. Return ONLY JSON matching the schema.",
    "",
    "CASE (de-identified):",
    `- Modality: ${meta.modality} | System: ${meta.system} | Teaching diagnosis: ${meta.primaryDiagnosis}`,
    "",
    "ATTACHED IMAGES:",
    ...imgLines,
    "",
    "FINDINGS TO PINPOINT:",
    ...findingLines,
    "",
    "TASK (Stage 2 - pinpoint): For EVERY findingIndex above return `spots` (1-3; at most one per series). Each spot: seriesIndex, the sliceIndex of the image where the lesion/structure is truly centered (you may correct the candidate), TRUE pixel-accurate x_pct / y_pct (0.05-0.95) read off the grid at the center of the abnormality (never default to 0.5/0.5 unless it is genuinely central), zoom (1.05-1.8; 1.3-1.6 for focal lesions, 1.05-1.15 for global findings), and the best clinical window.",
    isCt
      ? "- windowPreset/windowWidth/windowCenter: exact best CT window (Lung 1500/-600, Bone 2000/400 or 2500/500, Brain 80/40, Subdural 200/75, Angio 700/200, Abdomen 400/50, Soft Tissue 350/50)."
      : "- windowPreset DICOM with windowWidth 0 and windowCenter 0 (preserve native contrast).",
    "- When the same finding is visible in 2+ different series/planes, include a spot for each so the trainee sees it side-by-side.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Response types + sanitizing
// ---------------------------------------------------------------------------

export interface Stage1Finding {
  label: string;
  reportLine: string;
  teachingPoints: string[];
  landmark: string;
  role: FindingRole;
  targets: Array<{ seriesIndex: number; sliceIndex: number; windowPreset: WindowPreset }>;
}
export interface Stage1Response {
  summary: string;
  differentials: string[];
  pitfalls: string[];
  findings: Stage1Finding[];
}
export interface Stage2Spot {
  seriesIndex: number;
  sliceIndex: number;
  x_pct: number;
  y_pct: number;
  zoom: number;
  windowPreset: WindowPreset;
  windowWidth: number;
  windowCenter: number;
}
export interface Stage2Response {
  findings: Array<{ findingIndex: number; spots: Stage2Spot[] }>;
}

const clamp = (n: number, lo: number, hi: number, fb: number): number =>
  Number.isFinite(n) ? Number(Math.max(lo, Math.min(hi, n)).toFixed(3)) : fb;

export function sanitizeStage1(
  raw: unknown,
  sweep: SweepResult,
  modality: string,
  fallbackDx: string
): Stage1Response {
  const r = (raw ?? {}) as Partial<Stage1Response>;
  const isCt = modality.toUpperCase() === "CT";
  const findings: Stage1Finding[] = (Array.isArray(r.findings) ? r.findings : [])
    .slice(0, 6)
    .map((f): Stage1Finding | null => {
      const label = String(f?.label ?? "").trim().slice(0, 78);
      if (!label) return null;
      const reportLine = String(f.reportLine ?? "").trim() || label;
      const pts = (Array.isArray(f.teachingPoints) ? f.teachingPoints : [])
        .map((t) => String(t).trim())
        .filter(Boolean)
        .slice(0, 3);
      const targets = (Array.isArray(f.targets) ? f.targets : [])
        .map((t) => {
          const si = Math.round(Number(t?.seriesIndex));
          const s = sweep.series[si];
          if (!s) return null;
          const preset = !isCt
            ? "DICOM"
            : PRESET_NAMES.includes(t.windowPreset)
              ? t.windowPreset
              : "Soft Tissue";
          return {
            seriesIndex: s.seriesIndex,
            sliceIndex: Math.max(0, Math.min(s.sliceCount - 1, Math.round(Number(t.sliceIndex) || 0))),
            windowPreset: preset as WindowPreset,
          };
        })
        .filter((t): t is NonNullable<typeof t> => t !== null);
      const seen = new Set<number>();
      const uniq = targets.filter((t) => (seen.has(t.seriesIndex) ? false : (seen.add(t.seriesIndex), true)));
      if (uniq.length === 0) {
        const s0 = sweep.series[0];
        uniq.push({
          seriesIndex: s0.seriesIndex,
          sliceIndex: Math.floor((s0.sliceCount - 1) / 2),
          windowPreset: isCt ? "Soft Tissue" : "DICOM",
        });
      }
      return {
        label,
        reportLine,
        teachingPoints: pts.length ? pts : [reportLine],
        landmark: String(f.landmark ?? "").trim().slice(0, 80),
        role: ROLES.includes(f.role) ? f.role : "secondary",
        targets: uniq.slice(0, 3),
      };
    })
    .filter((f): f is Stage1Finding => f !== null);
  if (findings.length === 0) throw new Error("stage1: model returned 0 valid findings");
  const cl = (a: unknown, n: number): string[] =>
    (Array.isArray(a) ? a : []).map((x) => String(x).trim()).filter(Boolean).slice(0, n);
  const summary =
    typeof r.summary === "string" && r.summary.trim().length > 10
      ? r.summary.trim()
      : `This ${modality} study demonstrates ${fallbackDx}. Review every series systematically.`;
  return { summary, differentials: cl(r.differentials, 4), pitfalls: cl(r.pitfalls, 3), findings };
}

export function sanitizeStage2(
  raw: unknown,
  stage1: Stage1Response,
  sweep: SweepResult,
  modality: string
): Stage2Response {
  const r = (raw ?? {}) as Partial<Stage2Response>;
  const isCt = modality.toUpperCase() === "CT";
  const out = new Map<number, Stage2Spot[]>();
  for (const f of Array.isArray(r.findings) ? r.findings : []) {
    const fi = Math.round(Number(f?.findingIndex));
    if (!stage1.findings[fi]) continue;
    const spots: Stage2Spot[] = [];
    const seen = new Set<number>();
    for (const s of Array.isArray(f.spots) ? f.spots : []) {
      const ser = sweep.series[Math.round(Number(s?.seriesIndex))];
      if (!ser || seen.has(ser.seriesIndex)) continue;
      seen.add(ser.seriesIndex);
      const preset: WindowPreset = !isCt ? "DICOM" : PRESET_NAMES.includes(s.windowPreset) ? s.windowPreset : "Soft Tissue";
      const def = preset !== "DICOM" ? WINDOW_PRESETS[preset] : null;
      const ww = Number(s.windowWidth);
      const wc = Number(s.windowCenter);
      spots.push({
        seriesIndex: ser.seriesIndex,
        sliceIndex: Math.max(0, Math.min(ser.sliceCount - 1, Math.round(Number(s.sliceIndex) || 0))),
        x_pct: clamp(Number(s.x_pct), 0.05, 0.95, 0.5),
        y_pct: clamp(Number(s.y_pct), 0.05, 0.95, 0.5),
        zoom: clamp(Number(s.zoom), 1.05, 1.8, 1.3),
        windowPreset: preset,
        windowWidth: isCt && ww >= 20 && ww <= 5000 ? Math.round(ww) : def?.ww ?? 0,
        windowCenter: isCt && wc >= -1200 && wc <= 2000 ? Math.round(wc) : def?.wc ?? 0,
      });
      if (spots.length >= 3) break;
    }
    if (spots.length) out.set(fi, spots);
  }
  // Fallback: any finding Stage 2 skipped keeps its Stage-1 target at slice center-of-frame.
  const findings = stage1.findings.map((f, i) => {
    let spots = out.get(i);
    if (!spots) {
      spots = f.targets.map((t) => {
        const def = t.windowPreset !== "DICOM" ? WINDOW_PRESETS[t.windowPreset] : null;
        return {
          seriesIndex: t.seriesIndex,
          sliceIndex: t.sliceIndex,
          x_pct: 0.5,
          y_pct: 0.5,
          zoom: 1.25,
          windowPreset: t.windowPreset,
          windowWidth: def?.ww ?? 0,
          windowCenter: def?.wc ?? 0,
        };
      });
    }
    return { findingIndex: i, spots };
  });
  return { findings };
}

// ---------------------------------------------------------------------------
// Compile -> Finding[]
// ---------------------------------------------------------------------------

export function compileFullStackFindings(
  caseDoc: { id: string; modality?: string; system?: string; primaryDiagnosis?: string },
  stage1: Stage1Response,
  stage2: Stage2Response,
  ctx: {
    studyInstanceUID?: string;
    sweep: SweepResult;
    pinpoint?: PinpointResult;
    sopListBySeries?: Map<string, string[]>;
    modelTag: string;
  }
): Finding[] {
  const modality = (caseDoc.modality ?? "CT").toUpperCase();
  const isCt = modality === "CT";
  const studyUID = ctx.studyInstanceUID || ctx.sweep.studyInstanceUID;
  const pinKey = (series: string, slice: number) => `${series}|${slice}`;
  const pinMap = new Map<string, PinpointImage>();
  for (const p of ctx.pinpoint?.images ?? []) pinMap.set(pinKey(p.seriesInstanceUID, p.sliceIndex), p);

  return stage1.findings.map((f, idx) => {
    const spots2 = stage2.findings.find((x) => x.findingIndex === idx)?.spots ?? [];
    // Primary spot = the series of the first stage-1 target (keeps the learner's default series).
    const primarySeries = f.targets[0]?.seriesIndex;
    const ordered = [...spots2].sort(
      (a, b) => Number(b.seriesIndex === primarySeries) - Number(a.seriesIndex === primarySeries)
    );
    const multi = new Set(ordered.map((s) => s.seriesIndex)).size >= 2;
    const layout = multi ? "1x2" : "1x1";

    const spots: GroundedSpot[] = ordered.map((s, sIdx) => {
      const ser = ctx.sweep.series[s.seriesIndex];
      const pin = pinMap.get(pinKey(ser.seriesInstanceUID, s.sliceIndex));
      const sop =
        pin?.sopInstanceUID ?? ctx.sopListBySeries?.get(ser.seriesInstanceUID)?.[s.sliceIndex];
      let win: { name: string; ww: number; wc: number } | null = null;
      if (isCt) {
        win =
          s.windowWidth >= 20
            ? { name: s.windowPreset !== "DICOM" ? s.windowPreset : "Custom", ww: s.windowWidth, wc: s.windowCenter }
            : selectCtWindowForText(`${f.label} ${f.reportLine} ${caseDoc.primaryDiagnosis ?? ""}`, caseDoc.system);
      }
      const plane = ser.plane ? ser.plane[0].toUpperCase() + ser.plane.slice(1) : undefined;
      const seriesLabel = [plane, ser.description].filter(Boolean).join(" · ") || `Series ${s.seriesIndex + 1}`;
      return {
        id: `${caseDoc.id}_fs_spot_${idx}_${sIdx}`,
        studyInstanceUID: studyUID,
        seriesInstanceUID: ser.seriesInstanceUID,
        ...(sop ? { sopInstanceUID: sop, frameNumber: 1 } : {}),
        seriesLabel,
        sliceIndex: s.sliceIndex,
        marker: { x_pct: s.x_pct, y_pct: s.y_pct, shape: "circle" as const },
        ...(win ? { windowWidth: win.ww, windowCenter: win.wc } : {}),
        zoom: s.zoom,
        pan: [0, 0] as [number, number],
        layout,
        activePane: multi ? (sIdx === 0 ? 0 : 1) : 0,
        viewportRole: sIdx === 0 ? ("primary" as const) : ("secondary" as const),
        note: win
          ? `${FULLSTACK_MARKER} ${ctx.modelTag} [${seriesLabel}] (${win.name} WW ${win.ww}/WL ${win.wc}, ${s.zoom.toFixed(2)}×)`
          : `${FULLSTACK_MARKER} ${ctx.modelTag} [${seriesLabel}] (DICOM VOI LUT, ${s.zoom.toFixed(2)}×)`,
      };
    });

    const draft: ReportFindingDraft = {
      id: `${caseDoc.id}_fs_f_${idx + 1}`,
      findingId: `${caseDoc.id}_f_${idx + 1}`,
      label: f.label,
      reportLine: f.reportLine,
      authorContext: f.teachingPoints.join(" "),
      teachingPoints: f.teachingPoints,
      landmark: f.landmark || undefined,
      role: f.role,
      spots,
      included: true,
    };
    const built = compileGroundedFinding(draft, idx);
    return {
      ...built,
      id: `${caseDoc.id}_f_${idx + 1}`,
      label: built.label || f.label,
      description: built.description || f.reportLine || f.label,
      state: built.state || "{}",
      order: idx,
    } as Finding;
  });
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

export type RunModel = (args: {
  stage: 1 | 2;
  prompt: string;
  images: string[];
  schema: object;
}) => Promise<{ payload: unknown; modelLabel: string }>;

export interface FullStackResult {
  summary: string;
  differentials: string[];
  pitfalls: string[];
  stage1: Stage1Response;
  stage2: Stage2Response;
  findings: Finding[];
  seriesMeta: Array<{
    seriesInstanceUID: string;
    description?: string;
    plane?: string;
    sliceCount: number;
  }>;
  imagesStage1: number;
  imagesStage2: number;
  modelLabel: string;
}

// Per-series ordered SOP lists written by the renderer (`series_index_cache.json`).
export function readSeriesSopCache(outDir: string, caseId: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const p of [join(outDir, caseId, "series_index_cache.json"), join(outDir, "series_index_cache.json")]) {
    if (!existsSync(p)) continue;
    try {
      const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      const list = (Array.isArray(raw) ? raw : Array.isArray(raw.series) ? raw.series : Object.values(raw)) as Array<
        Record<string, unknown>
      >;
      for (const s of list) {
        const uid = String(s?.seriesInstanceUID ?? "");
        const inst = Array.isArray(s?.instances) ? (s.instances as Array<Record<string, unknown>>) : [];
        if (!uid || inst.length === 0) continue;
        const sops: string[] = [];
        for (const it of inst) {
          const idx = Number(it.sliceIndex);
          if (Number.isFinite(idx) && it.sopInstanceUID) sops[idx] = String(it.sopInstanceUID);
        }
        if (sops.length) map.set(uid, sops);
      }
      if (map.size) break;
    } catch {
      // try next candidate
    }
  }
  return map;
}

export async function annotateCaseFullStack(args: {
  meta: CaseMeta;
  studyInstanceUID?: string;
  renderer: RendererEnv;
  runModel: RunModel;
  sopListBySeries?: Map<string, string[]>;
  modelTag?: string;
}): Promise<FullStackResult> {
  const { meta } = args;
  const sweep = await renderSweep(meta.id, args.renderer);
  const dbg = (m: string) => console.log(`[fullstack] ${meta.id} ${m}`);
  dbg(`sweep ok: ${sweep.series.length} series, ${sweep.series.reduce((a, s) => a + s.sweepImages.length, 0)} sheets`);
  const sopCache = readSeriesSopCache(args.renderer.outDir, meta.id);
  const sopListBySeries = args.sopListBySeries ?? sopCache;
  const images1 = sweep.series.flatMap((s) => s.sweepImages).slice(0, 40);
  const r1 = await args.runModel({
    stage: 1,
    prompt: buildStage1Prompt(meta, sweep),
    images: images1,
    schema: STAGE1_SCHEMA,
  });
  const stage1 = sanitizeStage1(r1.payload, sweep, meta.modality, meta.primaryDiagnosis);
  dbg(`stage1 ok: ${stage1.findings.length} findings (${r1.modelLabel})`);

  const wanted = new Map<string, { seriesInstanceUID: string; sliceIndex: number; windowPreset?: string }>();
  for (const f of stage1.findings) {
    for (const t of f.targets) {
      const ser = sweep.series[t.seriesIndex];
      wanted.set(`${ser.seriesInstanceUID}|${t.sliceIndex}`, {
        seriesInstanceUID: ser.seriesInstanceUID,
        sliceIndex: t.sliceIndex,
        windowPreset: t.windowPreset,
      });
    }
  }
  const targets = [...wanted.values()].slice(0, 14);
  let pinpoint: PinpointResult | undefined;
  let stage2: Stage2Response;
  let modelLabel = r1.modelLabel;
  try {
    pinpoint = await renderPinpoint(meta.id, targets, args.renderer);
    dbg(`pinpoint ok: ${pinpoint.images.length} images`);
    const r2 = await args.runModel({
      stage: 2,
      prompt: buildStage2Prompt(meta, sweep, stage1, pinpoint),
      images: pinpoint.images.map((p) => p.path),
      schema: STAGE2_SCHEMA,
    });
    modelLabel = `${r1.modelLabel}+${r2.modelLabel}`;
    stage2 = sanitizeStage2(r2.payload, stage1, sweep, meta.modality);
  } catch (err) {
    // Stage 2 failure must not drop a good Stage 1 map; fall back to stage-1 targets.
    console.warn(`[fullstack] stage2 failed for ${meta.id}: ${err instanceof Error ? err.message : String(err)}`);
    pinpoint = undefined;
    stage2 = sanitizeStage2({ findings: [] }, stage1, sweep, meta.modality);
  }
  const findings = compileFullStackFindings(meta, stage1, stage2, {
    studyInstanceUID: args.studyInstanceUID,
    sweep,
    pinpoint,
    sopListBySeries,
    modelTag: args.modelTag ?? modelLabel,
  });
  return {
    summary: stage1.summary,
    differentials: stage1.differentials,
    pitfalls: stage1.pitfalls,
    stage1,
    stage2,
    findings,
    seriesMeta: sweep.series.map((s) => ({
      seriesInstanceUID: s.seriesInstanceUID,
      description: s.description,
      plane: s.plane,
      sliceCount: s.sliceCount,
    })),
    imagesStage1: images1.length,
    imagesStage2: pinpoint?.images.length ?? 0,
    modelLabel,
  };
}

// ---------------------------------------------------------------------------
// Checkpoints
// ---------------------------------------------------------------------------

export interface FullStackCheckpointEntry {
  caseId: string;
  annotatedAt: string;
  model: string;
  provider: "codex" | "claude";
  fullStackVerified: true;
  visionVerified: true;
  uploadedSlices: number;
  seriesMeta: FullStackResult["seriesMeta"];
  imagesStage1: number;
  imagesStage2: number;
  summary: string;
  differentials: string[];
  pitfalls: string[];
  findings: Finding[];
}

export interface FullStackCheckpointFile {
  version: number;
  updatedAt: string;
  completed: Record<string, FullStackCheckpointEntry>;
  failed: Record<string, { caseId: string; error: string; failedAt: string }>;
}

export function loadFullStackCheckpoint(path: string): FullStackCheckpointFile {
  try {
    if (existsSync(path)) {
      const p = JSON.parse(readFileSync(path, "utf8")) as Partial<FullStackCheckpointFile>;
      return { version: 1, updatedAt: p.updatedAt ?? new Date().toISOString(), completed: p.completed ?? {}, failed: p.failed ?? {} };
    }
  } catch {
    // fall through to empty
  }
  return { version: 1, updatedAt: new Date().toISOString(), completed: {}, failed: {} };
}

export function saveFullStackCheckpoint(path: string, cp: FullStackCheckpointFile): void {
  cp.updatedAt = new Date().toISOString();
  const dir = dirname(resolve(path));
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmp, JSON.stringify(cp), "utf8");
    renameSync(tmp, path);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
}

export function writeSchemaFile(dir: string, name: string, schema: object): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(schema), "utf8");
  return p;
}
