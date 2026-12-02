import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { getMarketplaceCase, approvedCurrent, readExamKey, writeExamKey } from "../cases";
import { readFindingMetadata } from "../findingInventory";
import type { ExamKey } from "./types";
import { ExamError } from "./types";

type MetadataRow = Record<string, { Value?: unknown[] }>;

/** A separate, immutable server document pinned at attempt start. */
export async function snapshotExamKey(orgId: string, caseId: string): Promise<ExamKey> {
  const data = await getMarketplaceCase(orgId, caseId);
  if (!data || data.status !== "published") throw new ExamError("Published case not found", 404);
  const metadataBySeries = new Map<string, Promise<MetadataRow[] | null>>();
  const loadSeriesMetadata = (studyUID: string, seriesUID: string, sopUID: string, frame: number) => {
    const cacheKey = `${studyUID}/${seriesUID}`;
    let pending = metadataBySeries.get(cacheKey);
    if (!pending) {
      pending = readFindingMetadata({ studyUID, seriesUID, sopUID, frame, view: {} })
        .then((raw) => (Array.isArray(raw) ? (raw as MetadataRow[]) : null))
        .catch(() => null);
      metadataBySeries.set(cacheKey, pending);
    }
    return pending;
  };
  const hasVersionedWorkflow = Boolean(
    data.findingApprovals?.length ||
    data.findings.some((f) => f.currentVersion != null || f.approvedVersion != null)
  );
  const approvedFindings = await approvedCurrent(data.orgId, caseId);
  const rubricFindings =
    approvedFindings.length > 0
      ? approvedFindings
      : !hasVersionedWorkflow && data.findings.length > 0
        ? data.findings
        : [];
  const items = await Promise.all(
    rubricFindings.map(async (f) => {
      const primaryAnchor = f.anchors?.find((a) => a.viewportRole !== "secondary" && a.viewportRole !== "compare") ?? f.anchors?.[0];
      const studyUID = f.studyInstanceUID ?? f.anchor?.studyUID ?? primaryAnchor?.studyInstanceUID ?? data.studyRefs?.[0]?.studyInstanceUID;
      const seriesUID = f.seriesInstanceUID ?? f.anchor?.seriesUID ?? primaryAnchor?.seriesInstanceUID ?? data.studyRefs?.[0]?.seriesInstanceUIDs?.[0];
      const sopUID = f.sopInstanceUID ?? f.anchor?.sopUID ?? primaryAnchor?.sopInstanceUID;
      const frame = f.frameNumber ?? f.anchor?.frame ?? primaryAnchor?.frameNumber ?? (sopUID ? 1 : undefined);
      let imagePoint = f.imagePoint ?? f.anchor?.imagePoint ?? f.resolvedAnchor?.imagePoint;
      if (
        !imagePoint &&
        sopUID &&
        frame &&
        studyUID &&
        seriesUID &&
        typeof f.marker?.x_pct === "number" &&
        Number.isFinite(f.marker.x_pct) &&
        f.marker.x_pct >= 0 &&
        f.marker.x_pct <= 1 &&
        typeof f.marker?.y_pct === "number" &&
        Number.isFinite(f.marker.y_pct) &&
        f.marker.y_pct >= 0 &&
        f.marker.y_pct <= 1
      ) {
        const rows = await loadSeriesMetadata(studyUID, seriesUID, sopUID, frame);
        const row = rows?.find((r) => r["00080018"]?.Value?.[0] === sopUID);
        const dimensions = Number(row?.["00280010"]?.Value?.[0]);
        const cols = Number(row?.["00280011"]?.Value?.[0]);
        if (Number.isInteger(dimensions) && dimensions > 1 && Number.isInteger(cols) && cols > 1) {
          imagePoint = {
            x: Math.round(f.marker.x_pct * (cols - 1) * 100) / 100,
            y: Math.round(f.marker.y_pct * (dimensions - 1) * 100) / 100,
          };
        }
      }
      return {
        id: f.id,
        phrases: (f.reportMustMention?.length ? f.reportMustMention : [f.reportGold || f.description]).filter(Boolean),
        tolerancePixels: 5,
        label: f.label,
        description: f.description,
        teachingPoints: f.teachingPoints,
        approvedVersion: f.approvedVersion,
        ...(sopUID && frame && imagePoint ? { point: { sopUID, frame, imagePoint } } : {}),
      };
    })
  );
  const rubricVersion = createHash("sha256").update(JSON.stringify(items)).digest("hex");
  const key: ExamKey = { id: randomUUID(), orgId, caseId, rubricVersion, items, studyRefs: (data.studyRefs ?? []).map(r => ({ studyInstanceUID: r.studyInstanceUID, seriesInstanceUIDs: r.seriesInstanceUIDs ?? [] })) };
  await writeExamKey(key);
  return key;
}
export async function pinnedExamKey(orgId: string, id: string): Promise<ExamKey> {
  const key = await readExamKey(orgId, id);
  if (!key) throw new ExamError("Exam key unavailable", 409);
  return key;
}
