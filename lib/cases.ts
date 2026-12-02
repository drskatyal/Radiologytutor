import { assertNoPhi, assertReviewedMedia } from "./phiGuard";
import { rebindStaleLidcCase } from "./lidcStoredAnatomy";
import { migrateFindings, prepareFinding, appendVersion, approveVersion, approvedFinding, snapshot, type Approver } from "./findingVersions";
import { anchorFromFinding, FindingConflict, hashContent, findingContent } from "./findingContent";
import { readFindingInventory, resolveFindingAnchor } from "./findingInventory";
import type { ExamAttempt, ExamKey } from "./exam/types";
// ============================================================================
// lib/cases.ts
//
// The data layer for FlowRad Learn. Every read/write of a Case, Patient, Study
// or Finding goes through here. Callers NEVER touch the underlying store, so we
// can move from JSON-on-volume (today) to MongoDB (later) without changing a
// single call site.
//
//   ┌─────────────────────────────────────────────────────────────────────┐
//   │  MONGODB-SWAP SEAM (realized)                                          │
//   │  The only store-specific code lives in the `JsonCollection` /         │
//   │  `MongoCollection` classes and the `collection<T>()` factory below    │
//   │  (marked "STORE SEAM"). Both classes implement the SAME `Collection`  │
//   │  interface (all/get/put/remove). The factory picks one at runtime:    │
//   │  if `MONGODB_URI` is configured -> MongoCollection, else the default  │
//   │  JsonCollection (JSON-on-volume). The exported API functions below    │
//   │  stay byte-for-byte identical regardless of which store is active.    │
//   └─────────────────────────────────────────────────────────────────────┘
//
// Multi-tenancy: everything is scoped by `orgId` (CLAUDE.md §4a). Auth is a
// seam now (single demo org); the exported functions already take/derive an
// `orgId` so real auth slots in without a refactor.
//
// Store selection is ENV-GATED and LAZY: with no `MONGODB_URI` the app uses the
// JSON-on-volume store under DATA_DIR (env-overridable) so local dev and tests
// run with no database. Set `MONGODB_URI` and the entire data layer silently
// runs on MongoDB instead — no caller changes. Cloud Run sets `K_SERVICE`;
// that runtime refuses the JSON fallback (`assertCloudRunMongo`) because the
// container disk is not durable. Either store seeds itself from the committed
// `/seed` cases the first time it is empty. Placeholder courses, playlists,
// assessments, and the demo author profile are not copied (see
// catalogPlaceholders). The LIDC teach case still seeds so it can be recorded.
// ============================================================================

import {
  findingsFromCompiledTake,
  materializeLiveTeachingPack,
  type CompiledTakeCommit,
} from "./liveTeachingPack";
import { promises as fs } from "fs";
import path from "path";
import { createHash } from "crypto";
import type { Collection as MongoNativeCollection } from "mongodb";
import type {
  CaseData,
  Case,
  CaseStatus,
  CaseStudyRef,
  Finding,
  Patient,
  Study,
  Author,
  Course,
  Playlist,
  Membership,
  Org,
  Enrollment,
  Progress,
  WishlistItem,
  UserPrefs,
  Review,
  Certificate,
  Assessment,
  Attempt,
  CaseShare,
  MembershipRole,
  User,
  UserRole,
  Difficulty,
  BodySystem,
  PatientSex,
  TargetLevel,
  CaptureSession,
} from "./types";
import { gradeAttempt, toPublicQuestions, type LearnerAnswer } from "./assessmentGrade";
import { deidAllowsPublish, type DeidReport } from "./deid";
import { resolveLiveTeachingPack } from "./liveTeachingPack";
import { assertCloudRunMongo } from "./durableStore";
import { ensureIndexes, getDb, mongoConfigured } from "./mongo";
import {
  activeShare,
  generateShareToken,
  isShareToken,
  studyUidsForCase,
} from "./caseShare";
import { sortRelatedCourses } from "./relatedCourses";
import {
  isPlaceholderAuthor,
  isPlaceholderCatalogCase,
  isPlaceholderCourse,
  isPlaceholderPlaylist,
  isPlaceholderSeedFile,
} from "./catalogPlaceholders";

/** Persisted de-id report — keyed by studyInstanceUID. */
export type StoredDeidReport = DeidReport & {
  id: string;
  orgId: string;
};

// ---------------------------------------------------------------------------
// Tenancy
// ---------------------------------------------------------------------------

/** The single demo tenant used until real auth lands. Every entity is scoped
 *  to an org; callers that don't yet have a session derive this default. */
export const DEFAULT_ORG_ID = "org_demo";

// ---------------------------------------------------------------------------
// Paths / config
// ---------------------------------------------------------------------------

// Local development only; production Cloud Run requires MongoDB, not disk.
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
// Committed sample cases used to seed an empty store.
const SEED_DIR = path.join(process.cwd(), "seed");

// ============================================================================
// STORE SEAM — JSON-on-volume implementation.
//
// A `Collection<T>` is the minimal persistence surface the data layer needs.
// Records are plain JSON objects with a string `id`. Each collection is one
// subdirectory under DATA_DIR with one `<id>.json` file per record. Cases keep
// living at DATA_DIR/<caseId>.json (back-compat with the original layout) by
// using "" as their subdirectory.
//
// To swap to MongoDB: implement this same interface over a Mongo collection
// and return it from `collection()`. Nothing else in this file changes.
// ============================================================================

/**
 * Equality filter over a record's own fields, e.g. `{ orgId, status: "published" }`.
 * Deliberately equality-only: it is the shape every list in this file actually
 * needs, it maps 1:1 onto a Mongo query document, and it is trivially correct to
 * evaluate in memory for the JSON store. Anything richer (text search, ranges,
 * "not revoked") is applied in JS *after* narrowing with this.
 */
type Filter<T> = Partial<Record<keyof T & string, unknown>>;
type Projection = Record<string, 0 | 1>;

interface Collection<T extends { id: string }> {
  all(): Promise<T[]>;
  /**
   * Records matching every key in `filter`. This is the method that makes the
   * indexes in lib/mongo.ts reachable — `all()` + `Array.filter` cannot use an
   * index, so before this existed every list pulled the whole collection.
   * Optional `projection` trims large nested fields server-side on MongoDB.
   */
  find(filter: Filter<T>, projection?: Projection): Promise<T[]>;
  get(id: string, projection?: Projection): Promise<T | null>;
  put(record: T): Promise<T>;
  remove(id: string): Promise<boolean>;
  mutate(id: string, change: (record: T | null) => T): Promise<T>;
}

/** In-memory evaluation of a `Filter`, shared by the JSON store. */
function matchesFilter<T extends { id: string }>(record: T, filter: Filter<T>): boolean {
  for (const [key, want] of Object.entries(filter)) {
    if (want === undefined) continue;
    if ((record as Record<string, unknown>)[key] !== want) return false;
  }
  return true;
}

let dataDirReady: Promise<void> | null = null;

/** Idempotently ensure DATA_DIR exists and is seeded once per process. */
function ensureDataDir(): Promise<void> {
  if (!dataDirReady) {
    dataDirReady = (async () => {
      await fs.mkdir(DATA_DIR, { recursive: true });
      await seedIfEmpty();
    })();
  }
  return dataDirReady;
}

/** Mirror lib/auth.ts `demoAuthEnabled()` without introducing a circular import. */
function demoAuthFlagEnabled(): boolean {
  const flag = process.env.DEMO_AUTH_ENABLED?.trim().toLowerCase();
  if (flag === "1" || flag === "true") return true;
  if (flag === "0" || flag === "false") return false;
  return process.env.NODE_ENV !== "production";
}

function shouldSeedCollection(name: CollectionName): boolean {
  if ((name === "users" || name === "memberships") && !demoAuthFlagEnabled()) {
    return false;
  }
  return true;
}

/**
 * Copy committed seed data into the store the first time it's empty. Mirrors
 * the store layout: case JSON at the SEED_DIR root, plus `patients/` and
 * `studies/` subdirectories so a seeded case has its Patient + Study.
 */
async function seedIfEmpty(): Promise<void> {
  try {
    // Cases live at the DATA_DIR root — seed only if there are none.
    const rootJson = (await fs.readdir(DATA_DIR)).filter((f) => f.endsWith(".json"));
    if (rootJson.length === 0) await copyJsonFiles(SEED_DIR, DATA_DIR);
    // Each entity subdir seeds INDEPENDENTLY if it is empty — so a store that
    // predates a collection (e.g. an existing volume from before courses
    // existed) still gets that collection's seed data on next boot.
    for (const sub of [
      "patients",
      "studies",
      "authors",
      "courses",
      "playlists",
      "users",
      "memberships",
      "enrollments",
      "deidReports",
      "assessments",
    ] as const) {
      if (!shouldSeedCollection(sub)) continue;
      const dst = path.join(DATA_DIR, sub);
      await fs.mkdir(dst, { recursive: true });
      const existing = (await fs.readdir(dst)).filter((f) => f.endsWith(".json"));
      if (existing.length === 0) await copyJsonFiles(path.join(SEED_DIR, sub), dst);
    }
  } catch {
    // Best-effort seeding; never block reads/writes.
  }
}

/** Copy every top-level *.json from `src` into `dst`. Tolerates a missing src. */
async function copyJsonFiles(src: string, dst: string): Promise<void> {
  const files = await fs.readdir(src).catch(() => [] as string[]);
  for (const f of files) {
    if (!f.endsWith(".json") || isPlaceholderSeedFile(f)) continue;
    await fs.copyFile(path.join(src, f), path.join(dst, f));
  }
}

type CollectionName =
  | "cases"
  | "patients"
  | "studies"
  | "authors"
  | "courses"
  | "playlists"
  | "users"
  | "orgs"
  | "memberships"
  | "enrollments"
  | "progress"
  | "wishlist"
  | "reviews"
  | "certificates"
  | "deidReports"
  | "assessments"
  | "attempts"
  | "caseShares"
  | "userPrefs"
  | "examSessions"
  | "examKeys";

/**
 * Read and parse every committed seed record for one logical collection. Cases
 * live at the SEED_DIR root (back-compat layout); patients/studies nest in a
 * subdirectory. Used by the MongoDB store to seed an empty DB the same way the
 * JSON store copies files. Tolerates a missing directory / malformed file.
 */
async function readSeedRecords<T extends { id: string }>(name: CollectionName): Promise<T[]> {
  const dir = name === "cases" ? SEED_DIR : path.join(SEED_DIR, name);
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  const records: T[] = [];
  for (const f of files) {
    if (!f.endsWith(".json") || isPlaceholderSeedFile(f)) continue;
    try {
      const raw = await fs.readFile(path.join(dir, f), "utf-8");
      const parsed = JSON.parse(raw) as Partial<T> & { id?: string; caseId?: string };
      // Cases are keyed by caseId on disk; mirror it to `id` for the store.
      const id = parsed.id ?? parsed.caseId;
      if (id) records.push({ ...(parsed as T), id });
    } catch {
      // Skip malformed seed files rather than aborting the whole seed.
    }
  }
  return records;
}

/** Sanitize an id so it can safely become a filename (no path traversal). */
function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "");
}

function isTransientFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

async function retryTransientFs<T>(op: () => Promise<T>, attempts = 8, delayMs = 15): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await op();
    } catch (err) {
      if (!isTransientFsError(err) || i >= attempts - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function readFileWithRetry(filePath: string): Promise<string | null> {
  try {
    return await retryTransientFs(() => fs.readFile(filePath, "utf-8"), 6, 15);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  }
}

class JsonCollection<T extends { id: string }> implements Collection<T> {
  /** "" keeps cases at the DATA_DIR root (original layout); others nest. */
  constructor(
    private readonly subdir: string,
    private readonly onWrite?: () => void
  ) {}

  private dir(): string {
    return this.subdir ? path.join(DATA_DIR, this.subdir) : DATA_DIR;
  }

  private file(id: string): string {
    return path.join(this.dir(), `${safeId(id)}.json`);
  }

  private async ready(): Promise<void> {
    await ensureDataDir();
    if (this.subdir) await fs.mkdir(this.dir(), { recursive: true });
  }

  async all(): Promise<T[]> {
    await this.ready();
    const entries = await fs.readdir(this.dir()).catch(() => [] as string[]);
    const records: T[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      try {
        const raw = await readFileWithRetry(path.join(this.dir(), entry));
        if (raw != null) records.push(JSON.parse(raw) as T);
      } catch {
        // Skip malformed files rather than crashing the list.
      }
    }
    return records;
  }

  /** JSON has no index; narrow in memory so callers share one API. */
  async find(filter: Filter<T>, _projection?: Projection): Promise<T[]> {
    const records = await this.all();
    return records.filter((r) => matchesFilter(r, filter));
  }

  async get(id: string, _projection?: Projection): Promise<T | null> {
    await this.ready();
    try {
      const raw = await readFileWithRetry(this.file(id));
      return raw == null ? null : (JSON.parse(raw) as T);
    } catch {
      return null;
    }
  }

  private async locked<R>(id: string, run: () => Promise<R>): Promise<R> {
    await this.ready();
    const lock = `${this.file(id)}.lock`;
    const deadline = Date.now() + 10000;
    for (;;) {
      try { await fs.mkdir(lock); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() > deadline) throw new Error("Store is busy; retry the operation");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    try { return await run(); } finally { await fs.rmdir(lock); }
  }
  async mutate(id: string, change: (record: T | null) => T): Promise<T> {
    return this.locked(id, async () => {
      const next = change(await this.get(id));
      const temp = `${this.file(id)}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(temp, JSON.stringify(next, null, 2), "utf-8");
        await retryTransientFs(() => fs.rename(temp, this.file(id)));
      } finally { await fs.unlink(temp).catch(() => undefined); }
      this.onWrite?.();
      return next;
    });
  }
  async put(record: T): Promise<T> { return this.mutate(record.id, () => record); }

  async remove(id: string): Promise<boolean> {
    await this.ready();
    try {
      await fs.unlink(this.file(id));
      this.onWrite?.();
      return true;
    } catch {
      return false;
    }
  }
}

// ============================================================================
// STORE SEAM — MongoDB implementation (env-gated; active when MONGODB_URI set).
//
// Implements the SAME `Collection<T>` interface as JsonCollection over a native
// Mongo collection. We use our string `id` as the Mongo `_id` so there is no
// extra mapping table — `_id` and `id` are the same value. Records already carry
// `orgId`, so tenant scoping (done by the API functions below) is unchanged.
//
// Connection is lazy: the MongoClient only connects on the first read/write
// (never at import/build time). On first use we ensure indexes and seed an empty
// DB from the committed `/seed` data, mirroring JsonCollection's seedIfEmpty.
// ============================================================================

/** Records as stored in Mongo: our string `id` doubles as the `_id`. */
type MongoDoc<T> = Omit<T, "id"> & { _id: string };

// One-process guards so we only ensure indexes / seed once across all three
// collections (not once per collection).
let mongoInitReady: Promise<void> | null = null;

/** Ensure indexes exist and the DB is seeded if empty (idempotent, once). */
function ensureMongoReady(): Promise<void> {
  if (!mongoInitReady) {
    // Index creation is an optimization and should never stall the very first
    // user request on a cold container.
    void ensureIndexes();
    mongoInitReady = seedMongoIfEmpty().catch((err) => {
      // Allow a later call to retry (e.g. transient connection failure).
      mongoInitReady = null;
      throw err;
    });
  }
  return mongoInitReady;
}

/** Seed an empty Mongo `cases` collection from committed `/seed` data. */
async function seedMongoIfEmpty(): Promise<void> {
  const db = await getDb();
  // Seed each collection INDEPENDENTLY in parallel if it is empty — so a DB
  // that predates a collection still gets its seed data without paying 11
  // sequential network round trips on cold start.
  const names = [
    "cases",
    "patients",
    "studies",
    "authors",
    "courses",
    "playlists",
    "users",
    "memberships",
    "enrollments",
    "deidReports",
    "assessments",
  ] as const;
  await Promise.all(
    names.map(async (name) => {
      if (!shouldSeedCollection(name)) return;
      const count = await db.collection(name).estimatedDocumentCount();
      if (count > 0) return;
      const records = await readSeedRecords<{ id: string }>(name);
      if (records.length === 0) return;
      const docs = records.map(({ id, ...rest }) => ({ _id: id, ...rest }));
      // Idempotent under races: ignore duplicate-key on _id if two invocations
      // seed concurrently.
      await db
        .collection(name)
        .insertMany(docs as never[], { ordered: false })
        .catch(() => undefined);
    })
  );
}

class MongoCollection<T extends { id: string }> implements Collection<T> {
  constructor(
    private readonly name: CollectionName,
    private readonly onWrite?: () => void
  ) {}

  private async coll(): Promise<MongoNativeCollection<MongoDoc<T>>> {
    await ensureMongoReady();
    const db = await getDb();
    return db.collection<MongoDoc<T>>(this.name);
  }

  /** Map a stored Mongo doc back to our domain record (`_id` -> `id`). */
  private fromDoc(doc: MongoDoc<T>): T {
    const { _id, ...rest } = doc;
    return { ...rest, id: _id } as unknown as T;
  }

  async all(): Promise<T[]> {
    const coll = await this.coll();
    const docs = await coll.find({}).toArray();
    return docs.map((d) => this.fromDoc(d as MongoDoc<T>));
  }

  /**
   * Server-side query — this is where the lib/mongo.ts indexes finally earn
   * their keep. Our string `id` is the `_id`, so a filter on `id` is rewritten.
   */
  async find(filter: Filter<T>, projection?: Projection): Promise<T[]> {
    const coll = await this.coll();
    const query: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(filter)) {
      if (value === undefined) continue;
      query[key === "id" ? "_id" : key] = value;
    }
    const docs = await coll
      .find(query as never, projection ? { projection } : undefined)
      .toArray();
    return docs.map((d) => this.fromDoc(d as MongoDoc<T>));
  }

  async get(id: string, projection?: Projection): Promise<T | null> {
    const coll = await this.coll();
    const doc = await coll.findOne(
      { _id: id } as never,
      projection ? ({ projection } as never) : undefined
    );
    return doc ? this.fromDoc(doc as MongoDoc<T>) : null;
  }

  async mutate(id: string, change: (record: T | null) => T): Promise<T> {
    const coll = await this.coll();
    for (let retry = 0; retry < 20; retry++) {
      const doc = await coll.findOne({ _id: id } as never);
      const revision = (doc as unknown as { __revision?: number } | null)?.__revision;
      const next = change(doc ? this.fromDoc(doc as MongoDoc<T>) : null);
      const { id: ignored, ...rest } = next;
      const replacement = { ...rest, _id: id, __revision: (revision ?? 0) + 1 };
      if (!doc) {
        try { await coll.insertOne(replacement as never); this.onWrite?.(); return next; }
        catch (error) { if ((error as { code?: number }).code === 11000) continue; throw error; }
      }
      const result = await coll.replaceOne({ _id: id, __revision: revision ?? { $exists: false } } as never, replacement as never);
      if (result.matchedCount === 1) {
        this.onWrite?.();
        return next;
      }
    }
    throw new Error("Store is busy; retry the operation");
  }

  async put(record: T): Promise<T> { return this.mutate(record.id, () => record); }

  async remove(id: string): Promise<boolean> {
    const coll = await this.coll();
    const res = await coll.deleteOne({ _id: id } as never);
    if (res.deletedCount > 0) this.onWrite?.();
    return res.deletedCount > 0;
  }
}

const CATALOG_MUTATION_COLLECTIONS = new Set<CollectionName>([
  "cases",
  "authors",
  "courses",
  "playlists",
]);

const CATALOG_CACHE_FRESH_MS = 5 * 60_000;
const CATALOG_CACHE_STALE_MS = 30 * 60_000;

export type CatalogCourseSummary = Course & { caseCount: number };
export type CatalogPlaylistSummary = Playlist & { caseCount: number };

interface CachedCatalogSnapshot {
  freshUntil: number;
  staleUntil: number;
  cases: CatalogCaseSummary[];
  facets: CatalogFacets;
  counts: CatalogCounts;
  authors: Author[];
  courses: CatalogCourseSummary[];
  playlists: CatalogPlaylistSummary[];
  caseCountByAuthor: Record<string, number>;
  courseCountByAuthor: Record<string, number>;
}

const catalogSnapshotCache = new Map<string, CachedCatalogSnapshot>();
const catalogSnapshotInflight = new Map<string, Promise<CachedCatalogSnapshot>>();

interface CachedStudyUidIndex {
  freshUntil: number;
  staleUntil: number;
  byOrg: Map<string, Set<string>>;
  marketplaceOwner: Map<string, string>;
}

let studyUidIndexCache: CachedStudyUidIndex | null = null;
let studyUidIndexInflight: Promise<CachedStudyUidIndex> | null = null;

/** Clear cached catalog index + facets + study UID maps (called automatically on catalog writes). */
export function invalidateCatalogCache(orgId?: string): void {
  studyUidIndexCache = null;
  studyUidIndexInflight = null;
  if (orgId) {
    catalogSnapshotCache.delete(orgId);
    catalogSnapshotInflight.delete(orgId);
    return;
  }
  catalogSnapshotCache.clear();
  catalogSnapshotInflight.clear();
}

/**
 * STORE SEAM: the one factory that selects the active store. With `MONGODB_URI`
 * configured every collection is a `MongoCollection`; otherwise the JSON-on-
 * volume `JsonCollection` is used (the default/fallback so the demo and tests
 * run with no database). No caller is aware of which store is returned.
 */
function collection<T extends { id: string }>(name: CollectionName): Collection<T> {
  assertCloudRunMongo();
  const onWrite = CATALOG_MUTATION_COLLECTIONS.has(name)
    ? () => invalidateCatalogCache()
    : undefined;
  if (mongoConfigured()) {
    return new MongoCollection<T>(name, onWrite);
  }
  // Cases live at the DATA_DIR root (subdir "") for back-compat with the
  // original one-file-per-case layout; other entities nest in a subdirectory.
  return new JsonCollection<T>(name === "cases" ? "" : name, onWrite);
}

/** On disk a case keeps `caseId`; we mirror it to `id` for the collection. */
type CaseStored = Case & { id: string };

// Internal collections.
const patients = collection<Patient>("patients");
const studies = collection<Study>("studies");
const casesStore = collection<CaseStored>("cases");
const authorsStore = collection<Author>("authors");
const coursesStore = collection<Course>("courses");
const playlistsStore = collection<Playlist>("playlists");
const usersStore = collection<User>("users");
const orgsStore = collection<Org>("orgs");
const membershipsStore = collection<Membership>("memberships");
const enrollmentsStore = collection<Enrollment>("enrollments");
const progressStore = collection<Progress>("progress");
const wishlistStore = collection<WishlistItem>("wishlist");
const reviewsStore = collection<Review>("reviews");
const certificatesStore = collection<Certificate>("certificates");
const assessmentsStore = collection<Assessment>("assessments");
const attemptsStore = collection<Attempt>("attempts");
const deidReportsStore = collection<StoredDeidReport>("deidReports");
const caseSharesStore = collection<CaseShare>("caseShares");
const userPrefsStore = collection<UserPrefs>("userPrefs");

/** Stable demo identities for JSON/dev (also copied from /seed). */
export const DEMO_USER_ID = "user_demo";
export const DEMO_TEACHER_USER_ID = "user_teacher";
export const DEMO_USER_EMAIL = "demo@flowrad.local";
export const DEMO_TEACHER_EMAIL = "teacher@flowrad.local";
export const DEMO_STUDENT_USER_ID = "user_student";
export const DEMO_STUDENT_EMAIL = "student@flowrad.local";

function toStored(c: Case): CaseStored {
  return { ...c, id: c.caseId };
}

/** Normalize any persisted case (old seed shape or new) into a full `Case`. */
function normalizeCase(raw: CaseData & Partial<Case>): Case {
  const now = new Date().toISOString();
  const repaired = rebindStaleLidcCase(raw);
  const findings = (repaired.findings ?? []).slice().sort((a, b) => a.order - b.order);
  return migrateFindings({
    ...repaired,
    findings,
    orgId: raw.orgId ?? DEFAULT_ORG_ID,
    status: raw.status ?? "published",
    studyRefs: raw.studyRefs,
    createdAt: raw.createdAt ?? now,
    updatedAt: raw.updatedAt ?? now,
  });
}

function nowIso(): string {
  return new Date().toISOString();
}

function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

// ============================================================================
// Legacy/back-compat API — original signatures, still used by existing routes
// and UI. These operate on the default org. Persisting through them is lossless
// because `Case` is a superset of `CaseData`.
// ============================================================================

export async function listCases(): Promise<CaseData[]> {
  // Legacy signature: scoped to the default org rather than reading every
  // tenant's cases, and served by the orgId index.
  const all = await casesStore.find({ orgId: DEFAULT_ORG_ID });
  return all
    .map(normalizeCase)
    .sort((a, b) => a.title.localeCompare(b.title)) as CaseData[];
}

const IMAGING_REFS_PROJECTION: Projection = {
  _id: 1,
  caseId: 1,
  orgId: 1,
  studyRefs: 1,
  "findings.studyInstanceUID": 1,
  "findings.seriesInstanceUID": 1,
};

/**
 * Platform maintenance (scripts/dicom-cdn-backfill.ts): every case's imaging
 * references across ALL orgs — study UID plus the series its findings and
 * studyRefs name. Not for request handlers; those stay orgId-scoped.
 */
export async function listCaseImagingRefsAllOrgs(): Promise<
  Array<{ orgId: string; caseId: string; studyInstanceUID: string; seriesInstanceUIDs: string[] }>
> {
  const out: Array<{ orgId: string; caseId: string; studyInstanceUID: string; seriesInstanceUIDs: string[] }> = [];
  for (const raw of await casesStore.find({}, IMAGING_REFS_PROJECTION)) {
    const c = normalizeCase(raw);
    const byStudy = new Map<string, Set<string>>();
    const add = (study?: string, series?: string) => {
      const st = study?.trim();
      if (!st) return;
      const set = byStudy.get(st) ?? new Set<string>();
      if (series?.trim()) set.add(series.trim());
      byStudy.set(st, set);
    };
    for (const ref of c.studyRefs ?? []) {
      if (!ref.seriesInstanceUIDs?.length) add(ref.studyInstanceUID);
      for (const series of ref.seriesInstanceUIDs ?? []) add(ref.studyInstanceUID, series);
    }
    for (const f of c.findings ?? []) {
      add(f.studyInstanceUID ?? c.studyRefs?.[0]?.studyInstanceUID, f.seriesInstanceUID);
    }
    for (const [studyInstanceUID, series] of byStudy) {
      out.push({ orgId: c.orgId ?? DEFAULT_ORG_ID, caseId: c.caseId, studyInstanceUID, seriesInstanceUIDs: [...series] });
    }
  }
  return out;
}

export async function getCase(caseId: string): Promise<CaseData | null> {
  const raw = await casesStore.get(caseId);
  return raw ? normalizeCase(raw) : null;
}

export async function saveCase(data: CaseData): Promise<void> {
  const full = normalizeCase({ ...(data as Case) });
  full.updatedAt = nowIso();
  await casesStore.mutate(full.caseId, raw => {
    if (raw?.findingVersions?.length) throw new FindingConflict("Use the versioned finding API to update an existing case");
    return toStored(migrateFindings({ ...full, findingVersions: [], findingApprovals: [], findingRevalidations: [] }));
  });
}

/** Create a new (empty) case, or return the existing one if it already exists. */
export async function createCase(
  caseId: string,
  title: string,
  modality: string,
  pacsbinBaseUrl: string
): Promise<CaseData> {
  const existing = await getCase(caseId);
  if (existing) return existing;
  const now = nowIso();
  const data: Case = {
    caseId,
    title,
    modality,
    pacsbinBaseUrl,
    findings: [],
    orgId: DEFAULT_ORG_ID,
    status: "published",
    createdAt: now,
    updatedAt: now,
  };
  await casesStore.put(toStored(data));
  return data;
}

export async function addFinding(caseId: string, finding: Finding): Promise<CaseData> {
  return createFinding(DEFAULT_ORG_ID, caseId, finding);
}

export async function updateFinding(
  caseId: string,
  findingId: string,
  patch: Partial<Finding>
): Promise<CaseData> {
  return updateFindingScoped(DEFAULT_ORG_ID, caseId, findingId, patch);
}

export async function deleteFinding(caseId: string, findingId: string): Promise<CaseData> {
  return deleteFindingScoped(DEFAULT_ORG_ID, caseId, findingId);
}

/** Reorder findings. `orderedIds` is the new sequence; sets `order` to index+1. */
export async function reorderFindings(
  caseId: string,
  orderedIds: string[]
): Promise<CaseData> {
  return reorderFindingsScoped(DEFAULT_ORG_ID, caseId, orderedIds);
}

// ============================================================================
// orgId-scoped Case API (CLAUDE.md §4a)
// ============================================================================

export interface ListCasesOptions {
  /** Filter by publication status. Omit for all. */
  status?: CaseStatus;
  /** Only cases teaching from this patient. */
  patientId?: string;
}

/** List an org's cases, newest-updated first, with optional status filter. */
export async function listCasesForOrg(
  orgId: string,
  opts: ListCasesOptions = {}
): Promise<Case[]> {
  const all = (
    await casesStore.find({ orgId, status: opts.status })
  ).map(normalizeCase);
  return all
    .filter((c) => (opts.patientId ? c.patientId === opts.patientId : true))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

/** Get a single case, enforcing tenant ownership. */
export async function getCaseForOrg(orgId: string, caseId: string): Promise<Case | null> {
  const raw = await casesStore.get(caseId);
  if (!raw) return null;
  const c = normalizeCase(raw);
  return c.orgId === orgId ? c : null;
}

export interface CreateCaseInput {
  caseId?: string;
  title: string;
  modality: string;
  pacsbinBaseUrl: string;
  patientId?: string;
  specialty?: string;
  status?: CaseStatus;
  studyRefs?: CaseStudyRef[];
  difficulty?: Difficulty;
  system?: BodySystem;
  tags?: string[];
  authorId?: string;
  // Exam-grade teaching details (all optional; additive / back-compat).
  clinicalHistory?: string;
  patientAge?: string;
  patientSex?: PatientSex;
  technique?: string;
  primaryDiagnosis?: string;
  differentials?: string[];
  targetLevel?: TargetLevel;
  learningObjectives?: string[];
  discussion?: string;
  references?: string[];
  rawReport?: string;
  caseContextNote?: string;
}

/**
 * Create a new case under an org. Returns the created entity.
 *
 * A case created directly as `published` goes through the same de-id gate as a
 * draft that is later published — otherwise the gate is one optional argument
 * away from being bypassed.
 */
export async function createCaseForOrg(orgId: string, input: CreateCaseInput): Promise<Case> {
  const caseId = input.caseId ? safeId(input.caseId) : genId("case");
  const now = nowIso();
  const data: Case = {
    caseId,
    title: input.title,
    modality: input.modality,
    pacsbinBaseUrl: input.pacsbinBaseUrl,
    findings: [],
    orgId,
    patientId: input.patientId,
    specialty: input.specialty,
    status: input.status ?? "draft",
    studyRefs: input.studyRefs,
    difficulty: input.difficulty,
    system: input.system,
    tags: input.tags,
    authorId: input.authorId,
    // Exam-grade teaching details.
    clinicalHistory: input.clinicalHistory,
    patientAge: input.patientAge,
    patientSex: input.patientSex,
    technique: input.technique,
    primaryDiagnosis: input.primaryDiagnosis,
    differentials: input.differentials,
    targetLevel: input.targetLevel,
    learningObjectives: input.learningObjectives,
    discussion: input.discussion,
    references: input.references,
    rawReport: input.rawReport,
    caseContextNote: input.caseContextNote,
    createdAt: now,
    updatedAt: now,
  };
  if (data.status === "published") {
    await assertCasePublishable(data);
  }
  await casesStore.put(toStored(data));
  return data;
}

/** Fields a case update may change. `findings` is managed via the finding API. */
export type UpdateCaseInput = Partial<
  Pick<
    Case,
    | "title"
    | "modality"
    | "pacsbinBaseUrl"
    | "patientId"
    | "specialty"
    | "status"
    | "studyRefs"
    | "difficulty"
    | "system"
    | "tags"
    | "authorId"
    // Exam-grade teaching details.
    | "clinicalHistory"
    | "patientAge"
    | "patientSex"
    | "technique"
    | "primaryDiagnosis"
    | "differentials"
    | "targetLevel"
    | "learningObjectives"
    | "discussion"
    | "references"
    | "liveTeachingPack"
  >
>;

/** Patch a case's metadata. Returns the updated entity (or null if not found). */
export async function updateCaseForOrg(
  orgId: string,
  caseId: string,
  patch: UpdateCaseInput
): Promise<Case | null> {
  const current = await getCaseForOrg(orgId, caseId);
  if (!current) return null;
  const nextPatch = patch.liveTeachingPack
    ? {
        ...patch,
        liveTeachingPack: resolveLiveTeachingPack({ ...current, ...patch, caseId }),
      }
    : patch;
  const updated: Case = { ...current, ...nextPatch, caseId, orgId, updatedAt: nowIso() };
  if (updated.status === "published") {
    await assertCasePublishable(updated);
  }
  return mutateCase(orgId, caseId, latest => ({ ...latest, ...nextPatch, caseId, orgId, updatedAt: nowIso() }));
}

export class CasePublishError extends Error {
  readonly status = 422;
  constructor(message: string) {
    super(message);
    this.name = "CasePublishError";
  }
}

/**
 * Throw unless every study this case teaches from has a passing DeidReport
 * in the case's own org, and at least one approved finding passes PHI checks.
 *
 * "No declared studies" is a FAILURE, not a pass: a case with no `studyRefs`
 * is one we cannot verify, and an unverifiable case is exactly what the gate
 * exists to stop. Seed/back-compat cases that legitimately teach from no study
 * must be created as drafts.
 */
export async function assertCasePublishable(c: Case): Promise<void> {
  for (const finding of c.findings) {
    assertNoPhi(findingContent(finding));
    assertReviewedMedia(finding.phiReview);
  }
  const refs = c.studyRefs ?? [];
  if (refs.length === 0) {
    throw new CasePublishError(
      "Cannot publish: this case declares no studyRefs, so its imaging cannot be " +
        "checked for residual PHI. Attach the study it teaches from, then publish."
    );
  }
  const missing: string[] = [];
  for (const ref of refs) {
    const uid = ref.studyInstanceUID?.trim();
    if (!uid) {
      missing.push("(study reference with no StudyInstanceUID)");
      continue;
    }
    const report = await getDeidReport(c.orgId, uid);
    if (!deidAllowsPublish(report)) missing.push(uid);
  }
  if (missing.length > 0) {
    throw new CasePublishError(
      `Cannot publish: ${missing.length} study(ies) lack a passing de-id report. ` +
        `Re-upload through /api/upload (header gate) or resolve de-id first. ` +
        `UIDs: ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? "…" : ""}`
    );
  }
  if (c.findings.length === 0) {
    throw new CasePublishError(
      "Cannot publish: add and approve at least one finding before publishing."
    );
  }
  const unapproved = c.findings.filter(
    (f) =>
      f.currentVersion == null ||
      f.approvedVersion !== f.currentVersion ||
      f.status === "needs_review"
  );
  if (unapproved.length > 0) {
    throw new CasePublishError(
      `Cannot publish: ${unapproved.length} finding(s) still require expert review and approval.`
    );
  }
}

function deidReportId(orgId: string, studyInstanceUID: string): string {
  const hash = createHash("sha256")
    .update(`${orgId}\u0000${studyInstanceUID.trim()}`)
    .digest("hex")
    .slice(0, 32);
  return `deid_${hash}`;
}

/** Upsert a de-id report keyed by (orgId, studyInstanceUID). */
export async function upsertDeidReport(
  orgId: string,
  report: DeidReport & { studyInstanceUID: string }
): Promise<StoredDeidReport> {
  const studyInstanceUID = report.studyInstanceUID.trim();
  const stored: StoredDeidReport = {
    ...report,
    id: deidReportId(orgId, studyInstanceUID),
    orgId,
    studyInstanceUID,
    inspectedAt: report.inspectedAt || nowIso(),
  };
  await deidReportsStore.put(stored);
  return stored;
}

/**
 * Fetch a study's de-id report **within an org**. Keyed by (orgId, studyUID)
 * with fallback to legacy bare-UID records inside the same org so two tenants
 * uploading the same study never overwrite each other's reports.
 */
export async function getDeidReport(
  orgId: string,
  studyInstanceUID: string
): Promise<StoredDeidReport | null> {
  const uid = studyInstanceUID.trim();
  if (!uid) return null;
  const scoped = await deidReportsStore.get(deidReportId(orgId, uid));
  if (scoped && scoped.orgId === orgId) return scoped;
  const legacy = await deidReportsStore.get(uid);
  if (legacy && legacy.orgId === orgId) return legacy;
  const matched = await deidReportsStore.find({ orgId, studyInstanceUID: uid });
  return matched[0] ?? null;
}

/** Delete a case (tenant-checked). Returns true if a case was removed. */
export async function deleteCaseForOrg(orgId: string, caseId: string): Promise<boolean> {
  const current = await getCaseForOrg(orgId, caseId);
  if (!current) return false;
  await revokeCaseShares(orgId, caseId);
  return casesStore.remove(caseId);
}

// ============================================================================
// Case shares — unguessable viewer links (one live token per case)
// ============================================================================

/** Live share for a token, or null when missing or revoked. */
export async function getCaseShare(token: string): Promise<CaseShare | null> {
  if (!isShareToken(token)) return null;
  const row = await caseSharesStore.get(token);
  if (!row || row.revokedAt) return null;
  if (row.orgId == null || row.caseId == null) return null;
  return row;
}

export async function listCaseShares(orgId: string, caseId: string): Promise<CaseShare[]> {
  const rows = await caseSharesStore.find({ orgId, caseId });
  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Newest live share for each case in the org. */
export async function listActiveSharesForOrg(orgId: string): Promise<CaseShare[]> {
  const rows = await caseSharesStore.find({ orgId });
  const byCase = new Map<string, CaseShare>();
  for (const row of rows) {
    if (row.revokedAt) continue;
    const prev = byCase.get(row.caseId);
    if (!prev || row.createdAt > prev.createdAt) byCase.set(row.caseId, row);
  }
  return [...byCase.values()];
}

/**
 * Return the live share, or mint one. Idempotent so "Copy link" does not
 * rotate a link the teacher already handed out.
 */
export async function createCaseShare(
  orgId: string,
  caseId: string,
  createdBy: string
): Promise<CaseShare> {
  const existing = activeShare(await listCaseShares(orgId, caseId));
  if (existing) return existing;
  const row: CaseShare = {
    id: generateShareToken(),
    orgId,
    caseId,
    createdBy,
    createdAt: nowIso(),
  };
  await caseSharesStore.put(row);
  return row;
}

/** Kill every live link for the case and mint a new token. */
export async function rotateCaseShare(
  orgId: string,
  caseId: string,
  createdBy: string
): Promise<CaseShare> {
  await revokeCaseShares(orgId, caseId);
  const row: CaseShare = {
    id: generateShareToken(),
    orgId,
    caseId,
    createdBy,
    createdAt: nowIso(),
  };
  await caseSharesStore.put(row);
  return row;
}

/** Mark live shares revoked. Returns how many were live. */
export async function revokeCaseShares(orgId: string, caseId: string): Promise<number> {
  const rows = await listCaseShares(orgId, caseId);
  const now = nowIso();
  let count = 0;
  for (const row of rows) {
    if (row.revokedAt) continue;
    await caseSharesStore.put({ ...row, revokedAt: now });
    count += 1;
  }
  return count;
}

/**
 * What a live token may read: the case's org and the study UIDs it names.
 * A token never authorizes a study that case does not reference.
 */
export async function resolveShareAccess(token: string): Promise<{
  orgId: string;
  caseId: string;
  studyUids: string[];
} | null> {
  const share = await getCaseShare(token);
  if (!share) return null;
  const caseData = await getCaseForOrg(share.orgId, share.caseId);
  if (!caseData) return null;
  return {
    orgId: share.orgId,
    caseId: share.caseId,
    studyUids: studyUidsForCase(caseData),
  };
}

// ============================================================================
// orgId-scoped Finding API
// ============================================================================

/** Append a finding to a case. Returns the updated case. */
export async function createFinding(
  orgId: string,
  caseId: string,
  finding: Finding,
  userId = "legacy-author"
): Promise<Case> {
  const prepared = await prepareWithInventory(finding, {});
  return mutateCase(orgId, caseId, data => {
    if (data.findings.some(f => f.id === finding.id)) throw new FindingConflict("Finding already exists");
    const version = Math.max(0, ...data.findingVersions!.filter(v => v.findingId === finding.id).map(v => v.version)) + 1;
    const f = { ...prepared, order: finding.order || data.findings.length + 1, currentVersion: version, status: "needs_review" as const, approvedVersion: undefined };
    data.findings.push(f);
    data.findingVersions!.push(snapshot(f, version, userId, nowIso()));
    data.updatedAt = nowIso();
    return data;
  });
}

/**
 * Append new draft identities from a compiled take without replacing expert versions.
 * The track already stored on the capture session is the only source of
 * viewer anchors. Draft text is label, description, points, times, and rank.
 */
export async function commitLiveTeachingPack(
  orgId: string,
  caseId: string,
  input: CompiledTakeCommit
): Promise<Case> {
  return mutateCase(orgId, caseId, data => {
  const sessions = data.captureSessions ? [...data.captureSessions] : [];
  const session = sessions.find((item) => item.id === input.captureSessionId);
  if (!session?.track) throw new Error("Recording not found for this case.");
  const transcript = (input.transcript ?? session.transcript ?? "").trim();
  const findings = findingsFromCompiledTake({
    captureSessionId: session.id,
    track: session.track,
    drafted: input.findings,
    markerDecisions: input.markerDecisions,
    voice: input.voice,
    seriesInstanceUID: input.seriesInstanceUID,
    studyInstanceUID: input.studyInstanceUID,
  });
  if (!findings.length && !input.markerDecisions?.length) throw new Error("No findings to store.");
  session.markerDecisions = structuredClone(input.markerDecisions ?? []);
  if (transcript) session.transcript = transcript;
  data.captureSessions = sessions;
  for (const f of findings) {
    // Stable take/marker or segment identity: retries never overwrite expert edits.
    const draftKey = f.markerId ?? f.segmentId;
    if (data.findingVersions!.some(v => v.content.captureSessionId === f.captureSessionId &&
      (v.content.markerId ?? v.content.segmentId ?? `interval:${v.content.tStartMs ?? 0}:${v.content.tEndMs ?? 0}`) === draftKey)) continue;
    f.id = `lt_${f.captureSessionId}_${hashContent(f.markerId ?? f.segmentId).slice(0, 16)}`;
    f.currentVersion = 1; f.status = "needs_review"; f.anchorStatus ??= "legacy_index";
    data.findings.push(f);
    data.findingVersions!.push(snapshot(f, 1, "compile", nowIso()));
  }
  const ranked = input.findings
    .filter((draft) => draft.label.trim())
    .map((draft, index) => ({
      draft,
      index,
      rank: Number.isFinite(Number(draft.clinicalImportance)) && Number(draft.clinicalImportance) > 0
        ? Math.round(Number(draft.clinicalImportance))
        : index + 1,
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((row) => row.draft);
  data.liveTeachingPack = materializeLiveTeachingPack({
    caseId,
    modality: data.modality,
    clinicalQuestion: data.clinicalHistory,
    diagnosis: data.primaryDiagnosis,
    findings,
    prose: findings.map((finding, index) => {
      const draft = ranked[index];
      return {
        id: finding.id,
        tStartMs: finding.tStartMs,
        label: finding.label,
        whatToNotice: draft?.whatToNotice ?? finding.description,
        pearl: draft?.pearl,
        mimics: draft?.mimics,
        clinicalImportance: finding.order,
        whyClinicallyFirst: draft?.whyClinicallyFirst,
        reportLine: draft?.reportLine ?? finding.reportGold,
        landmark: draft?.landmark ?? finding.landmark,
      };
    }),
    studySeriesUIDs: (data.studyRefs ?? []).flatMap((ref) => ref.seriesInstanceUIDs ?? []),
  });
  data.updatedAt = nowIso();
  return data;
  });
}

/** Persist a continuous-capture demonstration (parent track + transcript). */
export async function appendCaptureSession(
  orgId: string,
  caseId: string,
  session: CaptureSession
): Promise<Case> {
  return mutateCase(orgId, caseId, data => {
  const list = data.captureSessions ? [...data.captureSessions] : [];
  const idx = list.findIndex((s) => s.id === session.id);
  if (idx >= 0 && list[idx].manifest) {
    const retained = list[idx];
    if (retained.manifest!.status !== "complete") throw new Error("Complete capture sync before saving the take");
    // Client save paths cannot replace chunk receipts, render evidence or offsets.
    list[idx] = { ...retained, audioUrl: session.audioUrl ?? retained.audioUrl, transcript: session.transcript ?? retained.transcript,
      track: { ...retained.track, audioUrl: session.audioUrl ?? retained.track.audioUrl } };
  } else if (idx >= 0) list[idx] = session;
  else {
    if (session.track.captureSessionId) throw new Error("Retained capture session not found");
    list.push(session);
  }
  data.captureSessions = list;
  data.updatedAt = nowIso();
  return data;
  });
}

/** Patch one finding's fields. Returns the updated case. */
export async function updateFindingScoped(
  orgId: string,
  caseId: string,
  findingId: string,
  patch: Partial<Finding>,
  userId = "legacy-author"
): Promise<Case> {
  const data = await getCaseForOrg(orgId, caseId);
  const current = data?.findings.find(f => f.id === findingId);
  if (!current) throw new FindingConflict("Finding not found", 404);
  return createVersion(orgId, caseId, findingId, patch, { expectedVersion: current.currentVersion!, userId });
}

/** Delete one finding. Returns the updated case. */
export async function deleteFindingScoped(
  orgId: string,
  caseId: string,
  findingId: string
): Promise<Case> {
  return mutateCase(orgId, caseId, data => {
  data.findings = data.findings.filter((f) => f.id !== findingId);
  data.updatedAt = nowIso();
  return data;
  });
}

/** Reorder findings; `orderedIds` is the new sequence (sets order to index+1). */
export async function reorderFindingsScoped(
  orgId: string,
  caseId: string,
  orderedIds: string[]
): Promise<Case> {
  return mutateCase(orgId, caseId, data => {
  const rank = new Map(orderedIds.map((id, i) => [id, i + 1]));
  for (const f of data.findings) {
    const r = rank.get(f.id);
    if (r != null) f.order = r;
  }
  data.findings.sort((a, b) => a.order - b.order);
  data.updatedAt = nowIso();
  return data;
  });
}

// ============================================================================
// orgId-scoped Patient API
// ============================================================================

export async function listPatients(orgId: string): Promise<Patient[]> {
  const all = await patients.find({ orgId });
  return all.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export async function getPatient(orgId: string, patientId: string): Promise<Patient | null> {
  const p = await patients.get(patientId);
  return p && p.orgId === orgId ? p : null;
}

export interface CreatePatientInput {
  id?: string;
  displayName: string;
  mrnHash?: string;
}

export async function createPatient(orgId: string, input: CreatePatientInput): Promise<Patient> {
  const now = nowIso();
  const patient: Patient = {
    id: input.id ? safeId(input.id) : genId("pat"),
    orgId,
    displayName: input.displayName,
    mrnHash: input.mrnHash,
    createdAt: now,
    updatedAt: now,
  };
  await patients.put(patient);
  return patient;
}

export async function updatePatient(
  orgId: string,
  patientId: string,
  patch: Partial<Pick<Patient, "displayName" | "mrnHash">>
): Promise<Patient | null> {
  const current = await getPatient(orgId, patientId);
  if (!current) return null;
  const updated: Patient = { ...current, ...patch, id: patientId, orgId, updatedAt: nowIso() };
  await patients.put(updated);
  return updated;
}

export async function deletePatient(orgId: string, patientId: string): Promise<boolean> {
  const current = await getPatient(orgId, patientId);
  if (!current) return false;
  return patients.remove(patientId);
}

// ============================================================================
// orgId-scoped Study API + patient chronology
// ============================================================================

export async function listStudies(orgId: string, patientId?: string): Promise<Study[]> {
  return studies.find({ orgId, patientId });
}

export async function getStudy(orgId: string, studyId: string): Promise<Study | null> {
  const s = await studies.get(studyId);
  return s && s.orgId === orgId ? s : null;
}

/** Find a study by its DICOM StudyInstanceUID within an org. */
export async function getStudyByUID(
  orgId: string,
  studyInstanceUID: string
): Promise<Study | null> {
  // On the /api/dicomweb authorization path — must be an indexed lookup.
  const all = await studies.find({ orgId, studyInstanceUID });
  return all[0] ?? null;
}

export interface CreateStudyInput {
  id?: string;
  patientId: string;
  studyInstanceUID: string;
  studyDate?: string;
  modality?: string;
  description?: string;
  orthancStudyId?: string;
  seriesInstanceUIDs?: string[];
}

export async function createStudy(orgId: string, input: CreateStudyInput): Promise<Study> {
  const now = nowIso();
  const study: Study = {
    id: input.id ? safeId(input.id) : genId("stu"),
    orgId,
    patientId: input.patientId,
    studyInstanceUID: input.studyInstanceUID,
    studyDate: input.studyDate,
    modality: input.modality,
    description: input.description,
    orthancStudyId: input.orthancStudyId,
    seriesInstanceUIDs: input.seriesInstanceUIDs ?? [],
    createdAt: now,
    updatedAt: now,
  };
  await studies.put(study);
  return study;
}

export async function updateStudy(
  orgId: string,
  studyId: string,
  patch: Partial<
    Pick<
      Study,
      | "studyDate"
      | "modality"
      | "description"
      | "orthancStudyId"
      | "seriesInstanceUIDs"
      | "patientId"
    >
  >
): Promise<Study | null> {
  const current = await getStudy(orgId, studyId);
  if (!current) return null;
  const updated: Study = { ...current, ...patch, id: studyId, orgId, updatedAt: nowIso() };
  await studies.put(updated);
  return updated;
}

export async function deleteStudy(orgId: string, studyId: string): Promise<boolean> {
  const current = await getStudy(orgId, studyId);
  if (!current) return false;
  return studies.remove(studyId);
}

/**
 * Patient chronology: a patient's studies ordered by studyDate (ascending, so
 * oldest "prior" first, newest "current" last). Studies without a date sort to
 * the end. This is what the UI uses to lay out "prior vs current".
 */
export async function listStudiesChronological(
  orgId: string,
  patientId: string
): Promise<Study[]> {
  const list = await listStudies(orgId, patientId);
  return list.sort((a, b) => {
    if (a.studyDate && b.studyDate) return a.studyDate.localeCompare(b.studyDate);
    if (a.studyDate) return -1;
    if (b.studyDate) return 1;
    return a.createdAt.localeCompare(b.createdAt);
  });
}

// ============================================================================
// Catalog — the filterable case library (CLAUDE.md §2). A single org-scoped
// query that the public /api/catalog route and the catalog pages share.
// ============================================================================

export interface CatalogFilter {
  system?: BodySystem;
  difficulty?: Difficulty;
  modality?: string;
  specialty?: string;
  authorId?: string;
  /** Free-text search over title / tags / specialty. */
  q?: string;
  /** Filter by publication status (defaults to all when omitted). */
  status?: CaseStatus;
  /** Sort key. Defaults to most-recently-updated. */
  sort?: "recent" | "title" | "difficulty";
}

const DIFFICULTY_RANK: Record<Difficulty, number> = {
  beginner: 0,
  intermediate: 1,
  advanced: 2,
};

type MarketplaceVisibility = "marketplace" | "org" | "private";

function visibilityOf(record: unknown): MarketplaceVisibility | undefined {
  const vis = (record as { visibility?: string } | null | undefined)?.visibility;
  if (vis === "marketplace" || vis === "org" || vis === "private") return vis;
  return undefined;
}

export function isPublicMarketplaceCase(c: Case): boolean {
  const vis = visibilityOf(c);
  return (
    c.status === "published" &&
    vis !== "org" &&
    vis !== "private" &&
    !isPlaceholderCatalogCase(c)
  );
}

export function isPublicMarketplaceCourse(c: Course): boolean {
  const vis = visibilityOf(c);
  return (
    c.status === "published" &&
    vis !== "org" &&
    vis !== "private" &&
    !isPlaceholderCourse(c)
  );
}

export function isPublicMarketplacePlaylist(p: Playlist): boolean {
  const vis = visibilityOf(p);
  return vis !== "org" && vis !== "private" && !isPlaceholderPlaylist(p);
}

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

export interface CatalogPageQuery extends CatalogFilter {
  page?: number;
  limit?: number;
}

export interface CatalogPageResult {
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
  caseCountByAuthor: Record<string, number>;
  courseCountByAuthor: Record<string, number>;
}

const CATALOG_SUMMARY_PROJECTION: Projection = {
  _id: 1,
  caseId: 1,
  orgId: 1,
  visibility: 1,
  title: 1,
  modality: 1,
  status: 1,
  system: 1,
  difficulty: 1,
  specialty: 1,
  authorId: 1,
  tags: 1,
  updatedAt: 1,
  "findings.id": 1,
};

const MARKETPLACE_AUTHOR_CASE_PROJECTION: Projection = {
  _id: 1,
  caseId: 1,
  orgId: 1,
  visibility: 1,
  status: 1,
  authorId: 1,
};

/**
 * Strip a full Case / projected Mongo doc down to the tiny scalar summary
 * needed by `/library` and `GET /api/catalog` (no findings, sopInstanceUIDs,
 * studyRefs, rawReport, captureSessions, liveTeachingPack, clinicalHistory,
 * or technique).
 */
export function toCatalogCaseSummary(
  raw: Partial<CaseStored> & { id?: string; caseId?: string }
): CatalogCaseSummary {
  const caseId = raw.caseId ?? raw.id ?? "";
  return {
    caseId,
    title: raw.title ?? caseId,
    modality: raw.modality ?? "CT",
    status: raw.status ?? "published",
    ...(raw.system ? { system: raw.system } : {}),
    ...(raw.difficulty ? { difficulty: raw.difficulty } : {}),
    ...(raw.specialty ? { specialty: raw.specialty } : {}),
    ...(raw.authorId ? { authorId: raw.authorId } : {}),
    ...(raw.tags && raw.tags.length > 0 ? { tags: raw.tags } : {}),
    ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
    findingCount: Array.isArray(raw.findings) ? raw.findings.length : 0,
  };
}

function isPublicCatalogRaw(raw: Partial<CaseStored>): boolean {
  const status = raw.status ?? "published";
  const vis = visibilityOf(raw);
  return (
    status === "published" &&
    vis !== "org" &&
    vis !== "private" &&
    !isPlaceholderCatalogCase(raw)
  );
}

function matchesModalityFilter(caseModality: string, want: string): boolean {
  if (want === "CR") return caseModality === "CR" || caseModality === "DX";
  return caseModality === want;
}

async function buildCatalogSnapshot(orgId: string): Promise<CachedCatalogSnapshot> {
  const [rawCases, allAuthors, rawCourses, allPlaylists] = await Promise.all([
    casesStore.find({ status: "published" }, CATALOG_SUMMARY_PROJECTION),
    authorsStore.all(),
    coursesStore.find({ status: "published" }),
    playlistsStore.all(),
  ]);

  const cases: CatalogCaseSummary[] = [];
  const visibleCaseIds = new Set<string>();
  const activeAuthorIds = new Set<string>();
  const systemsSet = new Set<BodySystem>();
  const difficultiesSet = new Set<Difficulty>();
  const modalitiesSet = new Set<string>();
  const specialtiesSet = new Set<string>();
  const byModality = { CT: 0, MR: 0, CR: 0 };
  const byDifficulty = { beginner: 0, intermediate: 0, advanced: 0 };
  const bySystemMap = new Map<BodySystem, number>();
  const caseCountByAuthor: Record<string, number> = {};

  for (const raw of rawCases) {
    if (isPlaceholderCatalogCase(raw)) continue;
    const recOrgId = raw.orgId ?? DEFAULT_ORG_ID;
    const isPublic = isPublicCatalogRaw(raw);
    if (recOrgId !== orgId && !isPublic) continue;
    if ((raw.status ?? "published") !== "published") continue;

    const summary = toCatalogCaseSummary(raw);
    cases.push(summary);
    visibleCaseIds.add(summary.caseId);

    if (isPublic && summary.authorId) activeAuthorIds.add(summary.authorId);
    if (summary.authorId) {
      caseCountByAuthor[summary.authorId] = (caseCountByAuthor[summary.authorId] ?? 0) + 1;
    }
    if (summary.system) {
      systemsSet.add(summary.system);
      bySystemMap.set(summary.system, (bySystemMap.get(summary.system) ?? 0) + 1);
    }
    if (summary.difficulty) {
      difficultiesSet.add(summary.difficulty);
      if (summary.difficulty in byDifficulty) byDifficulty[summary.difficulty] += 1;
    }
    if (summary.modality) {
      modalitiesSet.add(summary.modality);
      if (summary.modality === "CT") byModality.CT += 1;
      else if (summary.modality === "MR") byModality.MR += 1;
      else if (summary.modality === "CR" || summary.modality === "DX") byModality.CR += 1;
    }
    if (summary.specialty) specialtiesSet.add(summary.specialty);
  }

  // Default order: most recently updated first.
  cases.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));

  const matchedCourses = rawCourses
    .filter((c) => c.orgId === orgId || isPublicMarketplaceCourse(c))
    .filter((c) => !isPlaceholderCourse(c))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));

  const courseCountByAuthor: Record<string, number> = {};
  for (const course of matchedCourses) {
    if (isPublicMarketplaceCourse(course) && course.authorId) {
      activeAuthorIds.add(course.authorId);
    }
    if (course.authorId) {
      courseCountByAuthor[course.authorId] = (courseCountByAuthor[course.authorId] ?? 0) + 1;
    }
  }

  // Strip multi-thousand-element caseIds arrays from catalog rails; cards only
  // display `caseCount`, keeping /library SSR and /api/catalog tiny (~15 KB).
  const courses: CatalogCourseSummary[] = matchedCourses.map((c) => ({
    ...c,
    caseCount: c.caseIds.length,
    caseIds: [],
  }));

  const authors = allAuthors
    .filter((a) => {
      if (isPlaceholderAuthor(a)) return false;
      if (a.orgId === orgId) return true;
      const vis = visibilityOf(a);
      if (vis === "org" || vis === "private") return false;
      if (a.name.trim().toLowerCase() === "your teaching profile") return false;
      return a.verification === "verified" || activeAuthorIds.has(a.id);
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const playlists: CatalogPlaylistSummary[] = allPlaylists
    .filter((p) => {
      if (isPlaceholderPlaylist(p)) return false;
      if (p.orgId === orgId) return true;
      if (!isPublicMarketplacePlaylist(p)) return false;
      return p.caseIds.some((id) => visibleCaseIds.has(id));
    })
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    .map((p) => ({
      ...p,
      caseCount: p.caseIds.length,
      caseIds: [],
    }));

  const counts: CatalogCounts = {
    total: cases.length,
    byModality,
    byDifficulty,
    bySystem: [...bySystemMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([system, count]) => ({ system, count })),
  };

  const facets: CatalogFacets = {
    systems: [...systemsSet],
    difficulties: [...difficultiesSet],
    modalities: [...modalitiesSet].sort(),
    specialties: [...specialtiesSet].sort(),
  };

  const builtAt = Date.now();
  return {
    freshUntil: builtAt + CATALOG_CACHE_FRESH_MS,
    staleUntil: builtAt + CATALOG_CACHE_STALE_MS,
    cases,
    facets,
    counts,
    authors,
    courses,
    playlists,
    caseCountByAuthor,
    courseCountByAuthor,
  };
}

function refreshCatalogSnapshot(orgId: string): Promise<CachedCatalogSnapshot> {
  const existing = catalogSnapshotInflight.get(orgId);
  if (existing) return existing;

  const promise = buildCatalogSnapshot(orgId)
    .then((snapshot) => {
      catalogSnapshotCache.set(orgId, snapshot);
      return snapshot;
    })
    .finally(() => {
      catalogSnapshotInflight.delete(orgId);
    });
  catalogSnapshotInflight.set(orgId, promise);
  return promise;
}

async function loadCatalogSnapshot(orgId: string): Promise<CachedCatalogSnapshot> {
  const now = Date.now();
  const cached = catalogSnapshotCache.get(orgId);
  if (cached && cached.freshUntil > now) return cached;
  if (cached && cached.staleUntil > now) {
    // Serve stale immediately (<1ms) and refresh in the background so no user
    // ever waits on a periodic cache rebuild.
    void refreshCatalogSnapshot(orgId).catch(() => undefined);
    return cached;
  }
  return refreshCatalogSnapshot(orgId);
}

/**
 * Paginated, cached catalog query for `/library` SSR and `GET /api/catalog`.
 * Returns ONLY one page of lightweight case summaries (default 24) alongside
 * precomputed facet counts across the entire library (<50ms warm, <60KB HTML).
 */
export async function queryCatalogPage(
  orgId: string,
  query: CatalogPageQuery = {}
): Promise<CatalogPageResult> {
  const snapshot = await loadCatalogSnapshot(orgId);
  const q = query.q?.trim().toLowerCase();

  let matched = snapshot.cases;
  if (
    query.system ||
    query.difficulty ||
    query.modality ||
    query.specialty ||
    query.authorId ||
    q
  ) {
    matched = snapshot.cases.filter((c) => {
      if (query.system && c.system !== query.system) return false;
      if (query.difficulty && c.difficulty !== query.difficulty) return false;
      if (query.modality && !matchesModalityFilter(c.modality, query.modality)) return false;
      if (query.specialty && c.specialty !== query.specialty) return false;
      if (query.authorId && c.authorId !== query.authorId) return false;
      if (q) {
        const haystack = [
          c.title,
          c.specialty ?? "",
          c.modality,
          c.system ?? "",
          ...(c.tags ?? []),
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }

  const sort = query.sort ?? "recent";
  const ordered =
    sort === "recent"
      ? matched
      : [...matched].sort((a, b) => {
          if (sort === "title") return a.title.localeCompare(b.title);
          if (sort === "difficulty") {
            const ra = a.difficulty ? DIFFICULTY_RANK[a.difficulty] : 99;
            const rb = b.difficulty ? DIFFICULTY_RANK[b.difficulty] : 99;
            if (ra !== rb) return ra - rb;
            return a.title.localeCompare(b.title);
          }
          return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
        });

  const limit = Math.min(100, Math.max(1, Math.floor(query.limit ?? 24)));
  const page = Math.max(1, Math.floor(query.page ?? 1));
  const start = (page - 1) * limit;
  const pageCases = ordered.slice(start, start + limit);

  return {
    cases: pageCases,
    total: ordered.length,
    page,
    limit,
    hasMore: start + pageCases.length < ordered.length,
    counts: snapshot.counts,
    facets: snapshot.facets,
    authors: snapshot.authors,
    courses: snapshot.courses,
    playlists: snapshot.playlists,
    caseCountByAuthor: snapshot.caseCountByAuthor,
    courseCountByAuthor: snapshot.courseCountByAuthor,
  };
}

/**
 * Lightweight catalog listing for `/library` and `GET /api/catalog`.
 * Uses MongoDB server-side projection so thousands of cases return in <500 KB
 * instead of tens of megabytes of findings/studyRefs/reports.
 */
export async function listCatalogCaseSummaries(
  orgId: string,
  filter: CatalogFilter = {}
): Promise<CatalogCaseSummary[]> {
  const baseFilter = {
    system: filter.system,
    difficulty: filter.difficulty,
    authorId: filter.authorId,
  };
  let candidates: CaseStored[];
  if (filter.status === "draft") {
    candidates = await casesStore.find(
      { orgId, status: "draft", ...baseFilter },
      CATALOG_SUMMARY_PROJECTION
    );
  } else if (filter.status === "published") {
    candidates = await casesStore.find(
      { status: "published", ...baseFilter },
      CATALOG_SUMMARY_PROJECTION
    );
  } else {
    const [own, pub] = await Promise.all([
      casesStore.find({ orgId, ...baseFilter }, CATALOG_SUMMARY_PROJECTION),
      casesStore.find({ status: "published", ...baseFilter }, CATALOG_SUMMARY_PROJECTION),
    ]);
    const byId = new Map<string, CaseStored>();
    for (const raw of own) byId.set(raw.caseId ?? raw.id, raw);
    for (const raw of pub) {
      const id = raw.caseId ?? raw.id;
      if (!byId.has(id)) byId.set(id, raw);
    }
    candidates = [...byId.values()];
  }

  const q = filter.q?.trim().toLowerCase();

  const matched = candidates
    .filter((raw) => {
      const recOrgId = raw.orgId ?? DEFAULT_ORG_ID;
      const recStatus = raw.status ?? "published";
      if (isPlaceholderCatalogCase(raw)) return false;
      if (recOrgId !== orgId && !isPublicCatalogRaw(raw)) return false;
      if (filter.status && recStatus !== filter.status) return false;
      if (filter.system && raw.system !== filter.system) return false;
      if (filter.difficulty && raw.difficulty !== filter.difficulty) return false;
      if (filter.modality && raw.modality !== filter.modality) return false;
      if (filter.specialty && raw.specialty !== filter.specialty) return false;
      if (filter.authorId && raw.authorId !== filter.authorId) return false;
      if (q) {
        const haystack = [
          raw.title ?? "",
          raw.specialty ?? "",
          raw.modality ?? "",
          raw.system ?? "",
          ...(raw.tags ?? []),
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    })
    .map(toCatalogCaseSummary);

  const sort = filter.sort ?? "recent";
  return matched.sort((a, b) => {
    if (sort === "title") return a.title.localeCompare(b.title);
    if (sort === "difficulty") {
      const ra = a.difficulty ? DIFFICULTY_RANK[a.difficulty] : 99;
      const rb = b.difficulty ? DIFFICULTY_RANK[b.difficulty] : 99;
      if (ra !== rb) return ra - rb;
      return a.title.localeCompare(b.title);
    }
    return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
  });
}

/**
 * List catalog cases visible to `orgId`: the org's own matching cases plus
 * published public marketplace cases from any verified/teacher org.
 * Drafts and org-private cases never cross org boundaries.
 */
export async function listCatalogCases(
  orgId: string,
  filter: CatalogFilter = {}
): Promise<Case[]> {
  const baseFilter = {
    system: filter.system,
    difficulty: filter.difficulty,
    authorId: filter.authorId,
  };
  let candidates: Case[];
  if (filter.status === "draft") {
    candidates = (await casesStore.find({ orgId, status: "draft", ...baseFilter })).map(normalizeCase);
  } else if (filter.status === "published") {
    candidates = (await casesStore.find({ status: "published", ...baseFilter })).map(normalizeCase);
  } else {
    const [own, pub] = await Promise.all([
      casesStore.find({ orgId, ...baseFilter }),
      casesStore.find({ status: "published", ...baseFilter }),
    ]);
    const byId = new Map<string, Case>();
    for (const raw of own) {
      const c = normalizeCase(raw);
      byId.set(c.caseId, c);
    }
    for (const raw of pub) {
      const c = normalizeCase(raw);
      if (!byId.has(c.caseId)) byId.set(c.caseId, c);
    }
    candidates = [...byId.values()];
  }

  const q = filter.q?.trim().toLowerCase();

  const matched = candidates.filter((c) => {
    if (isPlaceholderCatalogCase(c)) return false;
    if (c.orgId !== orgId && !isPublicMarketplaceCase(c)) return false;
    if (filter.status && c.status !== filter.status) return false;
    if (filter.system && c.system !== filter.system) return false;
    if (filter.difficulty && c.difficulty !== filter.difficulty) return false;
    if (filter.modality && c.modality !== filter.modality) return false;
    if (filter.specialty && c.specialty !== filter.specialty) return false;
    if (filter.authorId && c.authorId !== filter.authorId) return false;
    if (q) {
      const haystack = [
        c.title,
        c.specialty ?? "",
        c.modality,
        c.system ?? "",
        ...(c.tags ?? []),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });

  const sort = filter.sort ?? "recent";
  return matched.sort((a, b) => {
    if (sort === "title") return a.title.localeCompare(b.title);
    if (sort === "difficulty") {
      const ra = a.difficulty ? DIFFICULTY_RANK[a.difficulty] : 99;
      const rb = b.difficulty ? DIFFICULTY_RANK[b.difficulty] : 99;
      if (ra !== rb) return ra - rb;
      return a.title.localeCompare(b.title);
    }
    return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
  });
}

const THUMBNAIL_CASE_PROJECTION: Projection = {
  _id: 1,
  caseId: 1,
  orgId: 1,
  status: 1,
  visibility: 1,
  modality: 1,
  studyRefs: 1,
  "findings.order": 1,
  "findings.studyInstanceUID": 1,
  "findings.seriesInstanceUID": 1,
  "findings.sopInstanceUID": 1,
  "findings.sopInstanceUIDs": 1,
  "findings.windowWidth": 1,
  "findings.windowCenter": 1,
  "findings.anchors": 1,
};

const STUDY_UID_INDEX_PROJECTION: Projection = {
  _id: 1,
  caseId: 1,
  orgId: 1,
  status: 1,
  visibility: 1,
  "studyRefs.studyInstanceUID": 1,
  "findings.studyInstanceUID": 1,
  "findings.anchors.studyInstanceUID": 1,
};

/** Read a single case for learner/catalog viewing (own org OR published public marketplace). */
export async function getMarketplaceCase(orgId: string, caseId: string): Promise<Case | null> {
  const raw = await casesStore.get(caseId);
  if (!raw) return null;
  const c = normalizeCase(raw);
  if (c.orgId === orgId || isPublicMarketplaceCase(c)) return c;
  return null;
}

/** Lightweight projected read for `/api/cases/[caseId]/thumbnail` (skips reports/sessions/packs). */
export async function getMarketplaceCaseForThumbnail(
  orgId: string,
  caseId: string
): Promise<Case | null> {
  const raw = await casesStore.get(caseId, THUMBNAIL_CASE_PROJECTION);
  if (!raw) return null;
  const c = normalizeCase(raw);
  if (c.orgId === orgId || isPublicMarketplaceCase(c)) return c;
  return null;
}

async function buildStudyUidIndex(): Promise<CachedStudyUidIndex> {
  const published = await casesStore.find({ status: "published" }, STUDY_UID_INDEX_PROJECTION);
  const byOrg = new Map<string, Set<string>>();
  const marketplaceOwner = new Map<string, string>();
  for (const raw of published) {
    const c = normalizeCase(raw);
    const uids = studyUidsForCase(c);
    if (uids.length === 0) continue;
    let orgSet = byOrg.get(c.orgId);
    if (!orgSet) {
      orgSet = new Set<string>();
      byOrg.set(c.orgId, orgSet);
    }
    const isPublic = isPublicMarketplaceCase(c);
    for (const uid of uids) {
      orgSet.add(uid);
      if (isPublic && !marketplaceOwner.has(uid)) {
        marketplaceOwner.set(uid, c.orgId);
      }
    }
  }
  const builtAt = Date.now();
  return {
    freshUntil: builtAt + CATALOG_CACHE_FRESH_MS,
    staleUntil: builtAt + CATALOG_CACHE_STALE_MS,
    byOrg,
    marketplaceOwner,
  };
}

function refreshStudyUidIndex(): Promise<CachedStudyUidIndex> {
  if (studyUidIndexInflight) return studyUidIndexInflight;
  const promise = buildStudyUidIndex()
    .then((idx) => {
      studyUidIndexCache = idx;
      return idx;
    })
    .finally(() => {
      studyUidIndexInflight = null;
    });
  studyUidIndexInflight = promise;
  return promise;
}

async function loadStudyUidIndex(): Promise<CachedStudyUidIndex> {
  const now = Date.now();
  if (studyUidIndexCache && studyUidIndexCache.freshUntil > now) return studyUidIndexCache;
  if (studyUidIndexCache && studyUidIndexCache.staleUntil > now) {
    void refreshStudyUidIndex().catch(() => undefined);
    return studyUidIndexCache;
  }
  return refreshStudyUidIndex();
}

/** Fast projected + cached set of published study UIDs owned by `orgId`. */
export async function listPublishedStudyUidsForOrg(orgId: string): Promise<Set<string>> {
  const idx = await loadStudyUidIndex();
  return idx.byOrg.get(orgId) ?? new Set<string>();
}

/** Resolve owning org for a StudyInstanceUID referenced by any published marketplace case. */
export async function resolveMarketplaceStudyOrg(studyUid: string): Promise<string | null> {
  const want = studyUid.trim();
  if (!want) return null;
  const idx = await loadStudyUidIndex();
  return idx.marketplaceOwner.get(want) ?? null;
}

/** Distinct facet values present in cases visible to this org's catalog. */
export interface CatalogFacets {
  systems: BodySystem[];
  difficulties: Difficulty[];
  modalities: string[];
  specialties: string[];
}

export async function getCatalogFacets(orgId: string): Promise<CatalogFacets> {
  const all = await casesStore.find({ status: "published" }, CATALOG_SUMMARY_PROJECTION);
  const systems = new Set<BodySystem>();
  const difficulties = new Set<Difficulty>();
  const modalities = new Set<string>();
  const specialties = new Set<string>();
  for (const c of all) {
    if (isPlaceholderCatalogCase(c)) continue;
    const recOrgId = c.orgId ?? DEFAULT_ORG_ID;
    if (recOrgId !== orgId && !isPublicCatalogRaw(c)) continue;
    if (c.system) systems.add(c.system);
    if (c.difficulty) difficulties.add(c.difficulty);
    if (c.modality) modalities.add(c.modality);
    if (c.specialty) specialties.add(c.specialty);
  }
  return {
    systems: [...systems],
    difficulties: [...difficulties],
    modalities: [...modalities].sort(),
    specialties: [...specialties].sort(),
  };
}

// ============================================================================
// orgId-scoped Author API
// ============================================================================

export async function listAuthors(orgId: string): Promise<Author[]> {
  const all = await authorsStore.find({ orgId });
  return all.sort((a, b) => a.name.localeCompare(b.name));
}

export async function getAuthor(orgId: string, authorId: string): Promise<Author | null> {
  const a = await authorsStore.get(authorId);
  return a && a.orgId === orgId ? a : null;
}

/** Authors visible in the public marketplace catalog (own org + verified/published creators). */
export async function listMarketplaceAuthors(orgId: string): Promise<Author[]> {
  const [allAuthors, pubCases, pubCourses] = await Promise.all([
    authorsStore.all(),
    casesStore.find({ status: "published" }, MARKETPLACE_AUTHOR_CASE_PROJECTION),
    coursesStore.find({ status: "published" }),
  ]);
  const activeAuthorIds = new Set<string>();
  for (const raw of pubCases) {
    if (isPublicCatalogRaw(raw) && raw.authorId) activeAuthorIds.add(raw.authorId);
  }
  for (const course of pubCourses) {
    if (isPublicMarketplaceCourse(course) && course.authorId) {
      activeAuthorIds.add(course.authorId);
    }
  }
  return allAuthors
    .filter((a) => {
      if (isPlaceholderAuthor(a)) return false;
      if (a.orgId === orgId) return true;
      const vis = visibilityOf(a);
      if (vis === "org" || vis === "private") return false;
      if (a.name.trim().toLowerCase() === "your teaching profile") return false;
      return a.verification === "verified" || activeAuthorIds.has(a.id);
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Read an author profile across orgs when publicly active/verified (or owned by orgId). */
export async function getMarketplaceAuthor(orgId: string, authorId: string): Promise<Author | null> {
  const a = await authorsStore.get(authorId);
  if (!a || isPlaceholderAuthor(a)) return null;
  if (a.orgId === orgId) return a;
  const vis = visibilityOf(a);
  if (vis === "org" || vis === "private") return null;
  if (a.verification === "verified") return a;
  const [authorCases, authorCourses] = await Promise.all([
    casesStore.find({ authorId: a.id, status: "published" }),
    coursesStore.find({ authorId: a.id, status: "published" }),
  ]);
  const hasPublicCase = authorCases.some((raw) => isPublicMarketplaceCase(normalizeCase(raw)));
  const hasPublicCourse = authorCourses.some((course) => isPublicMarketplaceCourse(course));
  if (hasPublicCase || hasPublicCourse) return a;
  return null;
}

export interface CreateAuthorInput {
  id?: string;
  name: string;
  avatarUrl?: string;
  bio?: string;
  institution?: string;
  credentials?: string;
  subspecialties?: BodySystem[];
  socials?: Author["socials"];
}

export async function createAuthor(orgId: string, input: CreateAuthorInput): Promise<Author> {
  const now = nowIso();
  const author: Author = {
    id: input.id ? safeId(input.id) : genId("auth"),
    orgId,
    name: input.name,
    avatarUrl: input.avatarUrl,
    bio: input.bio,
    institution: input.institution,
    credentials: input.credentials,
    subspecialties: input.subspecialties,
    socials: input.socials,
    createdAt: now,
    updatedAt: now,
  };
  await authorsStore.put(author);
  return author;
}

export async function updateAuthor(
  orgId: string,
  authorId: string,
  patch: Partial<
    Pick<
      Author,
      | "name"
      | "avatarUrl"
      | "bio"
      | "institution"
      | "credentials"
      | "subspecialties"
      | "socials"
      | "userId"
      | "verification"
      | "voice"
    >
  >
): Promise<Author | null> {
  const current = await getAuthor(orgId, authorId);
  if (!current) return null;
  const updated: Author = { ...current, ...patch, id: authorId, orgId, updatedAt: nowIso() };
  await authorsStore.put(updated);
  return updated;
}

export async function deleteAuthor(orgId: string, authorId: string): Promise<boolean> {
  const current = await getAuthor(orgId, authorId);
  if (!current) return false;
  return authorsStore.remove(authorId);
}

/**
 * The org's single "primary" author — a placeholder seam for the
 * authenticated user until Clerk + a first-class `AuthorProfile` land
 * (CLAUDE.md §6). Lazily creates one the first time it's requested so the
 * Studio profile editor always has something to edit. Callers don't change
 * when real auth replaces this with the session user's own profile.
 */
export async function getPrimaryAuthor(orgId: string): Promise<Author> {
  const existing = await listAuthors(orgId);
  if (existing.length > 0) return existing[0];
  return createAuthor(orgId, { name: "Your teaching profile" });
}

// ============================================================================
// orgId-scoped Course API
// ============================================================================

export interface ListCoursesOpts {
  status?: CaseStatus;
  system?: BodySystem;
  difficulty?: Difficulty;
  authorId?: string;
  excludeId?: string;
}

export async function listCourses(orgId: string, opts: ListCoursesOpts = {}): Promise<Course[]> {
  const all = await coursesStore.find({ orgId, status: opts.status });
  return all
    .filter((c) => (opts.system ? c.system === opts.system : true))
    .filter((c) => (opts.difficulty ? c.difficulty === opts.difficulty : true))
    .filter((c) => (opts.authorId ? c.authorId === opts.authorId : true))
    .filter((c) => (opts.excludeId ? c.id !== opts.excludeId : true))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

/** List published public marketplace courses (plus own org courses matching opts). */
export async function listMarketplaceCourses(
  orgId: string,
  opts: ListCoursesOpts = {}
): Promise<Course[]> {
  if (opts.status === "draft") return listCourses(orgId, opts);
  const all =
    opts.status === "published"
      ? await coursesStore.find({ status: "published" })
      : await coursesStore.all();
  return all
    .filter((c) => c.orgId === orgId || isPublicMarketplaceCourse(c))
    .filter((c) => !isPlaceholderCourse(c))
    .filter((c) => (opts.status ? c.status === opts.status : true))
    .filter((c) => (opts.system ? c.system === opts.system : true))
    .filter((c) => (opts.difficulty ? c.difficulty === opts.difficulty : true))
    .filter((c) => (opts.authorId ? c.authorId === opts.authorId : true))
    .filter((c) => (opts.excludeId ? c.id !== opts.excludeId : true))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

export async function listRelatedCourses(
  orgId: string,
  course: Course,
  limit = 6
): Promise<Course[]> {
  const candidates = await listMarketplaceCourses(orgId, {
    status: "published",
    excludeId: course.id,
  });
  return sortRelatedCourses(course, candidates)
    .filter((item) => !isPlaceholderCourse(item))
    .slice(0, limit);
}

export async function getCourse(orgId: string, courseId: string): Promise<Course | null> {
  const c = await coursesStore.get(courseId);
  return c && c.orgId === orgId ? c : null;
}

/** Read a course for learner/catalog pages (own org OR published public marketplace). */
export async function getMarketplaceCourse(
  orgId: string,
  courseId: string
): Promise<Course | null> {
  const c = await coursesStore.get(courseId);
  if (!c) return null;
  if (c.orgId === orgId || isPublicMarketplaceCourse(c)) return c;
  return null;
}

export interface CreateCourseInput {
  id?: string;
  title: string;
  description?: string;
  difficulty?: Difficulty;
  system?: BodySystem;
  authorId?: string;
  caseIds?: string[];
  status?: CaseStatus;
}

export async function createCourse(orgId: string, input: CreateCourseInput): Promise<Course> {
  const now = nowIso();
  const course: Course = {
    id: input.id ? safeId(input.id) : genId("course"),
    orgId,
    title: input.title,
    description: input.description,
    difficulty: input.difficulty,
    system: input.system,
    authorId: input.authorId,
    caseIds: input.caseIds ?? [],
    status: input.status ?? "draft",
    createdAt: now,
    updatedAt: now,
  };
  await coursesStore.put(course);
  return course;
}

export async function updateCourse(
  orgId: string,
  courseId: string,
  patch: Partial<
    Pick<Course, "title" | "description" | "difficulty" | "system" | "authorId" | "caseIds" | "status">
  >
): Promise<Course | null> {
  const current = await getCourse(orgId, courseId);
  if (!current) return null;
  const updated: Course = { ...current, ...patch, id: courseId, orgId, updatedAt: nowIso() };
  await coursesStore.put(updated);
  return updated;
}

export async function deleteCourse(orgId: string, courseId: string): Promise<boolean> {
  const current = await getCourse(orgId, courseId);
  if (!current) return false;
  return coursesStore.remove(courseId);
}

// ============================================================================
// orgId-scoped Playlist API
// ============================================================================

export async function listPlaylists(orgId: string): Promise<Playlist[]> {
  const all = await playlistsStore.find({ orgId });
  return all.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

export async function getPlaylist(orgId: string, playlistId: string): Promise<Playlist | null> {
  const p = await playlistsStore.get(playlistId);
  return p && p.orgId === orgId ? p : null;
}

/** List playlists visible in the marketplace (own org + public playlists with visible published cases). */
export async function listMarketplacePlaylists(orgId: string): Promise<Playlist[]> {
  const [allPlaylists, publicCases] = await Promise.all([
    playlistsStore.all(),
    listCatalogCaseSummaries(orgId, { status: "published" }),
  ]);
  const visibleCaseIds = new Set(publicCases.map((c) => c.caseId));
  return allPlaylists
    .filter((p) => {
      if (isPlaceholderPlaylist(p)) return false;
      if (p.orgId === orgId) return true;
      if (!isPublicMarketplacePlaylist(p)) return false;
      return p.caseIds.some((id) => visibleCaseIds.has(id));
    })
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

/** Read a playlist for learner/catalog viewing (own org OR public non-private marketplace). */
export async function getMarketplacePlaylist(
  orgId: string,
  playlistId: string
): Promise<Playlist | null> {
  const p = await playlistsStore.get(playlistId);
  if (!p || isPlaceholderPlaylist(p)) return null;
  if (p.orgId === orgId || isPublicMarketplacePlaylist(p)) return p;
  return null;
}

export interface CreatePlaylistInput {
  id?: string;
  title: string;
  description?: string;
  caseIds?: string[];
}

export async function createPlaylist(orgId: string, input: CreatePlaylistInput): Promise<Playlist> {
  const now = nowIso();
  const playlist: Playlist = {
    id: input.id ? safeId(input.id) : genId("pl"),
    orgId,
    title: input.title,
    description: input.description,
    caseIds: input.caseIds ?? [],
    createdAt: now,
    updatedAt: now,
  };
  await playlistsStore.put(playlist);
  return playlist;
}

export async function updatePlaylist(
  orgId: string,
  playlistId: string,
  patch: Partial<Pick<Playlist, "title" | "description" | "caseIds">>
): Promise<Playlist | null> {
  const current = await getPlaylist(orgId, playlistId);
  if (!current) return null;
  const updated: Playlist = { ...current, ...patch, id: playlistId, orgId, updatedAt: nowIso() };
  await playlistsStore.put(updated);
  return updated;
}

export async function deletePlaylist(orgId: string, playlistId: string): Promise<boolean> {
  const current = await getPlaylist(orgId, playlistId);
  if (!current) return false;
  return playlistsStore.remove(playlistId);
}

/**
 * Resolve an ordered list of case IDs into full cases, preserving order and
 * dropping any that no longer exist (or belong to another org). Shared by the
 * course/playlist pages so a curated rail never renders dangling references.
 */
export async function getCasesByIds(orgId: string, caseIds: string[]): Promise<Case[]> {
  const resolved = await Promise.all(caseIds.map((id) => getCaseForOrg(orgId, id)));
  return resolved.filter((c): c is Case => c != null);
}

/** Resolve ordered marketplace case IDs across orgs (published public or own org). */
export async function getMarketplaceCasesByIds(orgId: string, caseIds: string[]): Promise<Case[]> {
  const resolved = await Promise.all(caseIds.map((id) => getMarketplaceCase(orgId, id)));
  return resolved.filter((c): c is Case => c != null);
}

// ============================================================================
// Identity — User · Membership · Enrollment (P0)
// ============================================================================

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function getUser(userId: string): Promise<User | null> {
  return usersStore.get(userId);
}

/** Users whose home org is `orgId` (best-effort directory for admin). */
export async function listUsers(orgId: string): Promise<User[]> {
  const all = await usersStore.find({ orgId });
  return all.sort((a, b) => (a.email || "").localeCompare(b.email || ""));
}

export async function getUserByEmail(email: string): Promise<User | null> {
  const want = normalizeEmail(email);
  // Indexed lookup on the login path. Emails are normalized on write, so the
  // direct query is the hit in practice; the scan below only catches rows
  // written before normalization existed.
  const direct = await usersStore.find({ email: want });
  if (direct[0]) return direct[0];
  const all = await usersStore.all();
  return all.find((u) => normalizeEmail(u.email) === want) ?? null;
}

export async function getUserByAuthProviderId(authProviderId: string): Promise<User | null> {
  const all = await usersStore.find({ authProviderId });
  return all[0] ?? null;
}

export interface CreateUserInput {
  id?: string;
  orgId?: string;
  email: string;
  name?: string;
  image?: string;
  role?: UserRole;
  platformRole?: User["platformRole"];
  authProviderId?: string;
}

export async function createUser(input: CreateUserInput): Promise<User> {
  const email = normalizeEmail(input.email);
  const existing = await getUserByEmail(email);
  if (existing) return existing;
  const user: User = {
    id: input.id ? safeId(input.id) : genId("user"),
    orgId: input.orgId ?? DEFAULT_ORG_ID,
    email,
    name: input.name,
    image: input.image,
    role: input.role ?? "student",
    platformRole: input.platformRole,
    authProviderId: input.authProviderId,
    createdAt: nowIso(),
  };
  await usersStore.put(user);
  return user;
}

export async function updateUser(
  userId: string,
  patch: Partial<Pick<User, "name" | "image" | "role" | "platformRole" | "authProviderId" | "orgId">>
): Promise<User | null> {
  const current = await getUser(userId);
  if (!current) return null;
  const updated: User = { ...current, ...patch, id: userId, email: current.email };
  await usersStore.put(updated);
  return updated;
}

/**
 * Public email/Google sign-up is a teacher. `"student"` is only for an
 * explicit learner sign-up.
 */
export type AuthSignupIntent = "teacher" | "student";

export async function getOrg(orgId: string): Promise<Org | null> {
  return orgsStore.get(orgId);
}

function teachingOrgName(name: string | undefined, email: string): string {
  return name?.trim() || email.split("@")[0]?.trim() || "Teacher";
}

/** A personal org the teacher owns. Not the shared demo tenant. */
async function createPersonalOrg(name: string): Promise<Org> {
  const org: Org = {
    id: genId("org"),
    name,
    createdAt: nowIso(),
  };
  await orgsStore.put(org);
  return org;
}

async function ensureOrgRecord(orgId: string, name: string): Promise<void> {
  if (await orgsStore.get(orgId)) return;
  const org: Org = { id: orgId, name, createdAt: nowIso() };
  await orgsStore.put(org);
}

/**
 * Seed a membership when the user has none.
 * A teacher never receives an author seat on the shared demo org.
 * Existing memberships are not rewritten.
 */
async function ensureSignupMembership(user: User, intent: AuthSignupIntent): Promise<void> {
  const mems = await listMembershipsForUser(user.id);
  if (mems.length > 0) return;

  if (user.platformRole === "super_admin") {
    await createMembership({
      userId: user.id,
      orgId: user.orgId || DEFAULT_ORG_ID,
      role: "owner",
    });
    return;
  }

  if (intent === "student") {
    await createMembership({
      userId: user.id,
      orgId: user.orgId || DEFAULT_ORG_ID,
      role: "student",
    });
    return;
  }

  let orgId = user.orgId;
  if (!orgId || orgId === DEFAULT_ORG_ID) {
    const org = await createPersonalOrg(teachingOrgName(user.name, user.email));
    orgId = org.id;
    await updateUser(user.id, { orgId, role: "author" });
  } else {
    await ensureOrgRecord(orgId, teachingOrgName(user.name, user.email));
    if (user.role !== "author") await updateUser(user.id, { role: "author" });
  }
  await createMembership({
    userId: user.id,
    orgId,
    role: "author",
  });
}

/**
 * After Better Auth creates a user (email or Google), ensure a domain User and
 * an org membership exist. Looks up by email first so demo identities and
 * re-signups link.
 *
 * Default public sign-up is a teacher: a personal org with membership role
 * `author`, which is what `requireAuthorOrg` checks. Pass `intent: "student"`
 * only for an explicit learner sign-up (shared `org_demo` student seat).
 * Existing memberships are kept — a learner is not promoted and a teacher is
 * not demoted.
 */
export async function provisionAuthUser(input: {
  authProviderId: string;
  email: string;
  name?: string;
  image?: string;
  intent?: AuthSignupIntent;
  emailVerified?: boolean;
}): Promise<User> {
  await ensureDemoIdentity();
  const email = normalizeEmail(input.email);
  const intent: AuthSignupIntent = input.intent === "student" ? "student" : "teacher";
  const byProvider = await getUserByAuthProviderId(input.authProviderId);
  if (byProvider) {
    const updated: User = {
      ...byProvider,
      name: input.name ?? byProvider.name,
      image: input.image ?? byProvider.image,
    };
    await usersStore.put(updated);
    await ensureSignupMembership(updated, intent);
    return (await getUser(updated.id)) ?? updated;
  }

  const byEmail = await getUserByEmail(email);
  if (byEmail) {
    if (input.emailVerified !== true) {
      throw new Error(
        "Verified email is required before linking a new sign-in provider to an existing account."
      );
    }
    const updated: User = {
      ...byEmail,
      authProviderId: input.authProviderId,
      name: input.name ?? byEmail.name,
      image: input.image ?? byEmail.image,
    };
    await usersStore.put(updated);
    await ensureSignupMembership(updated, intent);
    return (await getUser(updated.id)) ?? updated;
  }

  if (intent === "student") {
    const user = await createUser({
      email,
      name: input.name,
      image: input.image,
      role: "student",
      authProviderId: input.authProviderId,
      orgId: DEFAULT_ORG_ID,
    });
    await ensureSignupMembership(user, "student");
    return (await getUser(user.id)) ?? user;
  }

  const org = await createPersonalOrg(teachingOrgName(input.name, email));
  const user = await createUser({
    email,
    name: input.name,
    image: input.image,
    role: "author",
    authProviderId: input.authProviderId,
    orgId: org.id,
  });
  await ensureSignupMembership(user, "teacher");
  return (await getUser(user.id)) ?? user;
}

/** Someone asked to grant platform staff to an email that has no account yet. */
export class AccountNotFoundError extends Error {
  constructor(email: string) {
    super(
      `No account for ${email}. Create a teacher or student account first, then grant platform admin.`
    );
    this.name = "AccountNotFoundError";
  }
}

/**
 * Promote an existing account to platform super_admin.
 * Does not create a login, change their password, or rewrite their membership.
 * The first admin is granted with scripts/grant-platform-admin.ts. Further
 * admins are granted from the Platform tab by someone who already has the role.
 */
export async function grantPlatformAdminByEmail(email: string): Promise<User> {
  const normalized = normalizeEmail(email);
  if (!normalized || !normalized.includes("@")) {
    throw new AccountNotFoundError(email.trim() || "(blank)");
  }
  const user = await getUserByEmail(normalized);
  if (!user) throw new AccountNotFoundError(normalized);
  const updated = await updateUser(user.id, { platformRole: "super_admin" });
  if (!updated) throw new AccountNotFoundError(normalized);
  return updated;
}

const TEACHING_ROLES = new Set<MembershipRole>(["author", "admin", "owner"]);

export interface PlatformTeacherRow {
  userId: string;
  email: string;
  name?: string;
  orgId: string;
  orgName: string;
  role: MembershipRole;
  draftCases: number;
  publishedCases: number;
  findingCount: number;
}

export interface PlatformMemberRow {
  membershipId: string;
  userId: string;
  email?: string;
  name?: string;
  orgId: string;
  orgName: string;
  role: MembershipRole;
}

export interface PlatformCaseRow {
  caseId: string;
  title: string;
  status: CaseStatus;
  orgId: string;
  orgName: string;
  findingCount: number;
  updatedAt?: string;
}

export interface PlatformDirectory {
  teachers: PlatformTeacherRow[];
  members: PlatformMemberRow[];
  cases: PlatformCaseRow[];
  activity: {
    teacherCount: number;
    studentCount: number;
    orgCount: number;
    draftCases: number;
    publishedCases: number;
    findingCount: number;
    enrollmentCount: number;
    progressCount: number;
  };
}

/**
 * Cross-org view for platform super_admin only. Callers must already have
 * checked the role — this function does not authorize. Org admin APIs stay
 * scoped to one org, so a teacher or student never receives another org's drafts
 * through listCasesForOrg.
 */
export async function getPlatformDirectory(): Promise<PlatformDirectory> {
  const [users, orgs, memberships, cases, enrollments, progress] = await Promise.all([
    usersStore.all(),
    orgsStore.all(),
    membershipsStore.all(),
    casesStore.all(),
    enrollmentsStore.all(),
    progressStore.all(),
  ]);
  const orgName = new Map(orgs.map((org) => [org.id, org.name]));
  const userById = new Map(users.map((user) => [user.id, user]));
  const active = memberships.filter((membership) => (membership.status ?? "active") !== "revoked");
  const normalized = cases.map((row) => normalizeCase(row));

  const casesByOrg = new Map<string, Case[]>();
  for (const row of normalized) {
    const orgId = row.orgId || DEFAULT_ORG_ID;
    const list = casesByOrg.get(orgId) ?? [];
    list.push(row);
    casesByOrg.set(orgId, list);
  }

  const nameOf = (orgId: string) => orgName.get(orgId) || orgId;

  const teachers: PlatformTeacherRow[] = active
    .filter((membership) => TEACHING_ROLES.has(membership.role))
    .map((membership) => {
      const user = userById.get(membership.userId);
      const orgCases = casesByOrg.get(membership.orgId) ?? [];
      return {
        userId: membership.userId,
        email: user?.email ?? "",
        name: user?.name,
        orgId: membership.orgId,
        orgName: nameOf(membership.orgId),
        role: membership.role,
        draftCases: orgCases.filter((row) => row.status !== "published").length,
        publishedCases: orgCases.filter((row) => row.status === "published").length,
        findingCount: orgCases.reduce((sum, row) => sum + row.findings.length, 0),
      };
    })
    .sort((a, b) => (a.email || a.name || "").localeCompare(b.email || b.name || ""));

  const members: PlatformMemberRow[] = active
    .map((membership) => {
      const user = userById.get(membership.userId);
      return {
        membershipId: membership.id,
        userId: membership.userId,
        email: user?.email,
        name: user?.name,
        orgId: membership.orgId,
        orgName: nameOf(membership.orgId),
        role: membership.role,
      };
    })
    .sort((a, b) => (a.email || a.name || "").localeCompare(b.email || b.name || ""));

  const caseRows: PlatformCaseRow[] = normalized
    .map((row) => {
      const orgId = row.orgId || DEFAULT_ORG_ID;
      return {
        caseId: row.caseId,
        title: row.title,
        status: row.status ?? "draft",
        orgId,
        orgName: nameOf(orgId),
        findingCount: row.findings.length,
        updatedAt: row.updatedAt,
      };
    })
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));

  const orgIds = new Set<string>([
    ...active.map((membership) => membership.orgId),
    ...caseRows.map((row) => row.orgId),
  ]);

  return {
    teachers,
    members,
    cases: caseRows,
    activity: {
      teacherCount: teachers.length,
      studentCount: active.filter((membership) => membership.role === "student").length,
      orgCount: orgIds.size,
      draftCases: caseRows.filter((row) => row.status !== "published").length,
      publishedCases: caseRows.filter((row) => row.status === "published").length,
      findingCount: caseRows.reduce((sum, row) => sum + row.findingCount, 0),
      enrollmentCount: enrollments.filter((row) => row.status === "active").length,
      progressCount: progress.length,
    },
  };
}

export async function listMemberships(orgId: string): Promise<Membership[]> {
  const all = await membershipsStore.find({ orgId });
  return all
    .filter((m) => (m.status ?? "active") !== "revoked")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function listMembershipsForUser(userId: string): Promise<Membership[]> {
  const all = await membershipsStore.find({ userId });
  return all
    .filter((m) => (m.status ?? "active") !== "revoked")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function getMembership(membershipId: string): Promise<Membership | null> {
  return membershipsStore.get(membershipId);
}

export async function getMembershipForUserOrg(
  userId: string,
  orgId: string
): Promise<Membership | null> {
  const all = await membershipsStore.find({ userId, orgId });
  return (
    all.find(
      (m) => (m.status ?? "active") !== "revoked"
    ) ?? null
  );
}

export interface CreateMembershipInput {
  id?: string;
  userId: string;
  orgId: string;
  role: MembershipRole;
  invitedBy?: string;
}

/** Create or update the single membership for (userId, orgId). */
export async function createMembership(input: CreateMembershipInput): Promise<Membership> {
  const existing = await getMembershipForUserOrg(input.userId, input.orgId);
  const now = nowIso();
  if (existing) {
    const updated: Membership = {
      ...existing,
      role: input.role,
      status: "active",
      invitedBy: input.invitedBy ?? existing.invitedBy,
      updatedAt: now,
    };
    await membershipsStore.put(updated);
    return updated;
  }
  const membership: Membership = {
    id: input.id ? safeId(input.id) : genId("mem"),
    userId: input.userId,
    orgId: input.orgId,
    role: input.role,
    status: "active",
    invitedBy: input.invitedBy,
    createdAt: now,
    updatedAt: now,
  };
  await membershipsStore.put(membership);
  return membership;
}

export async function upsertMembership(
  input: CreateMembershipInput
): Promise<Membership> {
  return createMembership(input);
}

export async function updateMembership(
  membershipId: string,
  patch: Partial<Pick<Membership, "role" | "status" | "invitedBy">>
): Promise<Membership | null> {
  const current = await getMembership(membershipId);
  if (!current) return null;
  const updated: Membership = { ...current, ...patch, id: membershipId, updatedAt: nowIso() };
  await membershipsStore.put(updated);
  return updated;
}

export async function deleteMembership(membershipId: string): Promise<boolean> {
  return membershipsStore.remove(membershipId);
}

export async function listEnrollmentsForUser(userId: string): Promise<Enrollment[]> {
  const all = await enrollmentsStore.find({ userId });
  return all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getEnrollment(enrollmentId: string): Promise<Enrollment | null> {
  return enrollmentsStore.get(enrollmentId);
}

export async function getEnrollmentForUserCourse(
  userId: string,
  courseId: string
): Promise<Enrollment | null> {
  const matches = await enrollmentsStore.find({ userId, courseId });
  if (matches.length === 0) return null;
  const active = matches.find((e) => e.status === "active");
  return active ?? null;
}

export interface CreateEnrollmentInput {
  id?: string;
  userId: string;
  orgId: string;
  courseId: string;
  source?: Enrollment["source"];
}

export async function createEnrollment(input: CreateEnrollmentInput): Promise<Enrollment> {
  const existing = (
    await enrollmentsStore.find({
      userId: input.userId,
      courseId: input.courseId,
      status: "active",
    })
  )[0];
  if (existing) return existing;
  const now = nowIso();
  const enrollment: Enrollment = {
    id: input.id ? safeId(input.id) : genId("enr"),
    userId: input.userId,
    orgId: input.orgId,
    courseId: input.courseId,
    source: input.source ?? "free",
    status: "active",
    createdAt: now,
    updatedAt: now,
  };
  await enrollmentsStore.put(enrollment);
  return enrollment;
}

export async function updateEnrollment(
  enrollmentId: string,
  patch: Partial<Pick<Enrollment, "status" | "source">>
): Promise<Enrollment | null> {
  const current = await getEnrollment(enrollmentId);
  if (!current) return null;
  const updated: Enrollment = { ...current, ...patch, id: enrollmentId, updatedAt: nowIso() };
  await enrollmentsStore.put(updated);
  return updated;
}

export async function deleteEnrollment(enrollmentId: string): Promise<boolean> {
  return enrollmentsStore.remove(enrollmentId);
}

// ---------------------------------------------------------------------------
// Marketplace learner — Progress · Wishlist · Reviews · Certificates
// ---------------------------------------------------------------------------

function progressPercent(completedCaseIds: string[], totalCases: number): number {
  if (totalCases <= 0) return 0;
  return Math.min(100, Math.round((completedCaseIds.length / totalCases) * 100));
}

export async function listProgressForUser(userId: string): Promise<Progress[]> {
  const all = await progressStore.find({ userId });
  return all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getProgressForUserCourse(
  userId: string,
  courseId: string
): Promise<Progress | null> {
  const all = await progressStore.find({ userId, courseId });
  return all[0] ?? null;
}

export interface UpsertProgressInput {
  userId: string;
  orgId: string;
  courseId: string;
  caseId?: string;
  markComplete?: boolean;
  lastOpenedCaseId?: string;
}

export async function upsertProgress(input: UpsertProgressInput): Promise<Progress> {
  const course = await getMarketplaceCourse(input.orgId, input.courseId);
  if (!course) throw new Error("Course not found.");

  const now = nowIso();
  const existing = await getProgressForUserCourse(input.userId, input.courseId);
  const completed = new Set(existing?.completedCaseIds ?? []);

  if (input.markComplete && input.caseId) {
    completed.add(input.caseId);
  }

  const lastOpened =
    input.lastOpenedCaseId ?? input.caseId ?? existing?.lastOpenedCaseId;
  const percent = progressPercent([...completed], course.caseIds.length);
  const completedAt =
    percent >= 100 ? existing?.completedAt ?? now : undefined;

  const progress: Progress = {
    id: existing?.id ?? genId("prg"),
    userId: input.userId,
    orgId: input.orgId,
    courseId: input.courseId,
    completedCaseIds: [...completed],
    lastOpenedCaseId: lastOpened,
    percentComplete: percent,
    completedAt,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await progressStore.put(progress);
  return progress;
}

export async function listWishlistForUser(userId: string): Promise<WishlistItem[]> {
  const all = await wishlistStore.find({ userId });
  return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function isCourseWishlisted(userId: string, courseId: string): Promise<boolean> {
  const all = await wishlistStore.find({ userId, courseId });
  return all.length > 0;
}

export async function addToWishlist(
  userId: string,
  orgId: string,
  courseId: string
): Promise<WishlistItem> {
  const existing = (await wishlistStore.find({ userId, courseId }))[0];
  if (existing) return existing;
  const item: WishlistItem = {
    id: genId("wsh"),
    userId,
    orgId,
    courseId,
    createdAt: nowIso(),
  };
  await wishlistStore.put(item);
  return item;
}

export async function removeFromWishlist(userId: string, courseId: string): Promise<boolean> {
  const match = (await wishlistStore.find({ userId, courseId }))[0];
  if (!match) return false;
  return wishlistStore.remove(match.id);
}

export interface CourseReviewsSummary {
  reviews: Review[];
  average: number;
  count: number;
}

export async function listReviewsForCourse(
  orgId: string,
  courseId: string
): Promise<CourseReviewsSummary> {
  if (isPlaceholderCourse({ id: courseId })) {
    return { reviews: [], average: 0, count: 0 };
  }
  const course = await coursesStore.get(courseId);
  const crossOrg = Boolean(course && isPublicMarketplaceCourse(course));
  const raw = crossOrg
    ? await reviewsStore.find({ courseId })
    : await reviewsStore.find({ orgId, courseId });
  const reviews = raw.sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  );
  const count = reviews.length;
  const average =
    count === 0
      ? 0
      : Math.round((reviews.reduce((sum, r) => sum + r.rating, 0) / count) * 10) / 10;
  return { reviews, average, count };
}

export interface CreateReviewInput {
  userId: string;
  orgId: string;
  courseId: string;
  rating: number;
  body?: string;
  authorName?: string;
}

export async function createReview(input: CreateReviewInput): Promise<Review> {
  const rating = Math.round(input.rating);
  if (rating < 1 || rating > 5) throw new Error("Rating must be 1–5.");

  const existing = (
    await reviewsStore.find({ userId: input.userId, courseId: input.courseId })
  )[0];
  const now = nowIso();
  const review: Review = {
    id: existing?.id ?? genId("rev"),
    userId: input.userId,
    orgId: input.orgId,
    courseId: input.courseId,
    rating,
    body: input.body?.trim() || undefined,
    authorName: input.authorName,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await reviewsStore.put(review);
  return review;
}

export async function listCertificatesForUser(userId: string): Promise<Certificate[]> {
  const all = await certificatesStore.find({ userId });
  return all.sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
}

export async function getCertificate(certificateId: string): Promise<Certificate | null> {
  return certificatesStore.get(certificateId);
}

export async function getCertificateForUserCourse(
  userId: string,
  courseId: string
): Promise<Certificate | null> {
  const all = await certificatesStore.find({ userId, courseId });
  return all[0] ?? null;
}

export async function issueCertificate(
  userId: string,
  orgId: string,
  courseId: string,
  learnerName: string
): Promise<Certificate> {
  const existing = await getCertificateForUserCourse(userId, courseId);
  if (existing) return existing;

  const progress = await getProgressForUserCourse(userId, courseId);
  if (!progress || progress.percentComplete < 100) {
    throw new Error("Course must be 100% complete to issue a certificate.");
  }

  const assessment = await getAssessmentForCourse(orgId, courseId);
  if (assessment) {
    const best = await getBestAttemptForUserAssessment(userId, assessment.id);
    if (!best?.passed) {
      throw new Error("Pass the course assessment before claiming a certificate.");
    }
  }

  const course = await getMarketplaceCourse(orgId, courseId);
  if (!course) throw new Error("Course not found.");

  const certificate: Certificate = {
    id: genId("cert"),
    userId,
    orgId,
    courseId,
    courseTitle: course.title,
    learnerName,
    issuedAt: nowIso(),
    cmeEligible: false,
  };
  await certificatesStore.put(certificate);
  return certificate;
}

// ============================================================================
// Assessments & attempts (end-of-course quiz)
// ============================================================================

export async function getAssessment(assessmentId: string): Promise<Assessment | null> {
  return assessmentsStore.get(assessmentId);
}

export async function upsertAssessment(
  orgId: string,
  assessment: Omit<Assessment, "orgId">
): Promise<Assessment> {
  const full: Assessment = { ...assessment, orgId };
  await assessmentsStore.put(full);
  return full;
}

export async function listPublicAssessments(orgId: string): Promise<
  Array<{
    id: string;
    orgId: string;
    courseId: string;
    title: string;
    description?: string;
    passingScore: number;
    cmeEligible: false;
    questions: ReturnType<typeof toPublicQuestions>;
  }>
> {
  const all = await assessmentsStore.all();
  const visible = new Map<string, Assessment>();
  for (const a of all) {
    if (a.orgId === orgId) {
      visible.set(a.id, a);
      continue;
    }
    const course = await getMarketplaceCourse(orgId, a.courseId);
    if (course && course.status === "published") {
      visible.set(a.id, a);
    }
  }
  return Array.from(visible.values()).map((a) => ({
    id: a.id,
    orgId: a.orgId,
    courseId: a.courseId,
    title: a.title,
    description: a.description,
    passingScore: a.passingScore,
    cmeEligible: a.cmeEligible,
    questions: toPublicQuestions(a.questions),
  }));
}

export async function getAssessmentForCourse(
  orgId: string,
  courseId: string
): Promise<Assessment | null> {
  const local = await assessmentsStore.find({ orgId, courseId });
  if (local[0]) return local[0];
  const course = await getMarketplaceCourse(orgId, courseId);
  if (!course || course.orgId === orgId) return null;
  const pub = await assessmentsStore.find({ orgId: course.orgId, courseId });
  return pub[0] ?? null;
}

/** Client-safe assessment: questions without answer keys / target markers. */
export async function getPublicAssessmentForCourse(
  orgId: string,
  courseId: string
): Promise<{
  id: string;
  orgId: string;
  courseId: string;
  title: string;
  description?: string;
  passingScore: number;
  cmeEligible: false;
  questions: ReturnType<typeof toPublicQuestions>;
} | null> {
  const assessment = await getAssessmentForCourse(orgId, courseId);
  if (!assessment) return null;
  return {
    id: assessment.id,
    orgId: assessment.orgId,
    courseId: assessment.courseId,
    title: assessment.title,
    description: assessment.description,
    passingScore: assessment.passingScore,
    cmeEligible: assessment.cmeEligible,
    questions: toPublicQuestions(assessment.questions),
  };
}

export async function listAttemptsForUser(userId: string): Promise<Attempt[]> {
  const all = await attemptsStore.find({ userId });
  return all.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
}

export async function getBestAttemptForUserAssessment(
  userId: string,
  assessmentId: string
): Promise<Attempt | null> {
  const mine = await attemptsStore.find({ userId, assessmentId });
  if (mine.length === 0) return null;
  return mine.reduce((best, cur) => (cur.score > best.score ? cur : best));
}

export async function getBestAttemptForUserCourse(
  userId: string,
  courseId: string
): Promise<Attempt | null> {
  const mine = await attemptsStore.find({ userId, courseId });
  if (mine.length === 0) return null;
  return mine.reduce((best, cur) => (cur.score > best.score ? cur : best));
}

export type SubmitAttemptInput = {
  userId: string;
  orgId: string;
  assessmentId: string;
  answers: LearnerAnswer[];
};

export async function submitAttempt(input: SubmitAttemptInput): Promise<Attempt> {
  const assessment = await getAssessment(input.assessmentId);
  if (!assessment) {
    throw new Error("Assessment not found.");
  }
  if (assessment.orgId !== input.orgId) {
    const course = await getMarketplaceCourse(input.orgId, assessment.courseId);
    if (!course || course.orgId !== assessment.orgId) {
      throw new Error("Assessment not found.");
    }
  }

  const { responses, score } = gradeAttempt(assessment.questions, input.answers);
  const passed = score >= assessment.passingScore;
  const now = nowIso();
  const attempt: Attempt = {
    id: genId("att"),
    userId: input.userId,
    orgId: input.orgId,
    assessmentId: assessment.id,
    courseId: assessment.courseId,
    responses,
    score,
    passed,
    startedAt: now,
    submittedAt: now,
  };
  await attemptsStore.put(attempt);
  return attempt;
}

let demoIdentityInFlight: Promise<void> | null = null;

async function ensureDemoPersona(spec: {
  userId: string;
  email: string;
  defaultName: string;
  role: User["role"];
  platformRole?: User["platformRole"];
  membershipId: string;
  membershipRole: MembershipRole;
}): Promise<void> {
  const existing =
    (await usersStore.get(spec.userId)) ?? (await getUserByEmail(spec.email)) ?? null;
  if (
    !existing ||
    existing.id !== spec.userId ||
    existing.orgId !== DEFAULT_ORG_ID ||
    existing.email !== spec.email ||
    existing.role !== spec.role ||
    (existing.platformRole ?? undefined) !== spec.platformRole
  ) {
    const nextUser: User = {
      id: spec.userId,
      orgId: DEFAULT_ORG_ID,
      email: spec.email,
      name: existing?.name ?? spec.defaultName,
      role: spec.role,
      platformRole: spec.platformRole,
      authProviderId: existing?.authProviderId,
      image: existing?.image,
      createdAt: existing?.createdAt ?? nowIso(),
    };
    await usersStore.put(nextUser);
  }
  const membership = await getMembershipForUserOrg(spec.userId, DEFAULT_ORG_ID);
  if (!membership || membership.role !== spec.membershipRole || membership.status !== "active") {
    await createMembership({
      id: spec.membershipId,
      userId: spec.userId,
      orgId: DEFAULT_ORG_ID,
      role: spec.membershipRole,
    });
  }
}

async function runEnsureDemoIdentity(): Promise<void> {
  if (process.env.NODE_ENV !== "production") {
    await ensureDemoPersona({
      userId: DEMO_USER_ID,
      email: DEMO_USER_EMAIL,
      defaultName: "Demo Teacher",
      role: "admin",
      platformRole: "super_admin",
      membershipId: "mem_demo_owner",
      membershipRole: "owner",
    });
    await ensureDemoPersona({
      userId: DEMO_TEACHER_USER_ID,
      email: DEMO_TEACHER_EMAIL,
      defaultName: "Dr. Priya Katyal",
      role: "author",
      membershipId: "mem_demo_teacher",
      membershipRole: "author",
    });
  }
  await ensureDemoPersona({
    userId: DEMO_STUDENT_USER_ID,
    email: DEMO_STUDENT_EMAIL,
    defaultName: "Demo Student",
    role: "student",
    membershipId: "mem_demo_student",
    membershipRole: "student",
  });

  if (process.env.NODE_ENV !== "production") {
    const author = await getAuthor(DEFAULT_ORG_ID, "auth_demo");
    if (author && !author.userId) {
      await updateAuthor(DEFAULT_ORG_ID, author.id, { userId: DEMO_TEACHER_USER_ID });
    }
  }
}

/**
 * Idempotent demo identity: org_demo has demo persona memberships when demo auth
 * is enabled (student-only in production even if DEMO_AUTH_ENABLED=1). Safe and
 * lock-free to call concurrently on boot / demo sign-in.
 */
export async function ensureDemoIdentity(): Promise<void> {
  if (!demoAuthFlagEnabled()) return;
  if (!demoIdentityInFlight) {
    demoIdentityInFlight = runEnsureDemoIdentity().finally(() => {
      demoIdentityInFlight = null;
    });
  }
  return demoIdentityInFlight;
}

// ---------------------------------------------------------------------------
// User preferences (viewer mouse & keyboard bindings) — org-scoped, per user.
// ---------------------------------------------------------------------------

const prefsId = (orgId: string, userId: string) => `${orgId}:${userId}`;

export async function getUserPrefs(orgId: string, userId: string): Promise<UserPrefs | null> {
  const doc = await userPrefsStore.get(prefsId(orgId, userId));
  return doc && doc.orgId === orgId && doc.userId === userId ? doc : null;
}

/** Save the bindings file; the newer copy wins (a stale device can't overwrite a newer one). */
export async function saveUserBindings(
  orgId: string,
  userId: string,
  bindings: NonNullable<UserPrefs["bindings"]>
): Promise<UserPrefs> {
  const existing = await getUserPrefs(orgId, userId);
  const incomingAt = bindings.updatedAt ?? nowIso();
  if (existing?.bindings?.updatedAt && existing.bindings.updatedAt > incomingAt) return existing;
  const next: UserPrefs = {
    id: prefsId(orgId, userId),
    orgId,
    userId,
    bindings: { ...bindings, updatedAt: incomingAt },
    updatedAt: nowIso(),
  };
  await userPrefsStore.put(next);
  return next;
}

// Exam documents share the JSON/Mongo seam. Key documents are never route payloads.
const examSessions = collection<ExamAttempt>("examSessions");
const examKeys = collection<ExamKey>("examKeys");
export async function writeExamKey(key: ExamKey): Promise<void> { await examKeys.put(key); }
export async function readExamKey(orgId: string, id: string): Promise<ExamKey | null> {
  const key = await examKeys.get(id); return key?.orgId === orgId ? key : null;
}
export async function writeExamAttempt(attempt: ExamAttempt): Promise<void> { await examSessions.put(attempt); }
export async function readExamAttempt(orgId: string, userId: string, id: string): Promise<ExamAttempt | null> {
  const row = await examSessions.get(id); return row?.orgId === orgId && row.userId === userId ? row : null;
}
export async function mutateExamAttempt(orgId: string, userId: string, id: string, change: (attempt: ExamAttempt) => ExamAttempt): Promise<ExamAttempt> {
  return examSessions.mutate(id, row => {
    if (!row || row.orgId !== orgId || row.userId !== userId) throw new Error("Attempt not found");
    return change(row);
  });
}
export async function findActiveExam(orgId: string, userId: string, caseId?: string): Promise<ExamAttempt | null> {
  return (await examSessions.find({ orgId, userId, caseId, status: "active" }))[0] ?? null;
}

export interface UserExamAttemptSummary {
  attemptId: string;
  caseId: string;
  status: "active" | "closed";
  round: number;
  updatedAt: string;
  answerCount: number;
  /** Populated ONLY when status === "closed"; active attempts never expose scores. */
  scorePercent?: number;
}

export async function listExamAttemptsForUser(
  orgId: string,
  userId: string
): Promise<UserExamAttemptSummary[]> {
  if (!orgId || !userId) return [];
  const rows = await examSessions.find({ orgId, userId });
  return rows
    .filter((row) => row.orgId === orgId && row.userId === userId)
    .map((row) => {
      const lastAnswerAt = row.answers.at(-1)?.at;
      const updatedAt = row.closedAt ?? lastAnswerAt ?? row.createdAt;
      const summary: UserExamAttemptSummary = {
        attemptId: row.id,
        caseId: row.caseId,
        status: row.status,
        round: row.round ?? 1,
        updatedAt,
        answerCount: row.answers.length,
      };
      if (row.status === "closed" && typeof row.finalScore?.score === "number") {
        summary.scorePercent = row.finalScore.score;
      }
      return summary;
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Atomic case transition shared by finding versions and other case mutations. */
export async function mutateCase(orgId: string, caseId: string, change: (data: Case) => Case): Promise<Case> {
  return normalizeCase(await casesStore.mutate(caseId, raw => {
    if (!raw || (raw.orgId ?? DEFAULT_ORG_ID) !== orgId) throw new Error("Case not found");
    return toStored(change(normalizeCase(raw)));
  }));
}

async function prepareWithInventory(current: Finding, patch: Partial<Finding>): Promise<Finding> {
  const merged = prepareFinding(current, patch);
  const anchor = anchorFromFinding(merged);
  const inventory = anchor ? await readFindingInventory(anchor).catch(() => undefined) : undefined;
  return prepareFinding(current, patch, inventory);
}
export async function createVersion(orgId: string, caseId: string, findingId: string, patch: Partial<Finding>, options: { expectedVersion: number; userId: string; sourceKey?: string }): Promise<Case> {
  if (!Number.isInteger(options.expectedVersion) || options.expectedVersion < 0) throw new FindingConflict("Invalid expectedVersion", 400);
  const data = await getCaseForOrg(orgId, caseId);
  if (!data) throw new FindingConflict("Case not found", 404);
  if (options.sourceKey && data.findingVersions?.some(v => v.sourceKey === options.sourceKey && v.findingId === findingId)) return data;
  const current = data.findings.find(f => f.id === findingId);
  if (!current && options.expectedVersion !== 0) throw new FindingConflict("Finding not found", 404);
  const initial: Finding = { id: findingId, label: "", description: "", teachingPoints: [], state: " ", marker: patch.marker!, order: data.findings.length + 1 };
  const prepared = await prepareWithInventory(current ?? initial, patch);
  return mutateCase(orgId, caseId, latest => {
    // The receipt and version are the same atomic write. A lost response cannot
    // overwrite a later expert version, even if the job receipt was not updated.
    if (options.sourceKey && latest.findingVersions?.some(v => v.sourceKey === options.sourceKey && v.findingId === findingId)) return latest;
    let next: Case;
    if (options.expectedVersion === 0) {
      if (latest.findings.some(f => f.id === findingId) || latest.findingVersions?.some(v => v.findingId === findingId)) throw new FindingConflict("Finding changed; reload before saving");
      const created = { ...prepared, id: findingId, order: latest.findings.length + 1, currentVersion: 1, status: "needs_review" as const, approvedVersion: undefined };
      latest.findings.push(created);
      latest.findingVersions!.push(snapshot(created, 1, options.userId, nowIso()));
      latest.updatedAt = nowIso(); next = latest;
    } else next = appendVersion(latest, findingId, prepared, options.expectedVersion, options.userId);
    if (options.sourceKey) next.findingVersions!.at(-1)!.sourceKey = options.sourceKey;
    return next;
  });
}
export async function approve(orgId: string, caseId: string, findingId: string, version: number, contentHash: string, user: Approver): Promise<Case> {
  const data = await getCaseForOrg(orgId, caseId);
  const anchor = data?.findingVersions?.find(v => v.findingId === findingId && v.version === version)?.anchor;
  const inventory = anchor ? await readFindingInventory(anchor).catch(() => undefined) : undefined;
  return mutateCase(orgId, caseId, latest => approveVersion(latest, findingId, version, contentHash, user, inventory));
}
export async function approvedCurrent(
  orgId: string,
  caseId: string,
  preloaded?: Case
): Promise<Finding[]> {
  const data = preloaded ?? (await getCaseForOrg(orgId, caseId));
  if (!data || data.status !== "published") return [];
  const inventories = new Map<string, ReturnType<typeof readFindingInventory>>();
  const checked = await Promise.all(data.findings.map(async f => {
    const anchor = anchorFromFinding(f);
    if (!anchor || f.currentVersion !== f.approvedVersion) return null;
    const key = `${anchor.studyUID}/${anchor.seriesUID}`;
    if (!inventories.has(key)) inventories.set(key, readFindingInventory(anchor));
    const inventory = await inventories.get(key)!.catch(() => undefined);
    return { findingId: f.id, version: f.currentVersion, inventory };
  }));
  if (checked.every(c => !c)) return [];

  // Fast read-only pass: only acquire a write lock / replaceOne in Mongo when
  // an approval actually stales or a new inventoryOrderHash must be recorded.
  const eligible: Finding[] = [];
  let needsWrite = false;
  for (const check of checked) {
    if (!check) continue;
    const f = data.findings.find(row => row.id === check.findingId && row.currentVersion === check.version);
    if (!f) continue;
    const approved = approvedFinding(data, f, check.inventory);
    if (!approved) {
      if (check.inventory) needsWrite = true;
      continue;
    }
    eligible.push(approved);
    const inventoryOrderHash = hashContent(check.inventory!.instances.map(i => i.sopUID));
    const prior = data.findingRevalidations?.filter(r => r.findingId === f.id && r.version === f.currentVersion).at(-1);
    if (prior?.inventoryOrderHash !== inventoryOrderHash) needsWrite = true;
  }
  if (!needsWrite) return eligible;

  await mutateCase(orgId, caseId, latest => {
    eligible.length = 0; // Mongo may retry this transition after a CAS conflict.
    for (const check of checked) {
      if (!check) continue;
      const f = latest.findings.find(row => row.id === check.findingId && row.currentVersion === check.version);
      if (!f) continue;
      const approved = approvedFinding(latest, f, check.inventory);
      if (!approved) {
        // A verified inventory/content mismatch stales approval. An archive outage
        // with no inventory withholds retrieval without pretending content changed.
        if (check.inventory) {
          f.status = "needs_review";
          delete f.approvedVersion;
          f.anchorStatus = resolveFindingAnchor(anchorFromFinding(f), check.inventory);
        }
        continue;
      }
      eligible.push(approved);
      const v = latest.findingVersions!.find(v => v.findingId === f.id && v.version === f.currentVersion)!;
      const inventoryOrderHash = hashContent(check.inventory!.instances.map(i => i.sopUID));
      const prior = latest.findingRevalidations?.filter(r => r.findingId === f.id && r.version === f.currentVersion).at(-1);
      if (prior?.inventoryOrderHash !== inventoryOrderHash) {
        latest.findingRevalidations ??= [];
        latest.findingRevalidations.push({ findingId: f.id, version: f.currentVersion!, contentHash: v.contentHash, inventoryOrderHash, checkedAt: nowIso(), reason: "order_revalidated" });
      }
    }
    return latest;
  });
  return eligible;
}
/** Tutor projection contains non-answer presentation context plus per-version approved findings only. */
export async function groundedCase(data: Case): Promise<Case> {
  const findings = await approvedCurrent(data.orgId, data.caseId, data);
  return {
    caseId: data.caseId,
    orgId: data.orgId,
    status: data.status,
    title: data.title || "Imaging case",
    modality: data.modality,
    authorId: data.authorId,
    clinicalHistory: data.clinicalHistory,
    technique: data.technique,
    pacsbinBaseUrl: data.pacsbinBaseUrl,
    studyRefs: data.studyRefs,
    findings,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    liveTeachingPack: materializeLiveTeachingPack({
      caseId: data.caseId,
      modality: data.modality,
      clinicalQuestion: data.clinicalHistory,
      findings,
      studySeriesUIDs: (data.studyRefs ?? []).flatMap((r) => r.seriesInstanceUIDs ?? []),
    }),
  };
}
