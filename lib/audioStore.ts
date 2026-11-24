// ============================================================================
// lib/audioStore.ts  (server only)
//
// Storage seam for narration audio captured during record → replay.
//
// Prefer private GCS with runtime ADC. Optional legacy R2 or local dev uses
// DATA_DIR/audio/<id>.<ext> (JSON-on-volume / local) so dev and `npm run build`
// work with no bucket. GET /api/audio/[id] always serves bytes through this
// module — the client never sees storage credentials.
//
// `audioUrl` is always our own same-origin route (/api/audio/<id>), so the
// URL is durable across stores. Do not return R2 public URLs to the client.
// ============================================================================

import { randomUUID } from "node:crypto";
import { promises as fs } from "fs";
import path from "path";
import { assertDurableStorageConfigured, requiresCloudStorage } from "./envSchema";
import { getObject, putObject, objectStorageConfigured } from "./objectStorage";

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const AUDIO_DIR = path.join(DATA_DIR, "audio");
const VALID_ID = /^aud_[a-zA-Z0-9_-]{8,64}$/;

/** Public URL the client uses to fetch a stored clip. Store-independent. */
export function audioUrl(id: string): string {
  return `/api/audio/${id}`;
}

function safeId(id: string): string | null {
  const trimmed = id.trim();
  return VALID_ID.test(trimmed) ? trimmed : null;
}

function extFor(mime: string): string {
  if (mime.includes("mp4") || mime.includes("m4a")) return "m4a";
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
  if (mime.includes("wav")) return "wav";
  return "webm";
}

function genId(): string {
  return `aud_${randomUUID().replace(/-/g, "")}`;
}

function objectKeys(id: string, ext: string): { bytes: string; meta: string } {
  return { bytes: `audio/${id}.${ext}`, meta: `audio/${id}.json` };
}

export interface StoredAudio {
  id: string;
  url: string;
  mimeType: string;
  bytes: number;
}

export interface AudioOwnership {
  orgId?: string;
  caseId?: string;
  createdBy?: string;
}

export interface AudioMeta extends AudioOwnership {
  mimeType: string;
  ext: string;
  bytes: number;
}

/** Persist a base64 clip; returns its id + same-origin URL. */
export async function putAudio(
  base64: string,
  mimeType: string,
  ownership?: AudioOwnership
): Promise<StoredAudio> {
  assertDurableStorageConfigured();
  const id = genId();
  const ext = extFor(mimeType);
  const buf = Buffer.from(base64, "base64");
  const meta: AudioMeta = {
    mimeType,
    ext,
    bytes: buf.length,
    ...(ownership?.orgId ? { orgId: ownership.orgId } : {}),
    ...(ownership?.caseId ? { caseId: ownership.caseId } : {}),
    ...(ownership?.createdBy ? { createdBy: ownership.createdBy } : {}),
  };
  const stored: StoredAudio = { id, url: audioUrl(id), mimeType, bytes: buf.length };

  if (objectStorageConfigured()) {
    const keys = objectKeys(id, ext);
    const put = await putObject(keys.bytes, buf, mimeType);
    if (put) {
      await putObject(keys.meta, Buffer.from(JSON.stringify(meta), "utf-8"), "application/json");
      return stored;
    }
  }

  await fs.mkdir(AUDIO_DIR, { recursive: true });
  await fs.writeFile(path.join(AUDIO_DIR, `${id}.${ext}`), buf);
  await fs.writeFile(path.join(AUDIO_DIR, `${id}.json`), JSON.stringify(meta), "utf-8");
  return stored;
}

export interface AudioBytes {
  bytes: Buffer;
  mimeType: string;
}

export interface AudioClip extends AudioBytes {
  meta: AudioMeta;
}

/** Read a stored clip and its ownership metadata back. Null when missing. */
export async function getAudioWithMeta(id: string): Promise<AudioClip | null> {
  assertDurableStorageConfigured();
  const clean = safeId(id);
  if (!clean) return null;

  if (objectStorageConfigured()) {
    const fromStore = await getAudioFromObjectStore(clean);
    if (fromStore || requiresCloudStorage()) return fromStore;
  }

  try {
    const meta = JSON.parse(
      await fs.readFile(path.join(AUDIO_DIR, `${clean}.json`), "utf-8")
    ) as AudioMeta;
    const bytes = await fs.readFile(path.join(AUDIO_DIR, `${clean}.${meta.ext}`));
    return { bytes, mimeType: meta.mimeType, meta };
  } catch {
    return null;
  }
}

/** Read a stored clip back (for GET /api/audio/[id]). Null when missing. */
export async function getAudio(id: string): Promise<AudioBytes | null> {
  const clip = await getAudioWithMeta(id);
  return clip ? { bytes: clip.bytes, mimeType: clip.mimeType } : null;
}

async function getAudioFromObjectStore(id: string): Promise<AudioClip | null> {
  const metaObj = await getObject(`audio/${id}.json`);
  if (!metaObj) return null;
  let meta: AudioMeta;
  try {
    meta = JSON.parse(metaObj.bytes.toString("utf-8")) as AudioMeta;
  } catch {
    return null;
  }
  const clip = await getObject(`audio/${id}.${meta.ext}`);
  if (!clip) return null;
  return { bytes: clip.bytes, mimeType: meta.mimeType, meta };
}
