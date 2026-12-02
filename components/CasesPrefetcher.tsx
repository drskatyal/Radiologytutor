"use client";

// Case-list warmer. Renders nothing.
//
// It used to issue one `/api/cases/{id}/prefetch` request per listed case on
// idle. That route's manifest is deliberately instance-free — enumerating
// every slice of every series was the multi-series open bottleneck, so
// `buildPrefetchManifest` returns series order with `hasImaging: false` and
// empty `instances` (see lib/prefetch.ts). Nothing on the list page read the
// response. N requests for a payload nobody consumed.
//
// What a case list can usefully warm is the part of opening a case that does
// not depend on which case: the Cornerstone engine chunks, ~3.8 MB raw /
// ~1.0 MB gzipped, code-split out of the page because the viewer is
// `next/dynamic({ssr:false})`. Warming them on idle means the click into a
// case skips that download and parse entirely.
//
// Per-case pixel warming belongs to the case page, where the series is known:
// `components/viewer/ViewerPrewarm.tsx`.

import { useEffect } from "react";
import {
  warmTopCasesIdle,
  warmViewerChunk,
  type CaseWarmTarget,
} from "@/components/viewer/caseWarmIntent";

export default function CasesPrefetcher({
  caseIds,
  targets = [],
  signedIn = false,
}: {
  caseIds: string[];
  /** Opening series/slice hints for listed cases, warmed on idle when signed in. */
  targets?: CaseWarmTarget[];
  /** Archive/CDN reads require a session; skip pixel warming when signed out. */
  signedIn?: boolean;
}) {
  const hasCases = caseIds.length > 0;
  useEffect(() => {
    if (!hasCases) return;
    warmViewerChunk();
    if (!signedIn || targets.length === 0) return;
    const ctrl = new AbortController();
    warmTopCasesIdle(targets, { max: 6, concurrency: 2, signal: ctrl.signal });
    return () => ctrl.abort();
  }, [hasCases, signedIn, targets]);

  return null;
}
