// Platform directory — every teacher, org, case, and learner.
//
//   GET    /api/admin/platform  -> cross-org directory + author verification queue
//   POST   /api/admin/platform  -> grant platform super_admin to an existing email
//   PATCH  /api/admin/platform  -> verify/reject an author profile across orgs
//
// Org admins do not pass requirePlatformSuperAdmin, so they cannot read another
// teacher's drafts through this route. There is no public sign-up role for it.

import { NextRequest, NextResponse } from "next/server";
import { jsonAuthError, requirePlatformSuperAdmin } from "@/lib/auth";
import {
  AccountNotFoundError,
  DEFAULT_ORG_ID,
  getPlatformDirectory,
  grantPlatformAdminByEmail,
  listAuthors,
  updateAuthor,
} from "@/lib/cases";
import { isPlaceholderAuthor } from "@/lib/catalogPlaceholders";
import type { AuthorProfile } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_VERIFICATIONS: AuthorProfile["verification"][] = [
  "pending",
  "unverified",
  "rejected",
  "verified",
];

const VERIFICATION_SORT_RANK: Record<AuthorProfile["verification"], number> = {
  pending: 0,
  unverified: 1,
  rejected: 2,
  verified: 3,
};

export async function GET() {
  try {
    await requirePlatformSuperAdmin();
    const directory = await getPlatformDirectory();
    const orgNames = new Map<string, string>();
    const orgIds = new Set<string>([DEFAULT_ORG_ID]);
    for (const row of directory.teachers) {
      orgIds.add(row.orgId);
      orgNames.set(row.orgId, row.orgName);
    }
    for (const row of directory.members) {
      orgIds.add(row.orgId);
      orgNames.set(row.orgId, row.orgName);
    }
    for (const row of directory.cases) {
      orgIds.add(row.orgId);
      orgNames.set(row.orgId, row.orgName);
    }
    const perOrgAuthors = await Promise.all([...orgIds].map((orgId) => listAuthors(orgId)));
    const authors = perOrgAuthors
      .flat()
      .filter((author) => !isPlaceholderAuthor(author))
      .map((author) => ({
        ...author,
        orgName: orgNames.get(author.orgId) ?? author.orgId,
      }))
      .sort((a, b) => {
        const ra = VERIFICATION_SORT_RANK[a.verification ?? "unverified"];
        const rb = VERIFICATION_SORT_RANK[b.verification ?? "unverified"];
        if (ra !== rb) return ra - rb;
        return a.name.localeCompare(b.name);
      });
    return NextResponse.json({ ...directory, authors });
  } catch (err) {
    const denied = jsonAuthError(err);
    if (denied) return denied;
    throw err;
  }
}

export async function PATCH(req: NextRequest) {
  try {
    await requirePlatformSuperAdmin();
    const body = (await req.json().catch(() => null)) as {
      orgId?: unknown;
      authorId?: unknown;
      verification?: unknown;
    } | null;
    const orgId = typeof body?.orgId === "string" ? body.orgId.trim() : "";
    const authorId = typeof body?.authorId === "string" ? body.authorId.trim() : "";
    const verification =
      typeof body?.verification === "string"
        ? (body.verification as AuthorProfile["verification"])
        : null;
    if (!orgId || !authorId) {
      return NextResponse.json(
        { error: "orgId and authorId are required" },
        { status: 400 }
      );
    }
    if (!verification || !ALLOWED_VERIFICATIONS.includes(verification)) {
      return NextResponse.json(
        { error: "Invalid verification status" },
        { status: 400 }
      );
    }
    const updated = await updateAuthor(orgId, authorId, { verification });
    if (!updated) {
      return NextResponse.json({ error: "Author not found" }, { status: 404 });
    }
    return NextResponse.json({ author: updated });
  } catch (err) {
    const denied = jsonAuthError(err);
    if (denied) return denied;
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await requirePlatformSuperAdmin();
    const body = (await req.json().catch(() => null)) as { email?: unknown } | null;
    const email = typeof body?.email === "string" ? body.email : "";
    if (!email.trim()) {
      return NextResponse.json({ error: "email is required" }, { status: 400 });
    }
    const user = await grantPlatformAdminByEmail(email);
    return NextResponse.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name ?? null,
        platformRole: user.platformRole ?? null,
      },
    });
  } catch (err) {
    const denied = jsonAuthError(err);
    if (denied) return denied;
    if (err instanceof AccountNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
