#!/usr/bin/env tsx
// ============================================================================
// scripts/sync-local-store-to-mongo.ts
//
// Syncs all GCP-verified de-identified Patients, Studies, DeidReports, and
// Cases (with full de-identified radiology reports for Report & Pin) from
// `.local-data/app-store/` into MongoDB Atlas (`MONGODB_URI`, `MONGODB_DB`)
// using the exact `_id: record.id` schema expected by `lib/cases.ts`, then
// rebuilds Courses, Modality Playlists, and Graded Practice Tests in MongoDB.
//
// Only cases present in `.local-data/gcp-upload-checkpoint.json` (`completed`)
// are synced by default so every production case is guaranteed to have its
// DICOM instances live in GCP Cloud Healthcare (`radlearn-dicom`).
//
// Usage:
//   MONGODB_URI="mongodb+srv://..." MONGODB_DB="radlearn" npx tsx scripts/sync-local-store-to-mongo.ts
// ============================================================================

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MongoClient } from "mongodb";
import { organizeCurriculumAndPracticeTests } from "../lib/onepacsIngest";

const DATA_DIR = resolve(
  process.env.LOCAL_APP_STORE ?? join(process.cwd(), ".local-data", "app-store")
);
const CHECKPOINT_PATH = resolve(
  process.env.GCP_CHECKPOINT_PATH ?? join(process.cwd(), ".local-data", "gcp-upload-checkpoint.json")
);
const MONGODB_URI = process.env.MONGODB_URI?.trim();
const MONGODB_DB = process.env.MONGODB_DB?.trim() || "radlearn";
const INCLUDE_ALL_LOCAL = process.argv.includes("--all");

function loadJsonDir(dir: string): Array<Record<string, unknown>> {
  if (!existsSync(dir)) return [];
  const rows: Array<Record<string, unknown>> = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") rows.push(parsed);
    } catch {}
  }
  return rows;
}

function toMongoDoc(record: Record<string, unknown>): { _id: string; [k: string]: unknown } | null {
  const id = String(record.id ?? record.caseId ?? "").trim();
  if (!id || id.startsWith("demo-")) return null;
  const copy: Record<string, unknown> = { ...record };
  delete copy.id;
  delete copy._id;
  return { _id: id, ...copy };
}

async function upsertBatch(
  client: MongoClient,
  collectionName: string,
  records: Array<Record<string, unknown>>
): Promise<number> {
  if (records.length === 0) return 0;
  const col = client.db(MONGODB_DB).collection(collectionName);
  const ops = [];
  for (const rec of records) {
    const doc = toMongoDoc(rec);
    if (!doc) continue;
    const { _id, ...rest } = doc;
    ops.push({
      updateOne: {
        filter: { _id: _id as never },
        update: { $set: rest },
        upsert: true,
      },
    });
  }
  if (ops.length === 0) return 0;
  await col.bulkWrite(ops as never[], { ordered: false });
  return ops.length;
}

async function main() {
  if (!MONGODB_URI) {
    console.error("Set MONGODB_URI before running sync-local-store-to-mongo.ts");
    process.exit(1);
  }

  let gcpCaseIds: Set<string> | null = null;
  let gcpStudyUids: Set<string> | null = null;
  if (!INCLUDE_ALL_LOCAL && existsSync(CHECKPOINT_PATH)) {
    const cp = JSON.parse(readFileSync(CHECKPOINT_PATH, "utf8")) as {
      completed?: Record<string, { caseId?: string; studyInstanceUID?: string }>;
    };
    const completed = Object.values(cp.completed ?? {});
    gcpCaseIds = new Set(completed.map((c) => c.caseId).filter((x): x is string => Boolean(x)));
    gcpStudyUids = new Set(
      completed.map((c) => c.studyInstanceUID).filter((x): x is string => Boolean(x))
    );
    console.log(
      `Filtering to ${gcpCaseIds.size} GCP-verified cases from ${CHECKPOINT_PATH}`
    );
  }

  const allCases = loadJsonDir(DATA_DIR).filter((c) => {
    const id = String(c.id ?? "");
    if (!id.startsWith("op-")) return false;
    if (gcpCaseIds && !gcpCaseIds.has(id)) return false;
    return true;
  });

  const linkedStudyIds = new Set<string>();
  const linkedStudyUids = new Set<string>();
  for (const c of allCases) {
    if (typeof c.studyId === "string" && c.studyId) linkedStudyIds.add(c.studyId);
    if (typeof c.studyInstanceUID === "string" && c.studyInstanceUID) {
      linkedStudyUids.add(c.studyInstanceUID);
    }
  }

  const allStudies = loadJsonDir(join(DATA_DIR, "studies")).filter((s) => {
    const id = String(s.id ?? "");
    const uid = String(s.studyInstanceUID ?? "");
    if (linkedStudyIds.has(id)) return true;
    if (uid && (linkedStudyUids.has(uid) || gcpStudyUids?.has(uid))) return true;
    return false;
  });

  const linkedPatientIds = new Set<string>();
  for (const s of allStudies) {
    if (typeof s.patientId === "string" && s.patientId) linkedPatientIds.add(s.patientId);
    if (typeof s.id === "string" && s.id) linkedStudyIds.add(s.id);
  }

  const allPatients = loadJsonDir(join(DATA_DIR, "patients")).filter((p) =>
    linkedPatientIds.has(String(p.id ?? ""))
  );

  const allReports = loadJsonDir(join(DATA_DIR, "deidReports")).filter((r) => {
    const uid = String(r.studyInstanceUID ?? "");
    const sid = String(r.studyId ?? "");
    return (
      (uid && (linkedStudyUids.has(uid) || gcpStudyUids?.has(uid))) ||
      (sid && linkedStudyIds.has(sid))
    );
  });

  const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  await client.connect();

  console.log(`Syncing GCP-verified records to MongoDB (${MONGODB_DB})...`);
  const nPatients = await upsertBatch(client, "patients", allPatients);
  const nStudies = await upsertBatch(client, "studies", allStudies);
  const nReports = await upsertBatch(client, "deidReports", allReports);
  const nCases = await upsertBatch(client, "cases", allCases);

  console.log(`  patients    : ${nPatients}`);
  console.log(`  studies     : ${nStudies}`);
  console.log(`  deidReports : ${nReports}`);
  console.log(`  cases       : ${nCases}`);

  await client.close();

  console.log(`Rebuilding Courses, Playlists, and Graded Practice Tests in MongoDB (${MONGODB_DB})...`);
  const summary = await organizeCurriculumAndPracticeTests("org_demo");
  console.log(`  organized   :`, summary);
  console.log(`DONE syncing GCP-verified teaching bank -> MongoDB (${MONGODB_DB})`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
