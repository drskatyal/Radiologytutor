"use client";

// RecordingStudio — the full-page PACS authoring surface.
//
// Primary loop:
//   land in the viewer → Start recording → Finish recording (review the
//   viewport take) → Process and teach case → Test as student →
//   Add to library.
//
// Click-to-annotate stays available, off until the teacher turns it on, so a
// review pass does not drop a marker on the first click.
//
// WHILE RECORDING a pulsing frame marks the viewer live. Captured findings
// list with replay / re-record / edit / delete. Then publish.

import { retainedMarkers } from "@/lib/anchors/resolve";
import { anchorFields, singleFindingAnchorFields } from "@/lib/anchors/materialize";
import { MarkerGroupChoice } from "./MarkerGroupChoice";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Check,
  Circle,
  Mic,
  PanelRightClose,
  PanelRightOpen,
  Play,
  Plus,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  Field,
  IconButton,
  Input,
  Modal,
  Spinner,
  Tabs,
  Textarea,
  useToast,
  type MicState,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { BUNDLED_CASE, caseSeriesToSource, type CaseSeries } from "@/lib/viewerSource";
import { lastTeacherSlice } from "@/lib/viewerLoad";
import { useResolvedSeries } from "@/components/viewer/useResolvedSeries";
import type {
  CaptureSession,
  CaseData,
  Finding,
  FindingMeasurement,
  Marker,
  MarkerShape,
  RecordedTrack,
  StructuredFinding,
  TeacherSketchOp,
  ViewerEvent,
} from "@/lib/types";
import type { CornerstoneControls } from "@/components/CornerstoneViewer";
import type { ReplayOverlayHandle } from "@/components/ReplayOverlay";
import { CaptureStatus } from "@/components/record/CaptureStatus";
import { RecordStage } from "@/components/record/RecordStage";
import type { FrameState } from "@/components/viewer/ViewerFrame";
import { GroundedPinsOverlay, ReportGrounder } from "@/components/author/ReportGrounder";
import {
  draftsFromSavedFindings,
  parseRadiologyReport,
  type GroundedSpot,
  type ReportFindingDraft,
} from "@/lib/reportParser";
import { TeacherSketchLayer, type TeacherSketchLayerHandle } from "@/components/author/sketch/TeacherSketchLayer";
import {
  SketchShortcutHint,
  SketchToolPalette,
  type SketchExportFormat,
} from "@/components/author/sketch/SketchToolPalette";
import { useTeacherSketch } from "@/components/author/sketch/useTeacherSketch";
import { pendingSketchMarkers } from "@/lib/teacherSketch";
import { resolveStudioHotkey } from "@/lib/studioHotkeys";
import { isTextTarget } from "@/lib/viewerHotkeys";
import { useRecordReplay } from "@/components/record/useRecordReplay";
import { useRecorder } from "@/components/useRecorder";
import { AnnotatePopover } from "@/components/author/AnnotatePopover";
import { LandmarkField } from "@/components/author/LandmarkField";
import {
  ContinuousCapture,
  type TeacherCaptureApi,
  type TeacherCapturePhase,
  type TeacherCompileProgress,
} from "@/components/author/ContinuousCapture";
import { TakeReview, type TeacherReview } from "@/components/author/TakeReview";
import { studentCaseHref, TEACHER_PROCESSING_LABEL } from "@/lib/teacherCapture";
import { jumpToReview, reviewRequest } from "@/lib/review/client";
import type { CaseReview } from "@/lib/review/model";
import { useUnsavedGuard } from "./useUnsavedGuard";
import { FindingReviewPanel } from "./FindingReviewPanel";
import { SequenceBoard } from "@/components/author/SequenceBoard";
import {
  addFinding,
  deleteFinding,
  markerFromTrack,
  patchFinding,
  reorderFindings,
  structureFindingFromAudio,
  assembleRecordedFinding,
  LIMITS,
} from "@/components/author/lib";
import { RecordedTakeNote } from "@/components/author/RecordedTakeNote";
import { updateCase } from "@/components/admin/api";
import { casePublishReadiness } from "@/lib/findingQuality";
import { COMPILING_FROM_RECORDING } from "@/lib/compileMedia";
import {
  wantsCompare,
  withPrimaryAnchor,
  withSecondaryAnchor,
  withoutSecondaryAnchor,
} from "@/lib/findingAnchors";
import { withAnchorSnapshot, withDisplaySnapshot } from "@/lib/findingDisplayState";
import {
  commitAnnotatedFinding,
  formatRecordedSave,
  settledDisplay,
  teacherTrackPresent,
  type RecordedSaveReceipt,
} from "@/lib/teachingGuide";

const EMPTY_DRAFT: StructuredFinding = { label: "", description: "", teachingPoints: [] };

type MicStatus = "unknown" | "granted" | "denied" | "unsupported";

/** Remembers whether the teacher folded the Studio side panel (this browser only). */
const STUDIO_PANEL_KEY = "radlearn-studio-panel";

/**
 * Hydrate retained capture-session tracks onto extracted findings so SequenceBoard
 * enables Replay for continuous-capture findings before/after approval.
 */
export function enrichFindingsWithCaptureTracks(
  findings: readonly Finding[],
  captureSessions?: readonly CaptureSession[]
): Finding[] {
  if (!captureSessions?.length) return [...findings];
  const byId = new Map(captureSessions.map((s) => [s.id, s]));
  return findings.map((f) => {
    if (f.track && (f.track.events?.length ?? 0) > 0) return f;
    if (!f.captureSessionId) return f;
    const session = byId.get(f.captureSessionId);
    if (!session?.track || (session.track.events?.length ?? 0) === 0) return f;
    const track: RecordedTrack = {
      ...session.track,
      ...(session.journal?.length ? { journal: session.journal } : {}),
      captureSessionId: session.id,
      ...(session.manifest ? { mediaManifest: session.manifest } : {}),
      ...(session.audioUrl ? { audioUrl: session.audioUrl } : {}),
    };
    return { ...f, track };
  });
}

/**
 * Resolve exact replay evidence for a retained finding: prefer the authoritative
 * `/api/cases/.../findings/.../replay` endpoint (which yields the capture-sessions
 * audio URL and verifies integrity), falling back to the completed capture session's
 * `/capture-sessions/.../media?stream=audio` URL while the finding is still draft.
 */
export async function resolveRetainedFindingReplay(
  caseId: string,
  finding: Finding,
  captureSessions?: readonly CaptureSession[],
  fetchImpl: typeof fetch = fetch
): Promise<{
  track: RecordedTrack;
  audioUrl?: string;
  source: "approved-replay" | "capture-session" | "legacy-track";
}> {
  if (finding.captureSessionId) {
    const replayUrl = `/api/cases/${encodeURIComponent(caseId)}/findings/${encodeURIComponent(finding.id)}/replay`;
    const res = await fetchImpl(replayUrl, { cache: "no-store" });
    const data = (await res.json().catch(() => ({}))) as {
      track?: RecordedTrack;
      audioUrl?: string | null;
      error?: string;
    };
    if (res.ok && data.track) {
      return {
        track: data.track,
        audioUrl: data.audioUrl ?? undefined,
        source: "approved-replay",
      };
    }

    const session = captureSessions?.find((s) => s.id === finding.captureSessionId);
    if (
      res.status === 409 &&
      session?.track &&
      session.manifest?.status === "complete"
    ) {
      const hasAudio = session.manifest.chunks.some((c) => c.stream === "audio");
      const mediaUrl = hasAudio
        ? `/api/cases/${encodeURIComponent(caseId)}/capture-sessions/${encodeURIComponent(session.id)}/media?stream=audio`
        : (session.audioUrl ?? finding.track?.audioUrl);
      const track: RecordedTrack = {
        ...session.track,
        ...(session.journal?.length ? { journal: session.journal } : {}),
        captureSessionId: session.id,
        mediaManifest: session.manifest,
      };
      return {
        track,
        audioUrl: mediaUrl ?? undefined,
        source: "capture-session",
      };
    }

    throw new Error(data.error || `Replay unavailable (${res.status})`);
  }

  if (finding.track) {
    return {
      track: finding.track,
      audioUrl: finding.track.audioUrl,
      source: "legacy-track",
    };
  }

  throw new Error("No recording track found for this finding.");
}

export function RecordingStudio({
  initialCase,
  initialSeries,
}: {
  initialCase: CaseData;
  /** The case's series rail, resolved server-side. Empty → bundled sample. */
  initialSeries: CaseSeries[];
}) {
  const router = useRouter();
  const [reviewDirty, setReviewDirty] = useState<Set<string>>(() => new Set());
  const { confirmDiscard } = useUnsavedGuard(reviewDirty.size > 0);
  const onReviewDirty = useCallback((id: string, dirty: boolean) => setReviewDirty(previous => {
    if (previous.has(id) === dirty) return previous;
    const next = new Set(previous); if (dirty) next.add(id); else next.delete(id); return next;
  }), []);
  const leaveTo = (path: string) => { if (confirmDiscard()) router.push(path); };
  const { toast } = useToast();

  const [approvedCount, setApprovedCount] = useState(0);
  const [caseData, setCaseData] = useState<CaseData>(initialCase);
  const latestCaseRef = useRef<CaseData>(caseData);
  latestCaseRef.current = caseData;
  const resolved = useResolvedSeries(initialCase.caseId, initialSeries);
  const series = resolved.series;
  // The sample is only the fallback after the archive list settles with no
  // real study. Hints from the case document stay a live study immediately.
  const usingSample = resolved.settled && !resolved.imagingLive;
  const mountViewer = series.length > 0 && (initialSeries.length > 0 || resolved.settled);

  const controls = useRef<CornerstoneControls | null>(null);
  const overlay = useRef<ReplayOverlayHandle | null>(null);
  const [ready, setReady] = useState(false);
  // Teacher sketch layer: replay feeds recorded ops back through this sink.
  const sketchSink = useRef<((op: TeacherSketchOp) => void) | null>(null);
  const rr = useRecordReplay({
    controls,
    overlay,
    ready,
    caseId: caseData.caseId,
    orgId: caseData.orgId,
    sketchSink,
  });
  const [groupMarkers, setGroupMarkers] = useState(false);
  useEffect(() => setGroupMarkers(false), [rr.track?.captureSessionId]);
  const sketch = useTeacherSketch({ caseId: initialCase.caseId, onEvent: rr.onViewerEvent });
  sketchSink.current = sketch.replayOp;
  const sketchLayerRef = useRef<TeacherSketchLayerHandle | null>(null);
  const [sketchExporting, setSketchExporting] = useState(false);
  const annotateRecorder = useRecorder();

  const [activeSeriesIndex, setActiveSeriesIndex] = useState(0);

  // Click-to-annotate: pending marker + popover draft (primary authoring path).
  const [pendingMarker, setPendingMarker] = useState<Marker | null>(null);
  const [annotateDraft, setAnnotateDraft] = useState<StructuredFinding>(EMPTY_DRAFT);
  const [annotateMic, setAnnotateMic] = useState<MicState>("idle");
  const [annotateStructuring, setAnnotateStructuring] = useState(false);
  const [annotateSaving, setAnnotateSaving] = useState(false);
  const [annotateNotice, setAnnotateNotice] = useState("");
  const [annotateTranscript, setAnnotateTranscript] = useState("");
  const [annotateMode, setAnnotateMode] = useState(false);
  const [annotateSliceIndex, setAnnotateSliceIndex] = useState<number | undefined>();

  // Capture / structuring state for the OPTIONAL walk-through recording path.
  const [draft, setDraft] = useState<StructuredFinding>(EMPTY_DRAFT);
  const [structuring, setStructuring] = useState(false);
  const [savingFinding, setSavingFinding] = useState(false);
  const [mic, setMic] = useState<MicStatus>("unknown");
  const [notice, setNotice] = useState("");

  // When re-recording an existing finding, the id we'll patch instead of create.
  const [editingFindingId, setEditingFindingId] = useState<string | null>(null);

  // Inline text-edit + delete dialogs for captured findings.
  const [editTarget, setEditTarget] = useState<Finding | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Finding | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [publishing, setPublishing] = useState(false);
  const [inlineMediaChecked, setInlineMediaChecked] = useState(false);
  const [savingInlineMedia, setSavingInlineMedia] = useState(false);
  useEffect(() => {
    setInlineMediaChecked(false);
  }, [rr.track?.captureSessionId]);
  const [captureTab, setCaptureTab] = useState<"report" | "sequence" | "speak" | "walk">("report");
  const [rawReport, setRawReport] = useState<string>(() => initialCase.rawReport ?? "");
  const [caseContextNote, setCaseContextNote] = useState<string>(
    () => initialCase.caseContextNote ?? initialCase.discussion ?? ""
  );
  const initialReportSeed = useMemo(() => {
    const saved = draftsFromSavedFindings(initialCase.findings);
    if (saved.length > 0) {
      return { drafts: saved, armedId: saved[0]?.id ?? null };
    }
    if (initialCase.rawReport?.trim()) {
      const parsed = parseRadiologyReport(initialCase.rawReport).findings;
      const firstActionable = parsed.find((f) => f.role !== "pertinent_negative") ?? parsed[0];
      return { drafts: parsed, armedId: firstActionable?.id ?? null };
    }
    return { drafts: [] as ReportFindingDraft[], armedId: null as string | null };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialCase.caseId]);
  const [reportDrafts, setReportDrafts] = useState<ReportFindingDraft[]>(
    () => initialReportSeed.drafts
  );
  const [armedReportId, setArmedReportId] = useState<string | null>(
    () => initialReportSeed.armedId
  );
  const frameStateRef = useRef<FrameState>({
    layout: "1x1",
    activePane: 0,
    seriesInstanceUID: null,
  });
  const [liveSliceIndex, setLiveSliceIndex] = useState<number | undefined>(undefined);
  const captureApi = useRef<TeacherCaptureApi | null>(null);
  const [captureKey, setCaptureKey] = useState(0);
  const [captureNotice, setCaptureNotice] = useState<string | null>(null);
  const [processedSessions, setProcessedSessions] = useState<Set<string>>(() => new Set());
  const [teacherPhase, setTeacherPhase] = useState<TeacherCapturePhase>("idle");
  const [compileProgress, setCompileProgress] = useState<TeacherCompileProgress | null>(null);
  const [review, setReview] = useState<TeacherReview | null>(null);
  const onCaptureApi = useCallback((api: TeacherCaptureApi | null) => {
    captureApi.current = api;
  }, []);
  const continuousRr = useMemo(
    () =>
      rr.recoveredSessionId && processedSessions.has(rr.recoveredSessionId)
        ? { ...rr, recoveredSessionId: undefined }
        : rr,
    [rr, processedSessions]
  );
  const [focusedFindingId, setFocusedFindingId] = useState<string | null>(null);
  const [pinningId, setPinningId] = useState<string | null>(null);

  const findings = useMemo(
    () => [...caseData.findings].sort((a, b) => a.order - b.order),
    [caseData.findings]
  );
  const boardFindings = useMemo(
    () => enrichFindingsWithCaptureTracks(findings, caseData.captureSessions),
    [findings, caseData.captureSessions]
  );

  const initialSource = useMemo(
    () => (series[0] ? caseSeriesToSource(series[0]) : BUNDLED_CASE),
    [series]
  );
  const openSlice = useMemo(
    () => lastTeacherSlice(findings, series[0]?.seriesInstanceUID) ?? null,
    [findings, series]
  );

  // Probe mic on mount so we can guide rather than fail silently.
  useEffect(() => {
    if (!rr.supported) {
      setMic("unsupported");
      return;
    }
    let alive = true;
    const perms = (navigator as Navigator & { permissions?: Permissions }).permissions;
    perms
      ?.query({ name: "microphone" as PermissionName })
      .then((status) => {
        if (!alive) return;
        setMic(
          status.state === "granted"
            ? "granted"
            : status.state === "denied"
              ? "denied"
              : "unknown"
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [rr.supported]);

  // A take starts from what is already drawn: snapshot it as the take's first
  // sketch op so replay and the compile see the same ink the teacher saw.
  const { snapshot: sketchSnapshot, endReplay: endSketchReplay, items: sketchItems } = sketch;
  // Markers on the image that no saved finding carries yet (lib/teacherSketch).
  const pendingMarkers = useMemo(() => pendingSketchMarkers(sketchItems, findings), [sketchItems, findings]);
  const sketchItemsRef = useRef(sketchItems);
  sketchItemsRef.current = sketchItems;
  const wasTakeActiveRef = useRef(false);
  useEffect(() => {
    const takeActive = rr.phase === "starting" || rr.phase === "recording";
    if (takeActive && !wasTakeActiveRef.current && sketchItemsRef.current.length) {
      rr.onViewerEvent({ type: "sketch", ...sketchSnapshot() } as ViewerEvent);
    }
    wasTakeActiveRef.current = takeActive;
    if (rr.phase !== "replaying") endSketchReplay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rr.phase]);

  // Studio-scoped sketch keys (lib/studioHotkeys.ts). Capture phase so they
  // win over the viewport's letter tools while the image has focus. Alt+X
  // (record) and every student-session key are left alone.
  const sketchKeyRef = useRef({ sketch, phase: rr.phase });
  sketchKeyRef.current = { sketch, phase: rr.phase };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTextTarget(e.target)) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("[role=dialog], [role=menu]")) return;
      const action = resolveStudioHotkey(e);
      if (!action) return;
      const { sketch: s, phase } = sketchKeyRef.current;
      if (phase === "replaying") return;
      // Esc only backs out of an armed sketch tool; otherwise dialogs own it.
      if (e.key === "Escape" && s.tool === "select") return;
      if (document.querySelector('[role="dialog"][data-state="open"]')) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat && action.type !== "undo" && action.type !== "redo") return;
      switch (action.type) {
        case "tool":
          s.setTool(action.tool);
          break;
        case "marker":
          if (!sketchLayerRef.current?.dropAtPointer()) s.setTool("marker");
          break;
        case "undo":
          s.undo();
          break;
        case "redo":
          s.redo();
          break;
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  async function exportSketch(format: SketchExportFormat) {
    setSketchExporting(true);
    try {
      const takeEvents = (rr.track?.events ?? []).filter((e) => e.type === "sketch");
      const res = await fetch(`/api/cases/${encodeURIComponent(caseData.caseId)}/sketch-export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          format,
          items: sketch.items,
          events: takeEvents,
          narration: rr.track?.narration ?? [],
          durationMs: rr.track?.durationMs,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(typeof data?.error === "string" ? data.error : `Export failed (${res.status})`);
      }
      const blob = await res.blob();
      const name =
        /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ??
        `sketch.${format === "json" ? "json" : "dcm"}`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      const skipped = Number(res.headers.get("X-FlowRad-Skipped") ?? 0);
      toast({
        variant: skipped ? "warning" : "success",
        title: format === "json" ? "Sketch timing exported" : `DICOM ${format === "sr" ? "SR" : "GSPS"} exported`,
        description: skipped
          ? `${skipped} mark${skipped === 1 ? "" : "s"} had no DICOM image to anchor to and were left out.`
          : name,
      });
    } catch (e) {
      toast({
        variant: "danger",
        title: "Couldn't export the sketch",
        description: e instanceof Error ? e.message : undefined,
      });
    } finally {
      setSketchExporting(false);
    }
  }

  const onReady = useCallback((c: CornerstoneControls) => {
    controls.current = c;
    setReady(true);
    setLiveSliceIndex(c.getStartState().sliceIndex);
  }, []);

  const handleFrameState = useCallback((state: FrameState) => {
    frameStateRef.current = state;
  }, []);

  const handleStageEvent = useCallback(
    (e: ViewerEvent) => {
      if (e.type === "slice") setLiveSliceIndex(e.index);
      rr.onViewerEvent(e);
    },
    [rr]
  );

  const armedReportDraft = useMemo(
    () =>
      captureTab === "report" && armedReportId
        ? reportDrafts.find((d) => d.id === armedReportId) ?? null
        : null,
    [captureTab, armedReportId, reportDrafts]
  );

  const handleReportPinClick = useCallback(
    (x: number, y: number) => {
      if (!armedReportId || rr.phase !== "idle") return;
      const start = controls.current?.getStartState();
      const frame = frameStateRef.current;
      const active = series[activeSeriesIndex];
      const seriesUID =
        frame.seriesInstanceUID ||
        (!usingSample ? active?.seriesInstanceUID : controls.current?.activeSeriesUID);
      const studyUID = !usingSample ? active?.studyInstanceUID : undefined;
      const newSpot: GroundedSpot = {
        id: `spot_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        studyInstanceUID: studyUID,
        seriesInstanceUID: seriesUID,
        sopInstanceUID: start?.sopInstanceUID,
        sliceIndex: start?.sliceIndex,
        marker: { x_pct: x, y_pct: y, shape: "circle" },
        windowWidth: start?.ww,
        windowCenter: start?.wc,
        zoom: start?.zoom,
        pan: start?.pan,
        layout: frame.layout,
        activePane: frame.activePane,
        seriesLabel: active?.description || undefined,
      };
      if (typeof start?.sliceIndex === "number") {
        setLiveSliceIndex(start.sliceIndex);
      }
      setReportDrafts((prev) =>
        prev.map((d) =>
          d.id === armedReportId ? { ...d, spots: [...d.spots, newSpot] } : d
        )
      );
    },
    [armedReportId, rr.phase, series, activeSeriesIndex, usingSample]
  );

  const handleJumpToSpot = useCallback(
    async (spot: GroundedSpot) => {
      const c = controls.current;
      if (!c) return;
      if (spot.seriesInstanceUID) {
        const idx = series.findIndex((s) => s.seriesInstanceUID === spot.seriesInstanceUID);
        if (idx >= 0 && idx !== activeSeriesIndex) {
          setActiveSeriesIndex(idx);
          c.showSeries(spot.seriesInstanceUID);
          await c.settle();
        }
      }
      await c.showState(
        {
          sliceIndex: spot.sliceIndex,
          sopInstanceUID: spot.sopInstanceUID,
          windowWidth: spot.windowWidth,
          windowCenter: spot.windowCenter,
          zoom: spot.zoom,
          pan: spot.pan,
        },
        280
      );
      if (typeof spot.sliceIndex === "number") {
        setLiveSliceIndex(spot.sliceIndex);
      }
    },
    [series, activeSeriesIndex]
  );

  const hasTrack = !!rr.track && (rr.track.events.length > 0 || !!rr.track.journal?.length);
  const recording = ["starting", "recording", "stopping"].includes(rr.phase);

  // The side column (sequence, capture modes, review) folds away via
  // "Hide panel" / "Show panel" so the teacher can work on the whole window.
  // The choice is remembered in this browser.
  const [panelOpen, setPanelOpen] = useState(true);
  useEffect(() => {
    try {
      if (window.localStorage.getItem(STUDIO_PANEL_KEY) === "closed") setPanelOpen(false);
    } catch {
      // Storage blocked: the panel simply starts open.
    }
  }, []);
  const togglePanel = useCallback(() => {
    setPanelOpen((open) => {
      try {
        window.localStorage.setItem(STUDIO_PANEL_KEY, open ? "closed" : "open");
      } catch {
        // Not remembered; the toggle still works.
      }
      return !open;
    });
  }, []);
  // Why the last "Process and teach case" failed, kept on the record bar
  // (a toast vanished, and the AI-unavailable notice sat in the side panel).
  const [processError, setProcessError] = useState<string | null>(null);
  const mediaReviewPending = Boolean(rr.track?.captureSessionId) && !rr.mediaReviewed;
  const showSidePanel = panelOpen;
  const micBlocked = mic === "denied" || mic === "unsupported";
  const canSaveDraft = !!draft.label.trim();

  // The active series UID — anchors the finding so playback opens on it.
  const activeSeries = series[activeSeriesIndex];

  function closeAnnotate() {
    setPendingMarker(null);
    setAnnotateDraft(EMPTY_DRAFT);
    setAnnotateMic("idle");
    setAnnotateStructuring(false);
    setAnnotateSaving(false);
    setAnnotateNotice("");
    setAnnotateTranscript("");
  }

  function onAnnotateClick(x: number, y: number) {
    if (rr.phase !== "idle") return;
    if (pinningId) {
      void pinCompareLanding(pinningId, x, y);
      return;
    }
    setPendingMarker({ x_pct: x, y_pct: y, shape: "circle" });
    setAnnotateDraft(EMPTY_DRAFT);
    setAnnotateNotice("");
    setAnnotateTranscript("");
    setAnnotateMic("idle");
    setAnnotateSliceIndex(controls.current?.getStartState().sliceIndex);
  }

  async function pinCompareLanding(findingId: string, x: number, y: number) {
    const f = findings.find((item) => item.id === findingId);
    if (!f) return;
    const start = controls.current?.getStartState();
    const active = series[activeSeriesIndex];
    const studyInstanceUID = !usingSample ? active?.studyInstanceUID : f.studyInstanceUID;
    const sameStudy =
      !studyInstanceUID || !f.studyInstanceUID || studyInstanceUID === f.studyInstanceUID;
    try {
      const landing = withAnchorSnapshot(
        {
          studyInstanceUID,
          seriesInstanceUID:
            !usingSample
              ? active?.seriesInstanceUID
              : controls.current?.activeSeriesUID,
          marker: { x_pct: x, y_pct: y, shape: "circle" },
          viewportRole: "secondary" as const,
          studyRole: sameStudy ? ("current" as const) : ("prior" as const),
        },
        start
      );
      const anchors = withSecondaryAnchor(f, landing);
      if (!wantsCompare({ ...f, anchors })) {
        toast({
          variant: "warning",
          title: "That view matches the primary finding",
          description:
            "Scroll to another slice, change the window or zoom, or switch series, then click again.",
        });
        return;
      }
      const updated = await patchFinding(caseData.caseId, findingId, { anchors });
      setCaseData(updated);
      setPinningId(null);
      toast({
        variant: "success",
        title: "Compare landing saved",
        description:
          "Students open Compare on this slice, window, and camera — beside the primary finding.",
      });
    } catch (e) {
      toast({
        variant: "danger",
        title: "Couldn't save compare landing",
        description: e instanceof Error ? e.message : undefined,
      });
    }
  }

  async function clearCompareLanding(findingId: string) {
    const f = findings.find((item) => item.id === findingId);
    if (!f) return;
    try {
      const updated = await patchFinding(caseData.caseId, findingId, {
        anchors: withoutSecondaryAnchor(f),
      });
      setCaseData(updated);
      setPinningId((cur) => (cur === findingId ? null : cur));
      toast({ variant: "success", title: "Compare landing removed" });
    } catch (e) {
      toast({
        variant: "danger",
        title: "Couldn't remove compare landing",
        description: e instanceof Error ? e.message : undefined,
      });
    }
  }

  async function onAnnotateMicStart() {
    try {
      await annotateRecorder.start();
      setAnnotateMic("recording");
      setAnnotateNotice("");
    } catch {
      toast({
        variant: "warning",
        title: "Microphone blocked",
        description: "Allow mic access to dictate, or type the fields below.",
      });
    }
  }

  async function onAnnotateMicStop() {
    setAnnotateMic("processing");
    const rec = await annotateRecorder.stop();
    if (!rec) {
      setAnnotateMic("idle");
      return;
    }
    setAnnotateStructuring(true);
    try {
      const result = await structureFindingFromAudio(rec.base64, rec.mimeType);
      if (result) {
        setAnnotateDraft((d) => ({ ...result, landmark: d.landmark }));
        setAnnotateTranscript(result.description || result.label);
        setAnnotateNotice("Structured from your dictation — review and save.");
      } else {
        setAnnotateNotice(
          "AI structuring is off (no Gemini key). Type the finding below."
        );
      }
    } catch (e) {
      toast({
        variant: "danger",
        title: "Couldn't structure dictation",
        description: e instanceof Error ? e.message : undefined,
      });
    } finally {
      setAnnotateStructuring(false);
      setAnnotateMic("idle");
    }
  }

  function previewPoint(track: RecordedTrack, clicked: Marker | null): { x: number; y: number } {
    const recorded = anchorFields(track, { markerId: retainedMarkers(track.journal ?? [])[0]?.payload?.markerId as string | undefined }).marker;
    const marker = recorded ?? clicked ?? markerFromTrack(track) ?? { x_pct: 0.5, y_pct: 0.5, shape: "circle" as const };
    return { x: marker.x_pct, y: marker.y_pct };
  }

  function priorDemoGuide() {
    if (!editingFindingId) return undefined;
    const prior = findings.find((item) => item.id === editingFindingId);
    if (!prior || teacherTrackPresent(prior) || !prior.teachingGuide?.beats?.length) return undefined;
    return prior.teachingGuide;
  }

  async function applyTake(
    base: Partial<Finding>,
    track: RecordedTrack,
    measurements: FindingMeasurement[]
  ) {
    const start = controls.current?.getStartState();
    const demo = priorDemoGuide();
    const assembled = await assembleRecordedFinding(
      demo ? { ...base, teachingGuide: demo } : base,
      track,
      rr.audio,
      measurements,
      groupMarkers
    );
    let finding = assembled.finding;
    const money = settledDisplay(finding.track ?? track);
    if (money.sliceIndex !== start?.sliceIndex) finding = { ...finding, sopInstanceUID: undefined };
    finding = withDisplaySnapshot(finding, {
      sliceIndex: money.sliceIndex,
      ww: money.ww,
      wc: money.wc,
      sopInstanceUID:
        money.sliceIndex === start?.sliceIndex ? start?.sopInstanceUID : undefined,
    });
    Object.assign(finding, singleFindingAnchorFields(track, groupMarkers));
    return { finding, receipt: assembled.receipt };
  }

  function toastRecorded(receipt: RecordedSaveReceipt) {
    const message = formatRecordedSave(receipt);
    toast({
      variant: message.tone === "degraded" ? "warning" : "success",
      title: message.title,
      description: message.description,
      duration: 7000,
    });
  }

  /**
   * No walk-through tape (click-to-annotate, or a save with no usable mic).
   * Build the teach script from the landing gestures and the written notes.
   * An existing teacher track is left alone — this must not replace a real take.
   */
  function withLandingGuide(
    base: Partial<Finding>,
    start:
      | {
          sliceIndex?: number;
          ww?: number;
          wc?: number;
          zoom?: number;
          pan?: [number, number];
        }
      | null
      | undefined,
    measurements: FindingMeasurement[]
  ): { finding: Partial<Finding>; receipt: RecordedSaveReceipt } | null {
    if (editingFindingId) {
      const prior = findings.find((item) => item.id === editingFindingId);
      if (prior && teacherTrackPresent(prior)) return null;
    }
    const demo = priorDemoGuide();
    const drafted = demo ? { ...base, teachingGuide: demo } : base;
    return commitAnnotatedFinding(drafted, {
      sliceIndex: drafted.sliceIndex ?? start?.sliceIndex,
      windowWidth: drafted.windowWidth ?? start?.ww,
      windowCenter: drafted.windowCenter ?? start?.wc,
      zoom: start?.zoom,
      pan: start?.pan,
      seriesInstanceUID: drafted.seriesInstanceUID,
      measurements,
    });
  }

  /** Persist a click-annotated finding (marker is required). */
  async function saveAnnotatedFinding() {
    if (!pendingMarker || !annotateDraft.label.trim() || annotateSaving) return;
    setAnnotateSaving(true);
    try {
      const start = controls.current?.getStartState();
      const primaryLanding = withAnchorSnapshot(
        {
          studyInstanceUID:
            activeSeries && !usingSample ? activeSeries.studyInstanceUID : undefined,
          seriesInstanceUID:
            activeSeries && !usingSample
              ? activeSeries.seriesInstanceUID
              : controls.current?.activeSeriesUID,
          marker: pendingMarker,
          viewportRole: "primary" as const,
          studyRole: "current" as const,
        },
        start
      );
      let base: Partial<Finding> = withDisplaySnapshot(
        {
          label: annotateDraft.label.trim(),
          description: annotateDraft.description.trim(),
          teachingPoints: annotateDraft.teachingPoints
            .map((p) => p.trim())
            .filter(Boolean),
          landmark: annotateDraft.landmark?.trim() || undefined,
          state: " ",
          marker: pendingMarker,
        },
        start
      );
      const measurements = controls.current?.getMeasurements?.() ?? [];
      if (!hasTrack && measurements.length > 0) base.measurements = measurements;
      if (activeSeries && !usingSample) {
        base.seriesInstanceUID = activeSeries.seriesInstanceUID;
        base.studyInstanceUID = activeSeries.studyInstanceUID;
      }
      // A walk-through tape wins. Otherwise the click itself is the script.
      let receipt: RecordedSaveReceipt | undefined;
      if (hasTrack) {
        const recorded = await applyTake(base, rr.track as RecordedTrack, measurements);
        base = recorded.finding;
        receipt = recorded.receipt;
      } else {
        const landed = withLandingGuide(base, start, measurements);
        if (landed) {
          base = landed.finding;
          receipt = landed.receipt;
        }
      }
      const prior = editingFindingId
        ? findings.find((item) => item.id === editingFindingId)
        : undefined;
      base.anchors = prior
        ? withPrimaryAnchor(prior, primaryLanding)
        : [{ ...primaryLanding, viewportRole: "primary" as const }];

      if (hasTrack) Object.assign(base, singleFindingAnchorFields(rr.track!, groupMarkers));
      const updated =
        editingFindingId != null
          ? await patchFinding(caseData.caseId, editingFindingId, base)
          : await addFinding(caseData.caseId, base);
      setCaseData(updated);
      if (receipt) toastRecorded(receipt);
      else {
        toast({
          variant: "success",
          title: editingFindingId ? "Finding updated" : "Finding captured",
        });
      }
      closeAnnotate();
      resetCapture();
    } catch (e) {
      toast({
        variant: "danger",
        title: "Couldn't save finding",
        description: e instanceof Error ? e.message : undefined,
      });
    } finally {
      setAnnotateSaving(false);
    }
  }

  async function beginRecording() {
    closeAnnotate();
    setAnnotateMode(false);
    setNotice("");
    setCaptureNotice(null);
    setCaptureTab("speak");
    if (!captureApi.current) {
      toast({
        variant: "warning",
        title: "Viewer isn't ready",
        description: "Wait for the study to open, then start recording.",
      });
      return;
    }
    await captureApi.current.start();
    const perms = (navigator as Navigator & { permissions?: Permissions }).permissions;
    perms
      ?.query({ name: "microphone" as PermissionName })
      .then((s) =>
        setMic(s.state === "denied" ? "denied" : s.state === "granted" ? "granted" : mic)
      )
      .catch(() => {});
  }

  function openStudentTest() {
    leaveTo(studentCaseHref(caseData.caseId, "teach"));
  }

  async function structureFromRecording() {
    if (!rr.audio) {
      toast({ variant: "warning", title: "Record some narration first" });
      return;
    }
    setStructuring(true);
    setNotice("");
    try {
      const result = await structureFindingFromAudio(
        rr.audio.base64,
        rr.audio.mimeType,
        rr.frames,
        rr.track?.captureSessionId ? { caseId: caseData.caseId, sessionId: rr.track.captureSessionId } : undefined
      );
      if (result) {
        setDraft((d) => ({ ...result, landmark: d.landmark }));
        setNotice("Compiled from the recording — review and save.");
      } else {
        setNotice("AI structuring is off (no Gemini key). Type the finding in below.");
      }
    } catch (e) {
      toast({
        variant: "danger",
        title: "Couldn't structure narration",
        description: e instanceof Error ? e.message : undefined,
      });
    } finally {
      setStructuring(false);
    }
  }

  /** Persist a walk-through finding. Prefer attaching a click marker if set. */
  async function saveFinding() {
    if (!canSaveDraft || savingFinding) return;
    setSavingFinding(true);
    try {
      const start = controls.current?.getStartState();
      const marker: Marker =
        pendingMarker ??
        markerFromTrack(hasTrack ? (rr.track as RecordedTrack) : null) ?? {
          x_pct: 0.5,
          y_pct: 0.5,
          shape: "circle",
        };
      let base: Partial<Finding> = withDisplaySnapshot(
        {
          label: draft.label.trim(),
          description: draft.description.trim(),
          teachingPoints: draft.teachingPoints.map((p) => p.trim()).filter(Boolean),
          landmark: draft.landmark?.trim() || undefined,
          state: " ",
          marker,
        },
        start
      );
      const measurements = controls.current?.getMeasurements?.() ?? [];
      if (!hasTrack && measurements.length > 0) base.measurements = measurements;

      let receipt: RecordedSaveReceipt | undefined;
      if (hasTrack) {
        const recorded = await applyTake(base, rr.track as RecordedTrack, measurements);
        base = recorded.finding;
        receipt = recorded.receipt;
      }

      // Anchor the finding to the active study/series (drives prefetch + the
      // student's series switch on playback).
      if (activeSeries && !usingSample) {
        base.seriesInstanceUID = activeSeries.seriesInstanceUID;
        base.studyInstanceUID = activeSeries.studyInstanceUID;
      }
      if (!receipt) {
        const landed = withLandingGuide(base, start, measurements);
        if (landed) {
          base = landed.finding;
          receipt = landed.receipt;
        }
      }
      const primaryLanding = withAnchorSnapshot(
        {
          studyInstanceUID: base.studyInstanceUID,
          seriesInstanceUID: base.seriesInstanceUID,
          marker,
          viewportRole: "primary" as const,
          studyRole: "current" as const,
        },
        {
          sliceIndex: base.sliceIndex ?? start?.sliceIndex ?? 0,
          ww: base.windowWidth ?? start?.ww,
          wc: base.windowCenter ?? start?.wc,
          sopInstanceUID: base.sopInstanceUID ?? start?.sopInstanceUID,
          zoom: start?.zoom,
          pan: start?.pan,
        }
      );
      const prior = editingFindingId
        ? findings.find((item) => item.id === editingFindingId)
        : undefined;
      base.anchors = prior
        ? withPrimaryAnchor(prior, primaryLanding)
        : [primaryLanding];

      if (hasTrack) Object.assign(base, singleFindingAnchorFields(rr.track!, groupMarkers));
      const updated =
        editingFindingId != null
          ? await patchFinding(caseData.caseId, editingFindingId, base)
          : await addFinding(caseData.caseId, base);
      setCaseData(updated);
      if (receipt) toastRecorded(receipt);
      else {
        toast({
          variant: "success",
          title: editingFindingId ? "Finding re-recorded" : "Finding captured",
        });
      }
      closeAnnotate();
      resetCapture();
    } catch (e) {
      toast({
        variant: "danger",
        title: "Couldn't save finding",
        description: e instanceof Error ? e.message : undefined,
      });
    } finally {
      setSavingFinding(false);
    }
  }

  function resetCapture() {
    rr.reset();
    setDraft(EMPTY_DRAFT);
    setEditingFindingId(null);
    setNotice("");
    setAnnotateMode(true);
  }

  /** Replay an already-saved finding's track over the live viewer. */
  const replaySeqRef = useRef(0);
  useEffect(() => () => {
    replaySeqRef.current++;
  }, []);
  async function replaySaved(f: Finding) {
    const reqId = ++replaySeqRef.current;
    try {
      const resolvedReplay = await resolveRetainedFindingReplay(
        caseData.caseId,
        f,
        caseData.captureSessions
      );
      if (reqId !== replaySeqRef.current) return;
      rr.replay(resolvedReplay.track, resolvedReplay.audioUrl);
    } catch (e) {
      if (reqId !== replaySeqRef.current) return;
      toast({
        variant: "danger",
        title: "Replay unavailable",
        description: e instanceof Error ? e.message : "Could not load retained recording.",
      });
    }
  }

  /** Seat the viewer on a finding's series/slice and point the laser. */
  async function focusFinding(f: Finding) {
    setFocusedFindingId(f.id);
    setCaptureTab("sequence");
    const c = controls.current;
    if (!c) return;
    try {
      const verified = await reviewRequest<CaseReview>(`/api/cases/${encodeURIComponent(caseData.caseId)}/review`);
      const row = verified.findings.find(row => row.finding.id === f.id);
      if (!row) throw new Error("Finding changed. Refresh review.");
      await jumpToReview(c, row);
    } catch (error) {
      toast({ variant: "danger", title: "Finding view unavailable", description: error instanceof Error ? error.message : "Rebind the image anchor." });
    }
  }

  /** Start re-recording over an existing finding (keeps its text as the draft). */
  function reRecord(f: Finding) {
    rr.stopReplay();
    rr.reset();
    setEditingFindingId(f.id);
    setDraft({
      label: f.label,
      description: f.description,
      teachingPoints: [...f.teachingPoints],
      landmark: f.landmark ?? "",
    });
    setNotice("Re-recording — hold Alt+X to capture a new walk-through, then save.");
  }

  async function move(findingId: string, dir: -1 | 1) {
    const ids = findings.map((f) => f.id);
    const i = ids.indexOf(findingId);
    const j = i + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    const snapshot = caseData;
    const rank = new Map(ids.map((id, idx) => [id, idx + 1]));
    setCaseData({
      ...caseData,
      findings: caseData.findings
        .map((f) => ({ ...f, order: rank.get(f.id) ?? f.order }))
        .sort((a, b) => a.order - b.order),
    });
    try {
      const updated = await reorderFindings(caseData.caseId, ids);
      setCaseData(updated);
    } catch (e) {
      setCaseData(snapshot);
      toast({
        variant: "danger",
        title: "Couldn't reorder",
        description: e instanceof Error ? e.message : undefined,
      });
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const updated = await deleteFinding(caseData.caseId, deleteTarget.id);
      setCaseData(updated);
      setDeleteTarget(null);
      toast({ variant: "success", title: "Finding deleted" });
    } catch (e) {
      toast({
        variant: "danger",
        title: "Couldn't delete finding",
        description: e instanceof Error ? e.message : undefined,
      });
    } finally {
      setDeleting(false);
    }
  }

  async function saveEdit(patch: Partial<Finding>) {
    if (!editTarget) return;
    const updated = await patchFinding(caseData.caseId, editTarget.id, patch);
    setCaseData(updated);
    setEditTarget(null);
    toast({ variant: "success", title: "Finding saved" });
  }

  async function publish() {
    if (publishing) return;
    setPublishing(true);
    try {
      const updated = await updateCase(caseData.caseId, { status: "published" });
      setCaseData((c) => ({ ...c, status: updated.status }));
      toast({
        variant: "success",
        title: "Added to your library",
        description: `"${updated.title}" is the case students open.`,
      });
    } catch (e) {
      toast({
        variant: "danger",
        title: "Couldn't publish",
        description: e instanceof Error ? e.message : undefined,
      });
    } finally {
      setPublishing(false);
    }
  }

  const published = caseData.status === "published";
  const readiness = casePublishReadiness(findings);
  const showStudentTest =
    !!caseData.liveTeachingPack && (teacherPhase === "idle" || teacherPhase === "ready");
  const processingTake = teacherPhase === "processing";
  const reviewingTake = teacherPhase === "review";
  const packReady = !!caseData.liveTeachingPack && showStudentTest;
  const canDeploy =
    !published &&
    findings.length > 0 &&
    approvedCount === findings.length &&
    (packReady ||
      (!caseData.liveTeachingPack &&
        readiness.ready &&
        teacherPhase !== "recording" &&
        teacherPhase !== "review" &&
        teacherPhase !== "processing"));

  return (
    <div className="flex flex-col lg:h-dvh lg:overflow-hidden">
      {/* One compact row: where you are, the case, and the two exits (draft /
          publish). The floating site nav is hidden on this route
          (components/AppShell.tsx) so the viewer gets the screen. */}
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-subtle bg-surface px-4 py-2.5">
        <Button
          variant="ghost"
          size="sm"
          leadingIcon={<ArrowLeft className="h-4 w-4" />}
          onClick={() => leaveTo(`/studio/cases/${encodeURIComponent(caseData.caseId)}`)}
        >
          Save &amp; exit
        </Button>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <h1 className="truncate text-base font-semibold text-primary">{caseData.title}</h1>
          <Badge variant="neutral">{caseData.modality}</Badge>
          <Badge variant={published ? "success" : "warning"}>{caseData.status ?? "draft"}</Badge>
          {usingSample && <Badge variant="accent">Sample study</Badge>}
          {findings.length > 0 && (
            <span className="text-xs tabular-nums text-muted">
              {approvedCount}/{findings.length} approved
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            leadingIcon={showSidePanel ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
            onClick={togglePanel}
            aria-pressed={showSidePanel}
            aria-controls="studio-side-panel"
          >
            {showSidePanel ? "Hide panel" : `Show panel${findings.length > 0 ? ` · ${findings.length}` : ""}`}
          </Button>
          {(showStudentTest || caseData.findings.length > 0) && (
            <Button
              variant="secondary"
              size="sm"
              leadingIcon={<Play className="h-4 w-4" />}
              onClick={() =>
                showStudentTest ? openStudentTest() : leaveTo(`/case/${encodeURIComponent(caseData.caseId)}`)
              }
            >
              Test as student
            </Button>
          )}
          <Button
            size="sm"
            leadingIcon={published ? <Check className="h-4 w-4" /> : <Send className="h-4 w-4" />}
            onClick={publish}
            loading={publishing}
            disabled={!canDeploy}
            title={
              published
                ? "In your library"
                : packReady
                  ? "Deploy case"
                  : caseData.liveTeachingPack
                    ? "Finish processing before adding this case to the library."
                    : readiness.blockers[0]
            }
          >
            {published ? "In library" : caseData.liveTeachingPack ? "Add to library" : "Review & publish"}
          </Button>
        </div>
      </header>

      <div
        className={cn(
          "grid min-h-0 min-w-0 flex-1 gap-4 overflow-x-clip p-3 sm:p-4",
          showSidePanel && "lg:grid-cols-[minmax(0,1fr)_380px]"
        )}
      >
        {/* ── Capture stage: the viewer takes all the height, the record bar
            sits right under it, never below the fold. ─────────────────── */}
        <div className="flex min-h-0 min-w-0 flex-col gap-3">
          {/* The recording-flow frame: a pulsing glow + ring frames the WHOLE
              viewer while capture is live, so it's unmistakable that recording
              is on. Uses the design-system `mic-pulse` keyframe (token-driven). */}
          <div
            className={cn(
              "relative h-[70dvh] rounded-2xl border bg-imaging p-1 transition-colors duration-300 lg:h-auto lg:min-h-0 lg:flex-1",
              recording
                ? "animate-mic-pulse border-danger/70 ring-1 ring-danger/40"
                : "border-subtle"
            )}
          >
            <div className="h-full overflow-hidden rounded-xl">
              {mountViewer ? (
              <RecordStage
                fill
                label={caseData.title}
                source={initialSource}
                series={series}
                activeSeriesIndex={activeSeriesIndex}
                onSeriesChange={setActiveSeriesIndex}
                seriesLoading={resolved.loading && series.length === 0}
                openSlice={openSlice}
                modality={caseData.modality}
                controls={controls}
                overlay={overlay}
                ready={ready}
                phase={rr.phase}
                elapsedMs={rr.elapsedMs}
                progress={rr.progress}
                onReady={onReady}
                onEvent={handleStageEvent}
                onCursor={rr.onCursor}
                onMarker={rr.onMarker}
                onFrameState={handleFrameState}
                annotateMode={annotateMode && !pendingMarker && sketch.tool === "select"}
                pinningTarget={
                  armedReportDraft && !annotateMode && !pendingMarker && sketch.tool === "select"
                    ? {
                        label: armedReportDraft.label || armedReportDraft.reportLine,
                        spotCount: armedReportDraft.spots.length,
                      }
                    : null
                }
                onPinClick={handleReportPinClick}
                pinsSlot={
                  armedReportDraft ? (
                    <GroundedPinsOverlay
                      spots={armedReportDraft.spots}
                      activeSeriesUID={
                        !usingSample ? activeSeries?.seriesInstanceUID : controls.current?.activeSeriesUID
                      }
                      activeSliceIndex={liveSliceIndex}
                    />
                  ) : null
                }
                sketchLayer={
                  <TeacherSketchLayer
                    ref={sketchLayerRef}
                    sketch={sketch}
                    controls={controls}
                    interactive={rr.phase !== "replaying"}
                  />
                }
                sketchTools={{
                  // One toolbar: the ink tools are a group on the viewer's own bar.
                  tools: (
                    <SketchToolPalette
                      inline
                      tool={sketch.tool}
                      onTool={sketch.setTool}
                      canUndo={sketch.canUndo}
                      canRedo={sketch.canRedo}
                      onUndo={sketch.undo}
                      onRedo={sketch.redo}
                      onClear={sketch.clearAll}
                      hasInk={sketch.items.length > 0}
                      disabled={sketch.replaying}
                      onExport={exportSketch}
                      exporting={sketchExporting}
                    />
                  ),
                  active: sketch.tool !== "select",
                  onViewerTool: () => sketch.setTool("select"),
                }}
                onAnnotateClick={onAnnotateClick}
                annotateSlot={
                  pendingMarker ? (
                    <AnnotatePopover
                      marker={pendingMarker}
                      draft={annotateDraft}
                      onDraftChange={setAnnotateDraft}
                      micState={annotateMic}
                      micSupported={annotateRecorder.supported}
                      structuring={annotateStructuring}
                      saving={annotateSaving}
                      notice={annotateNotice}
                      transcript={annotateTranscript}
                      sequenceIndex={findings.length}
                      sliceIndex={annotateSliceIndex}
                      onMicStart={onAnnotateMicStart}
                      onMicStop={onAnnotateMicStop}
                      onShapeChange={(shape: MarkerShape) =>
                        setPendingMarker((m) => (m ? { ...m, shape } : m))
                      }
                      onSave={saveAnnotatedFinding}
                      onCancel={closeAnnotate}
                    />
                  ) : null
                }
              />
              ) : (
                <div className="flex h-full w-full items-center justify-center bg-imaging">
                  <span className="rounded-md bg-black/80 px-3 py-1.5 text-xs text-white ring-1 ring-white/15">
                    Loading study…
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Record bar: one primary action for the current step. */}
          <div className="shrink-0 rounded-xl border border-subtle bg-surface px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              {recording ? (
                <Button
                  variant="danger"
                  leadingIcon={<Square className="h-4 w-4" />}
                  onClick={() => {
                    void captureApi.current?.stop();
                  }}
                >
                  Finish recording
                </Button>
              ) : reviewingTake ? (
                <>
                  <Button
                    leadingIcon={<Sparkles className="h-4 w-4" />}
                    onClick={async () => {
                      if (mediaReviewPending && inlineMediaChecked && rr.reviewMedia) {
                        setSavingInlineMedia(true);
                        try {
                          await rr.reviewMedia();
                        } catch (err) {
                          toast({
                            variant: "danger",
                            title: "Couldn't save media review",
                            description: err instanceof Error ? err.message : undefined,
                          });
                          setSavingInlineMedia(false);
                          return;
                        }
                        setSavingInlineMedia(false);
                      }
                      void captureApi.current?.process();
                    }}
                    loading={processingTake || savingInlineMedia}
                    disabled={processingTake || savingInlineMedia || (mediaReviewPending && !inlineMediaChecked)}
                    title={
                      mediaReviewPending && !inlineMediaChecked
                        ? "Confirm that captured media contains no patient identifiers first."
                        : undefined
                    }
                  >
                    Process and teach case
                  </Button>
                  {mediaReviewPending && (
                    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning/5 px-2.5 py-1.5">
                      <label className="flex cursor-pointer items-center gap-2 text-xs text-primary">
                        <input
                          type="checkbox"
                          className="h-4 w-4 shrink-0 accent-accent"
                          checked={inlineMediaChecked}
                          onChange={(e) => setInlineMediaChecked(e.target.checked)}
                        />
                        No patient identifiers in captured media
                      </label>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!inlineMediaChecked || savingInlineMedia || rr.phase !== "idle"}
                        loading={savingInlineMedia}
                        onClick={async () => {
                          if (!rr.reviewMedia) return;
                          setSavingInlineMedia(true);
                          try {
                            await rr.reviewMedia();
                          } catch (err) {
                            toast({
                              variant: "danger",
                              title: "Couldn't save media review",
                              description: err instanceof Error ? err.message : undefined,
                            });
                          } finally {
                            setSavingInlineMedia(false);
                          }
                        }}
                      >
                        Confirm media review
                      </Button>
                    </div>
                  )}
                  <Button
                    variant="secondary"
                    leadingIcon={<Circle className="h-3.5 w-3.5 fill-current" />}
                    onClick={() => void beginRecording()}
                    disabled={!ready || processingTake}
                  >
                    Record again
                  </Button>
                </>
              ) : rr.phase === "replaying" ? (
                <Button
                  variant="secondary"
                  leadingIcon={<Square className="h-4 w-4" />}
                  onClick={rr.stopReplay}
                >
                  Stop replay
                </Button>
              ) : (
                <Button
                  variant={captureTab === "report" ? "secondary" : "primary"}
                  leadingIcon={<Circle className="h-3.5 w-3.5 fill-current" />}
                  onClick={() => void beginRecording()}
                  disabled={!ready || processingTake}
                >
                  Start recording
                </Button>
              )}

              <Button
                variant="secondary"
                leadingIcon={<Play className="h-4 w-4" />}
                onClick={() => rr.replay()}
                disabled={!hasTrack || rr.phase !== "idle"}
              >
                Replay
              </Button>
              <Button
                size="sm"
                variant={annotateMode && !recording ? "secondary" : "ghost"}
                onClick={() => {
                  if (recording) return;
                  if (annotateMode) {
                    closeAnnotate();
                    setAnnotateMode(false);
                    return;
                  }
                  closeAnnotate();
                  setAnnotateMode(true);
                  setCaptureTab("sequence");
                }}
                disabled={recording || rr.phase === "replaying" || processingTake}
              >
                {annotateMode ? "Done annotating" : "Click to annotate"}
              </Button>

              {hasTrack && (
                <Badge variant={rr.audio ? "success" : "neutral"} className="ml-auto">
                  {(rr.track!.durationMs / 1000).toFixed(1)}s · {rr.track!.events.length} events
                  {rr.audio ? " · voice" : " · silent"}
                </Badge>
              )}
              {mic === "denied" && <Badge variant="warning">Mic blocked</Badge>}
              {mic === "unsupported" && <Badge variant="warning">Mic unavailable</Badge>}
              {reviewingTake && processError && !processingTake && (
                <span role="alert" className="max-w-md text-xs text-danger">
                  Processing failed: {processError}
                </span>
              )}
              {!showSidePanel && captureNotice && teacherPhase === "ready" && (
                <span role="status" className="max-w-md text-xs text-success">
                  {captureNotice}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* ── Capture column: scrolls on its own beside the fixed stage. ── */}
        <div
          id="studio-side-panel"
          className={cn("flex min-w-0 flex-col gap-3.5 lg:min-h-0 lg:overflow-y-auto lg:pb-2 lg:pr-1", !showSidePanel && "hidden")}
        >
          <Tabs
            items={[
              { value: "report", label: "Report & Pin", count: reportDrafts.length || undefined },
              { value: "sequence", label: "Click path", count: findings.length },
              { value: "speak", label: "Speak once" },
              { value: "walk", label: "Walk-through" },
            ]}
            value={captureTab}
            onValueChange={(v) => setCaptureTab(v as typeof captureTab)}
          />

          {captureTab === "report" && (
            <ReportGrounder
              caseData={caseData}
              drafts={reportDrafts}
              onDraftsChange={setReportDrafts}
              armedId={armedReportId}
              onArmChange={(id) => {
                setArmedReportId(id);
                if (id) {
                  setAnnotateMode(false);
                  setPinningId(null);
                }
              }}
              rawReport={rawReport}
              onRawReportChange={setRawReport}
              caseContextNote={caseContextNote}
              onCaseContextNoteChange={setCaseContextNote}
              onJumpToSpot={(spot) => void handleJumpToSpot(spot)}
              onSaved={(updated, savedApprovedCount) => {
                latestCaseRef.current = updated;
                setCaseData(updated);
                setApprovedCount(savedApprovedCount);
                setReportDrafts(draftsFromSavedFindings(updated.findings));
              }}
              viewerReady={ready && rr.phase === "idle"}
            />
          )}

          {(captureTab !== "report" || recording || processingTake || reviewingTake) && (
          <Card padded={false} className="p-4">
            <SketchShortcutHint />

            {(captureTab === "walk" || !!editingFindingId) && <MarkerGroupChoice track={rr.track} checked={groupMarkers} onChange={setGroupMarkers} />}
            <CaptureStatus rr={rr} controls={controls} />

            {/* Hotkey hint */}
            {processingTake && (
              <div
                className="mt-3 rounded-lg border border-subtle bg-surface px-3 py-2 text-sm text-secondary"
                role="status"
                aria-live="polite"
              >
                <div className="flex items-center gap-2">
                  <Spinner size="sm" label={compileProgress?.label ?? TEACHER_PROCESSING_LABEL} />
                  <span>{compileProgress?.label ?? TEACHER_PROCESSING_LABEL}</span>
                </div>
                {compileProgress && (
                  <ol className="mt-2 flex flex-col gap-1">
                    {Array.from({ length: compileProgress.total }, (_, index) => (
                      <li
                        key={index}
                        className={
                          index < compileProgress.index
                            ? "text-xs text-success"
                            : index === compileProgress.index
                              ? "text-xs font-medium text-primary"
                              : "text-xs text-muted"
                        }
                      >
                        Step {index + 1}.{" "}
                        {index === compileProgress.index
                          ? compileProgress.label
                          : index < compileProgress.index
                            ? "Done"
                            : "Waiting"}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            )}
            {review && teacherPhase !== "recording" && <TakeReview review={review} />}
            {showSidePanel && captureNotice && teacherPhase === "ready" && (
              <p
                role="status"
                className="mt-3 rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-xs text-primary"
              >
                {captureNotice}
              </p>
            )}
            {rr.phase === "idle" && !micBlocked && !processingTake && !reviewingTake && (
              <p className="mt-3 text-xs text-muted">
                Scroll and window the study first. Start recording captures the
                microphone, viewport stills, and the viewer log — window, series,
                zoom, and pointer. Hold{" "}
                <kbd className="rounded border border-strong bg-elevated px-1.5 py-0.5 text-[10px] font-medium text-secondary">
                  Alt
                </kbd>
                {" + "}
                <kbd className="rounded border border-strong bg-elevated px-1.5 py-0.5 text-[10px] font-medium text-secondary">
                  X
                </kbd>{" "}
                to record from the keyboard.
              </p>
            )}
            {micBlocked && (
              <p className="mt-3 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-secondary">
                {mic === "unsupported"
                  ? "This browser can't record audio — you can still click to place a marker and type each finding."
                  : "Microphone access is blocked. Allow it in your browser's address bar to dictate, or type the finding after clicking."}
              </p>
            )}
            {hasTrack && rr.phase === "idle" && rr.track && (
              <div className="mt-3">
                <RecordedTakeNote
                  track={rr.track}
                  hasAudio={Boolean(rr.audio)}
                  replacesDemo={Boolean(priorDemoGuide())}
                  point={previewPoint(rr.track, pendingMarker)}
                />
              </div>
            )}
          </Card>
          )}

          {captureTab !== "report" && (
          <SequenceBoard
            findings={boardFindings}
            pending={pendingMarkers}
            activeId={focusedFindingId}
            busy={rr.phase !== "idle"}
            onSelect={(f) => void focusFinding(f)}
            onMove={move}
            onEdit={(f) => setEditTarget(f)}
            onDelete={(f) => setDeleteTarget(f)}
            onReplay={replaySaved}
            onReRecord={(f) => {
              reRecord(f);
              setCaptureTab("walk");
            }}
            pinningId={pinningId}
            onPinCompare={(f) => {
              setPinningId((cur) => {
                const next = cur === f.id ? null : f.id;
                if (next) {
                  toast({
                    title: "Pin a compare landing",
                    description:
                      "Scroll, window, or zoom to the view students should see beside this finding, then click it. Switch series when the study has another.",
                  });
                }
                return next;
              });
              setFocusedFindingId(f.id);
              setCaptureTab("sequence");
            }}
            onClearCompare={(f) => void clearCompareLanding(f.id)}
          />
          )}

          {captureTab === "sequence" && (
            <Card padded={false} className="p-4">
              <h2 className="text-sm font-semibold text-primary">Click to annotate</h2>
              <p className="mt-1.5 text-xs leading-relaxed text-muted">
                {pinningId
                  ? "Set the slice, window, and zoom for the compare pane, then click that view. A single-series study can still pin a different slice or window. The click is rejected if it matches the primary landing."
                  : "Click the lesion on the image. Dictate or type. Save lands a real marker and slice — that is the script the examiner follows. Use Speak once when you want to narrate many findings in a single take. Compare landing pins a second slice, window, or series beside it."}
              </p>
            </Card>
          )}

          <div className={captureTab === "speak" ? undefined : "hidden"}>
          <ContinuousCapture
            key={captureKey}
            caseId={caseData.caseId}
            rr={continuousRr}
            controls={controls}
            seriesInstanceUID={
              !usingSample ? activeSeries?.seriesInstanceUID : undefined
            }
            studyInstanceUID={!usingSample ? activeSeries?.studyInstanceUID : undefined}
            modality={caseData.modality}
            clinicalQuestion={caseData.clinicalHistory}
            diagnosis={caseData.primaryDiagnosis}
            studySeriesUIDs={(caseData.studyRefs ?? []).flatMap((ref) => ref.seriesInstanceUIDs ?? [])}
            study={{
              title: caseData.title,
              modality: caseData.modality,
              specialty: caseData.specialty,
              clinicalHistory: caseData.clinicalHistory,
              patientAge: caseData.patientAge,
              patientSex: caseData.patientSex,
            }}
            adoptExternalTakes={!editingFindingId}
            onCaseUpdated={(updated) => {
              latestCaseRef.current = updated;
              setCaseData(updated);
            }}
            onPhaseChange={(phase) => {
              setTeacherPhase(phase);
              if (phase === "recording") {
                setReview(null);
                setCaptureNotice(null);
              }
              if (phase !== "processing") setCompileProgress(null);
              if (phase === "ready") {
                const sessionId = rr.track?.captureSessionId;
                const latest = latestCaseRef.current;
                if (sessionId) {
                  const count = latest.findings.filter(
                    (f) => f.captureSessionId === sessionId
                  ).length;
                  setCaptureNotice(
                    `Draft findings ready — ${count} candidate${count === 1 ? "" : "s"}. Review the evidence before approval.`
                  );
                  setProcessedSessions((prev) => {
                    if (prev.has(sessionId)) return prev;
                    const next = new Set(prev);
                    next.add(sessionId);
                    return next;
                  });
                } else {
                  const count =
                    latest.liveTeachingPack?.findings.length ?? latest.findings.length;
                  setCaptureNotice(
                    count > 0
                      ? `Teaching pack ready — ${count} finding${count === 1 ? "" : "s"} ordered by clinical importance.`
                      : null
                  );
                }
                setCaptureTab("sequence");
                setCaptureKey((k) => k + 1);
              }
            }}
            onProgress={setCompileProgress}
            onProcessError={setProcessError}
            onReview={setReview}
            onApi={onCaptureApi}
          />
          </div>

          {captureTab === "walk" && (
          <Card padded={false} className="p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-primary">
                {editingFindingId ? (
                  <>
                    <RotateCcw className="h-4 w-4 text-accent" aria-hidden="true" />
                    Re-recording finding
                  </>
                ) : (
                  <>
                    <Mic className="h-4 w-4 text-accent" aria-hidden="true" />
                    Walk-through capture
                  </>
                )}
              </h2>
              {(hasTrack || draft.label || editingFindingId) && (
                <Button size="sm" variant="ghost" onClick={resetCapture}>
                  Clear
                </Button>
              )}
            </div>

            <p className="mb-3 text-xs text-muted">
              Prefer{" "}
              <span className="font-medium text-secondary">click → dictate</span> on
              the image. Use this panel when you recorded an Alt+X walk-through and
              want to attach structured text to it.
            </p>

            {notice && (
              <p className="mb-3 rounded-lg border border-subtle bg-surface px-3 py-2 text-xs text-secondary">
                {notice}
              </p>
            )}

            <div className="flex flex-col gap-3">
              <Field label="Label" required>
                {(p) => (
                  <Input
                    {...p}
                    placeholder="Short finding name (e.g. ACL tear)"
                    value={draft.label}
                    maxLength={LIMITS.label}
                    onChange={(e) => setDraft((d) => ({ ...d, label: e.target.value }))}
                  />
                )}
              </Field>
              <LandmarkField
                value={draft.landmark ?? ""}
                onChange={(landmark) => setDraft((d) => ({ ...d, landmark }))}
              />
              <Field label="Description">
                {(p) => (
                  <Textarea
                    {...p}
                    rows={3}
                    placeholder="One or two sentences describing the finding…"
                    value={draft.description}
                    maxLength={LIMITS.description}
                    onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                  />
                )}
              </Field>

              <TeachingPoints
                points={draft.teachingPoints}
                onChange={(teachingPoints) => setDraft((d) => ({ ...d, teachingPoints }))}
              />

              {structuring && (
                <div className="flex items-center gap-2.5 rounded-lg border border-subtle bg-surface px-3 py-2 text-xs text-secondary">
                  <Spinner size="sm" />
                  {COMPILING_FROM_RECORDING}
                </div>
              )}

              <Button
                variant="secondary"
                leadingIcon={<Sparkles className="h-4 w-4" />}
                onClick={() => void structureFromRecording()}
                loading={structuring}
                disabled={!rr.audio || rr.phase !== "idle"}
              >
                Structure this take
              </Button>

              <Button
                onClick={saveFinding}
                loading={savingFinding}
                disabled={!canSaveDraft}
                leadingIcon={<Plus className="h-4 w-4" />}
              >
                {editingFindingId ? "Save re-recording" : "Add walk-through to sequence"}
              </Button>
              {!canSaveDraft && (
                <p className="text-center text-[11px] text-muted">
                  Click the image to annotate, or record a walk-through and add a label.
                </p>
              )}
            </div>
          </Card>
          )}

          {/* Review & publish summary */}
          <Card padded={false} className="p-4">
            <h2 className="text-sm font-semibold text-primary">Review &amp; publish</h2>
            <p className="mt-1 text-xs text-muted">
              {published
                ? `${approvedCount} of ${findings.length} findings approved and published.`
                : readiness.ready && approvedCount === findings.length && findings.length > 0
                  ? `${approvedCount} of ${findings.length} findings approved. Ready to publish from the header.`
                  : findings.length === 0 && pendingMarkers.length > 0
                    ? `Finish the take and save to turn ${pendingMarkers.length === 1 ? "marker 1" : `${pendingMarkers.length} markers`} into ${pendingMarkers.length === 1 ? "a finding" : "findings"}.`
                    : findings.length > 0 && approvedCount !== findings.length
                      ? `Approve ${findings.length - approvedCount} remaining finding${findings.length - approvedCount === 1 ? "" : "s"} below before publishing.`
                      : readiness.blockers[0]}
            </p>
          </Card>
          {findings.length > 0 && <FindingReviewPanel onDirtyChange={onReviewDirty} caseData={caseData} viewer={controls} ready={ready && rr.phase === "idle"} onChanged={setCaseData} onApprovedCount={setApprovedCount} />}
        </div>
      </div>


      {/* Edit-text dialog */}
      <EditFindingDialog
        finding={editTarget}
        onClose={() => setEditTarget(null)}
        onSave={saveEdit}
      />

      {/* Delete confirm */}
      <Modal
        open={!!deleteTarget}
        onClose={() => !deleting && setDeleteTarget(null)}
        title="Delete this finding?"
        description="This removes the finding and its recording from the teaching sequence."
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)} disabled={deleting}>
              Cancel
            </Button>
            <Button variant="danger" onClick={confirmDelete} loading={deleting}>
              Delete finding
            </Button>
          </>
        }
      >
        {deleteTarget && (
          <p>
            <span className="font-medium text-primary">{deleteTarget.label}</span>
            {deleteTarget.description ? ` — ${deleteTarget.description}` : ""}
          </p>
        )}
      </Modal>
    </div>
  );
}

// ───────────────────────────────────────────────────────────────────────────

function TeachingPoints({
  points,
  onChange,
}: {
  points: string[];
  onChange: (points: string[]) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-secondary">Teaching points</span>
        <Button
          size="sm"
          variant="ghost"
          disabled={points.length >= LIMITS.teachingPoints}
          onClick={() => onChange([...points, ""])}
        >
          Add point
        </Button>
      </div>
      {points.length === 0 ? (
        <p className="rounded-lg border border-dashed border-strong px-3 py-2 text-xs text-muted">
          No teaching points yet.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {points.map((pt, i) => (
            <li key={i} className="flex items-center gap-2">
              <Input
                className="h-9 text-sm"
                placeholder="Teaching point…"
                aria-label={`Teaching point ${i + 1}`}
                value={pt}
                maxLength={LIMITS.teachingPoint}
                onChange={(e) =>
                  onChange(points.map((p, idx) => (idx === i ? e.target.value : p)))
                }
              />
              <IconButton
                size="sm"
                variant="danger"
                aria-label={`Remove teaching point ${i + 1}`}
                onClick={() => onChange(points.filter((_, idx) => idx !== i))}
              >
                <X className="h-3.5 w-3.5" />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function EditFindingDialog({
  finding,
  onClose,
  onSave,
}: {
  finding: Finding | null;
  onClose: () => void;
  onSave: (patch: Partial<Finding>) => Promise<void>;
}) {
  const [draft, setDraft] = useState<StructuredFinding>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (finding) {
      setDraft({
        label: finding.label,
        description: finding.description,
        teachingPoints: [...finding.teachingPoints],
        landmark: finding.landmark ?? "",
      });
    }
  }, [finding]);

  async function commit() {
    if (!draft.label.trim() || saving) return;
    setSaving(true);
    try {
      await onSave({
        label: draft.label.trim(),
        description: draft.description.trim(),
        teachingPoints: draft.teachingPoints.map((p) => p.trim()).filter(Boolean),
        landmark: draft.landmark?.trim() || "",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={!!finding}
      onClose={() => !saving && onClose()}
      title="Edit finding text"
      description="Refine the structured output. The recording is kept."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={commit} loading={saving} disabled={!draft.label.trim()}>
            Save changes
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label="Label" required>
          {(p) => (
            <Input
              {...p}
              value={draft.label}
              maxLength={LIMITS.label}
              onChange={(e) => setDraft((d) => ({ ...d, label: e.target.value }))}
            />
          )}
        </Field>
        <LandmarkField
          value={draft.landmark ?? ""}
          onChange={(landmark) => setDraft((d) => ({ ...d, landmark }))}
        />
        <Field label="Description">
          {(p) => (
            <Textarea
              {...p}
              rows={3}
              value={draft.description}
              maxLength={LIMITS.description}
              onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
            />
          )}
        </Field>
        <TeachingPoints
          points={draft.teachingPoints}
          onChange={(teachingPoints) => setDraft((d) => ({ ...d, teachingPoints }))}
        />
      </div>
    </Modal>
  );
}
