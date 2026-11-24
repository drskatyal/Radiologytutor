"use client";

// Reusable DICOM upload control for the admin create-case flow.
//
// A radiologist drops a folder, a pile of loose .dcm files, or a single .zip
// exported from a PACS. We:
//   • unpack .zip archives client-side into individual slice blobs without
//     inflating the whole archive at once, then filter out obvious junk
//     (DICOMDIR, .DS_Store, JPEGs, PDFs…) and oversized files;
//   • inspect DICOM headers client-side for burned-in pixel PHI risk
//     (US, SC / Secondary Capture, BurnedInAnnotation=YES) and require explicit
//     radiologist confirmation before uploading flagged studies;
//   • upload in size-capped batches (<15 MB, <=20 files) so multi-series
//     exports stay safely under Cloud Run's 32 MB request body limit;
//   • let the user CANCEL mid-upload without losing the slices already stored;
//   • on partial failure, surface how many failed and offer "retry failed";
//   • detect a missing imaging archive (HTTP 503) and degrade calmly.
//
// Each successful batch's series are reported to the parent via onUploaded; the
// parent groups them into studies (deduped by StudyInstanceUID).

import { useRef, useState } from "react";
import { UploadCloud } from "lucide-react";
import { hasZipMagic, listZipFile } from "@flowrad/viewer-core";
import { Badge, Button, Spinner, useToast } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import {
  OrthancUnavailableError,
  type SkippedFile,
  type UploadResult,
} from "@/components/admin/types";
import { uploadDicomBatch } from "@/components/admin/api";
import { forEachLimited } from "@/lib/pool";
import {
  detectPixelPhiRisk,
  type PixelPhiRiskReason,
  type UploadResultWithPhi,
} from "./stagedStudies";

/** How many files we send per request. Keeps each POST small and resumable. */
export const MAX_BATCH_FILES = 20;
/** Max cumulative raw file bytes per POST batch (<15 MB, safely below Cloud Run's 32 MB limit). */
export const MAX_BATCH_BYTES = 14 * 1024 * 1024;
/** Reject individual slices that on their own approach Cloud Run's 32 MB body cap. */
export const MAX_SINGLE_FILE_BYTES = 30 * 1024 * 1024;
/** Upload requests in flight at once. */
const BATCH_CONCURRENCY = 3;
/** Bounded header inspection concurrency while scanning studies/zips. */
const SCAN_CONCURRENCY = 6;
/** Read just the header prefix first when inspecting slices for pixel-PHI risk tags. */
const HEADER_READ_BYTES = 128 * 1024;

export interface UploadItem {
  id: string;
  name: string;
  size: number;
  getFile: () => Promise<File>;
}

export interface DicomPixelInspection {
  reasons: PixelPhiRiskReason[];
  seriesInstanceUID?: string;
  seriesDescription?: string;
  modality?: string;
}

export interface FlaggedPixelSeriesSummary {
  key: string;
  label: string;
  modality?: string;
  reasons: PixelPhiRiskReason[];
  instanceCount: number;
}

// Client-side mirror of the server's filter, so the count we show is honest
// before we ever hit the network. The server re-checks (incl. DICM magic).
const JUNK_NAMES = new Set(["dicomdir", ".ds_store", "thumbs.db", "desktop.ini"]);
const NON_DICOM_EXT =
  /\.(jpe?g|png|gif|bmp|tiff?|pdf|txt|xml|html?|json|csv|xlsx?|docx?|mp4|mov)$/i;

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function skipReasonForName(baseLower: string): string | null {
  if (JUNK_NAMES.has(baseLower)) return "system file";
  if (baseLower.startsWith(".")) return "hidden file";
  if (NON_DICOM_EXT.test(baseLower)) return "not a DICOM file";
  return null;
}

/** Split a dropped/selected file list into DICOM candidates, zips, and skips. */
function triage(files: File[]): {
  candidates: File[];
  zips: File[];
  skipped: SkippedFile[];
} {
  const candidates: File[] = [];
  const zips: File[] = [];
  const skipped: SkippedFile[] = [];
  for (const f of files) {
    const name = baseName(f.webkitRelativePath || f.name).toLowerCase();
    if (/\.zip$/i.test(name)) {
      zips.push(f);
    } else {
      const reason = skipReasonForName(name);
      if (reason) {
        skipped.push({ name: f.name, reason });
      } else {
        // No-extension and .dcm both reach here; server confirms via DICM magic.
        candidates.push(f);
      }
    }
  }
  return { candidates, zips, skipped };
}

/**
 * Partition upload items into sequential batches capped by both file count and
 * cumulative byte size so no multi-slice batch exceeds Cloud Run's body limit.
 */
export function partitionUploadBatches<T extends { size: number }>(
  items: readonly T[],
  maxFiles = MAX_BATCH_FILES,
  maxBytes = MAX_BATCH_BYTES
): T[][] {
  if (items.length === 0) return [];
  const batches: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;

  for (const item of items) {
    if (
      current.length > 0 &&
      (current.length >= maxFiles || currentBytes + item.size > maxBytes)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += item.size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Unpack a PACS .zip archive client-side using zero-copy central directory
 * listing into lazy per-slice items so large studies upload in <15 MB batches.
 */
export async function unpackZipArchive(
  archive: Blob,
  archiveName: string
): Promise<{
  items: UploadItem[];
  skipped: SkippedFile[];
  failed: SkippedFile[];
}> {
  const skipped: SkippedFile[] = [];
  const failed: SkippedFile[] = [];
  const items: UploadItem[] = [];

  try {
    const head = new Uint8Array(await archive.slice(0, 4).arrayBuffer());
    if (!hasZipMagic(head)) {
      failed.push({ name: archiveName, reason: "invalid .zip file" });
      return { items, skipped, failed };
    }

    const listing = await listZipFile(archive, archiveName);
    if (listing.unsupported > 0) {
      skipped.push({
        name: `${archiveName} (${listing.unsupported} encrypted or unsupported entr${listing.unsupported === 1 ? "y" : "ies"})`,
        reason: "unsupported zip compression",
      });
    }

    for (const entry of listing.entries) {
      const base = baseName(entry.path).toLowerCase();
      if (/\.zip$/i.test(base)) {
        skipped.push({ name: entry.path, reason: "nested .zip archive" });
        continue;
      }
      const skipReason = skipReasonForName(base);
      if (skipReason) {
        skipped.push({ name: entry.path, reason: skipReason });
        continue;
      }
      if (entry.size > MAX_SINGLE_FILE_BYTES) {
        failed.push({
          name: entry.path,
          reason: "exceeds 30 MB per-request upload limit",
        });
        continue;
      }
      items.push({
        id: `${archiveName}::${entry.path}`,
        name: entry.path,
        size: entry.size,
        getFile: entry.open,
      });
    }
  } catch (e) {
    failed.push({
      name: archiveName,
      reason: e instanceof Error ? e.message : "could not read .zip archive",
    });
  }

  return { items, skipped, failed };
}

/**
 * Inspect DICOM header tags up to PixelData (7FE0,0010) for modalities or flags
 * that carry burned-in pixel PHI risk (`US`, `SC`, `BurnedInAnnotation`).
 */
export async function inspectDicomBufferPixelRisk(
  bytes: Uint8Array
): Promise<DicomPixelInspection> {
  try {
    const mod = await import("dicom-parser");
    const parseDicom =
      mod.parseDicom ??
      (mod as unknown as { default?: { parseDicom?: typeof mod.parseDicom } }).default
        ?.parseDicom;
    if (!parseDicom) return { reasons: [] };

    const ds = parseDicom(bytes, { untilTag: "x7fe00010" });
    const modality = ds.string("x00080060")?.trim();
    const burnedInAnnotation = ds.string("x00280301")?.trim();
    const sopClassUID = ds.string("x00080016")?.trim();
    const imageType = ds.string("x00080008")?.trim();
    const seriesInstanceUID = ds.string("x0020000e")?.trim();
    const seriesDescription = ds.string("x0008103e")?.trim();

    const reasons = detectPixelPhiRisk({
      modality,
      burnedInAnnotation,
      sopClassUID,
      imageType,
      seriesDescription,
    });
    return {
      reasons,
      seriesInstanceUID,
      seriesDescription,
      modality,
    };
  } catch {
    return { reasons: [] };
  }
}

async function inspectUploadItemPixelRisk(item: UploadItem): Promise<DicomPixelInspection> {
  const file = await item.getFile();
  const prefixLen = Math.min(file.size, HEADER_READ_BYTES);
  const prefix = new Uint8Array(await file.slice(0, prefixLen).arrayBuffer());
  let parsed = await inspectDicomBufferPixelRisk(prefix);
  if (
    parsed.reasons.length === 0 &&
    !parsed.seriesInstanceUID &&
    file.size > HEADER_READ_BYTES
  ) {
    const full = new Uint8Array(await file.arrayBuffer());
    parsed = await inspectDicomBufferPixelRisk(full);
  }
  return parsed;
}

function summarizeFlaggedSeries(
  flagged: Array<{ item: UploadItem; inspection: DicomPixelInspection }>
): FlaggedPixelSeriesSummary[] {
  const map = new Map<string, FlaggedPixelSeriesSummary>();
  for (const { item, inspection } of flagged) {
    const key =
      inspection.seriesInstanceUID ||
      `${inspection.modality ?? "unknown"}::${inspection.seriesDescription ?? ""}`;
    const existing = map.get(key);
    if (existing) {
      existing.instanceCount += 1;
      for (const r of inspection.reasons) {
        if (!existing.reasons.includes(r)) existing.reasons.push(r);
      }
      if (!existing.modality && inspection.modality) {
        existing.modality = inspection.modality;
      }
    } else {
      const label =
        inspection.seriesDescription ||
        (inspection.modality ? `${inspection.modality} series` : baseName(item.name));
      map.set(key, {
        key,
        label,
        modality: inspection.modality,
        reasons: [...inspection.reasons],
        instanceCount: 1,
      });
    }
  }
  return [...map.values()];
}

function describePixelPhiReasons(reasons: PixelPhiRiskReason[]): string {
  return reasons
    .map((r) => {
      if (r === "US") return "Ultrasound (US)";
      if (r === "SC") return "Secondary Capture (SC)";
      return "BurnedInAnnotation=YES";
    })
    .join(", ");
}

/** Recursively read all files out of a dropped folder (drag-drop only). */
async function filesFromDataTransfer(dt: DataTransfer): Promise<File[]> {
  const items = Array.from(dt.items || []);
  const entries = items
    .map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null))
    .filter(Boolean) as FileSystemEntry[];
  if (entries.length === 0) return Array.from(dt.files);

  const out: File[] = [];
  async function walk(entry: FileSystemEntry): Promise<void> {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) =>
        (entry as FileSystemFileEntry).file(res, rej)
      );
      out.push(file);
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      // readEntries returns in chunks; keep reading until it's empty.
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) =>
          reader.readEntries(res, rej)
        );
        if (batch.length === 0) break;
        for (const e of batch) await walk(e);
      }
    }
  }
  try {
    await Promise.all(entries.map(walk));
  } catch {
    return Array.from(dt.files);
  }
  return out;
}

type Phase = "idle" | "scanning" | "confirm-pixel-phi" | "uploading" | "done";

interface Progress {
  totalFiles: number;
  doneFiles: number;
  storedImages: number;
}

interface PendingPixelReview {
  items: UploadItem[];
  preSkipped: SkippedFile[];
  preFailed: SkippedFile[];
  flagged: FlaggedPixelSeriesSummary[];
}

export function DicomDropzone({
  onUploaded,
  onImagingUnavailable,
  disabled,
}: {
  /** Called once per successful batch with that batch's series. */
  onUploaded: (result: UploadResult | UploadResultWithPhi) => void;
  /** Called when the archive isn't connected (HTTP 503) so the parent can note it. */
  onImagingUnavailable?: (message: string) => void;
  disabled?: boolean;
}) {
  const folderInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [phase, setPhase] = useState<Phase>("idle");
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [skipped, setSkipped] = useState<SkippedFile[]>([]);
  const [failed, setFailed] = useState<SkippedFile[]>([]);
  const [deidentified, setDeidentified] = useState(0);
  const [pendingPixelReview, setPendingPixelReview] =
    useState<PendingPixelReview | null>(null);
  const [pixelPhiAck, setPixelPhiAck] = useState(false);
  /** Whether the current/retried batch batch set was explicitly cleared for pixel PHI. */
  const pixelPhiConfirmedRef = useRef(false);
  /** DICOM slice items that failed, kept lazily so the user can retry just those. */
  const failedItemsRef = useRef<UploadItem[]>([]);
  const { toast } = useToast();

  const busy = phase === "scanning" || phase === "uploading";

  function reset() {
    setProgress(null);
    setSkipped([]);
    setFailed([]);
    setDeidentified(0);
    setPendingPixelReview(null);
    setPixelPhiAck(false);
    pixelPhiConfirmedRef.current = false;
    failedItemsRef.current = [];
  }

  function finalize(
    storedImages: number,
    duplicateImages: number,
    deidentifiedImages: number,
    accFailed: SkippedFile[],
    accFailedItems: UploadItem[]
  ) {
    abortRef.current = null;
    setFailed(accFailed);
    setDeidentified(deidentifiedImages);
    failedItemsRef.current = accFailedItems;
    setPhase(storedImages > 0 || duplicateImages > 0 || accFailed.length ? "done" : "idle");
    if (storedImages > 0 || duplicateImages > 0) {
      const parts = [
        deidentifiedImages > 0 ? "Patient identifiers removed" : "",
        `${storedImages} image${storedImages === 1 ? "" : "s"} stored`,
        duplicateImages > 0
          ? `${duplicateImages} duplicate${duplicateImages === 1 ? "" : "s"} already included`
          : "",
        accFailed.length > 0 ? `${accFailed.length} failed` : "",
      ].filter(Boolean);
      toast({
        title: storedImages > 0 ? "Study uploaded" : "Study already uploaded",
        description: `${parts.join(" · ")}.`,
        variant: accFailed.length > 0 ? "warning" : "success",
      });
    }
  }

  async function run(
    items: UploadItem[],
    preSkipped: SkippedFile[],
    preFailed: SkippedFile[],
    pixelPhiConfirmed: boolean
  ) {
    if (items.length === 0) {
      setFailed(preFailed);
      setSkipped(preSkipped);
      if (preFailed.length > 0) {
        setPhase("done");
        toast({
          title: "Files could not be prepared",
          description: `${preFailed.length} file(s) exceeded upload limits or could not be unpacked.`,
          variant: "warning",
        });
      } else if (preSkipped.length > 0) {
        setPhase("idle");
        toast({
          title: "No DICOM images found",
          description: `${preSkipped.length} file(s) were skipped — none looked like DICOM.`,
          variant: "warning",
        });
      } else {
        setPhase("idle");
      }
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    pixelPhiConfirmedRef.current = pixelPhiConfirmed;
    setPhase("uploading");
    setFailed(preFailed);
    failedItemsRef.current = [];
    setSkipped(preSkipped);

    const batches = partitionUploadBatches(items, MAX_BATCH_FILES, MAX_BATCH_BYTES);

    const totalFiles = items.length;
    let doneFiles = 0;
    let storedImages = 0;
    let duplicateImages = 0;
    let deidentifiedImages = 0;
    const accSkipped = [...preSkipped];
    const accFailed: SkippedFile[] = [...preFailed];
    const accFailedItems: UploadItem[] = [];
    setProgress({ totalFiles, doneFiles, storedImages });

    try {
      // A few size-capped (<15 MB) batches in flight: keeps Cloud Run well below
      // the 32 MB body cap while avoiding archive idle gaps between round trips.
      await forEachLimited(
        batches,
        BATCH_CONCURRENCY,
        async (batch) => {
          const batchFiles = await Promise.all(batch.map((item) => item.getFile()));
          if (controller.signal.aborted) return;
          const result = await uploadDicomBatch(batchFiles, {
            signal: controller.signal,
          });
          doneFiles += batch.length;
          storedImages += result.stored;
          duplicateImages += result.duplicates ?? 0;
          deidentifiedImages += result.deidentified ?? 0;
          if (result.series.length) {
            onUploaded(
              pixelPhiConfirmed
                ? ({ ...result, pixelPhiConfirmed: true } as UploadResultWithPhi)
                : result
            );
          }
          if (result.failed.length) {
            accFailed.push(...result.failed);
            collectFailedItems(batch, result.failed, accFailedItems);
          }
          if (result.skipped.length) accSkipped.push(...result.skipped);
          setProgress({ totalFiles, doneFiles, storedImages });
          setSkipped([...accSkipped]);
          setFailed([...accFailed]);
        },
        () => controller.signal.aborted
      );
    } catch (e) {
      if (e instanceof OrthancUnavailableError) {
        setPhase("idle");
        setProgress(null);
        onImagingUnavailable?.(e.message);
        return;
      }
      if ((e as DOMException)?.name === "AbortError") {
        toast({
          title: "Upload cancelled",
          description:
            storedImages > 0
              ? `${storedImages} image(s) were already saved and are kept.`
              : "No images were uploaded.",
          variant: "warning",
        });
        finalize(
          storedImages,
          duplicateImages,
          deidentifiedImages,
          accFailed,
          accFailedItems
        );
        return;
      }
      toast({
        title: "Upload error",
        description: (e as Error).message,
        variant: "danger",
      });
    }

    finalize(
      storedImages,
      duplicateImages,
      deidentifiedImages,
      accFailed,
      accFailedItems
    );
  }

  async function handleSelected(files: File[]) {
    if (busy || disabled || files.length === 0) return;
    reset();

    const controller = new AbortController();
    abortRef.current = controller;
    setPhase("scanning");

    const triaged = triage(files);
    const items: UploadItem[] = [];
    const preSkipped: SkippedFile[] = [...triaged.skipped];
    const preFailed: SkippedFile[] = [];

    for (const f of triaged.candidates) {
      if (f.size > MAX_SINGLE_FILE_BYTES) {
        preFailed.push({
          name: f.name,
          reason: "exceeds 30 MB per-request upload limit",
        });
      } else {
        const displayName = f.webkitRelativePath || f.name;
        items.push({
          id: `file::${displayName}::${f.size}::${f.lastModified}`,
          name: displayName,
          size: f.size,
          getFile: async () => f,
        });
      }
    }

    for (const zip of triaged.zips) {
      if (controller.signal.aborted) break;
      const unpacked = await unpackZipArchive(zip, zip.name);
      items.push(...unpacked.items);
      preSkipped.push(...unpacked.skipped);
      preFailed.push(...unpacked.failed);
    }

    if (controller.signal.aborted) {
      abortRef.current = null;
      setPhase("idle");
      return;
    }

    if (items.length === 0) {
      abortRef.current = null;
      await run(items, preSkipped, preFailed, false);
      return;
    }

    const flaggedRaw: Array<{ item: UploadItem; inspection: DicomPixelInspection }> = [];
    await forEachLimited(
      items,
      SCAN_CONCURRENCY,
      async (item) => {
        if (controller.signal.aborted) return;
        const inspection = await inspectUploadItemPixelRisk(item);
        if (inspection.reasons.length > 0) {
          flaggedRaw.push({ item, inspection });
        }
      },
      () => controller.signal.aborted
    );

    if (controller.signal.aborted) {
      abortRef.current = null;
      setPhase("idle");
      return;
    }

    abortRef.current = null;

    if (flaggedRaw.length > 0) {
      const flagged = summarizeFlaggedSeries(flaggedRaw);
      setPendingPixelReview({ items, preSkipped, preFailed, flagged });
      setPixelPhiAck(false);
      setSkipped(preSkipped);
      setFailed(preFailed);
      setPhase("confirm-pixel-phi");
      return;
    }

    await run(items, preSkipped, preFailed, false);
  }

  async function confirmPixelPhiAndUpload() {
    if (!pendingPixelReview || !pixelPhiAck || busy) return;
    const pending = pendingPixelReview;
    setPendingPixelReview(null);
    await run(pending.items, pending.preSkipped, pending.preFailed, true);
  }

  function cancelPixelPhiReview() {
    if (busy) return;
    reset();
    setPhase("idle");
  }

  async function retryFailed() {
    const items = failedItemsRef.current;
    if (items.length === 0 || busy) return;
    setFailed([]);
    await run(items, skipped, [], pixelPhiConfirmedRef.current);
  }

  function cancel() {
    abortRef.current?.abort();
  }

  const pct =
    progress && progress.totalFiles > 0
      ? Math.round((progress.doneFiles / progress.totalFiles) * 100)
      : 0;

  return (
    <div className="flex flex-col gap-3">
      {/* Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled && !busy && phase !== "confirm-pixel-phi") setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={async (e) => {
          e.preventDefault();
          setDragging(false);
          if (disabled || busy || phase === "confirm-pixel-phi") return;
          const files = await filesFromDataTransfer(e.dataTransfer);
          handleSelected(files);
        }}
        className={cn(
          "flex flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-9 text-center transition-colors",
          disabled || phase === "confirm-pixel-phi"
            ? "border-subtle opacity-60"
            : dragging
              ? "border-accent bg-accent/5"
              : "border-strong bg-surface hover:border-accent/50"
        )}
      >
        <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-elevated text-secondary">
          {busy ? (
            <Spinner
              size="md"
              label={phase === "scanning" ? "Scanning" : "Uploading"}
            />
          ) : (
            <UploadCloud className="h-6 w-6" aria-hidden="true" />
          )}
        </div>
        <p className="text-sm text-secondary">
          {phase === "scanning"
            ? "Scanning study files…"
            : phase === "uploading"
              ? "Uploading study…"
              : phase === "confirm-pixel-phi"
                ? "Confirm burned-in pixel PHI check to upload"
                : "Drag & drop a DICOM study, folder, or .zip"}
        </p>
        <p className="mb-4 mt-1 text-xs text-muted">
          {phase === "scanning"
            ? "Unpacking archives and inspecting DICOM headers for burned-in pixel PHI risk."
            : phase === "uploading"
              ? "Please keep this dialog open until it finishes."
              : phase === "confirm-pixel-phi"
                ? "Review the flagged series below before uploading."
                : "Loose .dcm files, a whole folder, or a PACS export .zip. Patient names and IDs are removed automatically."}
        </p>

        {phase === "scanning" ? (
          <Button variant="ghost" size="sm" onClick={cancel}>
            Cancel scan
          </Button>
        ) : phase === "uploading" ? (
          <div className="flex w-full max-w-sm flex-col items-center gap-2">
            <div
              className="h-1.5 w-full overflow-hidden rounded-full bg-elevated"
              role="progressbar"
              aria-valuenow={pct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Upload progress"
            >
              <div
                className="h-full rounded-full bg-accent transition-[width] duration-200"
                style={{ width: `${pct}%` }}
              />
            </div>
            {progress && (
              <span className="text-xs tabular-nums text-muted">
                {progress.doneFiles} of {progress.totalFiles} files ·{" "}
                {progress.storedImages} image{progress.storedImages === 1 ? "" : "s"} stored
              </span>
            )}
            <Button variant="ghost" size="sm" onClick={cancel}>
              Cancel upload
            </Button>
          </div>
        ) : phase === "confirm-pixel-phi" ? null : (
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              disabled={disabled}
              onClick={() => folderInputRef.current?.click()}
              className={cn(
                "inline-flex h-9 items-center gap-2 rounded-lg border border-strong bg-elevated px-3.5 text-xs font-medium text-primary",
                "transition-colors hover:bg-elevated/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 focus-visible:ring-offset-2 focus-visible:ring-offset-canvas",
                "disabled:pointer-events-none disabled:opacity-50"
              )}
            >
              Choose folder
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => fileInputRef.current?.click()}
              className={cn(
                "inline-flex h-9 items-center gap-2 rounded-lg border border-strong bg-elevated px-3.5 text-xs font-medium text-primary",
                "transition-colors hover:bg-elevated/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 focus-visible:ring-offset-2 focus-visible:ring-offset-canvas",
                "disabled:pointer-events-none disabled:opacity-50"
              )}
            >
              Choose files or .zip
            </button>
          </div>
        )}

        <input
          ref={folderInputRef}
          type="file"
          multiple
          // @ts-expect-error — non-standard but widely supported folder picker
          webkitdirectory=""
          className="hidden"
          onChange={(e) => {
            handleSelected(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".dcm,.zip,application/dicom,application/zip"
          className="hidden"
          onChange={(e) => {
            handleSelected(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
      </div>

      {/* Burned-in pixel PHI confirmation gate before uploading US/SC/BurnedInAnnotation */}
      {phase === "confirm-pixel-phi" && pendingPixelReview && (
        <div
          role="region"
          aria-label="Burned-in pixel PHI confirmation"
          className="rounded-lg border border-warning/40 bg-warning/10 px-3.5 py-3 text-xs"
        >
          <p className="font-medium text-warning">
            Burned-in pixel PHI risk detected — confirmation required before upload
          </p>
          <p className="mt-1 text-secondary">
            Automated DICOM scrubbing only removes header tags. These series may still
            contain patient names, dates, or MRNs burned into the image pixels:
          </p>
          <ul className="mt-2 flex flex-col gap-1 text-secondary">
            {pendingPixelReview.flagged.map((series) => (
              <li key={series.key} className="flex flex-wrap items-center gap-1.5">
                <Badge variant="warning">{describePixelPhiReasons(series.reasons)}</Badge>
                <span className="font-medium text-primary">{series.label}</span>
                <span className="text-muted">
                  ({series.instanceCount} image{series.instanceCount === 1 ? "" : "s"})
                </span>
              </li>
            ))}
          </ul>
          <label className="mt-3 flex cursor-pointer items-start gap-2 text-primary">
            <input
              type="checkbox"
              checked={pixelPhiAck}
              onChange={(e) => setPixelPhiAck(e.target.checked)}
              className="mt-0.5 accent-accent"
            />
            <span>
              I have visually inspected the images in this study and confirmed there are
              no burned-in patient identifiers in the pixels.
            </span>
          </label>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={!pixelPhiAck || busy}
              onClick={confirmPixelPhiAndUpload}
            >
              Confirm &amp; upload study
            </Button>
            <Button size="sm" variant="ghost" onClick={cancelPixelPhiReview}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {phase === "done" && deidentified > 0 && failed.length === 0 && !busy && (
        <p className="text-xs text-secondary">
          Patient identifiers were removed from the DICOM headers before the study was stored.
        </p>
      )}

      {/* Partial-failure panel with retry. Reasons are grouped so a whole study that fails the same way is one summary, not a 90-line list. */}
      {failed.length > 0 && !busy && (
        <div className="rounded-lg border border-warning/30 bg-warning/5 px-3.5 py-3">
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs font-medium text-warning">
              {failed.length} file{failed.length === 1 ? "" : "s"} didn’t upload
            </p>
            {failedItemsRef.current.length > 0 && (
              <Button size="sm" variant="secondary" onClick={retryFailed}>
                Retry failed
              </Button>
            )}
          </div>
          <ul className="mt-2 flex flex-col gap-2 text-xs text-muted">
            {groupFailures(failed).map((group) => (
              <li key={group.reason}>
                <p>
                  <span className="font-medium text-secondary">
                    {group.names.length} file{group.names.length === 1 ? "" : "s"}
                  </span>
                  {" — "}
                  {group.reason}
                </p>
                <p className="mt-0.5 truncate">
                  {group.names.slice(0, 3).join(", ")}
                  {group.names.length > 3 ? `, and ${group.names.length - 3} more` : ""}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Skipped (non-DICOM) summary. */}
      {skipped.length > 0 && !busy && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
          <Badge variant="neutral">{skipped.length} skipped</Badge>
          <span className="min-w-0 truncate">
            {summarizeSkips(skipped)} — only DICOM images are uploaded.
          </span>
        </div>
      )}
    </div>
  );
}

/** Match failed names back to the upload item batch, including browser " (1)" copies. */
function collectFailedItems(
  batch: UploadItem[],
  failed: SkippedFile[],
  into: UploadItem[]
) {
  const used = new Set<UploadItem>(into);
  for (const f of failed) {
    const target = baseName(f.name);
    const match = batch.find(
      (b) => !used.has(b) && (b.name === f.name || baseName(b.name) === target)
    );
    if (!match) continue;
    used.add(match);
    into.push(match);
  }
}

function groupFailures(failed: SkippedFile[]): { reason: string; names: string[] }[] {
  const order: string[] = [];
  const byReason = new Map<string, string[]>();
  for (const file of failed) {
    const names = byReason.get(file.reason);
    if (names) names.push(file.name);
    else {
      byReason.set(file.reason, [file.name]);
      order.push(file.reason);
    }
  }
  return order.map((reason) => ({ reason, names: byReason.get(reason) ?? [] }));
}

/** "3 not a DICOM file, 1 system file" — a compact reason rollup. */
function summarizeSkips(skipped: SkippedFile[]): string {
  const byReason = new Map<string, number>();
  for (const s of skipped) byReason.set(s.reason, (byReason.get(s.reason) ?? 0) + 1);
  return [...byReason.entries()].map(([reason, n]) => `${n} ${reason}`).join(", ");
}
