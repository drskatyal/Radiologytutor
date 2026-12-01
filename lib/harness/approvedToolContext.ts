/** Server only: callers supply the org-scoped stored Case, never a client projection. */
import type { Case, Finding, FindingAnchor, RecordedAnnotation } from "../types";
import { approvedFinding } from "../findingVersions";
import { findingContent, hashContent } from "../findingContent";
import { inventoryFromMetadata, readFindingMetadata } from "../findingInventory";
import { emptyToolContext, type ApprovedToolContext, type GroundedAnchorEvidence, type ToolFrame } from "./approvedTools";
import { validSnapshot } from '../journal/viewer';
import type { ResolvedAnchor } from '../anchors/resolve';
import { geometryFromDicom } from '../anchors/geometry';
import { orderStackDatasets } from '../stackOrder';

const unit = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
const pair = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every(unit);
const validUid = (v: unknown): v is string => typeof v === "string" && /^\d+(\.\d+)+$/.test(v.trim());
const GROUNDED_META_TAGS = new Set([
  "0020000D", "0020000E", "00080018", "00200013", "00280008",
  "00280010", "00280011", "00280030", "00181164", "00200032",
  "00200037", "00200052", "00281050", "00281051", "52009229", "52009230",
]);

type MetadataRow = Record<string, { Value?: unknown[] }>;

/** Strip patient/identifying DICOM tags so anonymized archives never trigger false PHI failures. */
export function safeGroundedMetadataRows(raw: unknown): MetadataRow[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return {};
    const out: MetadataRow = {};
    for (const [tag, val] of Object.entries(item as MetadataRow)) {
      if (GROUNDED_META_TAGS.has(tag.toUpperCase())) out[tag.toUpperCase()] = val;
    }
    return out;
  });
}

function isVersionedWorkflow(data: Case, f: Finding): boolean {
  return Boolean(
    f.currentVersion != null ||
    f.approvedVersion != null ||
    data.findingVersions?.some(v => v.findingId === f.id) ||
    data.findingApprovals?.some(a => a.findingId === f.id)
  );
}

type GroundedSpotSpec = {
  studyUID: string;
  seriesUID: string;
  sopUID?: string;
  frame?: number;
  sliceIndex?: number;
  marker?: { x_pct: number; y_pct: number };
  imagePoint?: { x: number; y: number };
  ww?: number;
  wc?: number;
  zoom?: number;
  pan?: [number, number];
};

function finiteNum(v: unknown): number | undefined {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

function validPan(v: unknown): [number, number] | undefined {
  if (!Array.isArray(v) || v.length !== 2) return undefined;
  const x = finiteNum(v[0]), y = finiteNum(v[1]);
  return x !== undefined && y !== undefined ? [x, y] : undefined;
}

function groundedSpotsForFinding(data: Case, f: Finding): GroundedSpotSpec[] {
  const anchors = Array.isArray(f.anchors) ? f.anchors : [];
  const primaryAnchor: FindingAnchor | undefined =
    anchors.find(a => a?.viewportRole !== "secondary" && a?.viewportRole !== "compare") ?? anchors[0];
  const fallbackStudy = data.studyRefs?.[0]?.studyInstanceUID?.trim() ?? "";
  const studyUID = (
    f.anchor?.studyUID ??
    f.studyInstanceUID ??
    primaryAnchor?.studyInstanceUID ??
    fallbackStudy
  ).trim();
  const seriesUID = (
    f.anchor?.seriesUID ??
    f.seriesInstanceUID ??
    primaryAnchor?.seriesInstanceUID ??
    data.studyRefs?.find(r => r.studyInstanceUID === studyUID)?.seriesInstanceUIDs?.[0] ??
    data.studyRefs?.[0]?.seriesInstanceUIDs?.[0] ??
    ""
  ).trim();
  if (!validUid(studyUID) || !validUid(seriesUID)) return [];

  const ww = finiteNum(f.windowWidth ?? primaryAnchor?.windowWidth ?? f.teachingGuide?.start?.ww);
  const wc = finiteNum(f.windowCenter ?? primaryAnchor?.windowCenter ?? f.teachingGuide?.start?.wc);
  const zoom = finiteNum(primaryAnchor?.zoom ?? f.teachingGuide?.start?.zoom ?? f.track?.start?.zoom);
  const pan = validPan(primaryAnchor?.pan ?? f.teachingGuide?.start?.pan ?? f.track?.start?.pan);
  const marker = f.marker ?? primaryAnchor?.marker;
  const sliceIndex = finiteNum(f.sliceIndex ?? primaryAnchor?.sliceIndex ?? f.teachingGuide?.start?.sliceIndex);
  const sopUID = (f.anchor?.sopUID ?? f.sopInstanceUID ?? primaryAnchor?.sopInstanceUID ?? "").trim() || undefined;
  const frame = finiteNum(f.anchor?.frame ?? f.frameNumber ?? primaryAnchor?.frameNumber);

  const primary: GroundedSpotSpec = {
    studyUID,
    seriesUID,
    ...(sopUID ? { sopUID } : {}),
    ...(frame != null && Number.isInteger(frame) && frame >= 1 ? { frame } : {}),
    ...(sliceIndex != null ? { sliceIndex } : {}),
    ...(marker && unit(marker.x_pct) && unit(marker.y_pct) ? { marker: { x_pct: marker.x_pct, y_pct: marker.y_pct } } : {}),
    ...(f.imagePoint ?? f.anchor?.imagePoint ? { imagePoint: f.imagePoint ?? f.anchor?.imagePoint } : {}),
    ...(ww != null && ww > 0 && wc != null ? { ww, wc } : {}),
    ...(zoom != null && zoom >= 0.1 && zoom <= 10 ? { zoom } : {}),
    ...(pan ? { pan } : {}),
  };

  const specs: GroundedSpotSpec[] = [primary];
  const seenSeries = new Set([`${studyUID}/${seriesUID}`]);
  for (const a of anchors) {
    if (!a) continue;
    const sStudy = (a.studyInstanceUID ?? studyUID).trim();
    const sSeries = (a.seriesInstanceUID ?? "").trim();
    if (!validUid(sStudy) || !validUid(sSeries)) continue;
    const key = `${sStudy}/${sSeries}`;
    if (seenSeries.has(key)) continue;
    seenSeries.add(key);
    const aWw = finiteNum(a.windowWidth);
    const aWc = finiteNum(a.windowCenter);
    const aZoom = finiteNum(a.zoom);
    const aPan = validPan(a.pan);
    const aSlice = finiteNum(a.sliceIndex);
    const aSop = (a.sopInstanceUID ?? "").trim() || undefined;
    const aFrame = finiteNum(a.frameNumber);
    specs.push({
      studyUID: sStudy,
      seriesUID: sSeries,
      ...(aSop ? { sopUID: aSop } : {}),
      ...(aFrame != null && Number.isInteger(aFrame) && aFrame >= 1 ? { frame: aFrame } : {}),
      ...(aSlice != null ? { sliceIndex: aSlice } : {}),
      ...(a.marker && unit(a.marker.x_pct) && unit(a.marker.y_pct) ? { marker: { x_pct: a.marker.x_pct, y_pct: a.marker.y_pct } } : {}),
      ...(aWw != null && aWw > 0 && aWc != null ? { ww: aWw, wc: aWc } : {}),
      ...(aZoom != null && aZoom >= 0.1 && aZoom <= 10 ? { zoom: aZoom } : {}),
      ...(aPan ? { pan: aPan } : {}),
    });
  }
  return specs;
}

function orientationFromRow(row: MetadataRow | undefined): { normal: [number, number, number]; up: [number, number, number] } | undefined {
  const vals = (row?.["00200037"]?.Value ?? []).map(finiteNum);
  if (vals.length < 6 || vals.some(v => v === undefined)) return undefined;
  const [r0, r1, r2, c0, c1, c2] = vals as number[];
  const n0 = r1 * c2 - r2 * c1;
  const n1 = r2 * c0 - r0 * c2;
  const n2 = r0 * c1 - r1 * c0;
  const nLen = Math.hypot(n0, n1, n2);
  const cLen = Math.hypot(c0, c1, c2);
  if (!Number.isFinite(nLen) || nLen < 1e-6 || !Number.isFinite(cLen) || cLen < 1e-6) return undefined;
  return {
    normal: [n0 / nLen, n1 / nLen, n2 / nLen],
    up: [-c0 / cLen, -c1 / cLen, -c2 / cLen],
  };
}

function dicomVoiFromRow(row: MetadataRow | undefined): { ww: number; wc: number } | undefined {
  const ww = finiteNum(row?.["00281051"]?.Value?.[0]);
  const wc = finiteNum(row?.["00281050"]?.Value?.[0]);
  return ww != null && ww > 0 && wc != null ? { ww, wc } : undefined;
}

/** Only explicitly named image geometry is eligible; legacy guide indices cannot supply identity. */
export function namedAnnotation(raw: unknown, target: ToolFrame): RecordedAnnotation | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  // M5+ annotations retain original image pixels, rather than legacy normalized handles.
  if (a.resolvedAnchor) {
    const r = a.resolvedAnchor as ResolvedAnchor, s = r.snapshot, dims = r.dimensions;
    const points = r.imagePoints ?? (r.imagePoint ? [r.imagePoint] : []);
    if (r.anchorStatus !== 'resolved' || !s || !validSnapshot(s) || ['studyUID', 'seriesUID', 'sopUID', 'frame'].some(k => s[k as keyof typeof s] !== target[k as keyof ToolFrame]) ||
        !dims || dims.length !== 2 || !dims.every(n => Number.isInteger(n) && n > 1) || !points.length) return null;
    const handles: [number, number][] = points.map(p => [p.x / (dims[0] - 1), p.y / (dims[1] - 1)]);
    if (!handles.every(pair) || !['Length', 'EllipticalROI', 'RectangleROI', 'Probe', 'ArrowAnnotate', 'Angle', 'Bidirectional'].includes(String(a.tool))) return null;
    return { shape: a.tool === 'ArrowAnnotate' ? 'arrow' : 'circle', from: handles[0], to: handles.at(-1)!, handles, tool: String(a.tool) };
  }
  if (["studyUID", "seriesUID", "sopUID", "frame"].some(k => a[k] !== target[k as keyof ToolFrame])) return null;
  if (!["circle", "arrow"].includes(String(a.shape)) || !pair(a.from) || !pair(a.to)) return null;
  if (a.handles !== undefined && (!Array.isArray(a.handles) || !a.handles.length || !a.handles.every(pair))) return null;
  if (a.tool !== undefined && !["Length", "EllipticalROI", "RectangleROI", "Probe", "ArrowAnnotate", "Angle"].includes(String(a.tool))) return null;
  return { shape: a.shape as RecordedAnnotation["shape"], from: a.from, to: a.to,
    ...(a.handles ? { handles: a.handles as [number, number][] } : {}), ...(a.tool ? { tool: a.tool as string } : {}) };
}

export async function loadApprovedToolContext(
  data: Case,
  read = readFindingMetadata,
  current: () => Promise<Case | null> = async () => data,
): Promise<ApprovedToolContext> {
  const context = emptyToolContext();
  if (data.status !== "published") return context;
  type LoadedSeries = {
    inventory: ReturnType<typeof inventoryFromMetadata>;
    raw: MetadataRow[];
    grounded?: boolean;
  };
  const inventories = new Map<string, LoadedSeries | null>();
  const toFetch = new Map<string, { studyUID: string; seriesUID: string; sopUID: string; frame: number; grounded: boolean }>();

  for (const f of data.findings) {
    if (isVersionedWorkflow(data, f)) {
      if (!f.anchor || !f.currentVersion || f.currentVersion !== f.approvedVersion) continue;
      const key = JSON.stringify([f.anchor.studyUID, f.anchor.seriesUID]);
      if (!toFetch.has(key)) {
        toFetch.set(key, { studyUID: f.anchor.studyUID, seriesUID: f.anchor.seriesUID, sopUID: f.anchor.sopUID, frame: f.anchor.frame, grounded: false });
      }
    } else {
      for (const spot of groundedSpotsForFinding(data, f)) {
        const key = JSON.stringify([spot.studyUID, spot.seriesUID]);
        if (!toFetch.has(key)) {
          toFetch.set(key, { studyUID: spot.studyUID, seriesUID: spot.seriesUID, sopUID: spot.sopUID ?? "", frame: spot.frame ?? 1, grounded: true });
        }
      }
    }
  }

  await Promise.all(
    [...toFetch.entries()].map(async ([key, req]) => {
      try {
        const probe = { studyUID: req.studyUID, seriesUID: req.seriesUID, sopUID: req.sopUID, frame: req.frame, view: {} };
        const raw = await read(probe);
        if (req.grounded) {
          const safeRows = safeGroundedMetadataRows(raw);
          const orderedRows = orderStackDatasets(safeRows);
          inventories.set(key, { inventory: inventoryFromMetadata(probe, orderedRows), raw: orderedRows, grounded: true });
        } else {
          inventories.set(key, { inventory: inventoryFromMetadata(probe, raw), raw: raw as MetadataRow[], grounded: false });
        }
      } catch {
        inventories.set(key, null); // Unavailable/dirty metadata grants no tool authority.
      }
    })
  );

  // Metadata I/O can be slow. Re-read the org-scoped case so an intervening edit or
  // revocation cannot authorize an old ID. New series wait for the next catalog load.
  const latest = await current();
  if (!latest || latest.caseId !== data.caseId || latest.orgId !== data.orgId || latest.status !== "published") return context;

  for (const f of latest.findings) {
    if (isVersionedWorkflow(latest, f)) {
      if (!f.anchor) continue;
      const key = JSON.stringify([f.anchor.studyUID, f.anchor.seriesUID]);
      const source = inventories.get(key);
      if (!source || source.grounded) continue;
      const approved = approvedFinding(latest, f, source.inventory);
      if (!approved?.anchor) continue;
      const { studyUID, seriesUID, sopUID, frame } = approved.anchor;
      const target = { studyUID, seriesUID, sopUID, frame };
      if (!context.series.some(s => s.studyUID === studyUID && s.seriesUID === seriesUID)) {
        const frames = source.inventory.instances.flatMap(i => Array.from({ length: i.frames }, (_, n) => ({ studyUID, seriesUID, sopUID: i.sopUID, frame: n + 1 })));
        context.series.push({ studyUID, seriesUID, frameCount: frames.length, frames });
      }
      const version = latest.findingVersions!.find(v => v.findingId === f.id && v.version === f.currentVersion)!;
      const id = `${encodeURIComponent(data.caseId)}/${encodeURIComponent(f.id)}/v${version.version}/${version.contentHash}/anchor`;
      const row = source.raw.find(row => row["00080018"]?.Value?.[0] === sopUID);
      const rows = Number(row?.["00280010"]?.Value?.[0]);
      const columns = Number(row?.["00280011"]?.Value?.[0]);
      let point: { x: number; y: number; space?: "image" | "viewport" } | undefined;
      if (approved.anchor.imagePoint) {
        const p = approved.anchor.imagePoint;
        if (Number.isInteger(rows) && rows > 1 && Number.isInteger(columns) && columns > 1 && Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.x <= columns - 1 && p.y >= 0 && p.y <= rows - 1) point = { x: p.x / (columns - 1), y: p.y / (rows - 1), space: "image" };
      } else if (unit(approved.marker?.x_pct) && unit(approved.marker?.y_pct)) point = { x: approved.marker.x_pct, y: approved.marker.y_pct };
      context.anchors.push({ id, findingId: f.id, target, ...(point ? { point } : {}) });
      for (const [i, raw] of (Array.isArray(approved.annotations) ? approved.annotations : []).entries()) {
        const annotation = namedAnnotation(raw, target);
        if (annotation) context.annotations.push({ id: `${id}/annotation/${i}`, anchorId: id, annotation });
      }
      continue;
    }

    // Published grounded finding (e.g. Codex Vision-annotated cases without a manual approval workflow):
    // dynamically resolve sliceIndex -> SOP/frame + DICOM dimensions/geometry from live series metadata.
    const spots = groundedSpotsForFinding(latest, f);
    if (!spots.length) continue;
    const contentHash = hashContent(findingContent(f));

    for (const [spotIndex, spot] of spots.entries()) {
      const key = JSON.stringify([spot.studyUID, spot.seriesUID]);
      const source = inventories.get(key);
      if (!source) continue;
      const frames = source.inventory.instances.flatMap(i =>
        Array.from({ length: i.frames }, (_, n) => ({
          studyUID: spot.studyUID,
          seriesUID: spot.seriesUID,
          sopUID: i.sopUID,
          frame: n + 1,
        }))
      );
      if (!frames.length) continue;

      let target: ToolFrame | undefined;
      if (spot.sopUID) {
        const wantedFrame = spot.frame ?? 1;
        target = frames.find(fr => fr.sopUID === spot.sopUID && fr.frame === wantedFrame);
      }
      if (!target && spot.sliceIndex != null) {
        const idx = Math.max(0, Math.min(frames.length - 1, Math.round(spot.sliceIndex)));
        target = frames[idx];
      }
      if (!target && (frames.length === 1 || spot.marker || spot.imagePoint)) {
        target = frames[Math.floor((frames.length - 1) / 2)];
      }
      if (!target || !validUid(target.sopUID)) continue;

      if (!context.series.some(s => s.studyUID === spot.studyUID && s.seriesUID === spot.seriesUID)) {
        context.series.push({ studyUID: spot.studyUID, seriesUID: spot.seriesUID, frameCount: frames.length, frames });
      }

      const id = spotIndex === 0
        ? `${encodeURIComponent(latest.caseId)}/${encodeURIComponent(f.id)}/grounded/${contentHash}/anchor`
        : `${encodeURIComponent(latest.caseId)}/${encodeURIComponent(f.id)}/grounded/${contentHash}/anchor/${spotIndex}`;

      const row = source.raw.find(r => r["00080018"]?.Value?.[0] === target!.sopUID);
      const rows = Number(row?.["00280010"]?.Value?.[0]);
      const columns = Number(row?.["00280011"]?.Value?.[0]);
      const hasDims = Number.isInteger(rows) && rows > 1 && Number.isInteger(columns) && columns > 1;
      const dimensions: [number, number] | undefined = hasDims ? [columns, rows] : undefined;

      let point: { x: number; y: number; space?: "image" | "viewport" } | undefined;
      if (spot.imagePoint && hasDims) {
        const p = spot.imagePoint;
        if (Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.x <= columns - 1 && p.y >= 0 && p.y <= rows - 1) {
          point = { x: p.x / (columns - 1), y: p.y / (rows - 1), space: "image" };
        }
      } else if (spot.marker) {
        point = { x: spot.marker.x_pct, y: spot.marker.y_pct, ...(hasDims ? { space: "image" as const } : {}) };
      }

      const grounded: GroundedAnchorEvidence = {
        ...(dimensions ? { dimensions } : {}),
        ...(row ? { geometry: geometryFromDicom(row, target.frame) } : {}),
        ...(dicomVoiFromRow(row) ? { dicomVoi: dicomVoiFromRow(row) } : {}),
        ...(orientationFromRow(row) ? { orientation: orientationFromRow(row) } : {}),
        ...(spot.ww != null && spot.wc != null ? { ww: spot.ww, wc: spot.wc } : {}),
        ...(spot.zoom != null ? { zoom: spot.zoom } : {}),
        ...(spot.pan ? { pan: spot.pan } : {}),
      };

      context.anchors.push({ id, findingId: f.id, target, ...(point ? { point } : {}), grounded });
      if (spotIndex === 0) {
        for (const [i, rawAnn] of (Array.isArray(f.annotations) ? f.annotations : []).entries()) {
          const annotation = namedAnnotation(rawAnn, target);
          if (annotation) context.annotations.push({ id: `${id}/annotation/${i}`, anchorId: id, annotation });
        }
      }
    }
  }
  return context;
}
