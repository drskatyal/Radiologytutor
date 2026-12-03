#!/usr/bin/env tsx
// ============================================================================
// scripts/claude-annotate-cases.ts
//
// Claude Sonnet runner for the shared two-stage FULL-STACK vision annotation
// pipeline (`scripts/fullstack-pipeline.ts`), run in parallel with the Codex GPT
// runner (`scripts/codex-annotate-cases.ts --full-stack`) on a DISJOINT shard.
//
//   Stage 1: render-case-keyframes.py --mode sweep    -> Claude Sonnet picks targets
//   Stage 2: render-case-keyframes.py --mode pinpoint -> Claude Sonnet locks x/y/zoom/WW/WL
//   Compile: compileGroundedFinding() -> Finding[] (multi-series 1x2, exact sopInstanceUID)
//
// Uses the user's own Claude subscription via the Claude Code CLI
// (`claude -p --model sonnet`). It never reads, prints or forwards credentials;
// if the CLI is not signed in the runner stops and prints the login command.
//
// Shard defaults per coordinator #124: MR only, excluding Rare 25 (neon owns it);\n// Codex owns CT/CR/DX. Eligible = case present in
// D:\flowrad-codex-work\gcp-fullstack-checkpoint.json AND absent from both
// codex-fullstack-checkpoint.json and claude-fullstack-checkpoint.json.
//
// Usage:
//   npx tsx scripts/claude-annotate-cases.ts --limit 2 --concurrency 1
//   npx tsx scripts/claude-annotate-cases.ts --all --watch-gcp --concurrency 2
//   npx tsx scripts/claude-annotate-cases.ts --case-id op-mr-... --force
//   npx tsx scripts/claude-annotate-cases.ts --check-auth
// ============================================================================

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hasManualAnnotations } from "../lib/reportAutoAnnotate";
import type { Case } from "../lib/types";
import {
  annotateCaseFullStack,
  loadFullStackCheckpoint,
  saveFullStackCheckpoint,
  type FullStackCheckpointEntry,
  type RunModel,
} from "./fullstack-pipeline";

const HAS_D_DRIVE = process.platform === "win32" && existsSync("D:\\");
const WORK_ROOT = resolve(
  process.env.CODEX_TMP_DIR ?? (HAS_D_DRIVE ? "D:\\flowrad-codex-work" : tmpdir())
);
const CLAUDE_CHECKPOINT_PATH = resolve(
  process.env.CLAUDE_FULLSTACK_CHECKPOINT_PATH ??
    join(WORK_ROOT, "claude-fullstack-checkpoint.json")
);
const CODEX_FULLSTACK_CHECKPOINT_PATH = resolve(
  process.env.CODEX_FULLSTACK_CHECKPOINT_PATH ??
    join(WORK_ROOT, "codex-fullstack-checkpoint.json")
);
const NEON_FULLSTACK_CHECKPOINT_PATH = resolve(
  process.env.NEON_FULLSTACK_CHECKPOINT_PATH ??
    join(WORK_ROOT, "neon-fullstack-checkpoint.json")
);
/** Cases already annotated by the other parallel annotators (never duplicate work). */
function otherAnnotatorsDone(): Set<string> {
  return new Set([
    ...Object.keys(loadFullStackCheckpoint(CODEX_FULLSTACK_CHECKPOINT_PATH).completed),
    ...Object.keys(loadFullStackCheckpoint(NEON_FULLSTACK_CHECKPOINT_PATH).completed),
  ]);
}
const GCP_FULLSTACK_CHECKPOINT_PATH = resolve(
  process.env.GCP_FULLSTACK_CHECKPOINT_PATH ??
    join(WORK_ROOT, "gcp-fullstack-checkpoint.json")
);
const GCP_LEGACY_CHECKPOINT_PATH = resolve(
  process.env.GCP_CHECKPOINT_PATH ??
    join(process.cwd(), ".local-data", "gcp-upload-checkpoint.json")
);
const KEYFRAMES_ROOT = resolve(
  process.env.CLAUDE_KEYFRAMES_DIR ?? join(WORK_ROOT, "keyframes-claude")
);
const RENDERER_SCRIPT = resolve(process.cwd(), "scripts", "render-case-keyframes.py");
const DATA_DIRS = Array.from(
  new Set([
    process.env.LOCAL_APP_STORE
      ? resolve(process.env.LOCAL_APP_STORE)
      : resolve(join(process.cwd(), ".local-data", "app-store")),
    resolve(join(process.cwd(), "data")),
  ])
);

const LOGIN_HINT =
  "Sign in once (interactive): npx -y @anthropic-ai/claude-code auth login";

class ClaudeAuthError extends Error {}
class ClaudeLimitError extends Error {}

// ---------------------------------------------------------------------------
// CLI options
// ---------------------------------------------------------------------------

interface Opts {
  all: boolean;
  limit: number;
  concurrency: number;
  model: string;
  modalities: Set<string>;
  caseIds: Set<string> | null;
  tag?: string;
  force: boolean;
  retryFailed: boolean;
  watchGcp: boolean;
  dryRun: boolean;
  checkAuth: boolean;
  includeLegacyGcp: boolean;
  includeRare25: boolean;
  timeoutMs: number;
}

function parseArgs(argv: string[]): Opts {
  const all = argv.includes("--all");
  const o: Opts = {
    all,
    limit: all ? Number.MAX_SAFE_INTEGER : 20,
    concurrency: 2,
    model: process.env.CLAUDE_ANNOTATE_MODEL?.trim() || "sonnet",
    modalities: new Set(["MR"]),
    caseIds: null,
    force: false,
    retryFailed: false,
    watchGcp: false,
    dryRun: false,
    checkAuth: false,
    includeLegacyGcp: false,
    includeRare25: false,
    timeoutMs: 600_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--limit") o.limit = Math.max(1, Number.parseInt(next() ?? "20", 10) || 20);
    else if (a === "--concurrency")
      o.concurrency = Math.max(1, Math.min(8, Number.parseInt(next() ?? "2", 10) || 2));
    else if (a === "--model") o.model = (next() ?? "").trim() || o.model;
    else if (a === "--modality") {
      const m = (next() ?? "")
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      if (m.length) o.modalities = new Set(m);
    } else if (a === "--case-id" || a === "--case-ids") {
      const ids = (next() ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (ids.length) o.caseIds = new Set(ids);
    } else if (a === "--tag") o.tag = (next() ?? "").trim().toLowerCase() || undefined;
    else if (a === "--force") o.force = true;
    else if (a === "--retry-failed") o.retryFailed = true;
    else if (a === "--watch-gcp") o.watchGcp = true;
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--check-auth") o.checkAuth = true;
    else if (a === "--include-legacy-gcp") o.includeLegacyGcp = true;
    else if (a === "--include-rare25") o.includeRare25 = true;
    else if (a === "--timeout-ms")
      o.timeoutMs = Math.max(60_000, Number.parseInt(next() ?? "600000", 10) || 600_000);
  }
  return o;
}

// ---------------------------------------------------------------------------
// Claude CLI launcher (native claude.exe; no shell => JSON args stay intact)
// ---------------------------------------------------------------------------

function resolveClaudeBin(): string {
  const candidates = [
    process.env.CLAUDE_BIN,
    join(WORK_ROOT, "claude-cli", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
    join(WORK_ROOT, "claude-cli", "node_modules", "@anthropic-ai", "claude-code-win32-x64", "claude.exe"),
    process.env.APPDATA
      ? join(process.env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")
      : "",
    process.env.USERPROFILE ? join(process.env.USERPROFILE, ".local", "bin", "claude.exe") : "",
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) if (existsSync(c)) return c;
  if (process.platform !== "win32") return "claude";
  throw new Error(
    `Claude Code CLI not found. Install locally: npm i --prefix ${join(WORK_ROOT, "claude-cli")} @anthropic-ai/claude-code`
  );
}

function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // Use the user's subscription login, never a stray API key (would bill the API instead).
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  return env;
}

function checkClaudeAuth(): { ok: boolean; detail: string } {
  const bin = resolveClaudeBin();
  const r = spawnSync(bin, ["auth", "status"], {
    encoding: "utf8",
    env: childEnv(),
    windowsHide: true,
    timeout: 60_000,
  });
  try {
    const j = JSON.parse(r.stdout || "{}") as { loggedIn?: boolean; authMethod?: string };
    return { ok: j.loggedIn === true, detail: `loggedIn=${j.loggedIn} authMethod=${j.authMethod}` };
  } catch {
    return { ok: false, detail: (r.stderr || r.stdout || "no output").trim().slice(0, 200) };
  }
}

const AUTH_RE = /(not logged in|please run \/login|invalid api key|authentication[_ ]error|oauth token|401|unauthorized|credit balance)/i;
const LIMIT_RE = /(usage limit|rate limit|limit reached|overloaded|429|too many requests|529|resets? at)/i;

function extractJson(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
  try {
    return JSON.parse(t);
  } catch {
    const s = t.indexOf("{");
    const e = t.lastIndexOf("}");
    if (s >= 0 && e > s) return JSON.parse(t.slice(s, e + 1));
    throw new Error(`No JSON in Claude output: ${t.slice(0, 200)}`);
  }
}

function wrapPrompt(prompt: string, images: string[], schema: object): string {
  const files = images.map((p, i) => `  Image #${i + 1}: ${p}`).join("\n");
  return [
    "TOOL USE (overrides any later instruction about not reading files): the de-identified medical images are PNG files on disk.",
    "Your ONLY allowed action is the Read tool. Read EVERY image file below (they display as images), in order, BEFORE answering. Do not run any other tool.",
    "'Image #n' in the task text below = the n-th file in this list:",
    files,
    "",
    prompt,
    "",
    "OUTPUT: respond with ONLY one JSON object (no prose, no markdown fences) that validates against this JSON Schema:",
    JSON.stringify(schema),
  ].join("\n");
}

function makeClaudeRunner(opts: Opts, caseDir: string): RunModel {
  const bin = resolveClaudeBin();
  return ({ stage, prompt, images, schema }) =>
    new Promise((resolvePromise, rejectPromise) => {
      const args = [
        "-p",
        "--model",
        opts.model,
        "--output-format",
        "json",
        "--json-schema",
        JSON.stringify(schema),
        "--tools",
        "Read",
        "--allowedTools",
        "Read",
        "--add-dir",
        caseDir,
        "--no-session-persistence",
      ];
      const child = spawn(bin, args, {
        cwd: caseDir,
        env: childEnv(),
        stdio: ["pipe", "pipe", "pipe"],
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
        rejectPromise(new Error(`claude stage ${stage} timed out after ${opts.timeoutMs}ms`));
      }, opts.timeoutMs);
      child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
      child.on("error", (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        rejectPromise(e);
      });
      child.on("close", (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const text = out.trim();
        let envelope: Record<string, unknown> | null = null;
        try {
          envelope = JSON.parse(text) as Record<string, unknown>;
        } catch {
          envelope = null;
        }
        const resultText = envelope ? String(envelope.result ?? "") : text;
        const failed = code !== 0 || envelope?.is_error === true;
        if (failed) {
          const msg = `${resultText} ${err}`.trim().slice(0, 400);
          if (AUTH_RE.test(msg)) {
            rejectPromise(new ClaudeAuthError(`Claude CLI not authenticated: ${msg}. ${LOGIN_HINT}`));
          } else if (LIMIT_RE.test(msg)) {
            rejectPromise(new ClaudeLimitError(`Claude usage limit/rate limit: ${msg}`));
          } else {
            rejectPromise(new Error(`claude exit ${code}: ${msg || "no output"}`));
          }
          return;
        }
        try {
          const structured = envelope?.structured_output;
          const payload =
            structured && typeof structured === "object" ? structured : extractJson(resultText);
          resolvePromise({ payload, modelLabel: `claude-${opts.model}` });
        } catch (e) {
          rejectPromise(e);
        }
      });
      child.stdin.write(wrapPrompt(prompt, images, schema), "utf8");
      child.stdin.end();
    });
}

// ---------------------------------------------------------------------------
// Case selection
// ---------------------------------------------------------------------------

interface GcpEntry {
  caseId?: string;
  diagnosis?: string;
  modality?: string;
  system?: string;
  difficulty?: string;
  studyInstanceUID?: string;
  seriesInstanceUIDs?: string[];
  uploadedSlices?: number;
}
interface LocalCase extends Partial<Case> {
  id: string;
}

function readGcpMap(path: string): Map<string, GcpEntry> {
  const map = new Map<string, GcpEntry>();
  if (!existsSync(path)) return map;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      completed?: Record<string, GcpEntry>;
    };
    for (const [k, e] of Object.entries(parsed.completed ?? {})) {
      const id = e.caseId || k;
      if (id) map.set(id, { ...e, caseId: id });
    }
  } catch {
    // mid-write; next poll retries
  }
  return map;
}

function loadGcpMap(opts: Opts): Map<string, GcpEntry> {
  const full = readGcpMap(GCP_FULLSTACK_CHECKPOINT_PATH);
  if (!opts.includeLegacyGcp) return full;
  const legacy = readGcpMap(GCP_LEGACY_CHECKPOINT_PATH);
  for (const [k, v] of full) legacy.set(k, v);
  return legacy;
}

function loadLocalCases(ids: Set<string>): LocalCase[] {
  const byId = new Map<string, LocalCase>();
  for (const dir of DATA_DIRS) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.startsWith("op-") || !name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!ids.has(id)) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as LocalCase;
        if (!parsed?.id || !ids.has(parsed.id)) continue;
        const prev = byId.get(parsed.id);
        if (!prev || String(parsed.updatedAt ?? "") >= String(prev.updatedAt ?? "")) {
          byId.set(parsed.id, parsed);
        }
      } catch {
        // skip corrupt / mid-write
      }
    }
  }
  return [...byId.values()];
}

function isRare25(c: LocalCase, g?: GcpEntry & { collection?: string }): boolean {
  const col = String((c as { collection?: string }).collection ?? g?.collection ?? "").toLowerCase();
  return col.includes("rare_25") || col.includes("rare 25") || (c.tags ?? []).some((t) => t.toLowerCase().includes("rare 25"));
}

const DIFF_RANK: Record<string, number> = { advanced: 0, intermediate: 1, beginner: 2 };

function orderCases(list: LocalCase[]): LocalCase[] {
  const tier = (c: LocalCase): number => {
    const tags = (c.tags ?? []).map((t) => t.toLowerCase());
    if (tags.some((t) => t.includes("rare 25"))) return 0;
    if (tags.some((t) => t.includes("lines & tubes"))) return 1;
    return 2;
  };
  const sorted = [...list].sort(
    (a, b) =>
      tier(a) - tier(b) ||
      (DIFF_RANK[String(a.difficulty ?? "").toLowerCase()] ?? 1) -
        (DIFF_RANK[String(b.difficulty ?? "").toLowerCase()] ?? 1) ||
      a.id.localeCompare(b.id)
  );
  // Within each tier, round-robin across body systems so early output covers breadth.
  const out: LocalCase[] = [];
  for (const t of [0, 1, 2]) {
    const bySys = new Map<string, LocalCase[]>();
    for (const c of sorted.filter((x) => tier(x) === t)) {
      const k = c.system ?? "Other";
      bySys.set(k, [...(bySys.get(k) ?? []), c]);
    }
    const keys = [...bySys.keys()].sort();
    let active = true;
    while (active) {
      active = false;
      for (const k of keys) {
        const next = bySys.get(k)!.shift();
        if (next) {
          out.push(next);
          active = true;
        }
      }
    }
  }
  return out;
}

function scrubDefensivePhi(raw: string): string {
  return raw
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, "[date]")
    .replace(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g, "[date]")
    .replace(/\b(?:MRN|Accession|Acct|DOB)\s*[:#]?\s*[A-Z0-9-]{4,}\b/gi, "[redacted]")
    .trim();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const auth = checkClaudeAuth();
  if (opts.checkAuth) {
    console.log(`claude auth: ${auth.detail}`);
    process.exit(auth.ok ? 0 : 3);
  }
  if (!auth.ok && !opts.dryRun) {
    console.error(`[blocked-auth] Claude Code CLI is not signed in (${auth.detail}).\n${LOGIN_HINT}`);
    process.exit(3);
  }
  if (!existsSync(RENDERER_SCRIPT)) throw new Error(`Renderer not found: ${RENDERER_SCRIPT}`);

  mkdirSync(KEYFRAMES_ROOT, { recursive: true });
  mkdirSync(join(WORK_ROOT, "tmp"), { recursive: true });

  const checkpoint = loadFullStackCheckpoint(CLAUDE_CHECKPOINT_PATH);
  let totalOk = 0;
  let totalFail = 0;
  let idleRounds = 0;
  let lastStatusLine = "";
  let authDead = false;
  const startedAt = Date.now();
  const inFlight = new Set<string>();
  let activeWorkers = 0;

  const pickEligible = (): LocalCase[] => {
    const g = loadGcpMap(opts);
    const others = otherAnnotatorsDone();
    return loadLocalCases(new Set(g.keys())).filter((c) => {
      if (inFlight.has(c.id)) return false;
      const mod = String(c.modality ?? g.get(c.id)?.modality ?? "").toUpperCase();
      if (!opts.modalities.has(mod)) return false;
      if (opts.tag && !(c.tags ?? []).some((t) => t.toLowerCase().includes(opts.tag!))) return false;
      if (!opts.includeRare25 && isRare25(c, g.get(c.id))) return false;
      if (hasManualAnnotations(c as Case)) return false;
      if (!c.rawReport || c.rawReport.trim().length < 20) return false;
      if (!opts.force && checkpoint.completed[c.id]) return false;
      if (!opts.force && others.has(c.id)) return false;
      if (!opts.force && !opts.retryFailed && checkpoint.failed[c.id]) return false;
      return true;
    });
  };
  while (!authDead) {
    const gcpMap = loadGcpMap(opts);
    const codexDone = otherAnnotatorsDone();
    const localCases = loadLocalCases(new Set(gcpMap.keys()));
    let skippedDone = 0;
    let skippedCodex = 0;
    let skippedManual = 0;

    const eligible = localCases.filter((c) => {
      if (inFlight.has(c.id)) return false;
      if (opts.caseIds && !opts.caseIds.has(c.id)) return false;
      const mod = String(c.modality ?? gcpMap.get(c.id)?.modality ?? "").toUpperCase();
      if (!opts.caseIds && !opts.modalities.has(mod)) return false;
      if (opts.tag && !(c.tags ?? []).some((t) => t.toLowerCase().includes(opts.tag!))) return false;
      if (!opts.includeRare25 && !opts.caseIds && isRare25(c, gcpMap.get(c.id))) return false;
      if (hasManualAnnotations(c as Case)) {
        skippedManual += 1;
        return false;
      }
      if (!c.rawReport || c.rawReport.trim().length < 20) return false;
      if (!opts.force && checkpoint.completed[c.id]) {
        skippedDone += 1;
        return false;
      }
      if (!opts.force && codexDone.has(c.id)) {
        skippedCodex += 1;
        return false;
      }
      if (!opts.force && !opts.retryFailed && checkpoint.failed[c.id]) return false;
      return true;
    });

    const remaining = opts.all ? eligible.length : Math.max(0, opts.limit - (totalOk + totalFail));
    const batch = opts.caseIds ? eligible.slice(0, remaining) : orderCases(eligible).slice(0, remaining);

    const statusLine = `GCP full-stack: ${gcpMap.size} | local match: ${localCases.length} | claude done: ${Object.keys(checkpoint.completed).length} | eligible: ${eligible.length} (skipped ${skippedDone} done, ${skippedCodex} codex-done, ${skippedManual} manual) | shard=${[...opts.modalities].join(",")} | model=${opts.model} | concurrency=${opts.concurrency}`;
    // Quiet idle polling: only print when the picture changes (or every ~hour).
    if (batch.length > 0 || statusLine !== lastStatusLine || idleRounds % 120 === 0) {
      console.log(statusLine);
      lastStatusLine = statusLine;
    }

    if (batch.length === 0) {
      if (opts.watchGcp) {
        idleRounds += 1;
        await new Promise((r) => setTimeout(r, 30_000));
        continue;
      }
      break;
    }
    idleRounds = 0;

    if (opts.dryRun) {
      for (const c of batch.slice(0, 25)) {
        console.log(`  [dry-run] ${c.id} | ${c.modality} | ${c.system} | ${c.difficulty}`);
      }
      break;
    }

    let nextIdx = 0;
    const queued = new Set(batch.map((b) => b.id));
    let batchDone = 0;
    let limitHit = false;

    const worker = async (n: number) => {
      while (!authDead && !limitHit) {
        let idx = nextIdx++;
        if (idx >= batch.length) {
          nextIdx = batch.length;
          // Continuous feed: while other workers are busy (or in watch mode and
          // work keeps landing), refill from newly uploaded cases instead of
          // waiting for the whole batch to drain.
          if (!opts.watchGcp || opts.caseIds) return;
          const fresh = orderCases(pickEligible()).filter((x) => !queued.has(x.id));
          if (fresh.length === 0) {
            if (activeWorkers === 0) return;
            await new Promise((r) => setTimeout(r, 15_000));
            continue;
          }
          for (const f of fresh) {
            queued.add(f.id);
            batch.push(f);
          }
          idx = nextIdx++;
          if (idx >= batch.length) continue;
        }
        const c = batch[idx];
        // Re-check other annotators right before starting: avoid duplicate work across processes.
        if (!opts.force && otherAnnotatorsDone().has(c.id)) {
          continue;
        }
        activeWorkers += 1;
        inFlight.add(c.id);
        const gcp = gcpMap.get(c.id);
        const t0 = Date.now();
        const caseDir = join(KEYFRAMES_ROOT, c.id);
        mkdirSync(caseDir, { recursive: true });
        try {
          const result = await annotateCaseFullStack({
            meta: {
              id: c.id,
              modality: String(c.modality ?? gcp?.modality ?? "MR"),
              system: String(c.system ?? gcp?.system ?? "General"),
              difficulty: String(c.difficulty ?? gcp?.difficulty ?? "intermediate"),
              primaryDiagnosis: String(
                c.primaryDiagnosis ?? gcp?.diagnosis ?? c.title ?? "Radiology case"
              ),
              rawReport: scrubDefensivePhi(String(c.rawReport ?? "")),
            },
            studyInstanceUID: gcp?.studyInstanceUID,
            renderer: {
              rendererScript: RENDERER_SCRIPT,
              outDir: caseDir,
              env: {
                TEMP: join(WORK_ROOT, "tmp"),
                TMP: join(WORK_ROOT, "tmp"),
              },
            },
            runModel: makeClaudeRunner(opts, caseDir),
            modelTag: `Claude ${opts.model}`,
          });

          const entry: FullStackCheckpointEntry = {
            caseId: c.id,
            annotatedAt: new Date().toISOString(),
            model: result.modelLabel,
            provider: "claude",
            fullStackVerified: true,
            visionVerified: true,
            uploadedSlices: Math.max(1, gcp?.uploadedSlices ?? 1),
            seriesMeta: result.seriesMeta,
            imagesStage1: result.imagesStage1,
            imagesStage2: result.imagesStage2,
            summary: result.summary,
            differentials: result.differentials,
            pitfalls: result.pitfalls,
            findings: result.findings,
          };
          checkpoint.completed[c.id] = entry;
          delete checkpoint.failed[c.id];
          saveFullStackCheckpoint(CLAUDE_CHECKPOINT_PATH, checkpoint);
          totalOk += 1;
          batchDone += 1;
          const anchors = result.findings.reduce((a, f) => a + (f.anchors?.length ?? 0), 0);
          const layouts = [...new Set(result.findings.map((f) => f.anchors?.[0]?.layout ?? "1x1"))].join("/");
          console.log(
            `[w${n}] OK  (${batchDone}/${batch.length}) ${c.id} [${c.modality}/${c.system}] ${result.seriesMeta.length} series, ${result.imagesStage1}+${result.imagesStage2} img -> ${result.findings.length} findings, ${anchors} anchors (${layouts}) (${((Date.now() - t0) / 1000).toFixed(1)}s, ${result.modelLabel})`
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          batchDone += 1;
          if (err instanceof ClaudeAuthError) {
            authDead = true;
            console.error(`[w${n}] AUTH ${c.id}: ${msg}`);
          } else if (err instanceof ClaudeLimitError) {
            limitHit = true;
            console.error(`[w${n}] LIMIT ${c.id}: ${msg} (case NOT marked failed; backing off 5 min)`);
          } else {
            checkpoint.failed[c.id] = {
              caseId: c.id,
              error: msg.slice(0, 500),
              failedAt: new Date().toISOString(),
            };
            saveFullStackCheckpoint(CLAUDE_CHECKPOINT_PATH, checkpoint);
            totalFail += 1;
            console.error(
              `[w${n}] ERR (${batchDone}/${batch.length}) ${c.id}: ${msg} (${((Date.now() - t0) / 1000).toFixed(1)}s)`
            );
          }
        } finally {
          activeWorkers -= 1;
          inFlight.delete(c.id);
          try {
            rmSync(caseDir, { recursive: true, force: true });
          } catch {}
        }
      }
    };

    await Promise.all(
      Array.from(
        { length: opts.watchGcp && !opts.caseIds ? opts.concurrency : Math.min(opts.concurrency, batch.length) },
        (_, i) => worker(i + 1)
      )
    );

    if (authDead) break;
    if (limitHit) {
      if (!opts.watchGcp) break;
      await new Promise((r) => setTimeout(r, 300_000));
      continue;
    }
    if (!opts.watchGcp) break;
  }

  console.log(
    `\nDONE Claude full-stack run in ${((Date.now() - startedAt) / 1000).toFixed(1)}s | ok=${totalOk} | failed=${totalFail} | total_claude=${Object.keys(checkpoint.completed).length} | checkpoint=${CLAUDE_CHECKPOINT_PATH}`
  );
  if (authDead) {
    console.error(`[blocked-auth] ${LOGIN_HINT}`);
    process.exit(3);
  }
  if (totalOk === 0 && totalFail > 0) process.exit(1);
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]).toLowerCase().endsWith("claude-annotate-cases.ts");

if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
