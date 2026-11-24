// Pure-seam audio authorization helper for GET /api/audio/[id] and tests.

import type { AudioMeta } from "./audioStore";
import type { AppSession } from "./auth";
import {
  canAccessOrgResource,
  hasMembershipAccess,
  isPlatformSuperAdmin,
} from "./authRoles";

export interface AudioCaseLookup {
  orgId?: string;
  status: string;
  visibility?: "public" | "org" | "private";
}

export interface AudioShareContext {
  orgId: string;
  caseId: string;
}

export type AudioAuthDecision =
  | { allowed: true; cacheControl: string }
  | { allowed: false; status: 401 | 403 };

async function defaultMarketplaceCaseLookup(
  callerOrgId: string,
  caseId: string
): Promise<AudioCaseLookup | null> {
  const { getMarketplaceCase } = await import("./cases");
  return getMarketplaceCase(callerOrgId, caseId);
}

/**
 * Determine whether a caller (signed-in session and/or valid case-share grant)
 * may read a stored audio clip. Always pairs `Cache-Control: private` so shared
 * proxies/CDNs never cache tenant audio.
 */
export async function evaluateAudioReadAccess(opts: {
  meta: AudioMeta;
  session: AppSession | null;
  share: AudioShareContext | null;
  getCase: (orgId: string, caseId: string) => Promise<AudioCaseLookup | null>;
  getMarketplaceCase?: (callerOrgId: string, caseId: string) => Promise<AudioCaseLookup | null>;
}): Promise<AudioAuthDecision> {
  const { meta, session, share, getCase } = opts;

  const shareMatchesCase = Boolean(
    share &&
      meta.caseId &&
      meta.caseId === share.caseId &&
      (!meta.orgId || meta.orgId === share.orgId)
  );

  if (!session) {
    if (!share) return { allowed: false, status: 401 };
    return shareMatchesCase
      ? { allowed: true, cacheControl: "private, no-store" }
      : { allowed: false, status: 403 };
  }

  const { user, memberships } = session;
  if (isPlatformSuperAdmin(user.platformRole)) {
    return { allowed: true, cacheControl: "private, max-age=3600" };
  }

  // Legacy clips uploaded before ownership metadata was recorded stay author-only
  // unless an explicit matching case share covers them.
  if (!meta.orgId) {
    const isAuthor = canAccessOrgResource({
      platformRole: user.platformRole,
      membershipRole: user.membershipRole,
      need: "author",
    });
    if (isAuthor || shareMatchesCase) {
      return { allowed: true, cacheControl: "private, no-store" };
    }
    return { allowed: false, status: 403 };
  }

  const orgMembership = memberships.find((m) => m.orgId === meta.orgId);
  const roleInClipOrg =
    orgMembership?.role ??
    (user.activeOrgId === meta.orgId ? user.membershipRole : null);

  if (!roleInClipOrg) {
    if (shareMatchesCase) {
      return { allowed: true, cacheControl: "private, no-store" };
    }
    if (meta.caseId) {
      const lookupMarketplace = opts.getMarketplaceCase ?? defaultMarketplaceCaseLookup;
      const mCase = await lookupMarketplace(user.activeOrgId || "org_demo", meta.caseId);
      if (
        mCase &&
        mCase.status === "published" &&
        mCase.visibility !== "org" &&
        mCase.visibility !== "private" &&
        (!mCase.orgId || mCase.orgId === meta.orgId)
      ) {
        return { allowed: true, cacheControl: "private, max-age=3600" };
      }
    }
    return { allowed: false, status: 403 };
  }

  const isOrgAuthor = hasMembershipAccess(roleInClipOrg, "author");

  if (meta.caseId) {
    const c = await getCase(meta.orgId, meta.caseId);
    if (c?.status === "published") {
      return { allowed: true, cacheControl: "private, max-age=3600" };
    }
    if (isOrgAuthor || shareMatchesCase) {
      return { allowed: true, cacheControl: "private, no-store" };
    }
    return { allowed: false, status: 403 };
  }

  if (isOrgAuthor || (meta.createdBy && meta.createdBy === user.id)) {
    return { allowed: true, cacheControl: "private, no-store" };
  }
  return { allowed: false, status: 403 };
}
