import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import type { AdminCaseRow } from "../components/admin/types";
import type { Case, Finding } from "./types";
import { uncalibratedGeometry } from "./anchors/geometry";
import { journalTestView } from "./journal/fixtures";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "recording-pipeline-"));
process.env.MONGODB_URI = "";
process.env.DICOMWEB_BACKEND = "orthanc";
process.env.ORTHANC_URL = "http://synthetic-archive.invalid";
process.env.BETTER_AUTH_SECRET = "recording-pipeline-secret-32chars!!";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";
delete process.env.DEMO_AUTH_ENABLED;

test("caseReadiness requires >0 findings and every finding approved on current version", async () => {
  const { caseReadiness } = await import("../components/studio/CaseReadiness.tsx");
  const base: AdminCaseRow = {
    caseId: "c1",
    orgId: "org_demo",
    title: "Test case",
    modality: "CT",
    status: "draft",
    pacsbinBaseUrl: "",
    findings: [],
    studyCount: 1,
    findingCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    liveTeachingPack: {
      caseId: "c1",
      modality: "CT",
      findingOrder: ["f1"],
      authoredSeriesInstanceUIDs: [],
      findings: [{ id: "f1", order: 1, label: "Old pack" }],
      createdAt: "2026-01-01T00:00:00.000Z",
    } as unknown as AdminCaseRow["liveTeachingPack"],
  };
  assert.equal(caseReadiness(base).approved, false);

  const f1 = { id: "f1", label: "One", description: "", teachingPoints: [], state: " ", marker: { x_pct: 0.5, y_pct: 0.5, shape: "circle" as const }, order: 1, status: "approved" as const, currentVersion: 1, approvedVersion: 1 };
  const f2Pending = { ...f1, id: "f2", order: 2, status: "needs_review" as const, approvedVersion: undefined };
  assert.equal(caseReadiness({ ...base, findings: [f1, f2Pending], findingCount: 2 }).approved, false);

  const f2Stale = { ...f1, id: "f2", order: 2, currentVersion: 2, approvedVersion: 1 };
  assert.equal(caseReadiness({ ...base, findings: [f1, f2Stale], findingCount: 2 }).approved, false);

  const f2Ok = { ...f1, id: "f2", order: 2, currentVersion: 2, approvedVersion: 2 };
  assert.equal(caseReadiness({ ...base, findings: [f1, f2Ok], findingCount: 2 }).approved, true);
});

test("createFinding + delete + restore retains M6/M7 resolvedAnchor, groupedAnchors, extraction, and provenance", async () => {
  const store = await import("./cases.ts");
  const fixture = JSON.parse(readFileSync("fixtures/synthetic/case.json", "utf8")) as Case;
  const study = JSON.parse(readFileSync("fixtures/synthetic/study.json", "utf8"));
  const rows = study.instances
    .filter((i: { seriesUID: string }) => i.seriesUID === study.seriesUIDs[0])
    .map((i: { metadata: unknown }) => i.metadata);

  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(rows);
  try {
    const caseId = "undo-restore-case";
    await store.saveCase({ ...fixture, caseId, orgId: "org_demo", findings: [] });
    const snapshot = { ...journalTestView, studyUID: study.studyUID, seriesUID: study.seriesUIDs[0], sopUID: study.instances[0].sopUID };
    const resolvedAnchor = {
      anchorId: "marker-0",
      anchorStatus: "resolved" as const,
      snapshot,
      imagePoint: { x: 10, y: 20 },
      dimensions: [64, 64] as [number, number],
      patientPoint: null,
      calibration: "uncalibrated" as const,
      geometry: uncalibratedGeometry(),
      journalSeq: [0, 1],
    };
    const finding: Finding = {
      id: "restored-1",
      order: 1,
      label: "Restored lesion",
      description: "Kept anchor",
      teachingPoints: ["Point"],
      state: " ",
      marker: { x_pct: 10 / 63, y_pct: 20 / 63, shape: "circle" },
      studyInstanceUID: snapshot.studyUID,
      seriesInstanceUID: snapshot.seriesUID,
      sopInstanceUID: snapshot.sopUID,
      frameNumber: 1,
      imagePoint: { x: 10, y: 20 },
      phiReview: { pixels: true, audio: true, screen: true },
      resolvedAnchor,
      groupedAnchors: [resolvedAnchor],
      anchorStatus: "resolved",
      provenance: {
        instanceSetFingerprint: "fp-1",
        orderingAlgorithmVersion: "archive-v1",
        modelId: "gemini-3.8-flash",
        promptVersion: "v1",
      },
      extraction: {
        jobId: "job-1",
        proposalIndexes: [0],
        dictatedOrVisual: "both",
        confidence: 0.95,
        issues: [],
        modelMetadata: { requestedModel: "gemini-3.8-flash", responseModelVersion: null, apiSurface: "generateContent", configHash: "h1" },
      },
    };
    await store.createFinding("org_demo", caseId, finding, "author-1");
    await store.deleteFindingScoped("org_demo", caseId, "restored-1");
    const restored = await store.createFinding("org_demo", caseId, finding, "author-1");
    const got = restored.findings.find((f) => f.id === "restored-1")!;
    assert.equal(got.anchorStatus, "resolved");
    assert.equal(got.resolvedAnchor?.snapshot?.sopUID, snapshot.sopUID);
    assert.equal(got.groupedAnchors?.length, 1);
    assert.equal(got.extraction?.jobId, "job-1");
    assert.equal(got.provenance?.modelId, "gemini-3.8-flash");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("extract route rejects unauthenticated POST cleanly while exporting maxDuration", async () => {
  const extractRoute = await import("../app/api/cases/[caseId]/capture-sessions/[sessionId]/extract/route.ts");
  assert.equal(extractRoute.maxDuration, 60);
  const res = await extractRoute.POST(
    new NextRequest("http://127.0.0.1/api/cases/c1/capture-sessions/s1/extract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "extract" }),
    }),
    { params: { caseId: "c1", sessionId: "s1" } }
  );
  assert.equal(res.status, 401);
});

test("useTeacherSketch dropMarker emits JournalRecorder marker coordinates via captureImagePoint", async () => {
  const { JSDOM } = await import("jsdom");
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { flushSync } = await import("react-dom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1/" });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;
  try {
    const { useTeacherSketch } = await import("../components/author/sketch/useTeacherSketch.ts");
    const events: unknown[] = [];
    const markerCalls: Array<[number, number]> = [];
    const captureCalls: Array<[number, number]> = [];
    let api!: ReturnType<typeof useTeacherSketch>;
    function Harness() {
      api = useTeacherSketch({ caseId: "sketch-bridge", onEvent: (e) => events.push(e) });
      return null;
    }
    const root = createRoot(dom.window.document.getElementById("root")!);
    flushSync(() => {
      root.render(React.createElement(Harness));
    });
    const frame = {
      sliceIndex: 0,
      width: 200,
      height: 100,
      image: { sliceIndex: 0, seriesInstanceUID: "ser-1", sopInstanceUID: "sop-1", frameNumber: 1, columns: 64, rows: 64 },
      project: (xPct: number, yPct: number) => ({ x: xPct * 200, y: yPct * 100 }),
      unproject: (x: number, y: number) => ({ x_pct: x / 200, y_pct: y / 100 }),
    };
    flushSync(() => {
      const item = api.dropMarker(frame, 0.25, 0.75, {
        captureImagePoint: (nx, ny) => {
          captureCalls.push([nx, ny]);
          return { snapshot: { renderSeq: 1 } };
        },
        onMarker: (nx, ny) => markerCalls.push([nx, ny]),
      });
      assert.ok(item);
    });
    assert.equal(events.length, 1);
    assert.deepEqual(captureCalls, [[0.25, 0.75]]);
    assert.deepEqual(markerCalls, [[0.25, 0.75]]);
    flushSync(() => {
      root.unmount();
    });
  } finally {
    (globalThis as unknown as { window: unknown }).window = prevWin;
    (globalThis as unknown as { document: unknown }).document = prevDoc;
  }
});

function explicitElem(group: number, element: number, vr: string, value: string): Buffer {
  const padChar = vr === "UI" ? "\0" : " ";
  const raw = value.length % 2 === 1 ? value + padChar : value;
  const valBuf = Buffer.from(raw, "latin1");
  const hdr = Buffer.alloc(8);
  hdr.writeUInt16LE(group, 0);
  hdr.writeUInt16LE(element, 2);
  hdr.write(vr, 4, "latin1");
  hdr.writeUInt16LE(valBuf.length, 6);
  return Buffer.concat([hdr, valBuf]);
}

function buildSyntheticPart10(tags: Array<[number, number, string, string]>): Uint8Array {
  const preamble = Buffer.alloc(128, 0);
  const magic = Buffer.from("DICM", "latin1");
  const metaTransferSyntax = explicitElem(0x0002, 0x0010, "UI", "1.2.840.10008.1.2.1");
  const metaGroupLenVal = Buffer.alloc(4);
  metaGroupLenVal.writeUInt32LE(metaTransferSyntax.length, 0);
  const metaGroupLenHdr = Buffer.alloc(8);
  metaGroupLenHdr.writeUInt16LE(0x0002, 0);
  metaGroupLenHdr.writeUInt16LE(0x0000, 2);
  metaGroupLenHdr.write("UL", 4, "latin1");
  metaGroupLenHdr.writeUInt16LE(4, 6);
  // Keep dataset ordered cleanly by (group, element)
  const sorted = [...tags].sort(([g1, e1], [g2, e2]) => (g1 !== g2 ? g1 - g2 : e1 - e2));
  const data = sorted.map(([g, e, vr, val]) => explicitElem(g, e, vr, val));
  return new Uint8Array(
    Buffer.concat([preamble, magic, metaGroupLenHdr, metaGroupLenVal, metaTransferSyntax, ...data])
  );
}

test("stagedStudies flags US/SC/BurnedInAnnotation series and requires pixel PHI confirmation", async () => {
  const {
    detectPixelPhiRisk,
    mergeUpload,
    confirmStudyPixelPhi,
    studyRequiresPixelPhiConfirmation,
    toStudyPayload,
  } = await import("../components/cases/stagedStudies.ts");

  assert.deepEqual(detectPixelPhiRisk({ modality: "CT" }), []);
  assert.deepEqual(detectPixelPhiRisk({ modality: "us" }), ["US"]);
  assert.deepEqual(
    detectPixelPhiRisk({
      modality: "CT",
      sopClassUID: "1.2.840.10008.5.1.4.1.1.7",
      burnedInAnnotation: "YES",
    }),
    ["SC", "BurnedInAnnotation"]
  );
  assert.deepEqual(detectPixelPhiRisk({ modality: "MR", imageType: "DERIVED\\SECONDARY" }), [
    "SC",
  ]);

  // Mixed batch: SC Screen Save arrives first, clean CT arrives in same study -> CT becomes primary and SC is un-selected
  const { next: mixed } = mergeUpload([], {
    stored: 21,
    duplicates: 0,
    deidentified: 21,
    skipped: [],
    failed: [],
    series: [
      {
        studyInstanceUID: "2.25.100",
        studyDescription: "Chest CT with Screen Save",
        seriesInstanceUID: "2.25.100.sc",
        modality: "SC",
        seriesDescription: "Dose Report",
        instances: 1,
      },
      {
        studyInstanceUID: "2.25.100",
        studyDescription: "Chest CT with Screen Save",
        seriesInstanceUID: "2.25.100.ct",
        modality: "CT",
        seriesDescription: "Axial Chest",
        instances: 20,
      },
    ],
  });

  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].primary, "2.25.100.ct");
  assert.deepEqual(mixed[0].selected, ["2.25.100.ct"]);
  assert.deepEqual(mixed[0].flaggedSeries, { "2.25.100.sc": ["SC"] });
  assert.equal(studyRequiresPixelPhiConfirmation(mixed[0]), true);
  assert.throws(() => toStudyPayload(mixed), /burned-in pixel PHI/i);

  const confirmed = confirmStudyPixelPhi(mixed, mixed[0].key, true);
  assert.equal(studyRequiresPixelPhiConfirmation(confirmed[0]), false);
  const payload = toStudyPayload(confirmed);
  assert.equal(payload[0].caseSeriesInstanceUIDs[0], "2.25.100.ct");

  // Batch already confirmed in DicomDropzone passes through without blocking
  const { next: preConfirmed } = mergeUpload([], {
    pixelPhiConfirmed: true,
    stored: 5,
    duplicates: 0,
    deidentified: 5,
    skipped: [],
    failed: [],
    series: [
      {
        studyInstanceUID: "2.25.200",
        studyDescription: "RUQ Ultrasound",
        seriesInstanceUID: "2.25.200.us",
        modality: "US",
        seriesDescription: "RUQ Ultrasound",
        instances: 5,
      },
    ],
  });
  assert.equal(studyRequiresPixelPhiConfirmation(preConfirmed[0]), false);
  assert.equal(toStudyPayload(preConfirmed)[0].caseSeriesInstanceUIDs[0], "2.25.200.us");
});

test("DicomDropzone partitions batches <15MB, unpacks .zip archives lazily, and flags pixel-PHI tags", async () => {
  const AdmZip = (await import("adm-zip")).default;
  const {
    MAX_BATCH_BYTES,
    MAX_BATCH_FILES,
    partitionUploadBatches,
    unpackZipArchive,
    inspectDicomBufferPixelRisk,
  } = await import("../components/cases/DicomDropzone.tsx");

  // 1. Byte-capped batching keeps every multi-item batch under 15 MB
  const fakeSlices = Array.from({ length: 8 }, (_, idx) => ({
    id: `s-${idx}`,
    size: 5 * 1024 * 1024, // 5 MB each -> 2 per batch (10 MB <= 14 MB < 15 MB)
  }));
  const batches = partitionUploadBatches(fakeSlices, MAX_BATCH_FILES, MAX_BATCH_BYTES);
  assert.equal(batches.length, 4);
  for (const batch of batches) {
    const bytes = batch.reduce((sum, x) => sum + x.size, 0);
    assert.ok(bytes < 15 * 1024 * 1024, `batch bytes ${bytes} must stay < 15 MB`);
    assert.ok(batch.length <= MAX_BATCH_FILES);
  }

  // 2. Unpacks .zip (STORED + DEFLATED mixed entries, skips DICOMDIR/.DS_Store/.jpg)
  const usDcm = buildSyntheticPart10([
    [0x0008, 0x0016, "UI", "1.2.840.10008.5.1.4.1.1.6.1"],
    [0x0008, 0x0060, "CS", "US"],
    [0x0008, 0x103e, "LO", "Gallbladder Cine"],
    [0x0020, 0x000e, "UI", "2.25.300.1"],
    [0x0028, 0x0301, "CS", "YES"],
  ]);
  const cleanCtDcm = readFileSync(join(process.cwd(), "public/dicom/emri_small.dcm"));

  const zip = new AdmZip();
  zip.addFile("CASE1/IM0001.dcm", Buffer.from(usDcm));
  zip.addFile("CASE1/IM0002.dcm", cleanCtDcm);
  zip.addFile("CASE1/DICOMDIR", Buffer.from("index"));
  zip.addFile("CASE1/.DS_Store", Buffer.from("junk"));
  zip.addFile("CASE1/._IM0001.dcm", Buffer.from("appledouble"));
  zip.addFile("CASE1/preview.jpg", Buffer.from("jpeg"));
  const zipBuf = zip.toBuffer();
  const zipBlob = new Blob([new Uint8Array(zipBuf)], { type: "application/zip" });

  const unpacked = await unpackZipArchive(zipBlob, "study-export.zip");
  assert.equal(unpacked.failed.length, 0);
  assert.equal(unpacked.items.length, 2);
  assert.equal(unpacked.skipped.length, 4);

  const firstFile = await unpacked.items[0].getFile();
  const firstBytes = new Uint8Array(await firstFile.arrayBuffer());
  const firstRisk = await inspectDicomBufferPixelRisk(firstBytes);
  assert.deepEqual(firstRisk.reasons, ["US", "BurnedInAnnotation"]);
  assert.equal(firstRisk.seriesInstanceUID, "2.25.300.1");

  const secondFile = await unpacked.items[1].getFile();
  const secondBytes = new Uint8Array(await secondFile.arrayBuffer());
  const secondRisk = await inspectDicomBufferPixelRisk(secondBytes);
  assert.deepEqual(secondRisk.reasons, []);

  // 3. Rejects invalid non-zip blob cleanly via hasZipMagic
  const corrupt = await unpackZipArchive(new Blob([Buffer.from("not-a-zip")]), "bad.zip");
  assert.equal(corrupt.items.length, 0);
  assert.equal(corrupt.failed.length, 1);
  assert.match(corrupt.failed[0].reason, /invalid \.zip/i);
});

test("JournalRecorder batches 40ms cursor stream into 1-2s chunks and prunes prior synced captures", async (t) => {
  const { JournalRecorder } = await import("./journal/recorder.ts");
  const { selectPrunableCaptures } = await import("./journal/localStore.ts");
  const { validateJournal, assertComplete } = await import("./journal/manifest.ts");
  const { journalTestView } = await import("./journal/fixtures.ts");

  let clock = 1000;
  t.mock.method(performance, "now", () => clock);

  const sessions = new Map<string, import("./journal/localStore.ts").LocalCapture>();
  const chunksMap = new Map<string, import("./journal/localStore.ts").LocalChunk>();
  let prunedOld = 0;

  const oldSyncedSessionId = "synced-old-session-0";
  const recentSyncedSessionId = "synced-recent-session";
  const addSynced = (sessionId: string, createdAt: string) => {
    sessions.set(sessionId, {
      orgId: "org",
      closed: true,
      synced: true,
      manifest: {
        version: 1,
        caseId: "batch-case",
        sessionId,
        createdAt,
        status: "complete",
        chunks: [],
        durationMs: 1000,
        offsets: {},
        phiReview: { pixels: true, audio: true, screen: true },
      },
    });
    chunksMap.set(`${sessionId}:0`, {
      key: `${sessionId}:0`,
      sessionId,
      acked: true,
      blob: new Blob(["old video"]),
      chunk: {
        seq: 0,
        stream: "video",
        tStart: 0,
        tEnd: 1000,
        sha256: "a".repeat(64),
        bytes: 9,
        mime: "video/webm",
      },
    });
  };
  // 4 old (>24h) synced takes + 1 recent (<24h) take + batched-take = 6 total -> keeps newest 5 & recent, prunes oldest 1
  addSynced(oldSyncedSessionId, "2026-01-01T00:00:00.000Z");
  for (let i = 1; i <= 3; i++) {
    addSynced(`synced-old-session-${i}`, `2026-01-02T0${i}:00:00.000Z`);
  }
  addSynced(recentSyncedSessionId, new Date().toISOString());
  // Unsynced capture must NOT be pruned even if closed
  sessions.set("unsynced-session", {
    orgId: "org",
    closed: true,
    synced: false,
    manifest: {
      version: 1,
      caseId: "batch-case",
      sessionId: "unsynced-session",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "recording",
      chunks: [],
      durationMs: 500,
      offsets: {},
      phiReview: { pixels: false, audio: false, screen: false },
    },
  });

  const store: import("./journal/localStore.ts").CaptureLocalStore = {
    async save(local) { sessions.set(local.manifest.sessionId, structuredClone(local)); },
    async put(local, chunk) {
      await this.save(local);
      chunksMap.set(chunk.key, structuredClone(chunk));
    },
    async get(id) { return structuredClone(sessions.get(id)); },
    async list(orgId, caseId) {
      return [...sessions.values()].filter(
        (c) => c.orgId === orgId && c.manifest.caseId === caseId
      );
    },
    async chunks(id) {
      return [...chunksMap.values()]
        .filter((c) => c.sessionId === id)
        .sort((a, b) => a.chunk.seq - b.chunk.seq);
    },
    async ack(chunk) {
      chunksMap.set(chunk.key, structuredClone({ ...chunk, acked: true }));
    },
    async pruneSynced(opts) {
      const sel = selectPrunableCaptures([...sessions.values()], [...chunksMap.values()], opts);
      for (const id of sel.captureIds) sessions.delete(id);
      for (const k of sel.chunkKeys) chunksMap.delete(k);
      prunedOld += sel.captureIds.length;
      return sel.captureIds.length;
    },
  };

  let onRender: ((view: import("./journal/types.ts").RenderedView) => void) | undefined;
  const viewer: import("./viewerController.ts").RenderConfirmedViewer = {
    onRendered: (cb) => {
      onRender = cb;
      return () => { onRender = undefined; };
    },
    getRenderedView: () => ({ snapshot: journalTestView, at: clock }),
    requestView: async (cmd) => ({
      snapshot: cmd.snapshot,
      at: clock,
      commandId: cmd.commandId,
      generation: cmd.generation,
    }),
    captureImagePoint: () => ({
      snapshot: journalTestView,
      imagePoint: { x: 10, y: 10 },
      dimensions: [64, 64],
    }),
  };

  const remoteManifest = {
    version: 1 as const,
    caseId: "batch-case",
    sessionId: "batched-take",
    createdAt: new Date().toISOString(),
    status: "recording" as const,
    chunks: [] as import("./journal/types.ts").CaptureChunk[],
    durationMs: 0,
    offsets: {},
    phiReview: { pixels: false, audio: false, screen: false },
  };
  const remote: import("./journal/sync.ts").CaptureRemote = {
    async manifest() { return structuredClone(remoteManifest); },
    async put(_local, chunk) {
      const parsed = validateJournal(JSON.parse(await chunk.blob.text()));
      assert.ok(parsed.every((e) => e.t >= chunk.chunk.tStart && e.t <= chunk.chunk.tEnd));
      remoteManifest.chunks.push(chunk.chunk);
    },
    async complete(local) {
      const journalChunks = (await store.chunks(local.manifest.sessionId)).filter(
        (c) => c.chunk.stream === "journal"
      );
      const journal: import("./journal/types.ts").JournalEntry[] = [];
      for (const c of journalChunks) journal.push(...JSON.parse(await c.blob.text()));
      assertComplete(remoteManifest, local.manifest, journal);
      return {
        id: local.manifest.sessionId,
        manifest: { ...local.manifest, status: "complete" },
        track: { start: { sliceIndex: 0 }, durationMs: local.manifest.durationMs, events: [], journal },
        journal,
        durationMs: local.manifest.durationMs,
        createdAt: local.manifest.createdAt,
      };
    },
  };

  const FakeStream = { getTracks: () => [{ stop: () => undefined }], getVideoTracks: () => [] };
  class SilentMediaRecorder {
    static isTypeSupported() { return true; }
    state = "inactive";
    onstart?: () => void;
    onstop?: () => void;
    ondataavailable?: (e: { data: Blob }) => void;
    start() { this.state = "recording"; queueMicrotask(() => this.onstart?.()); }
    stop() { this.state = "inactive"; queueMicrotask(() => this.onstop?.()); }
  }
  class FakeFileReader {
    result = "";
    onloadend?: () => void;
    async readAsDataURL(blob: Blob) {
      this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`;
      this.onloadend?.();
    }
  }
  const restoreGlobals: Array<() => void> = [];
  for (const [name, value] of Object.entries({
    document: Object.assign(new EventTarget(), { hidden: false }),
    MediaRecorder: SilentMediaRecorder,
    FileReader: FakeFileReader,
    navigator: { mediaDevices: { getUserMedia: async () => FakeStream } },
  })) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    restoreGlobals.push(() => {
      if (prev) Object.defineProperty(globalThis, name, prev);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  try {
    const recorder = new JournalRecorder({
      id: "batched-take",
      caseId: "batch-case",
      orgId: "org",
      viewer,
      store,
      remote,
      journalBatchMs: 1500,
    });
    await recorder.start({ sliceIndex: 0 });
    clock += 50;
    recorder.handle.onEvent({ type: "slice", index: 1 });
    clock += 50;
    onRender?.({ at: clock, snapshot: { ...journalTestView, renderSeq: 2 } });
    // Render confirmation must flush both the slice input and render to local chunks immediately (no 1.5s wait)
    await new Promise((r) => setTimeout(r, 25));
    const midChunks = (await store.chunks("batched-take")).filter(
      (c) => c.chunk.stream === "journal"
    );
    const midEntries = (
      await Promise.all(midChunks.map(async (c) => JSON.parse(await c.blob.text())))
    ).flat() as import("./journal/types.ts").JournalEntry[];
    assert.ok(midEntries.some((e) => e.kind === "input" && (e.payload?.event as { type?: string })?.type === "slice"));
    assert.ok(midEntries.some((e) => e.kind === "render" && e.renderSeq === 2));

    // Emit 75 cursor events at 40ms intervals across 3,000ms
    for (let i = 1; i <= 75; i++) {
      clock += 40;
      recorder.handle.pushCursor(0.1 + i * 0.005, 0.2);
    }

    await recorder.stop();
    const journalChunks = (await store.chunks("batched-take")).filter(
      (c) => c.chunk.stream === "journal"
    );
    // ~79 total entries coalesced into <= 5 chunks instead of ~79 individual chunks
    assert.ok(journalChunks.length <= 5, `expected <= 5 journal chunks, got ${journalChunks.length}`);
    const totalEntries = (
      await Promise.all(journalChunks.map(async (c) => JSON.parse(await c.blob.text())))
    ).flat();
    assert.ok(totalEntries.length >= 79);
    assert.equal(prunedOld, 1);
    assert.equal(sessions.has(oldSyncedSessionId), false);
    assert.equal(chunksMap.has(`${oldSyncedSessionId}:0`), false);
    assert.equal(sessions.has(recentSyncedSessionId), true);
    assert.equal(sessions.has("unsynced-session"), true);
    assert.equal(sessions.has("batched-take"), true);
  } finally {
    for (const restore of restoreGlobals.reverse()) restore();
  }
});

test("audio/[id] and capture media routes handle HTTP Range 206, 416, and auth gates", async () => {
  const casesMod = await import("./cases.ts");
  const audioStoreMod = await import("./audioStore.ts");
  const shareMod = await import("./caseShare.ts");
  const audioRoute = await import("../app/api/audio/[id]/route.ts");
  const mediaRoute = await import(
    "../app/api/cases/[caseId]/capture-sessions/[sessionId]/media/route.ts"
  );

  const fixture = JSON.parse(readFileSync("fixtures/synthetic/case.json", "utf8")) as Case;
  await casesMod.saveCase({ ...fixture, caseId: "range-case", orgId: "org_demo" });
  const share = await casesMod.createCaseShare("org_demo", "range-case", "author-1");
  const token = share.id;

  const payloadBytes = Buffer.from("0123456789ABCDEF");
  const saved = await audioStoreMod.putAudio(
    payloadBytes.toString("base64"),
    "audio/webm",
    { orgId: "org_demo", caseId: "range-case" }
  );

  // 1. Missing auth -> 401 on both endpoints
  const unauthAudio = await audioRoute.GET(
    new NextRequest(`http://127.0.0.1/api/audio/${saved.id}`),
    { params: { id: saved.id } }
  );
  assert.equal(unauthAudio.status, 401);

  const unauthMedia = await mediaRoute.GET(
    new NextRequest("http://127.0.0.1/api/cases/range-case/capture-sessions/s1/media?stream=audio", {
      headers: { Range: "bytes=0-3" },
    }),
    { params: { caseId: "range-case", sessionId: "s1" } }
  );
  assert.equal(unauthMedia.status, 401);

  const cookieHeader = `${shareMod.SHARE_COOKIE}=${encodeURIComponent(token)}`;

  // 2. Full 200 GET advertises Accept-Ranges and Content-Length
  const fullRes = await audioRoute.GET(
    new NextRequest(`http://127.0.0.1/api/audio/${saved.id}`, {
      headers: { Cookie: cookieHeader },
    }),
    { params: { id: saved.id } }
  );
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers.get("accept-ranges"), "bytes");
  assert.equal(fullRes.headers.get("content-length"), "16");
  assert.equal(Buffer.from(await fullRes.arrayBuffer()).toString("utf8"), "0123456789ABCDEF");

  // 3. Explicit byte-range -> 206 Partial Content
  const partialRes = await audioRoute.GET(
    new NextRequest(`http://127.0.0.1/api/audio/${saved.id}`, {
      headers: { Cookie: cookieHeader, Range: "bytes=4-7" },
    }),
    { params: { id: saved.id } }
  );
  assert.equal(partialRes.status, 206);
  assert.equal(partialRes.headers.get("content-range"), "bytes 4-7/16");
  assert.equal(partialRes.headers.get("content-length"), "4");
  assert.equal(partialRes.headers.get("cache-control"), "private, no-store");
  assert.equal(Buffer.from(await partialRes.arrayBuffer()).toString("utf8"), "4567");

  // 4. Open-ended & suffix byte ranges -> 206 Partial Content
  const openEndRes = await audioRoute.GET(
    new NextRequest(`http://127.0.0.1/api/audio/${saved.id}`, {
      headers: { Cookie: cookieHeader, Range: "bytes=12-" },
    }),
    { params: { id: saved.id } }
  );
  assert.equal(openEndRes.status, 206);
  assert.equal(openEndRes.headers.get("content-range"), "bytes 12-15/16");
  assert.equal(Buffer.from(await openEndRes.arrayBuffer()).toString("utf8"), "CDEF");

  const suffixRes = await audioRoute.GET(
    new NextRequest(`http://127.0.0.1/api/audio/${saved.id}`, {
      headers: { Cookie: cookieHeader, Range: "bytes=-3" },
    }),
    { params: { id: saved.id } }
  );
  assert.equal(suffixRes.status, 206);
  assert.equal(suffixRes.headers.get("content-range"), "bytes 13-15/16");
  assert.equal(Buffer.from(await suffixRes.arrayBuffer()).toString("utf8"), "DEF");

  // 5. Out-of-bounds range -> 416 Range Not Satisfiable
  const oobRes = await audioRoute.GET(
    new NextRequest(`http://127.0.0.1/api/audio/${saved.id}`, {
      headers: { Cookie: cookieHeader, Range: "bytes=99-" },
    }),
    { params: { id: saved.id } }
  );
  assert.equal(oobRes.status, 416);
  assert.equal(oobRes.headers.get("content-range"), "bytes */16");
});

test("RecordingStudio SequenceBoard hydrates continuous-capture tracks and resolves /replay + /media URLs", async () => {
  const { enrichFindingsWithCaptureTracks, resolveRetainedFindingReplay } = await import(
    "../components/author/RecordingStudio.tsx"
  );

  const session: import("./types").CaptureSession = {
    id: "sess_retained",
    createdAt: "2026-01-01T00:00:00.000Z",
    durationMs: 2500,
    track: {
      start: { sliceIndex: 3 },
      durationMs: 2500,
      events: [{ t: 100, type: "cursor", x: 0.4, y: 0.5 }],
      journal: [{ seq: 0, t: 0, kind: "render", renderSeq: 1 }],
    },
    manifest: {
      version: 1,
      caseId: "c1",
      sessionId: "sess_retained",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "complete",
      chunks: [
        {
          seq: 0,
          stream: "audio",
          tStart: 0,
          tEnd: 2500,
          sha256: "b".repeat(64),
          bytes: 1024,
          mime: "audio/webm",
        },
      ],
      durationMs: 2500,
      offsets: { audio: 0 },
      phiReview: { pixels: true, audio: true, screen: true },
    },
  };

  const finding: Finding = {
    id: "f_extracted",
    order: 1,
    label: "Nodule",
    description: "RUL nodule",
    teachingPoints: ["Spiculated"],
    state: " ",
    marker: { x_pct: 0.4, y_pct: 0.5, shape: "circle" },
    captureSessionId: "sess_retained",
  };

  const hydrated = enrichFindingsWithCaptureTracks([finding], [session]);
  assert.ok(hydrated[0].track);
  assert.equal(hydrated[0].track.events.length, 1);
  assert.equal(hydrated[0].track.captureSessionId, "sess_retained");

  // Approved replay hits /api/cases/.../findings/.../replay and returns its media audioUrl
  const approvedResolved = await resolveRetainedFindingReplay(
    "c1",
    finding,
    [session],
    async () =>
      Response.json({
        track: session.track,
        audioUrl: "/api/cases/c1/capture-sessions/sess_retained/media?stream=audio",
      })
  );
  assert.equal(approvedResolved.source, "approved-replay");
  assert.equal(
    approvedResolved.audioUrl,
    "/api/cases/c1/capture-sessions/sess_retained/media?stream=audio"
  );

  // Unapproved 409 falls back cleanly to completed capture session media stream
  const draftResolved = await resolveRetainedFindingReplay(
    "c1",
    finding,
    [session],
    async () => Response.json({ error: "Approve before replay" }, { status: 409 })
  );
  assert.equal(draftResolved.source, "capture-session");
  assert.equal(
    draftResolved.audioUrl,
    "/api/cases/c1/capture-sessions/sess_retained/media?stream=audio"
  );
});

test("EditCaseModal maps and serializes clinical metadata fields including cleared fields", async () => {
  const { caseToDetailsValue, buildEditCasePatch } = await import(
    "../components/admin/EditCaseModal.tsx"
  );
  const loaded: import("../components/admin/types.ts").Case = {
    caseId: "case_meta",
    orgId: "org_demo",
    title: "Appendicitis CT",
    modality: "CT",
    status: "draft",
    pacsbinBaseUrl: "",
    findings: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    clinicalHistory: "24M RIF pain",
    patientAge: "24",
    patientSex: "M",
    technique: "PV CT abdomen",
    primaryDiagnosis: "Acute appendicitis",
    differentials: ["Mesenteric adenitis", "Meckel diverticulitis"],
    targetLevel: "R1",
    learningObjectives: ["Identify periappendiceal fat stranding"],
    discussion: "Enlarged appendix >6mm.",
    references: ["RadioGraphics 2019"],
  };

  const details = caseToDetailsValue(loaded);
  assert.equal(details.clinicalHistory, "24M RIF pain");
  assert.equal(details.primaryDiagnosis, "Acute appendicitis");
  assert.deepEqual(details.differentials, ["Mesenteric adenitis", "Meckel diverticulitis"]);

  // Clearing a previously set field explicitly keeps keys present so pickPresentDetails clears them
  const clearedPatch = buildEditCasePatch(
    { ...details, clinicalHistory: " ", differentials: ["", "Torsion"] },
    "draft",
    []
  );
  assert.ok("clinicalHistory" in clearedPatch);
  assert.equal(clearedPatch.clinicalHistory, "");
  assert.equal(clearedPatch.primaryDiagnosis, "Acute appendicitis");
  assert.deepEqual(clearedPatch.differentials, ["Torsion"]);
});
