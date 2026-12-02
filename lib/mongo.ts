// ============================================================================
// lib/mongo.ts
//
// MongoDB connection + collection plumbing for the FlowRad Learn data layer.
//
// This file is the MongoDB half of the "STORE SEAM" documented in lib/cases.ts.
// It is deliberately self-contained: nothing here is imported unless a DB is
// actually configured (`MONGODB_URI` set). Connecting is LAZY — we never touch
// the network at import/build time, so `npm run build` and `npm test` work with
// no database (the JSON-on-volume store remains the dev/test fallback).
// Cloud Run (K_SERVICE) is not allowed to use that fallback — see
// assertCloudRunMongo in lib/durableStore.ts.
//
// Singleton connection: serverless platforms (and Next.js hot-reload in dev)
// re-evaluate modules frequently. To avoid a connection storm we cache the
// MongoClient (and its connect() promise) on `globalThis`, so every invocation
// in the same process reuses one pooled client.
// ============================================================================

import { MongoClient, type Db, type MongoClientOptions } from "mongodb";

// ---------------------------------------------------------------------------
// Config (read lazily; never required at import time)
// ---------------------------------------------------------------------------

const DEFAULT_DB_NAME = "flowrad";

/** True when a MongoDB connection string is configured in the environment. */
export function mongoConfigured(): boolean {
  return Boolean(process.env.MONGODB_URI && process.env.MONGODB_URI.trim());
}

function dbName(): string {
  return process.env.MONGODB_DB?.trim() || DEFAULT_DB_NAME;
}

// ---------------------------------------------------------------------------
// Cached client (singleton across hot-reload / serverless invocations)
// ---------------------------------------------------------------------------

interface MongoCache {
  /** Unconnected or connected singleton client shared with Better Auth. */
  raw: MongoClient | null;
  client: MongoClient | null;
  /** In-flight (or resolved) connection promise; reused to avoid storms. */
  promise: Promise<MongoClient> | null;
}

// Stash the cache on globalThis so module re-evaluation reuses one client.
const globalForMongo = globalThis as unknown as { __flowradMongo?: MongoCache };

const cache: MongoCache =
  globalForMongo.__flowradMongo ??
  (globalForMongo.__flowradMongo = { raw: null, client: null, promise: null });

const CLIENT_OPTIONS: MongoClientOptions = {
  // Keep the pool modest; enough headroom for concurrent page + thumbnail +
  // DICOMweb reads without starving behind background tasks.
  maxPoolSize: 20,
  // Fail fast with a clear error instead of hanging if the cluster is down.
  serverSelectionTimeoutMS: 10_000,
};

/**
 * Return the process-wide MongoClient without connecting eagerly (safe at
 * `next build`). Shared by Better Auth (`lib/auth.ts`) and `lib/cases.ts` so
 * both reuse a single connection pool instead of doubling TLS handshakes.
 */
export function getSharedMongoClient(): MongoClient {
  if (cache.raw) return cache.raw;
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) {
    throw new Error("MongoDB is not configured (MONGODB_URI is unset).");
  }
  cache.raw = new MongoClient(uri, CLIENT_OPTIONS);
  return cache.raw;
}

/**
 * Connect (once) and return the shared MongoClient. Subsequent calls reuse the
 * same in-flight/resolved promise. On failure we clear the cached promise so a
 * later call can retry, and we surface a clean error that never leaks the URI.
 */
async function getClient(): Promise<MongoClient> {
  if (cache.client) return cache.client;
  if (!cache.promise) {
    const client = getSharedMongoClient();
    cache.promise = client
      .connect()
      .then((connected) => {
        cache.client = connected;
        return connected;
      })
      .catch((err) => {
        // Allow a retry on the next call, and never echo the connection string.
        cache.promise = null;
        cache.raw = null;
        throw new Error(
          `Failed to connect to MongoDB: ${
            err instanceof Error ? err.message : "unknown error"
          }`
        );
      });
  }
  return cache.promise;
}

/** Get the configured application database (lazily connecting on first use). */
export async function getDb(): Promise<Db> {
  const client = await getClient();
  return client.db(dbName());
}

// ---------------------------------------------------------------------------
// Indexes (created once per process, after first connect)
// ---------------------------------------------------------------------------

let indexesReady: Promise<void> | null = null;

/**
 * Ensure the indexes the data layer relies on exist. Called once per process
 * (idempotent — createIndex is a no-op if the index already exists). Tuned for
 * fast org-scoped list queries at 500+ cases (CLAUDE.md §4a performance note).
 *
 * Runs in small sequential batches (and deferred briefly in production) so
 * ~40 createIndex commands never flood the connection pool on cold boot.
 */
export function ensureIndexes(): Promise<void> {
  if (!indexesReady) {
    indexesReady = (async () => {
      try {
        if (process.env.NODE_ENV === "production") {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 15_000);
            (timer as { unref?: () => void }).unref?.();
          });
        }
        const db = await getDb();
        const specs: Array<() => Promise<unknown>> = [
          () => db.collection("cases").createIndex({ status: 1 }),
          () => db.collection("cases").createIndex({ orgId: 1 }),
          () => db.collection("cases").createIndex({ orgId: 1, status: 1 }),
          () => db.collection("studies").createIndex({ orgId: 1, studyInstanceUID: 1 }),
          () => db.collection("examSessions").createIndex({ orgId: 1, userId: 1, caseId: 1, status: 1 }),
          () => db.collection("examKeys").createIndex({ orgId: 1, caseId: 1 }),
          () => db.collection("patients").createIndex({ orgId: 1 }),
          () => db.collection("studies").createIndex({ orgId: 1 }),
          () => db.collection("studies").createIndex({ orgId: 1, patientId: 1 }),
          () => db.collection("authors").createIndex({ orgId: 1 }),
          () => db.collection("courses").createIndex({ orgId: 1 }),
          () => db.collection("courses").createIndex({ orgId: 1, status: 1 }),
          () => db.collection("playlists").createIndex({ orgId: 1 }),
          () => db.collection("cases").createIndex({ orgId: 1, system: 1 }),
          () => db.collection("cases").createIndex({ orgId: 1, difficulty: 1 }),
          () => db.collection("cases").createIndex({ orgId: 1, authorId: 1 }),
          () => db.collection("users").createIndex({ email: 1 }),
          () => db.collection("users").createIndex({ orgId: 1 }),
          () => db.collection("users").createIndex({ authProviderId: 1 }),
          () => db.collection("memberships").createIndex({ userId: 1 }),
          () => db.collection("memberships").createIndex({ orgId: 1, userId: 1 }, { unique: true }),
          () => db.collection("enrollments").createIndex({ userId: 1 }),
          () => db.collection("enrollments").createIndex({ orgId: 1, courseId: 1 }),
          () => db.collection("enrollments").createIndex({ userId: 1, courseId: 1 }),
          () => db.collection("progress").createIndex({ userId: 1 }),
          () => db.collection("progress").createIndex({ userId: 1, courseId: 1 }, { unique: true }),
          () => db.collection("wishlist").createIndex({ userId: 1 }),
          () => db.collection("wishlist").createIndex({ userId: 1, courseId: 1 }, { unique: true }),
          () => db.collection("userPrefs").createIndex({ orgId: 1, userId: 1 }, { unique: true }),
          () => db.collection("reviews").createIndex({ orgId: 1, courseId: 1 }),
          () => db.collection("playlists").createIndex({ orgId: 1, updatedAt: -1 }),
          () => db.collection("reviews").createIndex({ userId: 1, courseId: 1 }, { unique: true }),
          () => db.collection("certificates").createIndex({ userId: 1 }),
          () => db.collection("certificates").createIndex({ userId: 1, courseId: 1 }, { unique: true }),
          () => db.collection("assessments").createIndex({ orgId: 1 }),
          () => db.collection("assessments").createIndex({ orgId: 1, courseId: 1 }),
          () => db.collection("attempts").createIndex({ userId: 1 }),
          () => db.collection("attempts").createIndex({ userId: 1, assessmentId: 1 }),
          () => db.collection("attempts").createIndex({ userId: 1, courseId: 1 }),
          () => db.collection("deidReports").createIndex({ orgId: 1 }),
          () => db.collection("deidReports").createIndex({ studyInstanceUID: 1 }),
          () => db.collection("caseShares").createIndex({ orgId: 1, caseId: 1 }),
        ];
        const BATCH = 4;
        for (let i = 0; i < specs.length; i += BATCH) {
          await Promise.all(specs.slice(i, i + BATCH).map((fn) => fn()));
        }
      } catch {
        // Indexes are an optimization; never block reads/writes if they fail.
        indexesReady = null;
      }
    })();
  }
  return indexesReady;
}
