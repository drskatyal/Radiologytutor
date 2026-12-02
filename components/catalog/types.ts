// Client-side types + fetch wrappers for the catalog (the public library).
// The client talks only to /api/catalog — it never imports lib/cases (§3).

import type { Author, Case, CaseStatus, Course, Playlist, BodySystem, Difficulty } from "@/lib/types";

export type { Author, Case, CaseStatus, Course, Playlist, BodySystem, Difficulty };

/** Lightweight case summary returned by `/library` and `GET /api/catalog`. */
export interface CatalogCaseSummary {
  caseId: string;
  title: string;
  modality: string;
  status?: CaseStatus;
  system?: BodySystem;
  difficulty?: Difficulty;
  specialty?: string;
  authorId?: string;
  tags?: string[];
  updatedAt?: string;
  findingCount: number;
}

export interface CatalogCounts {
  total: number;
  byModality: { CT: number; MR: number; CR: number };
  byDifficulty: { beginner: number; intermediate: number; advanced: number };
  bySystem: { system: BodySystem; count: number }[];
}

export interface CatalogFacets {
  systems: BodySystem[];
  difficulties: Difficulty[];
  modalities: string[];
  specialties: string[];
}

export type CatalogCourseSummary = Course & { caseCount?: number };
export type CatalogPlaylistSummary = Playlist & { caseCount?: number };

export interface CatalogResponse {
  cases: CatalogCaseSummary[];
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
  counts: CatalogCounts;
  facets: CatalogFacets;
  authors: Author[];
  courses: CatalogCourseSummary[];
  playlists: CatalogPlaylistSummary[];
  caseCountByAuthor?: Record<string, number>;
  courseCountByAuthor?: Record<string, number>;
}

export interface CatalogQuery {
  system?: string;
  difficulty?: string;
  modality?: string;
  specialty?: string;
  author?: string;
  q?: string;
  sort?: string;
  page?: number;
  limit?: number;
}

/** Build a URLSearchParams from a catalog query, dropping empty values. */
export function catalogParams(q: CatalogQuery): URLSearchParams {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
  }
  return params;
}

export async function fetchCatalog(q: CatalogQuery): Promise<CatalogResponse> {
  const params = catalogParams(q);
  const res = await fetch(`/api/catalog?${params.toString()}`, { cache: "no-store" });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return res.json();
}
