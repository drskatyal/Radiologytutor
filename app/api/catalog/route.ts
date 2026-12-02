// Public catalog API — paginated, cached case library.
//
//   GET /api/catalog?page=1&limit=24&system=&difficulty=&modality=&specialty=&author=&q=&sort=
//     -> one page of lightweight case summaries + precomputed facet counts +
//        courses/playlists/authors rails.
//
// The client never imports lib/cases directly (§3) — it talks to this route.
// Returns public metadata only (titles, modalities, systems, counts — never
// findings, diagnoses, or exam keys), so it stays fast and always accessible.

import { NextRequest, NextResponse } from "next/server";
import { activeOrgId } from "@/lib/auth";
import { queryCatalogPage, type CatalogFilter } from "@/lib/cases";
import { BODY_SYSTEMS, DIFFICULTIES, type BodySystem, type Difficulty } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function asSystem(v: string | null): BodySystem | undefined {
  return v && (BODY_SYSTEMS as string[]).includes(v) ? (v as BodySystem) : undefined;
}

function asDifficulty(v: string | null): Difficulty | undefined {
  return v && (DIFFICULTIES as string[]).includes(v) ? (v as Difficulty) : undefined;
}

function asSort(v: string | null): CatalogFilter["sort"] {
  return v === "title" || v === "difficulty" || v === "recent" ? v : undefined;
}

function asPositiveInt(v: string | null, fallback: number): number {
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export async function GET(req: NextRequest) {
  const ORG = await activeOrgId();
  const sp = req.nextUrl.searchParams;

  const result = await queryCatalogPage(ORG, {
    status: "published",
    system: asSystem(sp.get("system")),
    difficulty: asDifficulty(sp.get("difficulty")),
    modality: sp.get("modality") || undefined,
    specialty: sp.get("specialty") || undefined,
    authorId: sp.get("author") || undefined,
    q: sp.get("q") || undefined,
    sort: asSort(sp.get("sort")),
    page: asPositiveInt(sp.get("page"), 1),
    limit: Math.min(100, asPositiveInt(sp.get("limit"), 24)),
  });

  return NextResponse.json(result, {
    headers: {
      "Cache-Control": "public, max-age=15, s-maxage=30, stale-while-revalidate=60",
    },
  });
}
