// POST /api/studio/drive-cases/import
//
// Author-only endpoint: takes 1+ selected non-US Google Drive case IDs,
// strips scanned paperwork/handwritten sheets/dose reports/US, de-identifies
// every DICOM slice & full report, uploads to the configured imaging archive,
// creates the Case ready for Studio Report & Pin, and updates Courses & Practice Tests.

import { NextRequest, NextResponse } from "next/server";
import { activeOrgId, jsonAuthError, requireRole } from "@/lib/auth";
import { imagingBackend, orthancConfigured } from "@/lib/orthanc";
import {
  DEFAULT_DRIVE_ROOT,
  ingestOnePacsCase,
  loadDriveCatalog,
  organizeCurriculumAndPracticeTests,
  type DicomUploadTarget,
  type IngestOnePacsResult,
} from "@/lib/onepacsIngest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const user = await requireRole("author");
    const orgId = await activeOrgId();
    if (!orthancConfigured()) {
      return NextResponse.json(
        {
          error:
            "Imaging archive is not connected yet. Start `npm run dicom:local` (with ORTHANC_URL=http://127.0.0.1:8042) or configure Cloud Healthcare DICOMweb.",
        },
        { status: 503 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as {
      caseIds?: string[];
      maxSlicesPerSeries?: number;
      maxSeriesPerStudy?: number;
      organize?: boolean;
    };
    const ids = Array.isArray(body.caseIds)
      ? body.caseIds.map((x) => String(x).trim()).filter(Boolean).slice(0, 12)
      : [];

    if (ids.length === 0) {
      return NextResponse.json({ error: "Select at least one case to import." }, { status: 400 });
    }

    const catalog = loadDriveCatalog();
    if (!catalog) {
      return NextResponse.json(
        { error: "Drive catalog not indexed yet. Run `npm run drive:index` first." },
        { status: 404 }
      );
    }

    const byId = new Map(catalog.cases.map((c) => [c.id, c]));
    const backend = imagingBackend();
    const target: DicomUploadTarget =
      backend === "healthcare"
        ? { kind: "healthcare", healthcareDicomwebUrl: process.env.HEALTHCARE_DICOMWEB_URL }
        : {
            kind: "orthanc",
            orthancUrl: process.env.ORTHANC_URL,
            orthancUser: process.env.ORTHANC_USER,
            orthancPassword: process.env.ORTHANC_PASSWORD,
          };

    const imported: IngestOnePacsResult[] = [];
    const failed: Array<{ id: string; error: string }> = [];

    for (const id of ids) {
      const item = byId.get(id);
      if (!item) {
        failed.push({ id, error: "Not found in Drive catalog." });
        continue;
      }
      try {
        const res = await ingestOnePacsCase(item, {
          orgId,
          authorId: user.id,
          driveRoot: DEFAULT_DRIVE_ROOT,
          target,
          maxSlicesPerSeries: Math.min(120, Math.max(10, Number(body.maxSlicesPerSeries) || 40)),
          maxSeriesPerStudy: Math.min(3, Math.max(1, Number(body.maxSeriesPerStudy) || 1)),
          status: "draft",
        });
        imported.push(res);
      } catch (err) {
        failed.push({
          id,
          error: err instanceof Error ? err.message : "Failed to import case.",
        });
      }
    }

    let organized = null;
    if (imported.length > 0 && body.organize !== false) {
      organized = await organizeCurriculumAndPracticeTests(orgId, user.id);
    }

    return NextResponse.json({
      imported,
      failed,
      organized,
    });
  } catch (err) {
    const denied = jsonAuthError(err);
    if (denied) return denied;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Import failed." },
      { status: 500 }
    );
  }
}
