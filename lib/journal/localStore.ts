import { captureTransaction } from "../idbStore";
import type { CaptureChunk, CaptureManifest } from "./types";
import type { RecordedTrack } from "../types";
export interface LocalCapture { orgId: string; manifest: CaptureManifest; track?: RecordedTrack; closed: boolean; synced: boolean }
export interface LocalChunk { key: string; sessionId: string; chunk: CaptureChunk; blob: Blob; acked: boolean }
export const DEFAULT_PRUNE_KEEP_RECENT = 5;
export const DEFAULT_PRUNE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface PruneSyncedOptions {
  keepSessionId?: string;
  maxAgeMs?: number;
  keepRecent?: number;
  nowMs?: number;
}

export interface CaptureLocalStore {
  save(value: LocalCapture): Promise<void>;
  put(value: LocalCapture, chunk: LocalChunk): Promise<void>;
  get(id: string): Promise<LocalCapture | undefined>;
  list(orgId: string, caseId: string): Promise<LocalCapture[]>;
  chunks(id: string): Promise<LocalChunk[]>;
  ack(chunk: LocalChunk): Promise<void>;
  pruneSynced?(options?: PruneSyncedOptions): Promise<number>;
}

/**
 * Identify completed, server-synced local captures and their chunks that can
 * be reclaimed from browser IndexedDB without risking unsynced recovery data
 * or evicting recent takes (keeps the newest `keepRecent` and everything under `maxAgeMs`).
 */
export function selectPrunableCaptures(
  captures: readonly LocalCapture[],
  chunks: readonly LocalChunk[],
  options: PruneSyncedOptions = {}
): { captureIds: string[]; chunkKeys: string[] } {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_PRUNE_MAX_AGE_MS;
  const keepRecent = Math.max(0, options.keepRecent ?? DEFAULT_PRUNE_KEEP_RECENT);

  const syncedNewestFirst = captures
    .filter((capture) => capture.closed && capture.synced)
    .sort((a, b) => {
      const ta = Date.parse(a.manifest.createdAt);
      const tb = Date.parse(b.manifest.createdAt);
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    });

  const prunableIds = new Set<string>();
  syncedNewestFirst.forEach((capture, rank) => {
    const sessionId = capture.manifest.sessionId;
    if (options.keepSessionId && sessionId === options.keepSessionId) return;
    if (rank < keepRecent) return;
    const created = Date.parse(capture.manifest.createdAt);
    if (Number.isFinite(created) && nowMs - created < maxAgeMs) return;
    prunableIds.add(sessionId);
  });

  const chunkKeys = chunks
    .filter((chunk) => prunableIds.has(chunk.sessionId))
    .map((chunk) => chunk.key);
  return { captureIds: [...prunableIds], chunkKeys };
}

export const captureLocalStore: CaptureLocalStore = {
  save: value => captureTransaction(["captures"], "readwrite", tx => { tx.objectStore("captures").put(value, value.manifest.sessionId); }),
  put: (value, chunk) => captureTransaction(["captures", "captureChunks"], "readwrite", tx => {
    tx.objectStore("captures").put(value, value.manifest.sessionId);
    tx.objectStore("captureChunks").put(chunk, chunk.key);
  }),
  get: id => captureTransaction(["captures"], "readonly", (tx, result) => { const req = tx.objectStore("captures").get(id); req.onsuccess = () => result(req.result); }),
  list: (orgId, caseId) => captureTransaction(["captures"], "readonly", (tx, result) => {
    const req = tx.objectStore("captures").getAll(); req.onsuccess = () => result((req.result as LocalCapture[]).filter(c => c.orgId === orgId && c.manifest.caseId === caseId));
  }),
  chunks: id => captureTransaction(["captureChunks"], "readonly", (tx, result) => {
    const req = tx.objectStore("captureChunks").getAll(); req.onsuccess = () => result((req.result as LocalChunk[]).filter(c => c.sessionId === id).sort((a, b) => a.chunk.seq - b.chunk.seq));
  }),
  ack: chunk => captureTransaction(["captureChunks"], "readwrite", tx => { tx.objectStore("captureChunks").put({ ...chunk, acked: true }, chunk.key); }),
  pruneSynced: options =>
    captureTransaction(["captures", "captureChunks"], "readwrite", (tx, result) => {
      const capturesStore = tx.objectStore("captures");
      const chunksStore = tx.objectStore("captureChunks");
      const capturesReq = capturesStore.getAll();
      const chunksReq = chunksStore.getAll();
      let captures: LocalCapture[] | null = null;
      let chunks: LocalChunk[] | null = null;
      const runPrune = () => {
        if (!captures || !chunks) return;
        const { captureIds, chunkKeys } = selectPrunableCaptures(captures, chunks, options);
        for (const id of captureIds) capturesStore.delete(id);
        for (const key of chunkKeys) chunksStore.delete(key);
        result(captureIds.length);
      };
      capturesReq.onsuccess = () => { captures = (capturesReq.result as LocalCapture[]) ?? []; runPrune(); };
      chunksReq.onsuccess = () => { chunks = (chunksReq.result as LocalChunk[]) ?? []; runPrune(); };
    }),
};
