"use client";

import { warmOpeningFrame, warmViewerModules } from "@/lib/viewerWarmup";

export interface CaseWarmTarget {
  studyInstanceUID: string;
  seriesInstanceUID: string;
  sopInstanceUID?: string;
  sliceIndex?: number;
}

const WADO_RS_ROOT = "/api/dicomweb";
let viewerChunkWarmed = false;

function whenIdle(fn: () => void, timeout = 1200): void {
  const ric = (
    globalThis as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }
  ).requestIdleCallback;
  if (ric) ric(fn, { timeout });
  else setTimeout(fn, 150);
}

/**
 * Download and parse Cornerstone3D + the code-split CornerstoneViewer chunk
 * ahead of navigation so opening any case skips ~1 MB+ of JS fetch/parse.
 */
export function warmViewerChunk(): void {
  if (typeof window === "undefined") return;
  void warmViewerModules();
  if (viewerChunkWarmed) return;
  viewerChunkWarmed = true;
  void import("@/components/CornerstoneViewer").catch(() => {
    viewerChunkWarmed = false;
  });
}

/**
 * Hover / focus intent warm for one case: warms the viewer JS chunks AND
 * pulls the opening slice's CDN bundle (preview chunk + byte-ranged full
 * frame) or DICOMweb metadata + opening frame into browser cache.
 */
export function warmCaseIntent(target: CaseWarmTarget | null | undefined): void {
  if (typeof window === "undefined") return;
  warmViewerChunk();
  if (!target?.studyInstanceUID || !target?.seriesInstanceUID) return;
  void warmOpeningFrame({
    wadoRsRoot: WADO_RS_ROOT,
    studyInstanceUID: target.studyInstanceUID,
    seriesInstanceUID: target.seriesInstanceUID,
    ...(target.sopInstanceUID ? { sopInstanceUID: target.sopInstanceUID } : {}),
    ...(target.sliceIndex != null ? { sliceIndex: target.sliceIndex } : {}),
  });
}

/**
 * Idle background warm for the top listed cases on /library or /course/[id]
 * (bounded concurrency so it never competes with page interaction).
 */
export function warmTopCasesIdle(
  targets: readonly CaseWarmTarget[],
  options: { max?: number; concurrency?: number; signal?: AbortSignal } = {}
): void {
  if (typeof window === "undefined" || targets.length === 0) return;
  const max = options.max ?? 6;
  const concurrency = options.concurrency ?? 2;
  const list = targets.slice(0, max);

  whenIdle(() => {
    if (options.signal?.aborted) return;
    warmViewerChunk();
    let index = 0;
    const workers = Math.min(concurrency, list.length);
    for (let w = 0; w < workers; w += 1) {
      void (async () => {
        while (index < list.length && !options.signal?.aborted) {
          const item = list[index];
          index += 1;
          if (!item?.studyInstanceUID || !item?.seriesInstanceUID) continue;
          await warmOpeningFrame(
            {
              wadoRsRoot: WADO_RS_ROOT,
              studyInstanceUID: item.studyInstanceUID,
              seriesInstanceUID: item.seriesInstanceUID,
              ...(item.sopInstanceUID ? { sopInstanceUID: item.sopInstanceUID } : {}),
              ...(item.sliceIndex != null ? { sliceIndex: item.sliceIndex } : {}),
            },
            { signal: options.signal }
          ).catch(() => undefined);
        }
      })();
    }
  });
}
