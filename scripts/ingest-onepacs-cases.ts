#!/usr/bin/env tsx
// ============================================================================
// scripts/ingest-onepacs-cases.ts
//
// De-identify, upload DICOMs, and import non-US OnePacs positive teaching cases
// (with their full de-identified radiology reports) into FlowRad Learn.
//
// Usage examples:
//   # Curated balanced starter batch (CT + MRI + X-Ray across Easy/Medium/Hard + Rare 25 + Lines & Tubes + Variants)
//   npx tsx scripts/ingest-onepacs-cases.ts --starter --target local --organize
//
//   # Ingest specific modality / difficulty / collection
//   npx tsx scripts/ingest-onepacs-cases.ts --modality CT --difficulty beginner --limit 25 --target local --organize
//
//   # Ingest directly to GCP Cloud Healthcare DICOM store (radlearn-dicom)
//   npx tsx scripts/ingest-onepacs-cases.ts --starter --target healthcare --organize
//
//   # Ingest ALL 2,584 non-US positive cases in Drive (resumable; skips already-ingested cases unless --force)
//   npx tsx scripts/ingest-onepacs-cases.ts --all --target local --organize
// ============================================================================

import {
  DEFAULT_CATALOG_PATH,
  DEFAULT_DRIVE_ROOT,
  ingestOnePacsCase,
  loadDriveCatalog,
  organizeCurriculumAndPracticeTests,
  type DicomUploadTarget,
  type DriveCatalogCase,
} from "../lib/onepacsIngest";
import { normalizeOnePacsSystem } from "../lib/onepacsTaxonomy";

function argVal(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

/**
 * Pick a high-yield, balanced starter cohort (~18 real cases, ZERO ultrasound)
 * spanning CT, MRI, and X-Ray × Beginner/Intermediate/Advanced × major systems
 * + Rare 25 + Lines & Tubes + Anatomical Variants, preferring reasonable slice
 * counts (1–180) so initial upload is fast and every case opens instantaneously.
 */
function pickStarterCohort(all: DriveCatalogCase[]): DriveCatalogCase[] {
  const picked: DriveCatalogCase[] = [];
  const usedIds = new Set<string>();
  const usedDx = new Set<string>();

  const pickOne = (pred: (c: DriveCatalogCase) => boolean) => {
    const candidates = all
      .filter((c) => !usedIds.has(c.id) && !usedDx.has(c.diagnosis.toLowerCase()) && pred(c))
      .sort((a, b) => {
        // Prefer cases with full reports and practical slice counts (20..220 for CT/MR, 1..10 for XR)
        const aGoodSize = a.modality === "CR" ? a.dicomFileCount <= 12 : a.dicomFileCount >= 12 && a.dicomFileCount <= 260;
        const bGoodSize = b.modality === "CR" ? b.dicomFileCount <= 12 : b.dicomFileCount >= 12 && b.dicomFileCount <= 260;
        if (aGoodSize !== bGoodSize) return aGoodSize ? -1 : 1;
        return (a.dicomFileCount || 9999) - (b.dicomFileCount || 9999);
      });
    const best = candidates[0];
    if (best) {
      picked.push(best);
      usedIds.add(best.id);
      usedDx.add(best.diagnosis.toLowerCase());
    }
  };

  // CT across Chest, Abdominal, Neuro, MSK (Beginner, Intermediate, Advanced)
  pickOne((c) => c.modality === "CT" && c.difficulty === "beginner" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "Chest");
  pickOne((c) => c.modality === "CT" && c.difficulty === "beginner" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "Abdominal");
  pickOne((c) => c.modality === "CT" && c.difficulty === "beginner" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "Neuro");
  pickOne((c) => c.modality === "CT" && c.difficulty === "intermediate" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "Chest");
  pickOne((c) => c.modality === "CT" && c.difficulty === "intermediate" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "Abdominal");
  pickOne((c) => c.modality === "CT" && c.difficulty === "advanced" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "Neuro");

  // MRI across Neuro, MSK, Abdominal, GU (Beginner, Intermediate, Advanced)
  pickOne((c) => c.modality === "MR" && c.difficulty === "beginner" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "Neuro");
  pickOne((c) => c.modality === "MR" && c.difficulty === "beginner" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "MSK");
  pickOne((c) => c.modality === "MR" && c.difficulty === "intermediate" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "Abdominal");
  pickOne((c) => c.modality === "MR" && c.difficulty === "intermediate" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "GU");
  pickOne((c) => c.modality === "MR" && c.difficulty === "advanced" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "MSK");

  // X-Ray across Chest, Trauma/MSK, Abdomen (Beginner, Intermediate, Advanced)
  pickOne((c) => c.modality === "CR" && c.difficulty === "beginner" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "Chest");
  pickOne((c) => c.modality === "CR" && c.difficulty === "intermediate" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "MSK");
  pickOne((c) => c.modality === "CR" && normalizeOnePacsSystem(c.subspecialty, c.diagnosis) === "Abdominal");

  // Specialty collections: Rare 25 Quiz, Lines & Tubes, Anatomical Variants
  pickOne((c) => c.collection === "Rare_25_Quiz_Lecture" && c.modality === "MR");
  pickOne((c) => c.collection === "Rare_25_Quiz_Lecture" && c.modality === "CT");
  pickOne((c) => c.collection === "Lines_and_Tubes" && c.modality === "CR");
  pickOne((c) => c.collection === "Anatomical_Variants" && c.modality === "CT");

  return picked;
}

async function main() {
  const args = process.argv.slice(2);
  const targetKind = (argVal(args, "--target") ?? "local").toLowerCase();
  const orgId = argVal(args, "--org") ?? process.env.INGEST_ORG_ID ?? "org_demo";
  const authorId = argVal(args, "--author");
  const starter = hasFlag(args, "--starter");
  const allFlag = hasFlag(args, "--all");
  const organize = hasFlag(args, "--organize") || starter;
  const publish = hasFlag(args, "--publish");
  const modalityFilter = argVal(args, "--modality")?.toUpperCase();
  const difficultyFilter = argVal(args, "--difficulty")?.toLowerCase();
  const collectionFilter = argVal(args, "--collection");
  const caseIdFilter = argVal(args, "--case");
  const limit = Number(argVal(args, "--limit") ?? (allFlag ? 0 : 10));
  const maxSlicesPerSeries = Number(argVal(args, "--max-slices") ?? 48);
  const maxSeriesPerStudy = Number(argVal(args, "--max-series") ?? 1);

  const catalog = loadDriveCatalog(DEFAULT_CATALOG_PATH);
  if (!catalog) {
    console.error(
      `Catalog not found at ${DEFAULT_CATALOG_PATH}. Run "python scripts/index-onepacs-drive.py" first.`
    );
    process.exit(1);
  }

  let selected: DriveCatalogCase[] = [];
  if (caseIdFilter) {
    selected = catalog.cases.filter((c) => c.id === caseIdFilter);
  } else if (starter) {
    selected = pickStarterCohort(catalog.cases);
  } else {
    selected = catalog.cases.filter((c) => {
      if (modalityFilter && c.modality.toUpperCase() !== modalityFilter) return false;
      if (difficultyFilter && c.difficulty.toLowerCase() !== difficultyFilter) return false;
      if (
        collectionFilter &&
        !c.collection.toLowerCase().includes(collectionFilter.toLowerCase()) &&
        !c.collectionLabel.toLowerCase().includes(collectionFilter.toLowerCase())
      ) {
        return false;
      }
      return true;
    });
    if (limit > 0) selected = selected.slice(0, limit);
  }

  const target: DicomUploadTarget =
    targetKind === "healthcare"
      ? {
          kind: "healthcare",
          healthcareDicomwebUrl: process.env.HEALTHCARE_DICOMWEB_URL,
        }
      : {
          kind: "orthanc",
          orthancUrl: process.env.ORTHANC_URL ?? "http://127.0.0.1:8042",
          orthancUser: process.env.ORTHANC_USER ?? "flowrad",
          orthancPassword: process.env.ORTHANC_PASSWORD ?? "flowrad",
        };

  console.log(
    `[ingest-onepacs] target=${target.kind} org=${orgId} selected=${selected.length} cases (maxSeries=${maxSeriesPerStudy}, maxSlices=${maxSlicesPerSeries}, status=${publish ? "published" : "draft"})`
  );

  let ok = 0;
  let failed = 0;
  for (let i = 0; i < selected.length; i++) {
    const item = selected[i];
    const tag = `[${i + 1}/${selected.length}] ${item.modality} | ${item.difficulty} | ${item.diagnosis}`;
    try {
      const res = await ingestOnePacsCase(item, {
        orgId,
        authorId,
        driveRoot: DEFAULT_DRIVE_ROOT,
        target,
        maxSlicesPerSeries,
        maxSeriesPerStudy,
        status: publish ? "published" : "draft",
      });
      ok += 1;
      console.log(
        `  OK ${tag} -> ${res.caseId} (${res.uploadedSlices} slices, ${res.parsedFindingsCount} report findings ready to pin)`
      );
    } catch (err) {
      failed += 1;
      console.error(`  FAIL ${tag}: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    }
  }

  if (organize) {
    const orgRes = await organizeCurriculumAndPracticeTests(orgId, authorId);
    console.log(
      `[ingest-onepacs] organized curriculum -> ${orgRes.coursesUpserted} courses, ${orgRes.playlistsUpserted} modality playlists, ${orgRes.assessmentsUpserted} graded practice tests.`
    );
  }

  console.log(`[ingest-onepacs] complete: ok=${ok}, failed=${failed}`);
  if (ok === 0 && selected.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
