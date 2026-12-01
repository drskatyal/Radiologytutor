// POST /api/cases/[caseId]/report-grounding
//
// Atomic batch persistence for the Report-First Interactive Grounder:
//   1. Saves source report & case-level voice/typed context on the Case.
//   2. Upserts every manually pinned Finding (with multi-spot anchors,
//      WW/WL, zoom, pan, layout, and per-finding context).
//   3. Preserves exact author card order and auto-approves each manually
//      grounded finding when eligible.
//   4. Materializes and stores `liveTeachingPack` so the AI tutor, Guided
//      Walkthrough, and Viva Exam immediately teach from the verified map.

import { NextRequest, NextResponse } from "next/server";
import { jsonAuthError, requireRole } from "@/lib/auth";
import {
  approve,
  createFinding,
  getCaseForOrg,
  reorderFindingsScoped,
  updateCaseForOrg,
  updateFindingScoped,
} from "@/lib/cases";
import { resolveLiveTeachingPack } from "@/lib/liveTeachingPack";
import type { Finding } from "@/lib/types";

export const runtime = "nodejs";

interface ReportGroundingBody {
  rawReport?: string;
  caseContextNote?: string;
  clinicalHistory?: string;
  technique?: string;
  primaryDiagnosis?: string;
  findings?: Array<Partial<Finding>>;
  autoApprove?: boolean;
}

function cleanOptionalText(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed || undefined;
}

export async function POST(
  req: NextRequest,
  { params }: { params: { caseId: string } }
) {
  try {
    const user = await requireRole("author");
    const orgId = user.activeOrgId;
    const caseId = params.caseId;

    const existing = await getCaseForOrg(orgId, caseId);
    if (!existing) {
      return NextResponse.json({ error: "Case not found." }, { status: 404 });
    }

    const body = (await req.json()) as ReportGroundingBody;
    const incomingFindings = Array.isArray(body.findings) ? body.findings : [];

    // 1. Save case-level report and spoken/typed context fields.
    const casePatch: Record<string, unknown> = {};
    if ("rawReport" in body) casePatch.rawReport = cleanOptionalText(body.rawReport);
    if ("caseContextNote" in body) {
      const note = cleanOptionalText(body.caseContextNote);
      casePatch.caseContextNote = note;
      if (note && !existing.discussion) {
        casePatch.discussion = note;
      }
    }
    if ("clinicalHistory" in body && cleanOptionalText(body.clinicalHistory)) {
      casePatch.clinicalHistory = cleanOptionalText(body.clinicalHistory);
    }
    if ("technique" in body && cleanOptionalText(body.technique)) {
      casePatch.technique = cleanOptionalText(body.technique);
    }
    if ("primaryDiagnosis" in body && cleanOptionalText(body.primaryDiagnosis)) {
      casePatch.primaryDiagnosis = cleanOptionalText(body.primaryDiagnosis);
    }

    let latest = existing;
    if (Object.keys(casePatch).length > 0) {
      const patched = await updateCaseForOrg(orgId, caseId, casePatch);
      if (patched) latest = patched;
    }

    // 2. Upsert each manually grounded finding.
    const savedIds: string[] = [];
    for (let idx = 0; idx < incomingFindings.length; idx++) {
      const item = incomingFindings[idx];
      if (!item || !item.state || !item.marker) continue;

      const order = idx + 1;
      const existingMatch = item.id
        ? latest.findings.find((f) => f.id === item.id)
        : undefined;

      if (existingMatch) {
        latest = await updateFindingScoped(
          orgId,
          caseId,
          existingMatch.id,
          {
            label: item.label || existingMatch.label,
            description: item.description ?? existingMatch.description,
            teachingPoints: item.teachingPoints ?? existingMatch.teachingPoints,
            landmark: item.landmark,
            state: item.state,
            marker: item.marker,
            track: item.track,
            teachingGuide: item.teachingGuide,
            durationMs: item.durationMs,
            studyInstanceUID: item.studyInstanceUID,
            seriesInstanceUID: item.seriesInstanceUID,
            sopInstanceUID: item.sopInstanceUID,
            sopInstanceUIDs: item.sopInstanceUIDs,
            sliceIndex: item.sliceIndex,
            frameNumber: item.frameNumber,
            windowWidth: item.windowWidth,
            windowCenter: item.windowCenter,
            anchors: item.anchors,
            anchor: item.anchor,
            anchorStatus: item.anchorStatus,
            reportGold: item.reportGold,
            reportMustMention: item.reportMustMention,
            role: item.role,
            authorContext: item.authorContext,
            order,
          },
          user.id
        );
        savedIds.push(existingMatch.id);
      } else {
        const findingId =
          item.id || `f${Date.now().toString(36)}${idx.toString(36)}`;
        const finding: Finding = {
          id: findingId,
          label: item.label || "Untitled finding",
          description: item.description || "",
          teachingPoints: item.teachingPoints || [],
          landmark: item.landmark?.trim() || undefined,
          state: item.state,
          marker: item.marker,
          keyframes: item.keyframes,
          track: item.track,
          durationMs: item.durationMs,
          teachingGuide: item.teachingGuide,
          order,
          studyInstanceUID: item.studyInstanceUID,
          seriesInstanceUID: item.seriesInstanceUID,
          sopInstanceUID: item.sopInstanceUID,
          sopInstanceUIDs: item.sopInstanceUIDs,
          sliceIndex: item.sliceIndex,
          frameNumber: item.frameNumber,
          imagePoint: item.imagePoint,
          anchor: item.anchor,
          anchorStatus: item.anchorStatus,
          windowWidth: item.windowWidth,
          windowCenter: item.windowCenter,
          measurements: item.measurements,
          anchors: item.anchors,
          reportGold: item.reportGold,
          reportMustMention: item.reportMustMention,
          role: item.role,
          authorContext: item.authorContext,
        };
        latest = await createFinding(orgId, caseId, finding, user.id);
        savedIds.push(findingId);
      }
    }

    // 3. Preserve card order when all existing findings are accounted for.
    if (savedIds.length > 0) {
      const remaining = latest.findings
        .map((f) => f.id)
        .filter((id) => !savedIds.includes(id));
      latest = await reorderFindingsScoped(orgId, caseId, [...savedIds, ...remaining]);
    }

    // 4. Auto-approve manually grounded findings when requested (default true).
    let approvedCount = 0;
    const approvalWarnings: string[] = [];
    if (body.autoApprove !== false) {
      for (const findingId of savedIds) {
        const current = latest.findings.find((f) => f.id === findingId);
        if (!current?.currentVersion) continue;
        const ver = latest.findingVersions?.find(
          (v) => v.findingId === findingId && v.version === current.currentVersion
        );
        if (!ver) continue;
        try {
          latest = await approve(
            orgId,
            caseId,
            findingId,
            ver.version,
            ver.contentHash,
            user
          );
          approvedCount += 1;
        } catch (err) {
          approvalWarnings.push(
            `${current.label}: ${err instanceof Error ? err.message : "needs manual review"}`
          );
        }
      }
    }

    // 5. Materialize and persist the deterministic LLM LiveTeachingPack.
    const liveTeachingPack = resolveLiveTeachingPack(latest);
    const withPack = await updateCaseForOrg(orgId, caseId, { liveTeachingPack });
    if (withPack) latest = withPack;

    return NextResponse.json({
      case: latest,
      savedCount: savedIds.length,
      approvedCount,
      approvalWarnings,
      liveTeachingPack,
    });
  } catch (err) {
    const denied = jsonAuthError(err);
    if (denied) return denied;
    const message = err instanceof Error ? err.message : "Failed to save grounded teaching map.";
    const status = Number((err as { status?: number })?.status) || 500;
    return NextResponse.json({ error: message }, { status });
  }
}
