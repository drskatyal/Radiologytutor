import "server-only";
import { headers } from "next/headers";
import { getSession, type AppSession } from "../auth";
import { findActiveExam } from "../cases";

function inferCaseIdFromRequestHeaders(h: { get(name: string): string | null }): string | undefined {
  const referer = h.get("referer");
  if (!referer) return undefined;
  try {
    const refUrl = new URL(referer);
    const reqHost = (h.get("x-forwarded-host") ?? h.get("host"))?.split(",")[0]?.trim().toLowerCase();
    if (reqHost && refUrl.host.toLowerCase() !== reqHost) return undefined;
    const match = /^\/(?:case|api\/cases)\/([^/?#]+)/.exec(refUrl.pathname);
    return match?.[1] ? decodeURIComponent(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

export async function hasActiveExam(
  caseId?: string,
  preloadedSession?: AppSession | null
): Promise<boolean> {
  if (caseId !== undefined && !caseId.trim()) return false;
  const session = preloadedSession !== undefined ? preloadedSession : await getSession();
  if (!session) return false;
  let scopedCaseId = caseId?.trim();
  if (scopedCaseId === undefined) {
    try {
      scopedCaseId = inferCaseIdFromRequestHeaders(headers());
    } catch {
      scopedCaseId = undefined;
    }
  }
  return !!(await findActiveExam(session.user.activeOrgId, session.user.id, scopedCaseId));
}
