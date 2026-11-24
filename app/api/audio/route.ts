// POST /api/audio — store a narration clip captured during record → replay.
//
// Body:  { base64: string, mimeType?: string }
// Reply: { id, url, mimeType, bytes }     (200)
//        { error: string }                 (4xx/5xx)
//
// The clip is persisted via the storage seam (lib/audioStore) — R2 when
// configured, DATA_DIR otherwise. The returned same-origin `url`
// (/api/audio/<id>) is what we save on the finding's track.

import { NextRequest, NextResponse } from "next/server";
import { putAudio } from "@/lib/audioStore";
import { jsonAuthError, requireRole } from "@/lib/auth";
import { getCaseForOrg } from "@/lib/cases";

export const runtime = "nodejs";

// Recordings can be a few MB of base64 — lift the default body cap.
export const maxDuration = 30;

export async function POST(req: NextRequest) {
  try {
    const user = await requireRole("author");
    let body: { base64?: unknown; mimeType?: unknown; caseId?: unknown };
    try {
      body = (await req.json()) as { base64?: unknown; mimeType?: unknown; caseId?: unknown };
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    if (typeof body.base64 !== "string" || !body.base64) {
      return NextResponse.json({ error: "base64 is required" }, { status: 400 });
    }
    let caseId: string | undefined;
    if (typeof body.caseId === "string" && body.caseId.trim()) {
      const candidate = body.caseId.trim();
      const existing = await getCaseForOrg(user.activeOrgId, candidate);
      if (!existing) {
        return NextResponse.json({ error: "Case not found in active org" }, { status: 404 });
      }
      caseId = existing.caseId;
    }
    const stored = await putAudio(
      body.base64,
      typeof body.mimeType === "string" ? body.mimeType : "audio/webm",
      { orgId: user.activeOrgId, caseId, createdBy: user.id }
    );
    return NextResponse.json(stored);
  } catch (err) {
    const authErr = jsonAuthError(err);
    if (authErr) return authErr;
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
