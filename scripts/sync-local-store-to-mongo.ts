#!/usr/bin/env tsx
// ============================================================================
// scripts/sync-local-store-to-mongo.ts
//
// Pushes all de-identified Patients, Studies, DeidReports, Cases (with full
// de-identified reports), Courses, Playlists, and Practice Tests from
// `.local-data/app-store/` into MongoDB Atlas (`MONGODB_URI`, `MONGODB_DB`).
//
// Usage:
//   MONGODB_URI="mongodb+srv://..." MONGODB_DB="radlearn" npx tsx scripts/sync-local-store-to-mongo.ts
// ============================================================================

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MongoClient } from "mongodb";

const DATA_DIR = resolve(
  process.env.LOCAL_APP_STORE ?? join(process.cwd(), ".local-data", "app-store")
);
const MONGODB_URI = process.env.MONGODB_URI?.trim();
const MONGODB_DB = process.env.MONGODB_DB?.trim() || "radlearn";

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

async function main() {
  if (!MONGODB_URI) {
    console.error("Set MONGODB_URI before running sync-local-store-to-mongo.ts");
    process.exit(1);
  }
  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  const db = client.db(MONGODB_DB);

  const mappings: Array<{ collection: string; dir: string; idField: string }> = [
    { collection: "patients", dir: join(DATA_DIR, "patients"), idField: "id" },
    { collection: "studies", dir: join(DATA_DIR, "studies"), idField: "id" },
    { collection: "deid_reports", dir: join(DATA_DIR, "deid_reports"), idField: "id" },
    { collection: "cases", dir: DATA_DIR, idField: "caseId" },
    { collection: "courses", dir: join(DATA_DIR, "courses"), idField: "id" },
    { collection: "playlists", dir: join(DATA_DIR, "playlists"), idField: "id" },
    { collection: "assessments", dir: join(DATA_DIR, "assessments"), idField: "id" },
  ];

  for (const m of mappings) {
    const docs = loadJsonDir(m.dir).filter((d) => {
      const id = String(d[m.idField] ?? d.id ?? "");
      return Boolean(id) && !id.startsWith("demo-");
    });
    if (docs.length === 0) continue;
    const col = db.collection(m.collection);
    let upserted = 0;
    for (const doc of docs) {
      const key = String(doc[m.idField] ?? doc.id);
      await col.updateOne(
        { [m.idField]: key },
        { $set: doc },
        { upsert: true }
      );
      upserted += 1;
    }
    console.log(`  synced ${m.collection.padEnd(14)}: ${upserted} documents`);
  }

  await client.close();
  console.log(`DONE syncing ${DATA_DIR} -> MongoDB (${MONGODB_DB})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
