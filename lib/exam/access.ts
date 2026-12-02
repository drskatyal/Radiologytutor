import "server-only";
import { getSession, type AppSession } from "../auth";
import { findActiveExam } from "../cases";
export async function hasActiveExam(
  caseId?: string,
  preloadedSession?: AppSession | null
): Promise<boolean> {
  const session = preloadedSession !== undefined ? preloadedSession : await getSession();
  return !!session && !!(await findActiveExam(session.user.activeOrgId, session.user.id, caseId));
}
