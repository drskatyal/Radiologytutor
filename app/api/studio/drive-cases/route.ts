// GET /api/studio/drive-cases
//
// Author-only browsable index of the de-identified non-US Google Drive
// teaching archive (.local-data/onepacs-drive-catalog.json). Lets teachers
// search & filter by Modality (CT/MRI/X-Ray — zero ultrasound), Difficulty,
// Collection, and preview each case's de-identified report before importing.

import { NextRequest, NextResponse } from "next/server";
import { activeOrgId, jsonAuthError, requireRole } from "@/lib/auth";
import { listCasesForOrg } from "@/lib/cases";
import { loadDriveCatalog } from "@/lib/onepacsIngest";
import { normalizeOnePacsSystem } from "@/lib/onepacsTaxonomy";
import { orthancConfigured } from "@/lib/orthanc";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    await requireRole("author");
    const orgId = await activeOrgId();
    const catalog = loadDriveCatalog();
    if (!catalog) {
      return NextResponse.json({
        available: false,
        archiveConfigured: orthancConfigured(),
        total: 0,
        items: [],
        facets: { modalities: [], difficulties: [], collections: [] },
        hint: "Run `npm run drive:index` on the host machine to index your Google Drive teaching bank.",
      });
    }

    const sp = req.nextUrl.searchParams;
    const q = (sp.get("q") ?? "").trim().toLowerCase();
    const modality = (sp.get("modality") ?? "").trim().toUpperCase();
    const difficulty = (sp.get("difficulty") ?? "").trim().toLowerCase();
    const collection = (sp.get("collection") ?? "").trim();
    const system = (sp.get("system") ?? "").trim();
    const page = Math.max(1, Number(sp.get("page") ?? 1) || 1);
    const pageSize = Math.min(60, Math.max(12, Number(sp.get("pageSize") ?? 24) || 24));

    const existingCases = await listCasesForOrg(orgId);
    const importedIds = new Set(existingCases.map((c) => c.caseId));
    const pinnedCountById = new Map(existingCases.map((c) => [c.caseId, c.findings.length]));

    const collectionsSet = new Set<string>();
    const countsByModality: Record<string, number> = { CT: 0, MR: 0, CR: 0 };
    const countsByDifficulty: Record<string, number> = { beginner: 0, intermediate: 0, advanced: 0 };

    for (const c of catalog.cases) {
      collectionsSet.add(c.collectionLabel);
      if (c.modality in countsByModality) countsByModality[c.modality] += 1;
      if (c.difficulty in countsByDifficulty) countsByDifficulty[c.difficulty] += 1;
    }

    const filtered = catalog.cases.filter((c) => {
      if (modality && c.modality !== modality) return false;
      if (difficulty && c.difficulty !== difficulty) return false;
      if (collection && c.collectionLabel !== collection && c.collection !== collection) return false;
      if (system) {
        const sys = normalizeOnePacsSystem(c.subspecialty, c.diagnosis, c.studyDescription);
        if (sys !== system) return false;
      }
      if (q) {
        const hay = `${c.diagnosis} ${c.subspecialty} ${c.collectionLabel} ${c.pathologyCategory} ${c.clinicalHistory} ${c.impression}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const start = (page - 1) * pageSize;
    const slice = filtered.slice(start, start + pageSize).map((c) => ({
      id: c.id,
      diagnosis: c.diagnosis,
      modality: c.modality,
      difficulty: c.difficulty,
      system: normalizeOnePacsSystem(c.subspecialty, c.diagnosis, c.studyDescription),
      subspecialty: c.subspecialty,
      collection: c.collection,
      collectionLabel: c.collectionLabel,
      pathologyCategory: c.pathologyCategory,
      age: c.age,
      sex: c.sex,
      dicomFileCount: c.dicomFileCount,
      hasFullReport: c.hasFullReport,
      clinicalHistory: c.clinicalHistory,
      impression: c.impression,
      rawReportPreview: c.rawReport.slice(0, 1400),
      imported: importedIds.has(c.id),
      pinnedFindings: pinnedCountById.get(c.id) ?? 0,
    }));

    return NextResponse.json({
      available: true,
      archiveConfigured: orthancConfigured(),
      generatedAt: catalog.generatedAt,
      totalInDrive: catalog.totalCases,
      total: filtered.length,
      importedTotal: existingCases.filter((c) => c.caseId.startsWith("op-")).length,
      page,
      pageSize,
      items: slice,
      facets: {
        modalities: countsByModality,
        difficulties: countsByDifficulty,
        collections: Array.from(collectionsSet).sort(),
      },
    });
  } catch (err) {
    const denied = jsonAuthError(err);
    if (denied) return denied;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load Drive catalog." },
      { status: 500 }
    );
  }
}
