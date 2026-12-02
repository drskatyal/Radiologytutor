// GET /api/cases/[caseId]/thumbnail
//
// Serves a rendered JPEG thumbnail directly from the published case's
// GCP Cloud Healthcare / DICOMweb study. Unauthenticated public callers on
// /library and /practice can fetch thumbnails for any published (100%
// de-identified) case. Cached in a 400-entry / 1h-TTL in-process LRU and
// write-through to object storage (GCS_OBJECT_BUCKET via lib/frameCache).

import { NextRequest, NextResponse } from "next/server";
import { DEFAULT_ORG_ID, getMarketplaceCaseForThumbnail } from "@/lib/cases";
import { cacheGet, cachePut } from "@/lib/frameCache";
import { dicomJsonString, type DicomJson } from "@/lib/healthcareDicom";
import { dicomWebRoot, imagingAuthHeader, imagingBackend, orthancConfigured } from "@/lib/orthanc";
import type { Case } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CACHE_CONTROL = "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400";
const CDN_CACHE_CONTROL = "public, max-age=604800, stale-while-revalidate=86400";
const MAX_LRU_ENTRIES = 2600;
const LRU_TTL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20_000;

interface ThumbnailEntry {
  buf: Buffer;
  contentType: string;
  ts: number;
}

const lru = new Map<string, ThumbnailEntry>();
const inFlight = new Map<string, Promise<ThumbnailEntry | null>>();

function lruGet(key: string): ThumbnailEntry | null {
  const hit = lru.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > LRU_TTL_MS) {
    lru.delete(key);
    return null;
  }
  lru.delete(key);
  lru.set(key, hit);
  return hit;
}

function lruSet(key: string, entry: ThumbnailEntry): void {
  if (lru.has(key)) lru.delete(key);
  lru.set(key, entry);
  while (lru.size > MAX_LRU_ENTRIES) {
    const oldest = lru.keys().next().value;
    if (oldest === undefined) break;
    lru.delete(oldest);
  }
}

const safeKey = (value: string) => value.replace(/[^a-zA-Z0-9._-]+/g, "_");
/** Deterministic GCS key written ONLY after verifying status === "published". */
const publicStoreKey = (caseId: string) => `case-thumbnails/v2/public/${safeKey(caseId)}.jpg`;

interface ThumbnailTarget {
  studyUID: string;
  seriesUID?: string;
  sopUID?: string;
  modality: string;
  windowWidth?: number;
  windowCenter?: number;
}

function extractTarget(caseData: Case): ThumbnailTarget | null {
  const findings = [...(caseData.findings ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const primaryFinding =
    findings.find(
      (f) => f.sopInstanceUID || f.anchors?.some((a) => a.sopInstanceUID) || f.sopInstanceUIDs?.[0]
    ) ?? findings[0];
  const primaryAnchor =
    primaryFinding?.anchors?.find((a) => a.sopInstanceUID) ?? primaryFinding?.anchors?.[0];

  const studyUID =
    primaryAnchor?.studyInstanceUID?.trim() ||
    primaryFinding?.studyInstanceUID?.trim() ||
    caseData.studyRefs?.[0]?.studyInstanceUID?.trim() ||
    "";
  if (!studyUID) return null;

  const seriesUID =
    primaryAnchor?.seriesInstanceUID?.trim() ||
    primaryFinding?.seriesInstanceUID?.trim() ||
    caseData.studyRefs?.[0]?.seriesInstanceUIDs?.[0]?.trim() ||
    undefined;

  const sopUID =
    primaryAnchor?.sopInstanceUID?.trim() ||
    primaryFinding?.sopInstanceUID?.trim() ||
    primaryFinding?.sopInstanceUIDs?.[0]?.trim() ||
    undefined;

  const windowWidth = primaryAnchor?.windowWidth ?? primaryFinding?.windowWidth;
  const windowCenter = primaryAnchor?.windowCenter ?? primaryFinding?.windowCenter;

  return {
    studyUID,
    seriesUID,
    sopUID,
    modality: (caseData.modality ?? "").trim().toUpperCase(),
    windowWidth:
      typeof windowWidth === "number" && Number.isFinite(windowWidth) && windowWidth > 0
        ? windowWidth
        : undefined,
    windowCenter:
      typeof windowCenter === "number" && Number.isFinite(windowCenter) ? windowCenter : undefined,
  };
}

async function qidoFirstRow(pathAndQuery: string, auth: string): Promise<DicomJson | null> {
  try {
    const res = await fetch(`${dicomWebRoot()}/${pathAndQuery}`, {
      headers: {
        Authorization: auth,
        Accept: "application/dicom+json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok || res.status === 204) return null;
    const rows = (await res.json()) as unknown;
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return (rows[0] as DicomJson) ?? null;
  } catch {
    return null;
  }
}

async function resolveFirstInstance(
  studyUID: string,
  preferredSeriesUID: string | undefined,
  auth: string
): Promise<{ seriesUID: string; sopUID: string } | null> {
  const studyEnc = encodeURIComponent(studyUID);
  if (preferredSeriesUID) {
    const seriesEnc = encodeURIComponent(preferredSeriesUID);
    const row = await qidoFirstRow(
      `studies/${studyEnc}/series/${seriesEnc}/instances?limit=1`,
      auth
    );
    const sop = dicomJsonString(row ?? undefined, "00080018");
    if (sop) return { seriesUID: preferredSeriesUID, sopUID: sop };
  }
  const studyRow = await qidoFirstRow(`studies/${studyEnc}/instances?limit=1`, auth);
  const series = dicomJsonString(studyRow ?? undefined, "0020000E") ?? preferredSeriesUID;
  const sop = dicomJsonString(studyRow ?? undefined, "00080018");
  if (series && sop) return { seriesUID: series, sopUID: sop };
  return null;
}

async function fetchRenderedImage(url: string, auth: string): Promise<ThumbnailEntry | null> {
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: auth,
        Accept: "image/jpeg",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";
    if (!contentType.startsWith("image/")) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) return null;
    return { buf, contentType, ts: Date.now() };
  } catch {
    return null;
  }
}

function renderedCandidateUrls(
  studyUID: string,
  seriesUID: string,
  sopUID: string,
  target: ThumbnailTarget
): string[] {
  const renderedBase =
    `${dicomWebRoot()}/studies/${encodeURIComponent(studyUID)}` +
    `/series/${encodeURIComponent(seriesUID)}` +
    `/instances/${encodeURIComponent(sopUID)}/rendered`;

  const isHealthcare = imagingBackend() === "healthcare";
  const hasCtWindow =
    target.modality === "CT" && target.windowWidth != null && target.windowCenter != null;

  // GCP Cloud Healthcare v1 WADO-RS /rendered supports `viewport=W,H` and
  // returns HTTP 400 for `window=...`. Standard WADO-RS / Orthanc supports
  // `window=wc,ww,linear` (falling back cleanly to viewport-only and bare).
  if (isHealthcare) {
    return [`${renderedBase}?viewport=480,360`, renderedBase];
  }
  if (hasCtWindow) {
    const win = `window=${Math.round(target.windowCenter!)},${Math.round(target.windowWidth!)},linear`;
    return [
      `${renderedBase}?viewport=480,360&${win}`,
      `${renderedBase}?${win}`,
      `${renderedBase}?viewport=480,360`,
      renderedBase,
    ];
  }
  return [`${renderedBase}?viewport=480,360`, renderedBase];
}

async function fetchForInstance(
  caseId: string,
  target: ThumbnailTarget,
  seriesUID: string,
  sopUID: string,
  auth: string
): Promise<ThumbnailEntry | null> {
  const storeKey = `case-thumbnails/v1/${safeKey(caseId)}/${safeKey(sopUID)}.jpg`;
  const pubKey = publicStoreKey(caseId);
  const stored = await cacheGet(storeKey);
  if (stored && stored.bytes.length > 0) {
    const entry: ThumbnailEntry = {
      buf: stored.bytes,
      contentType: stored.contentType || "image/jpeg",
      ts: Date.now(),
    };
    lruSet(caseId, entry);
    cachePut(pubKey, entry.buf, entry.contentType);
    return entry;
  }

  for (const url of renderedCandidateUrls(target.studyUID, seriesUID, sopUID, target)) {
    const fetched = await fetchRenderedImage(url, auth);
    if (fetched) {
      lruSet(caseId, fetched);
      cachePut(storeKey, fetched.buf, fetched.contentType);
      cachePut(pubKey, fetched.buf, fetched.contentType);
      return fetched;
    }
  }
  return null;
}

async function loadThumbnail(
  caseId: string,
  target: ThumbnailTarget
): Promise<ThumbnailEntry | null> {
  const auth = await imagingAuthHeader();

  // Fast path: both seriesUID and sopUID are already on the case record.
  if (target.seriesUID && target.sopUID) {
    const direct = await fetchForInstance(caseId, target, target.seriesUID, target.sopUID, auth);
    if (direct) return direct;
  }

  // QIDO fallback: resolve a renderable instance from the series or study.
  const resolved = await resolveFirstInstance(target.studyUID, target.seriesUID, auth);
  if (!resolved) return null;
  if (resolved.seriesUID === target.seriesUID && resolved.sopUID === target.sopUID) {
    return null;
  }
  return fetchForInstance(caseId, target, resolved.seriesUID, resolved.sopUID, auth);
}

function imageResponse(entry: ThumbnailEntry, cacheHeader: string): NextResponse {
  return new NextResponse(new Uint8Array(entry.buf), {
    status: 200,
    headers: {
      "Content-Type": entry.contentType || "image/jpeg",
      "Cache-Control": CACHE_CONTROL,
      "CDN-Cache-Control": CDN_CACHE_CONTROL,
      "X-Thumbnail-Cache": cacheHeader,
    },
  });
}

export async function GET(
  _req: NextRequest,
  { params }: { params: { caseId: string } }
): Promise<NextResponse> {
  const caseId = params.caseId?.trim();
  if (!caseId) {
    return new NextResponse("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  const memHit = lruGet(caseId);
  if (memHit) return imageResponse(memHit, "HIT-MEM");

  // GCS-first fast path: `v2/public/` entries are only written for published
  // cases, so warm thumbnails serve straight from GCS without touching MongoDB.
  const pubKey = publicStoreKey(caseId);
  const pubHit = await cacheGet(pubKey);
  if (pubHit && pubHit.bytes.length > 0) {
    const entry: ThumbnailEntry = {
      buf: pubHit.bytes,
      contentType: pubHit.contentType || "image/jpeg",
      ts: Date.now(),
    };
    lruSet(caseId, entry);
    return imageResponse(entry, "HIT-STORE-V2");
  }

  const caseData = await getMarketplaceCaseForThumbnail(DEFAULT_ORG_ID, caseId);
  if (!caseData || caseData.status !== "published") {
    return new NextResponse("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  if (!orthancConfigured()) {
    return new NextResponse("Imaging archive not configured", {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  }

  const target = extractTarget(caseData);
  if (!target) {
    return new NextResponse("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  // Fast L2 check when sopUID is already known on the case record.
  if (target.sopUID) {
    const storeKey = `case-thumbnails/v1/${safeKey(caseId)}/${safeKey(target.sopUID)}.jpg`;
    const stored = await cacheGet(storeKey);
    if (stored && stored.bytes.length > 0) {
      const entry: ThumbnailEntry = {
        buf: stored.bytes,
        contentType: stored.contentType || "image/jpeg",
        ts: Date.now(),
      };
      lruSet(caseId, entry);
      cachePut(pubKey, entry.buf, entry.contentType);
      return imageResponse(entry, "HIT-STORE");
    }
  }

  let pending = inFlight.get(caseId);
  if (!pending) {
    pending = loadThumbnail(caseId, target).finally(() => {
      inFlight.delete(caseId);
    });
    inFlight.set(caseId, pending);
  }

  const entry = await pending;
  if (!entry) {
    return new NextResponse("Thumbnail unavailable", {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  }

  return imageResponse(entry, "MISS");
}
