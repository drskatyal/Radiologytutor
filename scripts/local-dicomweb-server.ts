#!/usr/bin/env tsx
// ============================================================================
// scripts/local-dicomweb-server.ts
//
// Persistent, disk-backed Orthanc + DICOMweb (QIDO-RS / WADO-RS / REST ingest)
// archive server for Windows / local workstations without Docker or Orthanc.
//
// Point FlowRad Learn at it with:
//   ORTHANC_URL=http://127.0.0.1:8042
//   ORTHANC_USER=flowrad
//   ORTHANC_PASSWORD=flowrad
//
// Handles both uncompressed (Explicit/Implicit LE) and encapsulated compressed
// clinical DICOMs (JPEG Baseline, JPEG Lossless, JPEG-LS, JPEG 2000, RLE) via
// dicom-parser so Cornerstone3D renders real CT, MRI, and X-Ray studies natively.
// ============================================================================

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import * as dicomParser from "dicom-parser";

const PORT = Number(process.env.LOCAL_ORTHANC_PORT ?? process.env.PORT ?? 8042);
const HOST = process.env.LOCAL_ORTHANC_HOST ?? "127.0.0.1";
const ARCHIVE_DIR = resolve(
  process.env.LOCAL_DICOM_ARCHIVE_DIR ??
    join(process.cwd(), ".local-data", "dicom-archive")
);
const FILES_DIR = join(ARCHIVE_DIR, "instances");
const INDEX_PATH = join(ARCHIVE_DIR, "index.json");

mkdirSync(FILES_DIR, { recursive: true });

interface StoredInstance {
  id: string;
  studyId: string;
  seriesId: string;
  studyInstanceUID: string;
  seriesInstanceUID: string;
  sopInstanceUID: string;
  sopClassUID: string;
  transferSyntaxUID: string;
  modality: string;
  studyDescription: string;
  studyDate?: string;
  seriesDescription: string;
  seriesNumber?: number;
  instanceNumber?: number;
  filePath: string;
  metadata: Record<string, { vr: string; Value?: unknown[] }>;
}

interface ArchiveState {
  instancesById: Record<string, StoredInstance>;
  instancesBySop: Record<string, string>;
  studiesById: Record<
    string,
    {
      id: string;
      studyInstanceUID: string;
      studyDescription: string;
      studyDate?: string;
      seriesIds: string[];
    }
  >;
  studyIdByUid: Record<string, string>;
  seriesById: Record<
    string,
    {
      id: string;
      studyId: string;
      studyInstanceUID: string;
      seriesInstanceUID: string;
      modality: string;
      seriesDescription: string;
      seriesNumber?: number;
      instanceIds: string[];
    }
  >;
  seriesIdByUid: Record<string, string>;
}

function emptyState(): ArchiveState {
  return {
    instancesById: {},
    instancesBySop: {},
    studiesById: {},
    studyIdByUid: {},
    seriesById: {},
    seriesIdByUid: {},
  };
}

function loadState(): ArchiveState {
  if (!existsSync(INDEX_PATH)) return emptyState();
  try {
    const parsed = JSON.parse(readFileSync(INDEX_PATH, "utf8")) as ArchiveState;
    return {
      instancesById: parsed.instancesById ?? {},
      instancesBySop: parsed.instancesBySop ?? {},
      studiesById: parsed.studiesById ?? {},
      studyIdByUid: parsed.studyIdByUid ?? {},
      seriesById: parsed.seriesById ?? {},
      seriesIdByUid: parsed.seriesIdByUid ?? {},
    };
  } catch {
    return emptyState();
  }
}

let state: ArchiveState = loadState();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    try {
      writeFileSync(INDEX_PATH, JSON.stringify(state));
    } catch (err) {
      console.error("[local-dicomweb] index flush failed:", err);
    }
  }, 250);
}

function flushNow(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  writeFileSync(INDEX_PATH, JSON.stringify(state));
}

function hashId(prefix: string, seed: string): string {
  return `${prefix}_${createHash("sha256").update(seed).digest("hex").slice(0, 20)}`;
}

function mediaTypeForTransferSyntax(tsuid: string): string {
  switch (tsuid) {
    case "1.2.840.10008.1.2.4.50":
    case "1.2.840.10008.1.2.4.51":
    case "1.2.840.10008.1.2.4.57":
    case "1.2.840.10008.1.2.4.70":
      return "image/jpeg";
    case "1.2.840.10008.1.2.4.80":
    case "1.2.840.10008.1.2.4.81":
      return "image/jls";
    case "1.2.840.10008.1.2.4.90":
    case "1.2.840.10008.1.2.4.91":
      return "image/jp2";
    case "1.2.840.10008.1.2.4.201":
    case "1.2.840.10008.1.2.4.202":
    case "1.2.840.10008.1.2.4.203":
      return "image/jphc";
    case "1.2.840.10008.1.2.5":
      return "image/dicom-rle";
    default:
      return "application/octet-stream";
  }
}

function isUncompressedTs(tsuid: string): boolean {
  return (
    tsuid === "1.2.840.10008.1.2" ||
    tsuid === "1.2.840.10008.1.2.1" ||
    tsuid === "1.2.840.10008.1.2.2" ||
    tsuid === "1.2.840.10008.1.2.1.99"
  );
}

function strVal(ds: dicomParser.DataSet, tag: string): string | undefined {
  const s = ds.string(tag)?.trim();
  return s ? s : undefined;
}

function multiNum(ds: dicomParser.DataSet, tag: string): number[] | undefined {
  const raw = ds.string(tag)?.trim();
  if (!raw) return undefined;
  const nums = raw
    .split("\\")
    .map((p) => Number(p.trim()))
    .filter((n) => Number.isFinite(n));
  return nums.length > 0 ? nums : undefined;
}

function uint16Val(ds: dicomParser.DataSet, tag: string): number | undefined {
  const el = ds.elements[tag];
  if (!el || el.length < 2) return undefined;
  return ds.uint16(tag);
}

function buildDicomJsonMetadata(
  ds: dicomParser.DataSet,
  tsuid: string
): Record<string, { vr: string; Value?: unknown[] }> {
  const out: Record<string, { vr: string; Value?: unknown[] }> = {};
  const setStr = (hex: string, vr: string, v?: string) => {
    if (v !== undefined && v !== "") out[hex] = { vr, Value: [v] };
  };
  const setNums = (hex: string, vr: string, v?: number[]) => {
    if (v && v.length > 0) out[hex] = { vr, Value: v };
  };
  const setU16 = (hex: string, vr: string, v?: number) => {
    if (typeof v === "number" && Number.isFinite(v)) out[hex] = { vr, Value: [v] };
  };

  setStr("00020010", "UI", tsuid);
  setStr("00080008", "CS", strVal(ds, "x00080008"));
  setStr("00080016", "UI", strVal(ds, "x00080016"));
  setStr("00080018", "UI", strVal(ds, "x00080018"));
  setStr("00080020", "DA", strVal(ds, "x00080020"));
  setStr("00080060", "CS", strVal(ds, "x00080060"));
  setStr("00081030", "LO", strVal(ds, "x00081030"));
  setStr("0008103E", "LO", strVal(ds, "x0008103e"));
  setStr("00180015", "CS", strVal(ds, "x00180015"));
  setNums("00180050", "DS", multiNum(ds, "x00180050"));
  setNums("00180088", "DS", multiNum(ds, "x00180088"));
  setNums("00181164", "DS", multiNum(ds, "x00181164"));
  setStr("0020000D", "UI", strVal(ds, "x0020000d"));
  setStr("0020000E", "UI", strVal(ds, "x0020000e"));
  setNums("00200011", "IS", multiNum(ds, "x00200011"));
  setNums("00200013", "IS", multiNum(ds, "x00200013"));
  setNums("00200032", "DS", multiNum(ds, "x00200032"));
  setNums("00200037", "DS", multiNum(ds, "x00200037"));
  setStr("00200052", "UI", strVal(ds, "x00200052"));
  setNums("00201041", "DS", multiNum(ds, "x00201041"));
  setU16("00280002", "US", uint16Val(ds, "x00280002") ?? 1);
  setStr("00280004", "CS", strVal(ds, "x00280004") ?? "MONOCHROME2");
  setU16("00280006", "US", uint16Val(ds, "x00280006"));
  setNums("00280008", "IS", multiNum(ds, "x00280008"));
  setU16("00280010", "US", uint16Val(ds, "x00280010"));
  setU16("00280011", "US", uint16Val(ds, "x00280011"));
  setNums("00280030", "DS", multiNum(ds, "x00280030"));
  setU16("00280100", "US", uint16Val(ds, "x00280100") ?? 16);
  setU16("00280101", "US", uint16Val(ds, "x00280101") ?? 16);
  setU16("00280102", "US", uint16Val(ds, "x00280102") ?? 15);
  setU16("00280103", "US", uint16Val(ds, "x00280103") ?? 0);
  setNums("00281050", "DS", multiNum(ds, "x00281050"));
  setNums("00281051", "DS", multiNum(ds, "x00281051"));
  setNums("00281052", "DS", multiNum(ds, "x00281052"));
  setNums("00281053", "DS", multiNum(ds, "x00281053"));
  setStr("00281054", "LO", strVal(ds, "x00281054"));
  return out;
}

function storeDicomBuffer(buf: Buffer): {
  ID: string;
  ParentStudy: string;
  ParentSeries: string;
  Status: string;
} {
  const ds = dicomParser.parseDicom(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  const studyInstanceUID = strVal(ds, "x0020000d");
  const seriesInstanceUID = strVal(ds, "x0020000e");
  const sopInstanceUID = strVal(ds, "x00080018");
  if (!studyInstanceUID || !seriesInstanceUID || !sopInstanceUID) {
    throw new Error("DICOM instance missing StudyInstanceUID, SeriesInstanceUID, or SOPInstanceUID.");
  }

  // Skip non-image SOP classes (SR, PR, KO, REG, etc.) or instances without PixelData
  if (!ds.elements.x7fe00010) {
    throw new Error("DICOM instance has no PixelData (non-image SOP class).");
  }

  const existingId = state.instancesBySop[sopInstanceUID];
  if (existingId && state.instancesById[existingId]) {
    const ex = state.instancesById[existingId];
    return {
      ID: ex.id,
      ParentStudy: ex.studyId,
      ParentSeries: ex.seriesId,
      Status: "AlreadyStored",
    };
  }

  const tsuid = strVal(ds, "x00020010") ?? "1.2.840.10008.1.2.1";
  const modality = strVal(ds, "x00080060") ?? "OT";
  const studyDescription = strVal(ds, "x00081030") ?? "Teaching Study";
  const studyDate = strVal(ds, "x00080020");
  const seriesDescription = strVal(ds, "x0008103e") ?? modality;
  const seriesNumber = multiNum(ds, "x00200011")?.[0];
  const instanceNumber = multiNum(ds, "x00200013")?.[0];
  const sopClassUID = strVal(ds, "x00080016") ?? "";

  const studyId = state.studyIdByUid[studyInstanceUID] ?? hashId("stu", studyInstanceUID);
  const seriesId = state.seriesIdByUid[seriesInstanceUID] ?? hashId("ser", seriesInstanceUID);
  const id = hashId("ins", sopInstanceUID);

  const filePath = join(FILES_DIR, `${id}.dcm`);
  writeFileSync(filePath, buf);

  const metadata = buildDicomJsonMetadata(ds, tsuid);
  const rec: StoredInstance = {
    id,
    studyId,
    seriesId,
    studyInstanceUID,
    seriesInstanceUID,
    sopInstanceUID,
    sopClassUID,
    transferSyntaxUID: tsuid,
    modality,
    studyDescription,
    studyDate,
    seriesDescription,
    seriesNumber,
    instanceNumber,
    filePath,
    metadata,
  };

  state.instancesById[id] = rec;
  state.instancesBySop[sopInstanceUID] = id;

  if (!state.studiesById[studyId]) {
    state.studiesById[studyId] = {
      id: studyId,
      studyInstanceUID,
      studyDescription,
      studyDate,
      seriesIds: [],
    };
    state.studyIdByUid[studyInstanceUID] = studyId;
  }
  if (!state.studiesById[studyId].seriesIds.includes(seriesId)) {
    state.studiesById[studyId].seriesIds.push(seriesId);
  }

  if (!state.seriesById[seriesId]) {
    state.seriesById[seriesId] = {
      id: seriesId,
      studyId,
      studyInstanceUID,
      seriesInstanceUID,
      modality,
      seriesDescription,
      seriesNumber,
      instanceIds: [],
    };
    state.seriesIdByUid[seriesInstanceUID] = seriesId;
  }
  if (!state.seriesById[seriesId].instanceIds.includes(id)) {
    state.seriesById[seriesId].instanceIds.push(id);
  }

  scheduleFlush();
  return {
    ID: id,
    ParentStudy: studyId,
    ParentSeries: seriesId,
    Status: "Success",
  };
}

function extractFrameBytes(
  fileBuf: Buffer,
  tsuid: string,
  frameIndexOneBased: number
): { bytes: Buffer; mediaType: string } {
  const byteArr = new Uint8Array(fileBuf.buffer, fileBuf.byteOffset, fileBuf.byteLength);
  const ds = dicomParser.parseDicom(byteArr);
  const pixelEl = ds.elements.x7fe00010;
  if (!pixelEl) throw new Error("No PixelData in DICOM instance.");

  const frameZero = Math.max(0, frameIndexOneBased - 1);
  if (pixelEl.encapsulatedPixelData) {
    const basicOffsetTable = dicomParser.readEncapsulatedPixelDataFromFragments;
    const framesCount = Number(ds.string("x00280008") ?? "1") || 1;
    const fragments = pixelEl.fragments ?? [];
    let frameData: Uint8Array;
    if (pixelEl.basicOffsetTable && pixelEl.basicOffsetTable.length > 0) {
      frameData = dicomParser.readEncapsulatedImageFrame(
        ds,
        pixelEl,
        frameZero
      );
    } else if (framesCount === 1 || fragments.length <= 1) {
      frameData = basicOffsetTable(
        ds,
        pixelEl,
        0,
        Math.max(1, fragments.length)
      );
    } else {
      frameData = basicOffsetTable(ds, pixelEl, frameZero, 1);
    }
    return {
      bytes: Buffer.from(frameData.buffer, frameData.byteOffset, frameData.byteLength),
      mediaType: mediaTypeForTransferSyntax(tsuid),
    };
  }

  // Uncompressed pixel data: slice exact frame byte range.
  const rows = ds.uint16("x00280010") ?? 0;
  const cols = ds.uint16("x00280011") ?? 0;
  const bitsAllocated = ds.uint16("x00280100") ?? 16;
  const samples = ds.uint16("x00280002") ?? 1;
  const bytesPerFrame = Math.ceil((rows * cols * samples * bitsAllocated) / 8);
  const start = pixelEl.dataOffset + frameZero * bytesPerFrame;
  const length = bytesPerFrame > 0 ? Math.min(bytesPerFrame, pixelEl.length - frameZero * bytesPerFrame) : pixelEl.length;
  const slice = fileBuf.subarray(start, start + Math.max(0, length));
  return {
    bytes: slice,
    mediaType: "application/octet-stream",
  };
}

function sendJson(res: ServerResponse, body: unknown, status = 200, contentType = "application/json") {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sortedSeriesInstances(seriesId: string): StoredInstance[] {
  const ser = state.seriesById[seriesId];
  if (!ser) return [];
  return ser.instanceIds
    .map((id) => state.instancesById[id])
    .filter((x): x is StoredInstance => Boolean(x))
    .sort((a, b) => (a.instanceNumber ?? 0) - (b.instanceNumber ?? 0));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  const path = url.pathname;
  const method = req.method ?? "GET";

  try {
    if (path === "/" || path === "/health" || path === "/system") {
      return sendJson(res, {
        Name: "FlowRad Local DICOMweb Archive",
        Version: "1.0.0",
        Studies: Object.keys(state.studiesById).length,
        Series: Object.keys(state.seriesById).length,
        Instances: Object.keys(state.instancesById).length,
        ArchiveDir: ARCHIVE_DIR,
      });
    }

    // 1. Orthanc REST ingest: POST /instances
    if (method === "POST" && path === "/instances") {
      const buf = await readBody(req);
      if (buf.length < 132) return sendJson(res, { error: "Empty or invalid DICOM payload" }, 400);
      try {
        const result = storeDicomBuffer(buf);
        return sendJson(res, result, 200);
      } catch (err) {
        return sendJson(res, { error: err instanceof Error ? err.message : "Invalid DICOM" }, 400);
      }
    }

    // 2. Orthanc REST /tools/find
    if (method === "POST" && path === "/tools/find") {
      const buf = await readBody(req);
      const { Level, Query } = JSON.parse(buf.toString("utf8") || "{}") as {
        Level?: string;
        Query?: Record<string, string>;
      };
      if (Level === "Study") {
        const uid = Query?.StudyInstanceUID;
        if (uid) {
          const sid = state.studyIdByUid[uid];
          return sendJson(res, sid ? [sid] : []);
        }
        return sendJson(res, Object.keys(state.studiesById));
      }
      if (Level === "Series") {
        const uid = Query?.SeriesInstanceUID;
        if (uid) {
          const sid = state.seriesIdByUid[uid];
          return sendJson(res, sid ? [sid] : []);
        }
        return sendJson(res, Object.keys(state.seriesById));
      }
      return sendJson(res, []);
    }

    // 3. Orthanc REST study / series / instance inspection
    const studyMatch = /^\/studies\/([^/]+)$/.exec(path);
    if (method === "GET" && studyMatch) {
      const st = state.studiesById[decodeURIComponent(studyMatch[1])];
      if (!st) return sendJson(res, { error: "Study not found" }, 404);
      return sendJson(res, {
        ID: st.id,
        Series: st.seriesIds,
        MainDicomTags: {
          StudyInstanceUID: st.studyInstanceUID,
          StudyDescription: st.studyDescription,
          ...(st.studyDate ? { StudyDate: st.studyDate } : {}),
        },
      });
    }

    const seriesMatch = /^\/series\/([^/]+)$/.exec(path);
    if (method === "GET" && seriesMatch) {
      const se = state.seriesById[decodeURIComponent(seriesMatch[1])];
      if (!se) return sendJson(res, { error: "Series not found" }, 404);
      const insts = sortedSeriesInstances(se.id);
      return sendJson(res, {
        ID: se.id,
        ParentStudy: se.studyId,
        Instances: insts.map((i) => i.id),
        MainDicomTags: {
          SeriesInstanceUID: se.seriesInstanceUID,
          Modality: se.modality,
          SeriesDescription: se.seriesDescription,
          ...(se.seriesNumber != null ? { SeriesNumber: String(se.seriesNumber) } : {}),
        },
      });
    }

    const instFileMatch = /^\/instances\/([^/]+)\/file$/.exec(path);
    if (method === "GET" && instFileMatch) {
      const inst = state.instancesById[decodeURIComponent(instFileMatch[1])];
      if (!inst || !existsSync(inst.filePath)) return sendJson(res, { error: "Not found" }, 404);
      const bytes = readFileSync(inst.filePath);
      res.writeHead(200, { "content-type": "application/dicom", "content-length": String(bytes.length) });
      res.end(bytes);
      return;
    }

    const instMatch = /^\/instances\/([^/]+)$/.exec(path);
    if (method === "GET" && instMatch) {
      const inst = state.instancesById[decodeURIComponent(instMatch[1])];
      if (!inst) return sendJson(res, { error: "Instance not found" }, 404);
      return sendJson(res, {
        ID: inst.id,
        ParentSeries: inst.seriesId,
        MainDicomTags: {
          SOPInstanceUID: inst.sopInstanceUID,
          ...(inst.instanceNumber != null ? { InstanceNumber: String(inst.instanceNumber) } : {}),
        },
      });
    }

    // 4. DICOMweb QIDO-RS / WADO-RS under /dicom-web/...
    if (path.startsWith("/dicom-web/")) {
      const sub = path.slice("/dicom-web".length);

      // GET /studies/{st}/series
      const qidoSeries = /^\/studies\/([^/]+)\/series$/.exec(sub);
      if (qidoSeries) {
        const stUid = decodeURIComponent(qidoSeries[1]);
        const stId = state.studyIdByUid[stUid];
        if (!stId) return sendJson(res, [], 200, "application/dicom+json");
        const st = state.studiesById[stId];
        const rows = st.seriesIds
          .map((sid) => state.seriesById[sid])
          .filter(Boolean)
          .map((se) => ({
            "0020000D": { vr: "UI", Value: [se.studyInstanceUID] },
            "0020000E": { vr: "UI", Value: [se.seriesInstanceUID] },
            "00080060": { vr: "CS", Value: [se.modality] },
            "0008103E": { vr: "LO", Value: [se.seriesDescription] },
            ...(se.seriesNumber != null ? { "00200011": { vr: "IS", Value: [se.seriesNumber] } } : {}),
            "00201209": { vr: "IS", Value: [se.instanceIds.length] },
          }));
        return sendJson(res, rows, 200, "application/dicom+json");
      }

      // GET /studies/{st}/series/{se}/metadata or /instances
      const seriesMetaOrInsts = /^\/studies\/([^/]+)\/series\/([^/]+)\/(metadata|instances)$/.exec(sub);
      if (seriesMetaOrInsts) {
        const seUid = decodeURIComponent(seriesMetaOrInsts[2]);
        const seId = state.seriesIdByUid[seUid];
        if (!seId) return sendJson(res, [], 404);
        const insts = sortedSeriesInstances(seId);
        const all = insts.map((i) => i.metadata);
        const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam ? Math.max(1, Number(limitParam) || all.length) : all.length;
        const body = seriesMetaOrInsts[3] === "instances" ? all.slice(offset, offset + limit) : all;
        return sendJson(res, body, 200, "application/dicom+json");
      }

      // GET /studies/{st}/series/{se}/instances/{sop}/frames/{frame}
      const frameMatch =
        /^\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)\/frames\/(\d+)$/.exec(sub);
      if (frameMatch) {
        const sopUid = decodeURIComponent(frameMatch[3]);
        const frameNum = Number(frameMatch[4]) || 1;
        const id = state.instancesBySop[sopUid];
        const inst = id ? state.instancesById[id] : undefined;
        if (!inst || !existsSync(inst.filePath)) return sendJson(res, { error: "Frame not found" }, 404);

        const rawBuf = readFileSync(inst.filePath);
        const { bytes, mediaType } = extractFrameBytes(rawBuf, inst.transferSyntaxUID, frameNum);
        const boundary = "flowradlocaldicom";
        const tsParam = isUncompressedTs(inst.transferSyntaxUID)
          ? ""
          : `; transfer-syntax=${inst.transferSyntaxUID}`;
        const partHeader = Buffer.from(
          `--${boundary}\r\nContent-Type: ${mediaType}${tsParam}\r\n\r\n`,
          "latin1"
        );
        const partTail = Buffer.from(`\r\n--${boundary}--`, "latin1");
        const payload = Buffer.concat([partHeader, bytes, partTail]);

        res.writeHead(200, {
          "content-type": `multipart/related; type="${mediaType}"${tsParam}; boundary=${boundary}`,
          "content-length": String(payload.length),
          "cache-control": "private, max-age=31536000, immutable",
        });
        res.end(payload);
        return;
      }

      // GET /studies/{st}/series/{se}/instances/{sop}/metadata
      const instMetaMatch =
        /^\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)\/metadata$/.exec(sub);
      if (instMetaMatch) {
        const sopUid = decodeURIComponent(instMetaMatch[3]);
        const id = state.instancesBySop[sopUid];
        const inst = id ? state.instancesById[id] : undefined;
        if (!inst) return sendJson(res, [], 404);
        return sendJson(res, [inst.metadata], 200, "application/dicom+json");
      }

      // GET /studies/{st}/series/{se}/instances/{sop} (raw Part-10 DICOM)
      const instRawMatch = /^\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)$/.exec(sub);
      if (instRawMatch) {
        const sopUid = decodeURIComponent(instRawMatch[3]);
        const id = state.instancesBySop[sopUid];
        const inst = id ? state.instancesById[id] : undefined;
        if (!inst || !existsSync(inst.filePath)) return sendJson(res, { error: "Not found" }, 404);
        const bytes = readFileSync(inst.filePath);
        res.writeHead(200, { "content-type": "application/dicom", "content-length": String(bytes.length) });
        res.end(bytes);
        return;
      }
    }

    sendJson(res, { error: `Not found: ${method} ${path}` }, 404);
  } catch (err) {
    console.error("[local-dicomweb] error:", err);
    sendJson(res, { error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

process.on("SIGINT", () => {
  flushNow();
  process.exit(0);
});
process.on("SIGTERM", () => {
  flushNow();
  process.exit(0);
});

server.listen(PORT, HOST, () => {
  console.log(
    `[local-dicomweb] listening on http://${HOST}:${PORT} (archive=${ARCHIVE_DIR}, studies=${Object.keys(state.studiesById).length}, instances=${Object.keys(state.instancesById).length})`
  );
});
