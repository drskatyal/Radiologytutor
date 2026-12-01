import { assertNoPhi } from "@/lib/phiGuard";
import { loadApprovedToolContext } from "@/lib/harness/approvedToolContext";
import { hasActiveExam } from "@/lib/exam/access";
// POST /api/tutor  — CALL 2 of the student voice Q&A flow (CLAUDE.md §2).
//
// Body:  { caseId, mode, messages: {role,text}[], question?, currentFindingId? }
// Reply: { answer: string, action: TeachingViewerAction, actions: TeachingViewerAction[] }
//
// This runs the TEACHING PLAN: given the case + findings context and the
// student's (already-transcribed) question, Gemini returns the spoken answer
// plus an optional viewer action (show_finding / next_in_tour / prev_in_tour /
// set_window / point_to) that the FRONTEND executes to drive our self-hosted viewer.
//
// Transcription is a SEPARATE call (/api/transcribe) — we never merge them.
// `messages` is the prior chat history; `question` is the current turn (when
// omitted, the last user message is used as the question).

import { NextRequest, NextResponse } from "next/server";
import { activeOrgId, jsonAuthError, requireSession } from "@/lib/auth";
import { canAccessOrgResource } from "@/lib/authRoles";
import { geminiConfigured, runTeachingPlan } from "@/lib/gemini";
import { getMarketplaceCase, groundedCase } from "@/lib/cases";
import { formatFindingsContextFromCase, formatSeriesCatalog } from "@/lib/teachingPrompt";
import {
  authoredSeriesAllowlist,
  parseSeriesCatalog,
  promptSeriesCatalog,
} from "@/lib/setSeries";
import { spokenFindingSources } from "@/lib/tutorSpeech";

export const runtime = "nodejs";


interface InMessage {
  role: "user" | "assistant";
  text: string;
  findingId?: string;
}

export async function POST(req: NextRequest) {
  if (await hasActiveExam()) return NextResponse.json({ error: "Use the examination answer endpoint" }, { status: 403 });
  if (!geminiConfigured()) {
    return NextResponse.json(
      { error: "The AI tutor is unavailable — GEMINI_API_KEY is not set." },
      { status: 503 }
    );
  }

  try {
    // The tutor prompt carries the case's full teaching text (diagnosis,
    // findings, teaching points), so this is a content read: it must be
    // authenticated, org-scoped, and draft-gated exactly like GET /api/cases/[id].
    const user = await requireSession();
    const orgId = await activeOrgId();

    const body = await req.json();
    const caseId = String(body.caseId ?? "");
    const mode = (body.mode ?? "guided") as
      | "guided"
      | "socratic"
      | "free"
      | "reporting"
      | "viva";
    const messages = (body.messages ?? []) as InMessage[];
    const currentFindingId = body.currentFindingId
      ? String(body.currentFindingId)
      : undefined;

    let stored = await getMarketplaceCase(orgId, caseId);
    if (!stored) return NextResponse.json({ error: "Case not found" }, { status: 404 });
    // The prompt and its pinned IDs must describe the same revision, including
    // an edit/reapproval that arrived during metadata I/O.
    const approvedTools = await loadApprovedToolContext(stored, undefined, async () => {
      stored = await getMarketplaceCase(orgId, caseId); return stored;
    });
    const data = stored ? await groundedCase(stored) : null;
    if (!data) return NextResponse.json({ error: "Case not found" }, { status: 404 });

    if (data.status !== "published") {
      const canSeeDraft =
        data.orgId === orgId &&
        canAccessOrgResource({
          platformRole: user.platformRole,
          membershipRole: user.membershipRole,
          need: "author",
        });
      if (!canSeeDraft) {
        return NextResponse.json({ error: "Case not found" }, { status: 404 });
      }
    }

    // The question is the explicit `question`, else the last user message.
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const question =
      typeof body.question === "string" && body.question.trim()
        ? String(body.question)
        : (lastUser?.text ?? "");

    // History = the turns before the current question (so we don't duplicate it).
    // findingId keeps the hint ladder on one finding when the chat has several.
    const history = (
      lastUser && messages[messages.length - 1]?.text === question
        ? messages.slice(0, -1)
        : messages
    ).map((turn) => ({
      role: turn.role,
      text: String(turn.text ?? ""),
      findingId: turn.findingId ? String(turn.findingId) : undefined,
    }));

    const effectiveFindings =
      data.findings.length > 0
        ? data.findings
        : (stored?.findings ?? []).map((f) => {
            const anchor = approvedTools.anchors.find((a) => a.findingId === f.id);
            return anchor
              ? {
                  ...f,
                  studyInstanceUID: f.studyInstanceUID || anchor.target.studyUID,
                  seriesInstanceUID: f.seriesInstanceUID || anchor.target.seriesUID,
                  sopInstanceUID: f.sopInstanceUID || anchor.target.sopUID,
                  frameNumber: f.frameNumber ?? anchor.target.frame,
                }
              : f;
          });
    const effectiveCase =
      effectiveFindings === data.findings
        ? data
        : {
            ...data,
            primaryDiagnosis: data.primaryDiagnosis ?? stored?.primaryDiagnosis,
            findings: effectiveFindings,
          };

    const findings = spokenFindingSources(effectiveCase.findings, effectiveCase.primaryDiagnosis);
    const clientSeries = parseSeriesCatalog(body.series);
    const authored = authoredSeriesAllowlist({
      series: [
        ...clientSeries,
        ...approvedTools.series.map((s) => ({ seriesInstanceUID: s.seriesUID })),
      ],
      studyRefs: effectiveCase.studyRefs,
      findings: effectiveCase.findings,
      pack: effectiveCase.liveTeachingPack,
    });
    const seriesEntries = promptSeriesCatalog(clientSeries, authored);
    const seriesAllowlist = seriesEntries.map((entry) => entry.seriesInstanceUID);

    // history excludes the current question. runTeachingPlan turns that into
    // the socratic/viva hint rung for this finding (look, location, mimic, reveal).
    assertNoPhi({ question, history });
    const result = await runTeachingPlan({
      renderConfirmed: true, approvedTools,
      question,
      history,
      caseTitle: effectiveCase.title,
      modality: effectiveCase.modality,
      mode,
      findingsContext: formatFindingsContextFromCase(effectiveCase),
      seriesCatalog: formatSeriesCatalog(seriesEntries),
      seriesAllowlist,
      currentFindingId,
      findings,
    });

    const approvalIds = approvedTools.anchors.map(a => a.id).sort();
    return NextResponse.json({ ...result, approvalIds }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    const authErr = jsonAuthError(err);
    if (authErr) return authErr;
    // Upstream provider errors can echo request detail — log server-side, and
    // hand the client a generic message.
    console.error("[api/tutor]", err);
    return NextResponse.json({ error: "The tutor is unavailable right now." }, { status: 502 });
  }
}
