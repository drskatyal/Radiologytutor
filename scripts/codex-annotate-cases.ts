#!/usr/bin/env tsx
// ============================================================================
// scripts/codex-annotate-cases.ts
//
// Uses the local authenticated `codex exec` CLI (GPT models via Codex
// subscription) to read de-identified radiology reports and produce rich,
// board-certified attending-level teaching annotations:
//   - 2-sentence plain-English clinical overview (`summary`)
//   - 3 concise differential diagnoses (`differentials`)
//   - 1-2 classic board / clinical pitfalls (`pitfalls`)
//   - Up to 6 structured findings with teaching points, anatomical landmarks,
//     pedagogical roles, optimal CT window presets, zoom, normalized coords,
//     and slice fractions — compiled via `compileGroundedFinding()` into
//     playable `Finding[]` (`anchors`, `track`, `teachingGuide`) that drive
//     Cornerstone3D live.
//
// Features:
//   - Filters to GCP-verified cases (`.local-data/gcp-upload-checkpoint.json`)
//   - Fully resumable via `.local-data/codex-annotations-checkpoint.json`
//   - NEVER overwrites manually pinned radiologist annotations
//   - Sends ONLY de-identified clinical metadata (`rawReport`, `modality`,
//     `system`, `difficulty`, `primaryDiagnosis`, `uploadedSlices`) — zero PHI
//   - Balanced flagship selection across Rare 25, Lines & Tubes, CT, MRI, X-Ray
//
// Usage:
//   npx tsx scripts/codex-annotate-cases.ts --limit 40 --concurrency 3
//   npx tsx scripts/codex-annotate-cases.ts --limit 3 --concurrency 1
//   npx tsx scripts/codex-annotate-cases.ts --case-id op-ct-... --force
// ============================================================================

import { spawn } from "node:child_process";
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

const DATA_DIR = resolve(
  process.env.LOCAL_APP_STORE ?? join(process.cwd(), ".local-data", "app-store")
);
const GCP_CHECKPOINT_PATH = resolve(
  process.env.GCP_CHECKPOINT_PATH ??
    join(process.cwd(), ".local-data", "gcp-upload-checkpoint.json")
);
const CODEX_CHECKPOINT_PATH = resolve(
  process.env.CODEX_CHECKPOINT_PATH ??
    join(process.cwd(), ".local-data", "codex-annotations-checkpoint.json")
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

export interface CodexFindingRaw {
  label: string;
  reportLine: string;
  teachingPoints: string[];
  landmark: string;
  role: FindingRole;
  windowPreset: CodexWindowPreset;
  zoom: number;
  x_pct: number;
  y_pct: number;
  sliceFrac: number;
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
  limit: number;
  concurrency: number;
  model?: string;
  reasoning: "low" | "medium" | "high";
  caseIds: Set<string> | null;
  modality?: string;
  tag?: string;
  force: boolean;
  retryFailed: boolean;
  timeoutMs: number;
  dryRun: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    limit: 40,
    concurrency: 3,
    reasoning: "low",
    caseIds: null,
    force: false,
    retryFailed: false,
    timeoutMs: 120_000,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--limit") {
      opts.limit = Math.max(1, Number.parseInt(next() ?? "40", 10) || 40);
    } else if (a === "--concurrency") {
      opts.concurrency = Math.max(
        1,
        Math.min(8, Number.parseInt(next() ?? "3", 10) || 3)
      );
    } else if (a === "--model") {
      opts.model = (next() ?? "").trim() || undefined;
    } else if (a === "--reasoning") {
      const r = (next() ?? "low").trim().toLowerCase();
      if (r === "low" || r === "medium" || r === "high") opts.reasoning = r;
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
        Number.parseInt(next() ?? "120000", 10) || 120_000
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

const OUTPUT_SCHEMA = {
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
          "zoom",
          "x_pct",
          "y_pct",
          "sliceFrac",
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
          zoom: { type: "number" },
          x_pct: { type: "number" },
          y_pct: { type: "number" },
          sliceFrac: { type: "number" },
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
  // Reports are already de-identified; defensively strip accidental dates/MRN patterns.
  return raw
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, "[date]")
    .replace(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g, "[date]")
    .replace(/\b(?:MRN|Accession|Acct|DOB)\s*[:#]?\s*[A-Z0-9-]{4,}\b/gi, "[redacted]")
    .trim();
}

function loadCodexCheckpoint(): CodexCheckpointFile {
  if (!existsSync(CODEX_CHECKPOINT_PATH)) {
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      completed: {},
      failed: {},
    };
  }
  try {
    const parsed = JSON.parse(
      readFileSync(CODEX_CHECKPOINT_PATH, "utf8")
    ) as Partial<CodexCheckpointFile>;
    return {
      version: parsed.version ?? 1,
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      completed: parsed.completed ?? {},
      failed: parsed.failed ?? {},
    };
  } catch {
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      completed: {},
      failed: {},
    };
  }
}

function saveCodexCheckpoint(cp: CodexCheckpointFile): void {
  cp.updatedAt = new Date().toISOString();
  const dir = resolve(CODEX_CHECKPOINT_PATH, "..");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmpPath = `${CODEX_CHECKPOINT_PATH}.tmp.${process.pid}`;
  writeFileSync(tmpPath, JSON.stringify(cp, null, 2), "utf8");
  renameSync(tmpPath, CODEX_CHECKPOINT_PATH);
}

function loadGcpCheckpoint(): Map<string, GcpCheckpointEntry> {
  const map = new Map<string, GcpCheckpointEntry>();
  if (!existsSync(GCP_CHECKPOINT_PATH)) {
    throw new Error(`GCP upload checkpoint not found: ${GCP_CHECKPOINT_PATH}`);
  }
  const parsed = JSON.parse(readFileSync(GCP_CHECKPOINT_PATH, "utf8")) as {
    completed?: Record<string, GcpCheckpointEntry>;
  };
  for (const entry of Object.values(parsed.completed ?? {})) {
    if (entry.caseId) map.set(entry.caseId, entry);
  }
  return map;
}

function loadLocalCases(gcpMap: Map<string, GcpCheckpointEntry>): LocalCaseDoc[] {
  if (!existsSync(DATA_DIR)) {
    throw new Error(`Local app store directory not found: ${DATA_DIR}`);
  }
  const rows: LocalCaseDoc[] = [];
  for (const name of readdirSync(DATA_DIR)) {
    if (!name.startsWith("op-") || !name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(
        readFileSync(join(DATA_DIR, name), "utf8")
      ) as LocalCaseDoc;
      if (parsed?.id && gcpMap.has(parsed.id)) {
        rows.push(parsed);
      }
    } catch {
      // skip corrupt file
    }
  }
  return rows;
}

/**
 * Balanced flagship selector: interleaves across Rare 25, Lines & Tubes,
 * CT, MRI, and X-Ray while spreading across body systems so every batch
 * upgrades all major clinical tracks.
 */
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

  // Spread within each bucket across body systems for maximum diversity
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

function buildPrompt(input: {
  modality: string;
  system: string;
  difficulty: string;
  primaryDiagnosis: string;
  uploadedSlices: number;
  rawReport: string;
}): string {
  const isCt = input.modality.toUpperCase() === "CT";
  return [
    "You are a board-certified attending radiologist authoring structured teaching annotations for a radiology trainee PACS workstation.",
    "Do NOT run any shell commands or inspect any files. Answer directly from the de-identified clinical report below and return ONLY valid JSON matching the output schema.",
    "",
    "DE-IDENTIFIED CASE METADATA:",
    `- Modality: ${input.modality}`,
    `- Body System: ${input.system}`,
    `- Difficulty: ${input.difficulty}`,
    `- Primary Diagnosis: ${input.primaryDiagnosis}`,
    `- Uploaded Slice Count: ${input.uploadedSlices}`,
    "",
    "DE-IDENTIFIED RADIOLOGY REPORT:",
    input.rawReport.slice(0, 6000),
    "",
    "REQUIREMENTS:",
    "1. summary: Exactly 2 crisp plain-English clinical sentences explaining what this case demonstrates and why it matters to a trainee (no software/PACS jargon).",
    "2. differentials: Exactly 3 concise differential diagnoses relevant to the imaging appearance.",
    "3. pitfalls: 1-2 classic board exam or on-call clinical pitfalls to avoid.",
    "4. findings: 2 to 6 highest-yield findings grounded directly in the report above (start with key diagnostic findings, then important secondary findings, and at most 1 incidental or pertinent negative if clinically helpful). For each finding:",
    "   - label: concise finding title (<= 72 chars).",
    "   - reportLine: verbatim or lightly cleaned sentence from the report.",
    "   - teachingPoints: 2-3 crisp, high-yield attending pearls (plain clinical English, board-relevant).",
    "   - landmark: anatomical level/landmark a trainee scrolls to before spotting the finding (e.g. 'carina', 'L4-L5 disc space', 'foramen of Monro', 'right costophrenic angle') — do NOT give away the diagnosis in the landmark.",
    "   - role: 'key' | 'secondary' | 'incidental' | 'pertinent_negative'.",
    isCt
      ? "   - windowPreset: choose the best CT clinical window ('Lung', 'Bone', 'Brain', 'Subdural', 'Angio', 'Abdomen', or 'Soft Tissue')."
      : "   - windowPreset: use 'DICOM' to preserve native MR/X-Ray contrast.",
    "   - zoom: number between 1.05 and 1.5 (lean in 1.25-1.45 for focal lesions/tubes/fractures; 1.05-1.15 for regional/global findings).",
    "   - x_pct: normalized horizontal position 0.15-0.85 in standard radiologic orientation (patient RIGHT = viewer LEFT ~0.28-0.42; midline ~0.50; patient LEFT = viewer RIGHT ~0.58-0.72).",
    "   - y_pct: normalized vertical position 0.15-0.85 (superior/anterior toward smaller values, inferior/posterior toward larger values).",
    "   - sliceFrac: normalized stack depth 0.10-0.90 (superior/cranial ~0.18-0.35, mid ~0.45-0.55, inferior/caudal ~0.65-0.82).",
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
    throw new Error(`Could not parse JSON from Codex output (${trimmed.slice(0, 200)})`);
  }
}

async function runCodexExec(
  prompt: string,
  schemaPath: string,
  workDir: string,
  opts: CliOptions
): Promise<{ payload: CodexAnnotationResponse; modelLabel: string }> {
  const launcher = resolveCodexLauncher();
  const outPath = join(
    tmpdir(),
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
  ];
  if (opts.model) {
    args.push("-m", opts.model);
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

      // Extract actual model name from stderr header if present (e.g., "model: gpt-...")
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
  modality: string
): CodexAnnotationResponse {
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
      const preset: CodexWindowPreset = VALID_PRESETS.has(f.windowPreset)
        ? f.windowPreset
        : modality.toUpperCase() === "CT"
          ? "Soft Tissue"
          : "DICOM";

      return {
        label,
        reportLine,
        teachingPoints,
        landmark,
        role,
        windowPreset: preset,
        zoom: clamp(Number(f.zoom), 1.05, 1.5, 1.25),
        x_pct: clamp(Number(f.x_pct), 0.15, 0.85, 0.5),
        y_pct: clamp(Number(f.y_pct), 0.15, 0.85, 0.5),
        sliceFrac: clamp(Number(f.sliceFrac), 0.1, 0.9, 0.5),
      };
    })
    .filter((x): x is CodexFindingRaw => x !== null);

  if (findings.length === 0) {
    throw new Error("Codex returned 0 valid findings");
  }

  return { summary, differentials, pitfalls, findings };
}

export function compileCodexFindings(
  caseDoc: Pick<LocalCaseDoc, "id" | "modality" | "system" | "primaryDiagnosis" | "studyRefs">,
  codex: CodexAnnotationResponse,
  ctx: {
    studyInstanceUID?: string;
    seriesInstanceUID?: string;
    uploadedSlices: number;
  }
): Finding[] {
  const modality = (caseDoc.modality ?? "CT").toUpperCase();
  const isCt = modality === "CT";
  const slices = Math.max(1, ctx.uploadedSlices || 1);
  const studyUID =
    ctx.studyInstanceUID || caseDoc.studyRefs?.[0]?.studyInstanceUID;
  const seriesUID =
    ctx.seriesInstanceUID ||
    caseDoc.studyRefs?.[0]?.seriesInstanceUIDs?.[0];

  return codex.findings.map((item, idx) => {
    const sliceIndex =
      slices <= 1
        ? 0
        : Math.max(
            0,
            Math.min(slices - 1, Math.round(item.sliceFrac * (slices - 1)))
          );

    let ctWin: { name: string; ww: number; wc: number } | null = null;
    if (isCt) {
      if (item.windowPreset !== "DICOM") {
        ctWin = WINDOW_PRESET_MAP[item.windowPreset];
      } else {
        ctWin = selectCtWindowForText(
          `${item.label} ${item.reportLine} ${caseDoc.primaryDiagnosis ?? ""}`,
          caseDoc.system
        );
      }
    }

    const spot: GroundedSpot = {
      id: `${caseDoc.id}_codex_spot_${idx}`,
      studyInstanceUID: studyUID,
      seriesInstanceUID: seriesUID,
      sliceIndex,
      marker: {
        x_pct: item.x_pct,
        y_pct: item.y_pct,
        shape: "circle",
      },
      ...(ctWin ? { windowWidth: ctWin.ww, windowCenter: ctWin.wc } : {}),
      zoom: item.zoom,
      pan: [0, 0],
      layout: "1x1",
      activePane: 0,
      note: ctWin
        ? `${CODEX_MARKER_PREFIX} (${ctWin.name} WW ${ctWin.ww}/WL ${ctWin.wc}, ${item.zoom.toFixed(2)}×)`
        : `${CODEX_MARKER_PREFIX} (DICOM VOI LUT, ${item.zoom.toFixed(2)}×)`,
    };

    const draft: ReportFindingDraft = {
      id: `${caseDoc.id}_codex_f_${idx + 1}`,
      findingId: `${caseDoc.id}_f_${idx + 1}`,
      label: item.label,
      reportLine: item.reportLine,
      authorContext: item.teachingPoints.join(" "),
      teachingPoints: item.teachingPoints,
      landmark: item.landmark || undefined,
      role: item.role,
      spots: [spot],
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

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const gcpMap = loadGcpCheckpoint();
  const localCases = loadLocalCases(gcpMap);
  const checkpoint = loadCodexCheckpoint();

  console.log(
    `GCP-verified cases: ${gcpMap.size} | Local app-store matched: ${localCases.length} | Already Codex-annotated: ${Object.keys(checkpoint.completed).length}`
  );

  let skippedManual = 0;
  let skippedDone = 0;
  let skippedNoReport = 0;
  let skippedPrevFailed = 0;

  const eligible = localCases.filter((c) => {
    if (opts.caseIds && !opts.caseIds.has(c.id)) return false;
    if (opts.modality && (c.modality ?? "").toUpperCase() !== opts.modality) {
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
    if (!opts.force && checkpoint.completed[c.id]) {
      skippedDone += 1;
      return false;
    }
    if (!opts.force && !opts.retryFailed && checkpoint.failed[c.id]) {
      skippedPrevFailed += 1;
      return false;
    }
    return true;
  });

  const batch = opts.caseIds
    ? eligible.slice(0, opts.limit)
    : selectBalancedCases(eligible, opts.limit);

  console.log(
    `Eligible: ${eligible.length} (skipped: ${skippedDone} done, ${skippedManual} manual, ${skippedNoReport} no-report, ${skippedPrevFailed} prev-failed)`
  );
  console.log(
    `Selected batch: ${batch.length} cases | concurrency=${opts.concurrency} | reasoning=${opts.reasoning}${opts.model ? ` | model=${opts.model}` : ""}`
  );

  if (batch.length === 0) {
    console.log("Nothing to annotate.");
    return;
  }

  if (opts.dryRun) {
    for (const c of batch) {
      console.log(
        `  [dry-run] ${c.id} | ${c.modality} | ${c.system} | tags=${(c.tags ?? []).slice(0, 2).join(", ")}`
      );
    }
    return;
  }

  // Dedicated empty working directory + shared schema file
  const workDir = join(tmpdir(), "codex-radlearn-workdir");
  mkdirSync(workDir, { recursive: true });
  const schemaPath = join(tmpdir(), `codex-radlearn-schema-${process.pid}.json`);
  writeFileSync(schemaPath, JSON.stringify(OUTPUT_SCHEMA, null, 2), "utf8");

  let nextIdx = 0;
  let okCount = 0;
  let failCount = 0;
  const startedAt = Date.now();

  const worker = async (workerNum: number) => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= batch.length) return;
      const c = batch[idx];
      const gcp = gcpMap.get(c.id);
      const uploadedSlices = Math.max(1, gcp?.uploadedSlices ?? 1);
      const t0 = Date.now();

      try {
        const prompt = buildPrompt({
          modality: String(c.modality ?? gcp?.modality ?? "CT"),
          system: String(c.system ?? gcp?.system ?? "General"),
          difficulty: String(c.difficulty ?? gcp?.difficulty ?? "intermediate"),
          primaryDiagnosis: String(
            c.primaryDiagnosis ?? gcp?.diagnosis ?? c.title ?? "Radiology case"
          ),
          uploadedSlices,
          rawReport: scrubDefensivePhi(String(c.rawReport ?? "")),
        });

        const { payload, modelLabel } = await runCodexExec(
          prompt,
          schemaPath,
          workDir,
          opts
        );
        const clean = sanitizeCodexResponse(
          payload,
          String(c.primaryDiagnosis ?? c.title ?? "Primary finding"),
          String(c.modality ?? "CT")
        );

        const compiledFindings = compileCodexFindings(c, clean, {
          studyInstanceUID: gcp?.studyInstanceUID,
          seriesInstanceUID: gcp?.seriesInstanceUIDs?.[0],
          uploadedSlices,
        });

        checkpoint.completed[c.id] = {
          caseId: c.id,
          annotatedAt: new Date().toISOString(),
          model: modelLabel,
          uploadedSlices,
          summary: clean.summary,
          differentials: clean.differentials,
          pitfalls: clean.pitfalls,
          rawFindings: clean.findings,
          findings: compiledFindings,
        };
        delete checkpoint.failed[c.id];
        saveCodexCheckpoint(checkpoint);

        okCount += 1;
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(
          `[w${workerNum}] OK  (${okCount + failCount}/${batch.length}) ${c.id} [${c.modality}/${c.system}] -> ${compiledFindings.length} findings, ${clean.differentials.length} ddx, ${clean.pitfalls.length} pitfalls (${sec}s, ${modelLabel})`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        checkpoint.failed[c.id] = {
          caseId: c.id,
          error: msg.slice(0, 500),
          failedAt: new Date().toISOString(),
        };
        saveCodexCheckpoint(checkpoint);
        failCount += 1;
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        console.error(
          `[w${workerNum}] ERR (${okCount + failCount}/${batch.length}) ${c.id}: ${msg} (${sec}s)`
        );
      }
    }
  };

  try {
    await Promise.all(
      Array.from({ length: Math.min(opts.concurrency, batch.length) }, (_, i) =>
        worker(i + 1)
      )
    );
  } finally {
    try {
      rmSync(schemaPath, { force: true });
    } catch {}
  }

  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `\nDONE Codex annotation batch in ${totalSec}s | ok=${okCount} | failed=${failCount} | total_codex_enriched=${Object.keys(checkpoint.completed).length} | checkpoint=${CODEX_CHECKPOINT_PATH}`
  );
  if (okCount === 0 && failCount > 0) {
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
