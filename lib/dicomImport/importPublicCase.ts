// Import a curated public teaching case: download TCIA DICOM (when needed),
// ingest through the Healthcare/Orthanc facade, persist teaching records and
// a private object snapshot. Runtime credentials never reach the browser.

import {
  createAuthor,
  createCaseForOrg,
  createFinding,
  createPatient,
  createStudy,
  DEFAULT_ORG_ID,
  deleteFindingScoped,
  getCaseForOrg,
  getDeidReport,
  getPatient,
  getStudyByUID,
  listAuthors,
  updateCaseForOrg,
  updateFindingScoped,
  upsertDeidReport,
} from "@/lib/cases";
import { isPlaceholderAuthor } from "@/lib/catalogPlaceholders";
import { downloadTciaSeriesDicom } from "@/lib/dicomImport/tcia";
import { getPublicCaseTemplate } from "@/lib/publicCases/catalog";
import { missingReportRubric, planPublicCaseFindings } from "@/lib/demoTeachingGuide";
import {
  fetchSeriesSampleDicom,
  orthancConfigured,
  orthancFindSeriesByUID,
  orthancFindStudyByUID,
  orthancIngestInstance,
  orthancSeriesInstances,
} from "@/lib/orthanc";
import { deidAllowsPublish, inspectDicomBytes } from "@/lib/deid";
import type { Case, Finding } from "@/lib/types";
import { assertDurableStorageConfigured } from "@/lib/envSchema";
import { persistImportedCase } from "@/lib/importObjects";

export interface ImportPublicCaseResult {
  caseId: string;
  created: boolean;
  ingestedInstances: number;
  skippedInstances: number;
  studyInstanceUID: string;
  seriesInstanceUID: string;
  instanceCount: number;
  case: Case;
}

export interface ImportPublicCaseOptions {
  orgId?: string;
  /** Real author profile ID to attribute the imported case to (never placeholder auth_demo). */
  authorId?: string;
  /** Display name used if a real non-placeholder author needs to be created in orgId. */
  authorName?: string;
  /** Re-download and re-ingest even if study already in the archive. */
  force?: boolean;
  /** Publish after import (requires passing de-id and approved findings). */
  publish?: boolean;
}

function genFindingId(caseId: string, order: number): string {
  return `f_${caseId.replace(/-/g, "").slice(0, 10)}_${order}`;
}

async function ensureDeidReportForStudy(
  orgId: string,
  studyUID: string,
  seriesUID: string
): Promise<void> {
  const existing = await getDeidReport(orgId, studyUID);
  if (existing && deidAllowsPublish(existing)) return;

  const bytes = await fetchSeriesSampleDicom(studyUID, seriesUID);
  if (!bytes) return;
  // Curated public collections only — see DeidInspectOptions in lib/deid.ts.
  const report = inspectDicomBytes(bytes, { allowResearchPseudonyms: true });
  report.studyInstanceUID = studyUID;
  if (deidAllowsPublish(report)) {
    await upsertDeidReport(orgId, { ...report, studyInstanceUID: studyUID });
  }
}

async function ensureStudyInArchive(
  template: NonNullable<ReturnType<typeof getPublicCaseTemplate>>,
  force: boolean,
  orgId: string
): Promise<{ instanceCount: number; orthancStudyId: string | null; ingested: number; skipped: number }> {
  const { source } = template;
  const studyUID = source.studyInstanceUID;
  const seriesUID = source.seriesInstanceUID;

  const existingStudyId = await orthancFindStudyByUID(studyUID);
  if (existingStudyId && !force) {
    const seriesId = await orthancFindSeriesByUID(seriesUID);
    if (seriesId) {
      const instances = await orthancSeriesInstances(seriesId);
      return {
        instanceCount: instances.length,
        orthancStudyId: existingStudyId,
        ingested: 0,
        skipped: 0,
      };
    }
  }

  if (source.kind === "orthanc_existing") {
    throw new Error(
      `Study ${studyUID} not found in the imaging archive — upload the series first.`
    );
  }

  const buffers = await downloadTciaSeriesDicom(seriesUID);
  let ingested = 0;
  let skipped = 0;

  for (const bytes of buffers) {
    try {
      const res = await orthancIngestInstance(bytes, {
        allowResearchPseudonyms: true,
      });
      ingested++;
      if (res.deidReport?.studyInstanceUID) {
        await upsertDeidReport(orgId, {
          ...res.deidReport,
          studyInstanceUID: res.deidReport.studyInstanceUID ?? studyUID,
        });
      }
    } catch {
      skipped++;
    }
  }

  if (ingested === 0) {
    throw new Error(
      `Failed to ingest any instances for ${seriesUID} (${skipped} skipped)`
    );
  }

  const orthancStudyId = (await orthancFindStudyByUID(studyUID)) ?? null;
  const seriesId = await orthancFindSeriesByUID(seriesUID);
  const instanceCount = seriesId
    ? (await orthancSeriesInstances(seriesId)).length
    : ingested;

  return { instanceCount, orthancStudyId, ingested, skipped };
}

async function resolveImportAuthorId(
  orgId: string,
  requestedAuthorId?: string,
  authorName?: string
): Promise<string> {
  const candidate = requestedAuthorId?.trim();
  if (candidate && !isPlaceholderAuthor({ id: candidate })) return candidate;
  const existing = (await listAuthors(orgId)).find((a) => !isPlaceholderAuthor(a));
  if (existing) return existing.id;
  const created = await createAuthor(orgId, {
    name: authorName?.trim() || "RadLearn Editorial",
  });
  return created.id;
}

async function upsertCaseRecords(
  orgId: string,
  template: NonNullable<ReturnType<typeof getPublicCaseTemplate>>,
  orthancStudyId: string | null,
  instanceCount: number,
  publish: boolean,
  authorId: string
): Promise<{ caseData: Case; created: boolean }> {
  const patientId = template.patientId ?? `pat_${template.caseId.replace(/^case-/, "")}`;
  const studyId = template.studyId ?? `stu_${template.caseId.replace(/^case-/, "")}`;

  if (!(await getPatient(orgId, patientId))) {
    await createPatient(orgId, { id: patientId, displayName: template.patientDisplayName });
  }

  if (!(await getStudyByUID(orgId, template.source.studyInstanceUID))) {
    await createStudy(orgId, {
      id: studyId,
      patientId,
      studyInstanceUID: template.source.studyInstanceUID,
      modality: template.modality,
      description: template.technique,
      orthancStudyId: orthancStudyId ?? undefined,
      seriesInstanceUIDs: [template.source.seriesInstanceUID],
    });
  }

  const existing = await getCaseForOrg(orgId, template.caseId);
  let created = false;
  const planned = planPublicCaseFindings(
    template.caseId,
    template.findings,
    instanceCount,
    existing?.findings ?? []
  );
  const keepIds = new Set(planned.kept.map((finding) => finding.id));

  const casePatch = {
    title: template.title,
    modality: template.modality,
    specialty: template.specialty,
    difficulty: template.difficulty,
    system: template.system,
    tags: template.tags,
    clinicalHistory: template.clinicalHistory,
    technique: template.technique,
    primaryDiagnosis: template.primaryDiagnosis,
    differentials: template.differentials,
    targetLevel: template.targetLevel,
    learningObjectives: template.learningObjectives,
    discussion: template.discussion,
    references: template.references,
    pacsbinBaseUrl: "/cornerstone",
    studyRefs: [
      {
        studyInstanceUID: template.source.studyInstanceUID,
        seriesInstanceUIDs: [template.source.seriesInstanceUID],
        role: "current" as const,
        order: 0,
      },
    ],
  };

  if (existing) {
    const resolvedAuthor =
      existing.authorId && !isPlaceholderAuthor({ id: existing.authorId })
        ? existing.authorId
        : authorId;
    await updateCaseForOrg(orgId, template.caseId, {
      ...casePatch,
      authorId: resolvedAuthor,
    });
    for (const f of existing.findings) {
      if (keepIds.has(f.id)) continue;
      await deleteFindingScoped(orgId, template.caseId, f.id);
    }
    for (const keptFinding of planned.kept) {
      const prior = existing.findings.find((f) => f.id === keptFinding.id);
      if (!prior) continue;
      const rubric = missingReportRubric(prior, keptFinding);
      if (!rubric) continue;
      await updateFindingScoped(orgId, template.caseId, keptFinding.id, rubric);
    }
  } else {
    created = true;
    await createCaseForOrg(orgId, {
      caseId: template.caseId,
      ...casePatch,
      status: "draft",
      patientId,
      authorId,
    });
  }

  for (const f of planned.create) {
    const finding: Finding = {
      ...f,
      id: genFindingId(template.caseId, f.order ?? 1),
    };
    await createFinding(orgId, template.caseId, finding);
  }

  if (publish) {
    await updateCaseForOrg(orgId, template.caseId, { status: "published" });
  }

  const refreshed = await getCaseForOrg(orgId, template.caseId);
  if (!refreshed) throw new Error(`Case ${template.caseId} missing after import`);
  return { caseData: refreshed, created };
}

/** Import one catalog case end-to-end. */
export async function importPublicCase(
  caseId: string,
  options: ImportPublicCaseOptions = {}
): Promise<ImportPublicCaseResult> {
  assertDurableStorageConfigured();
  if (!orthancConfigured()) {
    throw new Error("Imaging archive is not configured — select Healthcare or local Orthanc.");
  }

  const template = getPublicCaseTemplate(caseId);
  if (!template) {
    throw new Error(`Unknown public case template: ${caseId}`);
  }

  const orgId = options.orgId?.trim() || DEFAULT_ORG_ID;
  const authorId = await resolveImportAuthorId(
    orgId,
    options.authorId,
    options.authorName
  );
  const { instanceCount, orthancStudyId, ingested, skipped } = await ensureStudyInArchive(
    template,
    options.force ?? false,
    orgId
  );

  await ensureDeidReportForStudy(
    orgId,
    template.source.studyInstanceUID,
    template.source.seriesInstanceUID
  );

  const { caseData, created } = await upsertCaseRecords(
    orgId,
    template,
    orthancStudyId,
    instanceCount,
    options.publish ?? false,
    authorId
  );

  await persistImportedCase(orgId, caseData);

  return {
    caseId: template.caseId,
    created,
    ingestedInstances: ingested,
    skippedInstances: skipped,
    studyInstanceUID: template.source.studyInstanceUID,
    seriesInstanceUID: template.source.seriesInstanceUID,
    instanceCount,
    case: caseData,
  };
}

/** Import every catalog entry (skips failures, returns per-case results). */
export async function importAllPublicCases(
  options: ImportPublicCaseOptions = {}
): Promise<{ ok: ImportPublicCaseResult[]; failed: { caseId: string; error: string }[] }> {
  const { listPublicCaseTemplates } = await import("@/lib/publicCases/catalog");
  const ok: ImportPublicCaseResult[] = [];
  const failed: { caseId: string; error: string }[] = [];

  for (const t of listPublicCaseTemplates()) {
    try {
      ok.push(await importPublicCase(t.caseId, options));
    } catch (err) {
      failed.push({
        caseId: t.caseId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { ok, failed };
}
