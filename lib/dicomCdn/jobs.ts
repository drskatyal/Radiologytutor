// ============================================================================
// lib/dicomCdn/jobs.ts  (server only)
//
// When conversions run inside the app:
//
//   after upload    `scheduleSeriesBundle` — debounced per series, because a
//                   300-slice upload arrives as many small batches. The timer
//                   restarts on every batch; the build starts once the series
//                   has been quiet for DICOM_CDN_UPLOAD_SETTLE_MS (default 45 s).
//   first view      `ensureSeriesBundle` — the manifest API found no bundle,
//                   so the viewer reads DICOMweb this time and the conversion
//                   runs in the background for the next reader.
//   backfill        scripts/dicom-cdn-backfill.ts calls buildSeriesBundle directly.
//
// One build per series per process at a time. Cloud Run runs with CPU always
// allocated (deploy/gcp: --no-cpu-throttling), so work after the response is
// sent keeps running. If an instance dies mid-build nothing is published —
// index.json is written last — and the next view schedules it again.
// ============================================================================

import { dicomCdnConfig } from "./config";
import { NotConvertibleError, buildSeriesBundle, readSeriesIndex } from "./pack";
import { openBundleStore } from "./store";
import { isDicomUid, isUsableIndex } from "./format";
import { dicomWebRoot, imagingAuthHeader, orthancConfigured } from "../orthanc";

const SETTLE_MS = Number(process.env.DICOM_CDN_UPLOAD_SETTLE_MS ?? 45_000);
/** Let the current reader's opening slices load before transcoding saturates the container. */
const FIRST_VIEW_DELAY_MS = Number(
  process.env.DICOM_CDN_FIRST_VIEW_DELAY_MS ?? (process.env.NODE_ENV === "production" ? 8_000 : 0)
);
/** Startup grace before auto-backfilling unconverted cases on a production instance. */
const AUTO_BACKFILL_DELAY_MS = Number(process.env.DICOM_CDN_AUTO_BACKFILL_DELAY_MS ?? 20_000);
/** Don't retry a failed series on every page view. */
const FAILURE_BACKOFF_MS = 10 * 60_000;
/** Builds at once in one process: each holds ~32 decoded frames. */
const MAX_PARALLEL_BUILDS = 2;

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const running = new Map<string, Promise<void>>();
const failedAt = new Map<string, number>();
const queue: Array<{ key: string; study: string; series: string }> = [];
let active = 0;
let autoBackfillScheduled = false;

const keyOf = (study: string, series: string) => `${study}|${series}`;

function pump(): void {
  while (active < MAX_PARALLEL_BUILDS && queue.length > 0) {
    const job = queue.shift()!;
    active += 1;
    const work = run(job.study, job.series).finally(() => {
      active -= 1;
      running.delete(job.key);
      pump();
    });
    running.set(job.key, work);
  }
}

async function run(study: string, series: string): Promise<void> {
  const config = dicomCdnConfig();
  if (!config) return;
  const key = keyOf(study, series);
  try {
    const { stats } = await buildSeriesBundle(openBundleStore(config.store), study, series);
    failedAt.delete(key);
    console.info("[dicom-cdn] converted", {
      series,
      frames: stats.frames,
      fullMB: +(stats.fullBytes / 1e6).toFixed(1),
      previewMB: +(stats.previewBytes / 1e6).toFixed(2),
      sourceMB: +(stats.sourceBytes / 1e6).toFixed(1),
      ms: stats.ms,
    });
  } catch (e) {
    failedAt.set(key, Date.now());
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof NotConvertibleError) console.info("[dicom-cdn] stays on DICOMweb", { series, reason: message });
    else console.warn("[dicom-cdn] conversion failed", { series, error: message });
  }
}

function enqueue(study: string, series: string): void {
  const key = keyOf(study, series);
  if (running.has(key) || queue.some((q) => q.key === key)) return;
  queue.push({ key, study, series });
  // Placeholder so a second caller in the same tick doesn't enqueue twice.
  running.set(key, Promise.resolve());
  pump();
}

/** After an upload batch. Restarts the settle timer for that series. */
export function scheduleSeriesBundle(study: string, series: string): void {
  const config = dicomCdnConfig();
  if (!config?.autoBuild || !isDicomUid(study) || !isDicomUid(series)) return;
  const key = keyOf(study, series);
  const existing = timers.get(key);
  if (existing) clearTimeout(existing);
  failedAt.delete(key);
  const timer = setTimeout(() => {
    timers.delete(key);
    enqueue(study, series);
  }, SETTLE_MS);
  // Don't hold a CLI / test process open on a pending conversion.
  (timer as { unref?: () => void }).unref?.();
  timers.set(key, timer);
}

/** A reader asked for a series that has no bundle. Converts in the background. */
export function ensureSeriesBundle(study: string, series: string): "queued" | "running" | "skipped" {
  const config = dicomCdnConfig();
  if (!config?.autoBuild || !isDicomUid(study) || !isDicomUid(series)) return "skipped";
  const key = keyOf(study, series);
  if (timers.has(key)) return "queued"; // an upload or first-view delay is settling
  if (running.has(key)) return "running";
  const failed = failedAt.get(key);
  if (failed && Date.now() - failed < FAILURE_BACKOFF_MS) return "skipped";
  if (FIRST_VIEW_DELAY_MS > 0) {
    const timer = setTimeout(() => {
      timers.delete(key);
      enqueue(study, series);
    }, FIRST_VIEW_DELAY_MS);
    (timer as { unref?: () => void }).unref?.();
    timers.set(key, timer);
    return "queued";
  }
  enqueue(study, series);
  return "queued";
}

export interface BundleWarmRef {
  studyInstanceUID: string;
  seriesInstanceUIDs: string[];
}

export interface BundleWarmSummary {
  enabled: boolean;
  checked: number;
  alreadyReady: number;
  queued: number;
  running: number;
  skipped: number;
}

async function listArchiveSeriesForStudy(study: string): Promise<string[]> {
  if (!orthancConfigured()) return [];
  try {
    const res = await fetch(
      `${dicomWebRoot()}/studies/${encodeURIComponent(study)}/series?includefield=0020000E`,
      {
        headers: { Authorization: await imagingAuthHeader(), Accept: "application/dicom+json" },
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<Record<string, { Value?: unknown[] }>>;
    return rows
      .map((r) => r["0020000E"]?.Value?.[0])
      .filter((v): v is string => typeof v === "string" && isDicomUid(v));
  } catch {
    return [];
  }
}

/**
 * Inspect each study/series and enqueue any missing HTJ2K + preview bundles
 * into the bounded background worker queue. Idempotent and safe to call
 * repeatedly.
 */
export async function warmCaseBundles(refs: readonly BundleWarmRef[]): Promise<BundleWarmSummary> {
  const config = dicomCdnConfig();
  if (!config?.autoBuild || !orthancConfigured()) {
    return { enabled: false, checked: 0, alreadyReady: 0, queued: 0, running: active, skipped: 0 };
  }
  const store = openBundleStore(config.store);
  const seen = new Set<string>();
  let checked = 0;
  let alreadyReady = 0;
  let queued = 0;
  let skipped = 0;

  for (const ref of refs) {
    const study = ref.studyInstanceUID?.trim();
    if (!study || !isDicomUid(study)) continue;
    const seriesList =
      ref.seriesInstanceUIDs.length > 0
        ? ref.seriesInstanceUIDs
        : await listArchiveSeriesForStudy(study);
    for (const rawSeries of seriesList) {
      const series = rawSeries?.trim();
      if (!series || !isDicomUid(series)) continue;
      const key = keyOf(study, series);
      if (seen.has(key)) continue;
      seen.add(key);
      checked += 1;

      if (running.has(key) || timers.has(key)) {
        queued += 1;
        continue;
      }
      const existing = await readSeriesIndex(store, study, series).catch(() => null);
      if (isUsableIndex(existing) && existing.studyInstanceUID === study && existing.seriesInstanceUID === series) {
        alreadyReady += 1;
        continue;
      }
      const failed = failedAt.get(key);
      if (failed && Date.now() - failed < FAILURE_BACKOFF_MS) {
        skipped += 1;
        continue;
      }
      enqueue(study, series);
      queued += 1;
    }
  }

  return {
    enabled: true,
    checked,
    alreadyReady,
    queued,
    running: active,
    skipped,
  };
}

export function bundleQueueStatus() {
  return {
    enabled: Boolean(dicomCdnConfig()?.autoBuild && orthancConfigured()),
    active,
    pending: queue.length,
    delayed: timers.size,
    recentFailures: failedAt.size,
  };
}

/**
 * Opt-in startup backfill (`DICOM_CDN_AUTO_BACKFILL=1`). Disabled by default
 * on web containers so synchronous WASM HTJ2K transcoding across thousands of
 * cases never starves the Node.js event loop or MongoDB pool serving live users;
 * run `scripts/dicom-cdn-backfill.ts` (or a dedicated worker) instead.
 */
export function kickstartAutoBackfill(
  loadRefs: () => Promise<readonly BundleWarmRef[]>
): void {
  if (autoBackfillScheduled) return;
  if (process.env.NODE_ENV !== "production") return;
  if (process.env.DICOM_CDN_AUTO_BACKFILL?.trim() !== "1") return;
  const config = dicomCdnConfig();
  if (!config?.autoBuild || !orthancConfigured()) return;
  autoBackfillScheduled = true;

  const timer = setTimeout(() => {
    void loadRefs()
      .then((refs) => warmCaseBundles(refs))
      .then((summary) => {
        if (summary.queued > 0) {
          console.info("[dicom-cdn] auto-backfill queued", summary);
        }
      })
      .catch((err) => {
        console.warn("[dicom-cdn] auto-backfill skipped", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }, AUTO_BACKFILL_DELAY_MS);
  (timer as { unref?: () => void }).unref?.();
}
