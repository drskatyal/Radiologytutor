import type { CaptureManifest, JournalEntry, ViewerSnapshot } from "./journal/types";
// Core data model for FlowRad Learn.
//
// Two layers coexist here:
//
//  1. The VIEWER-STATE layer (Pacsbin 2.0 encoded `state` blobs, keyframes,
//     normalized markers). This is what the student/author UI and the playback
//     driver consume today and MUST stay stable.
//
//  2. The SaaS DATA layer (Org → Patient → Study → Series → Case → Finding),
//     per CLAUDE.md §4a. Everything is scoped by `orgId` (multi-tenant). DICOM
//     identity is always UIDs; Orthanc ids are internal only.
//
// Pacsbin 2.0 (Vue + Cornerstone3D) encodes the whole viewer as ONE object
// serialized into the `state` query param as gzip(JSON) -> base64url. We can't
// read it back out of the cross-origin iframe, so the tutor pastes a Pacsbin
// URL and we keep its `state` blob verbatim (lossless, no re-encoding needed to
// replay). We decode it server-side only when the AI needs to know what's shown.

import type { LiveTeachingPack } from "./liveTeachingPack";

export type MarkerShape = "circle" | "arrow";

/** One viewport tile inside Pacsbin's decoded state (for inspection / AI).
 * Covers both "stack" (2D slice) and "volume" (MPR/3D) viewports. */
export interface PacsbinViewport {
  type: string; // "stack" | "volume"
  studyId?: string;
  seriesId?: string;
  instanceId?: string; // displayed slice (stack viewports only)
  focalPoint?: number[];
  viewUp?: number[];
  viewPlaneNormal?: number[];
  ww?: number;
  wc?: number;
  zoom?: number;
  pan?: number[];
  invert?: boolean;
  rotation?: number;
  flipH?: boolean;
  flipV?: boolean;
  // Volume / MPR viewports:
  slabThickness?: number;
  blendMode?: number; // 0 composite, MIP/MinIP/Average etc.
}

/** Pacsbin 2.0 decoded viewer state. */
export interface ViewerState {
  viewMode: string; // "grid" | "crosshairs" | "volume"
  layout: number[]; // [rows, cols]
  viewports: PacsbinViewport[];
}

export interface Marker {
  /** clickX / overlayWidth, in [0,1]. */
  x_pct: number;
  /** clickY / overlayHeight, in [0,1]. */
  y_pct: number;
  shape: MarkerShape;
}

/**
 * Authored measurement attached to a finding (Length / Ellipse HU / Probe).
 * Handles are overlay [0,1]; numeric stats come from Cornerstone cachedStats
 * at save time (mm when PixelSpacing exists, HU for CT ROI/probe).
 */
export type FindingMeasurementKind =
  | "length"
  | "ellipse"
  | "probe"
  | "bidirectional"
  | "arrow"
  | "angle";

export interface FindingMeasurement {
  resolvedAnchor?: import("./anchors/resolve").ResolvedAnchor;
  frameNumber?: number;
  id: string;
  kind: FindingMeasurementKind;
  /** Overlay handles in [0,1] (tool-specific point count). */
  handles: Array<[number, number]>;
  label?: string;
  /** Caliper length (Length / Bidirectional long axis), mm when spaced. */
  lengthMm?: number;
  majorMm?: number;
  minorMm?: number;
  areaMm2?: number;
  /** ROI / probe Hounsfield (or modality unit). */
  meanHu?: number;
  maxHu?: number;
  minHu?: number;
  stdHu?: number;
  unit?: string;
  sopInstanceUID?: string;
  sliceIndex?: number;
}

/**
 * One concrete landing of a finding on pixels. A single logical Finding can
 * have several anchors (axial + coronal, or current CT + prior MRI). The
 * student tutor drives the matching series/slice and points the laser at
 * `marker`. Side-by-side compare uses `viewportRole`.
 */
export interface FindingAnchor {
  frameNumber?: number;
  studyInstanceUID?: string;
  seriesInstanceUID?: string;
  /** Exact SOP when known (preferred over sliceIndex for prefetch). */
  sopInstanceUID?: string;
  /** 0-based stack index within the series (Cornerstone imageId index). */
  sliceIndex?: number;
  /** Present when the log sampled a pointer. A compare pane can land without one. */
  marker?: Marker;
  /**
   * Display VOI at the moment this landing was authored (DICOM WW/WC semantics).
   * Required so students in bone window still see a lung-window nodule when the
   * tutor drives to this finding — we ease to these values, never snap.
   */
  windowWidth?: number;
  windowCenter?: number;
  /** Parallel-scale zoom at pin time (1 = fit). Absent = leave the pane's camera. */
  zoom?: number;
  /** Pan in viewport CSS pixels at pin time. */
  pan?: [number, number];
  /** Hanging layout active when this spot was pinned (e.g. "1x1", "1x2", "2x2"). */
  layout?: string;
  /** Focused viewport pane index (0-based) at pin time. */
  activePane?: number;
  /** Optional short label for this specific spot (e.g. "Arterial phase"). */
  note?: string;
  /** Which pane in a multi-viewport layout (Phase 2). */
  viewportRole?: "primary" | "secondary" | "compare";
  /** Chronology role when the case spans studies. */
  studyRole?: "current" | "prior" | "baseline" | "followup";
}

export type FindingRole = "key" | "secondary" | "incidental" | "pertinent_negative";

/**
 * One continuous authoring take: the radiologist speaks once while scrolling /
 * windowing / clicking. Viewer events + voice share one clock. Gemini later
 * segments this into multiple Findings (see StructuredSessionFinding).
 */
export interface CaptureSession {
  extractionJobs?: import("./extract/types").ExtractionJob[];
  markerDecisions?: import("./anchors/reconcile").MarkerDecision[];
  /** Server-bound Files API result for this completed, PHI-reviewed manifest. */
  geminiVideo?: { uri: string; mimeType: string };
  /** Durable capture state; older sessions have no journal. */
  manifest?: CaptureManifest;
  journal?: JournalEntry[];
  audioOffsetMs?: number;
  videoOffsetMs?: number;
  id: string;
  durationMs: number;
  track: RecordedTrack;
  /** Durable narration URL (same seam as finding.track.audioUrl). */
  audioUrl?: string;
  /** Full session transcript (for author review + tutor grounding). */
  transcript?: string;
  createdAt: string;
}

/**
 * One recorded moment in a finding's dynamic flow. `state` is Pacsbin's
 * encoded `state` blob captured at that moment; `t` is ms from the start of
 * the recording. Because setting `state` reloads the cross-origin iframe,
 * playback SNAPS between keyframes (smooth in-iframe scrubbing isn't possible
 * with Pacsbin; that needs a self-hosted Cornerstone3D viewer later).
 */
export interface Keyframe {
  t: number;
  state: string;
  marker?: Marker;
}

// ============================================================================
// Record capture — the self-hosted (Cornerstone) model.
//
// While the teacher records we capture an ORDERED, timestamped log of viewer
// state (scroll/window/zoom/pan/annotation/cursor) plus optional narration.
// The dense log arms the tutor (reading digest) and author QA replay.
// Learners follow a cleaned TeachingGuide built from this log — not the mic tape.
// ============================================================================

/**
 * A measurement or markup stroke in normalized overlay space.
 * `from`/`to` stay required so older arrow/circle replays keep working.
 * `tool` + `handles` carry Length / ROI / Arrow / Probe / Angle when the
 * stroke came from a Cornerstone tool.
 */
export interface RecordedAnnotation {
  /** Captured from the matching rendered SOP/frame, not the delayed live camera. */
  imageEvidence?: import("./journal/viewer").ImagePointEvidence & { imagePoints: import("./anchors/geometry").ImagePoint[] };
  shape: MarkerShape;
  /** Normalized [0,1]. First handle (or the only point for a probe). */
  from: [number, number];
  /** Normalized [0,1]. Last handle. */
  to: [number, number];
  /** Cornerstone tool name: Length, EllipticalROI, RectangleROI, Probe, ArrowAnnotate, Angle. */
  tool?: string;
  /** Every handle in normalized [0,1], in tool order. */
  handles?: Array<[number, number]>;
  /** Stack index the stroke was drawn on. */
  sliceIndex?: number;
  annotationUID?: string;
  label?: string;
  lengthMm?: number;
  meanHu?: number;
  maxHu?: number;
  minHu?: number;
  stdHu?: number;
  areaMm2?: number;
  unit?: string;
}

// ============================================================================
// Teacher sketch layer (Recording Studio).
//
// Pen / arrow / ellipse / text strokes and numbered finding markers drawn on
// the DICOM image while narrating. Every point is anchored in IMAGE space:
// the SOP (+ frame) it was drawn on, its stack index, the pixel column/row,
// the legacy 0–1 fractions, and patient millimetres when the image plane is
// known. Strokes ride the same recorder clock as scroll/window events, so
// replay, the Gemini compile and the AI sketch tool all read one timeline.
// ============================================================================

export type TeacherSketchKind = "pen" | "arrow" | "ellipse" | "text" | "marker";

/** Which image a sketch item lives on. UIDs are DICOM identity, never Orthanc ids. */
export interface SketchImageRef {
  studyInstanceUID?: string;
  seriesInstanceUID?: string;
  sopInstanceUID?: string;
  /** Referenced SOP Class (for DICOM export). */
  sopClassUID?: string;
  /** 1-based frame number inside a multi-frame instance. Absent for single-frame. */
  frameNumber?: number;
  /** 0-based stack index (Cornerstone imageId index). Always present. */
  sliceIndex: number;
  /** Pixel grid of the image the stroke was drawn on. */
  columns?: number;
  rows?: number;
  /** Frame of Reference for SCOORD3D export. */
  frameOfReferenceUID?: string;
  /**
   * DICOM Image Plane of that image (IPP, row/column cosines, PixelSpacing as
   * [row, column] mm). Lets export place any pixel in patient mm.
   */
  plane?: {
    imagePositionPatient: [number, number, number];
    rowCosines: [number, number, number];
    columnCosines: [number, number, number];
    pixelSpacing: [number, number];
  };
}

/**
 * One anchored point. `x_pct`/`y_pct` are the back-compat image fractions
 * (`col = x_pct × (columns − 1)`). `col`/`row` are continuous pixel-index
 * coordinates (pixel centre = integer). `mm` is DICOM patient LPS.
 */
export interface SketchImagePoint {
  x_pct: number;
  y_pct: number;
  col?: number;
  row?: number;
  mm?: [number, number, number];
  /** ms since the stroke began — drives progressive replay of the pen. */
  dt?: number;
}

export interface TeacherSketchItem {
  id: string;
  kind: TeacherSketchKind;
  image: SketchImageRef;
  /**
   * pen: the path · arrow: [tail, tip] · ellipse: two opposite corners of the
   * bounding box · text / marker: [anchor].
   */
  points: SketchImagePoint[];
  /** Text body, or the marker's label. */
  text?: string;
  /** Marker number shown in the badge (1-based, per take). */
  number?: number;
  /** How long the gesture took; replay draws it back over this time. */
  drawMs?: number;
}

/** Edits to the sketch layer. Append-only on the timeline; undo is an inverse op. */
export type TeacherSketchOp =
  | { op: "add"; item: TeacherSketchItem }
  | { op: "remove"; id: string }
  | { op: "label"; id: string; text: string }
  /** Replace everything (take start snapshot, clear-all). */
  | { op: "reset"; items: TeacherSketchItem[] };

/** A single timestamped viewer state change (`t` = ms from record start). */
export type RecordedEvent =
  | { t: number; type: "slice"; index: number }
  | { t: number; type: "voi"; ww: number; wc: number }
  | { t: number; type: "camera"; zoom: number; pan: [number, number] }
  | { t: number; type: "invert"; value: boolean }
  | { t: number; type: "cursor"; x: number; y: number } // normalized [0,1]
  // Which series the viewport showed at this moment (multi-series cases). On
  // replay the navigator + stack switch to it. Absent in older single-series
  // recordings — they simply never emit it and stay on their one series.
  | { t: number; type: "series"; seriesInstanceUID: string }
  | ({ t: number; type: "annotation" } & RecordedAnnotation)
  /** Teacher sketch / marker edit (Recording Studio). Older tracks never emit it. */
  | ({ t: number; type: "sketch" } & TeacherSketchOp)
  /**
   * Compare pane at this instant. `open: false` closes it. Slice, window,
   * series, and pointer are whatever the teacher had on that pane — never
   * filled in later by the model.
   */
  | {
      t: number;
      type: "compare";
      open: boolean;
      seriesInstanceUID?: string;
      sliceIndex?: number;
      ww?: number;
      wc?: number;
      /** Normalized [0,1] pointer on the compare pane, when one was sampled. */
      x?: number;
      y?: number;
    };

/** Event shape before the recorder stamps it with a timestamp. */
export type ViewerEvent =
  | { type: "slice"; index: number }
  | { type: "voi"; ww: number; wc: number }
  | { type: "camera"; zoom: number; pan: [number, number] }
  | { type: "invert"; value: boolean }
  | { type: "cursor"; x: number; y: number }
  | { type: "series"; seriesInstanceUID: string }
  | ({ type: "annotation" } & RecordedAnnotation)
  | ({ type: "sketch" } & TeacherSketchOp)
  | {
      type: "compare";
      open: boolean;
      seriesInstanceUID?: string;
      sliceIndex?: number;
      ww?: number;
      wc?: number;
      x?: number;
      y?: number;
    };

/** One viewer move inside a cleaned teach script. */
export type TeachViewerAction =
  | { type: "scroll"; sliceIndex: number; seriesInstanceUID?: string }
  | { type: "window"; ww: number; wc: number }
  | { type: "zoom"; zoom: number; pan: [number, number] }
  | { type: "invert"; value: boolean }
  | { type: "point"; x: number; y: number }
  | { type: "pause"; ms: number }
  | ({ type: "annotate" } & RecordedAnnotation);

/**
 * Pedagogical role of a teach beat. The student hears these in order:
 * orient → search → lean-in → commit → pearl. Absent on guides saved
 * before this field existed.
 */
export type TeachAct = "orient" | "search" | "lean-in" | "commit" | "pearl";

/** One beat of a teach script: viewer moves plus an optional spoken line. */
export interface TeachBeat {
  /** ms on the finding's track clock. */
  t: number;
  actions: TeachViewerAction[];
  /** Spoken line that plays with these actions. */
  say?: string;
  /** Which attending act this beat is. Pearl names the finding; earlier acts do not. */
  act?: TeachAct;
  /**
   * Pause for a text check-in before this beat's reveal. When no beat sets
   * this, the commit act is the decision. Options are words, not coordinates.
   */
  decision?: boolean;
}

/**
 * A slice of the teacher's speech on the track clock.
 * `estimated` times come from the transcription model listening to the take.
 * `proportional` times split the verbatim transcript by word count — a
 * constant-speech-rate assumption, not a forced aligner. Pauses are not detected.
 */
export interface NarrationSpan {
  tStartMs: number;
  tEndMs: number;
  text: string;
}

/**
 * Ordered teach script a consultant would walk: where to scroll, which
 * window, when to zoom, where to hold, what to point at, what to measure,
 * and the line to say with that move. Built from a RecordedTrack plus the
 * structured narration. The student session performs it on the teacher's
 * clock — not the dense event tape and not the microphone audio.
 */
export interface TeachingGuide {
  durationMs: number;
  /** Viewport to prime before the first beat. */
  start: { sliceIndex: number; ww?: number; wc?: number; snapshot?: ViewerSnapshot;
    studyInstanceUID?: string; seriesInstanceUID?: string; sopInstanceUID?: string; frameNumber?: number;
    zoom?: number; pan?: [number, number]; invert?: boolean; rotation?: number; flipH?: boolean; flipV?: boolean; layout?: string };
  journal?: JournalEntry[];
  captureSessionId?: string;
  mediaManifest?: CaptureManifest;
  /** First sample relative to this track. Negative for a child using untrimmed parent audio. */
  audioOffsetMs?: number;
  videoOffsetMs?: number;
  beats: TeachBeat[];
  /**
   * Set when this script was rebuilt from a `voice: "notes"` track.
   * Orient names the stored slice (spoken as that index plus one). Playback
   * lands the orient scroll with that sentence.
   */
  voice?: "notes";
}

/** One finding's recorded demonstration: ordered events + optional narration.
 * The dense log arms the tutor and author QA replay. Learners follow
 * `TeachingGuide`, not this tape and not the teacher's microphone. */
export interface RecordedTrack {
  durationMs: number;
  /** The starting viewer state (slice index + W/L) so replay can prime it. */
  start: { sliceIndex: number; ww?: number; wc?: number; snapshot?: ViewerSnapshot;
    studyInstanceUID?: string; seriesInstanceUID?: string; sopInstanceUID?: string; frameNumber?: number;
    zoom?: number; pan?: [number, number]; invert?: boolean; rotation?: number; flipH?: boolean; flipV?: boolean; layout?: string };
  journal?: JournalEntry[];
  captureSessionId?: string;
  mediaManifest?: CaptureManifest;
  /** First sample relative to this track. Negative for a child using untrimmed parent audio. */
  audioOffsetMs?: number;
  videoOffsetMs?: number;
  events: RecordedEvent[];
  /** URL/key of the teacher's narration audio (their real voice). Learners do not play this. */
  audioUrl?: string;
  /**
   * Transcript slices on this track's clock. The teach script reads them when
   * it rebuilds; the dense events are not themselves the spoken lines.
   */
  narration?: NarrationSpan[];
  /**
   * `notes` means Teach speaks the author's notes instead of the look-cue
   * script. Click-to-annotate sets it on a synthetic landing. Speak-once sets
   * it on the captured viewer track when the microphone produced no usable
   * audio. Say lines come from the label, description, teaching points, and
   * the landed slice, window, zoom, and marker. The spoken slice is 1-based,
   * matching Studio. A real microphone take leaves this unset.
   */
  voice?: "notes";
}

export interface FindingAnchorSnapshot {
  studyUID: string; seriesUID: string; sopUID: string; frame: number;
  imagePoint?: { x: number; y: number };
  view: { ww?: number; wc?: number; zoom?: number; pan?: [number, number]; rotation?: number; invert?: boolean; flipH?: boolean; flipV?: boolean };
}
export interface SeriesInventory {
  studyUID: string; seriesUID: string; orderingAlgorithmVersion: string;
  instances: Array<{ sopUID: string; frames: number; geometryHash?: string }>;
}
export interface FindingVersion {
  findingId: string; version: number; contentHash: string; content: FindingContent;
  anchor?: FindingAnchorSnapshot; evidence: Array<{ tStart: number | null; tEnd: number | null; journalSeq: number[]; estimated?: boolean }>;
  createdBy: string; createdAt: string; parentVersion: number | null;
  sourceKey?: string;
}
export interface FindingApproval {
  findingId: string; version: number; contentHash: string; approvedBy: string; approvedAt: string; revokedAt?: string;
}
export type FindingContent = Omit<Finding, "id" | "order" | "sliceIndex" | "status" | "currentVersion" | "approvedVersion" | "anchorStatus">;

export interface Finding {
  expertReview?: { sourceVersion: number; sourceHash: string; userId: string; at: string; kind: "rebind" | "edit"; resolvedIssues: string[]; reason: string };
  extraction?: { jobId: string; proposalIndexes: number[]; dictatedOrVisual: import("./extract/schema").ExtractProposal["dictatedOrVisual"]; confidence: number | null; issues: string[]; modelMetadata: import("./geminiMetadata").GeminiRequestMetadata };
  resolvedAnchor?: import("./anchors/resolve").ResolvedAnchor;
  groupedAnchors?: import("./anchors/resolve").ResolvedAnchor[];
  markerReconciliation?: import("./anchors/reconcile").MarkerAssignment["reconciliation"];
  status?: "draft" | "needs_review" | "approved" | "superseded";
  currentVersion?: number;
  approvedVersion?: number;
  anchorStatus?: "resolved" | "unresolved" | "legacy_index";
  anchor?: FindingAnchorSnapshot;
  annotations?: unknown[];
  evidence?: FindingVersion["evidence"];
  phiReview?: { pixels: boolean; audio: boolean; screen: boolean };
  provenance?: { instanceSetFingerprint: string; orderingAlgorithmVersion: string; modelId: string; promptVersion: string };
  markerId?: string;
  segmentId?: string;
  /** Exact frame (one-based) and image-pixel point, when explicitly recorded. */
  frameNumber?: number;
  imagePoint?: { x: number; y: number };
  id: string;
  label: string;
  description: string;
  teachingPoints: string[];
  /** Pacsbin encoded `state` for the primary/poster view (first keyframe). */
  state: string;
  marker: Marker;
  /** Recorded dynamic flow (snap between these). Absent for a single view. */
  keyframes?: Keyframe[];
  /** Self-hosted record/replay: ordered state-change log + narration audio. */
  track?: RecordedTrack;
  /**
   * Cleaned teach script derived from `track` (scroll → window → zoom → point
   * → draw, with narration beats). The student session plays this live.
   * Optional so older findings still load; rebuilt from `track` when absent.
   */
  teachingGuide?: TeachingGuide;
  durationMs?: number;
  /** Default guided-tour sequence (search-pattern order). */
  order: number;

  // --- SaaS layer (optional; present once a finding is tied to DICOM) -------
  /** Which study/series this finding is anchored to (drives prefetch). */
  studyInstanceUID?: string;
  seriesInstanceUID?: string;
  /** Ordered SOP Instance UIDs this finding's flow walks through (prefetch). */
  sopInstanceUIDs?: string[];
  /** Exact SOP for the primary landing (when known). */
  sopInstanceUID?: string;
  /**
   * 0-based Cornerstone image index for the primary landing.
   * Studio labels and notes Teach speech show this plus one (`displaySliceNumber`).
   * Scroll actions keep this stored index.
   */
  sliceIndex?: number;
  /**
   * Anatomical level to say if the learner is off this finding's slice
   * (e.g. "carina"). Not the diagnosis — the tour withholds `label` until
   * the pearl. Optional; older findings omit it.
   */
  landmark?: string;
  /**
   * Window width / center (VOI) at authoring time — same semantics as DICOM
   * Window Center/Width (0028,1050)/(0028,1051). Applied with an eased tween
   * when revealing this finding so the lesion remains visible regardless of
   * the student's current preset.
   */
  windowWidth?: number;
  windowCenter?: number;
  /**
   * Length / ellipse HU / probe measurements the teacher drew on this finding.
   * Captured from Cornerstone annotation tools at save — not stored in DICOM.
   */
  measurements?: FindingMeasurement[];
  /**
   * All landings for this finding (multi-series / multi-study). When absent,
   * the primary marker + seriesInstanceUID fields above are the sole anchor.
   */
  anchors?: FindingAnchor[];
  /** Continuous-capture provenance (session id + time range on the take). */
  captureSessionId?: string;
  tStartMs?: number;
  tEndMs?: number;
  /**
   * Gold structured-report sentence for this finding. Report grading uses it
   * instead of the teaching script. Optional; older findings omit it.
   */
  reportGold?: string;
  /**
   * Short phrases the report must include for this finding, copied from the
   * authored gold. The grader may not add findings beyond this list.
   */
  reportMustMention?: string[];
  /** Pedagogical role when authored from a radiology report. */
  role?: FindingRole;
  /** Extra spoken or typed teaching context attached to this finding by the radiologist. */
  authorContext?: string;
}

export interface CaseData {
  findingVersions?: FindingVersion[];
  findingApprovals?: FindingApproval[];
  findingRevalidations?: Array<{ findingId: string; version: number; contentHash: string; inventoryOrderHash: string; checkedAt: string; reason: "order_revalidated" }>;

  caseId: string;
  title: string;
  modality: string;
  /** Base Pacsbin viewer URL, e.g. https://pacsbin.com/viewer/case/<shortId>. */
  pacsbinBaseUrl: string;
  findings: Finding[];

  // --- SaaS layer (optional; back-compat — older seed cases omit these) -----
  /** Tenant that owns this case. Defaults to DEFAULT_ORG_ID when absent. */
  orgId?: string;
  /** Patient whose studies this case teaches from (chronology/comparison). */
  patientId?: string;
  status?: CaseStatus;
  specialty?: string;
  /** Studies/series this case draws on — supports prior vs current. */
  studyRefs?: CaseStudyRef[];

  // --- Library taxonomy (optional; back-compat — older seed cases omit these) -
  /** Learner-facing difficulty tier for the catalog. */
  difficulty?: Difficulty;
  /** Anatomical / body-system taxonomy for filtering the catalog. */
  system?: BodySystem;
  /** Free-form teaching tags (e.g. "fracture", "PE", "incidentaloma"). */
  tags?: string[];
  /** The Author who authored this case (attribution in the catalog). */
  authorId?: string;

  // --- Exam-grade teaching details (optional; back-compat) ------------------
  // A radiology educator (FRCR/RANZCR/ACR) authors a case the way they teach it:
  // a clinical stem, the diagnosis + a ranked differential, pedagogy (level +
  // objectives) and a discussion with references. All optional so older seed
  // cases keep validating (the `normalizeCase` discipline, §6).

  /** Presenting clinical history / stem shown before the read. */
  clinicalHistory?: string;
  /** Patient age as a teaching label (e.g. "54", "6 months") — non-PHI. */
  patientAge?: string;
  /** Patient sex (canonical PATIENT_SEXES). */
  patientSex?: PatientSex;
  /** Imaging technique / protocol / sequence (e.g. "Portal-venous CT abdomen"). */
  technique?: string;
  /** The teaching diagnosis (the "answer"). */
  primaryDiagnosis?: string;
  /** Ranked differential diagnoses (most → least likely). */
  differentials?: string[];
  /** Intended learner level (canonical TARGET_LEVELS). */
  targetLevel?: TargetLevel;
  /** What the learner should be able to do after this case. */
  learningObjectives?: string[];
  /** Long-form teaching discussion (pathophysiology, pitfalls, management). */
  discussion?: string;
  /** Citations / further reading (free-form lines or URLs). */
  references?: string[];
  /** Source radiology report text used to seed and ground findings manually. */
  rawReport?: string;
  /** Case-level spoken or typed context (search pattern, vignette, key takeaway). */
  caseContextNote?: string;

  /**
   * Continuous authoring takes for this case (optional). Findings may point
   * back via `captureSessionId` + `tStartMs`/`tEndMs`.
   */
  captureSessions?: CaptureSession[];
  /** Author-only diagnostics; never a source of approval or exam hints. */
  replayRuns?: import("./replay/types").ReplayRun[];

  /**
   * What Gemini Live teaches from. Prose comes from compile; drive anchors are
   * rebuilt from findings whenever the case is read. Optional on older cases.
   */
  liveTeachingPack?: LiveTeachingPack;

  createdAt?: string;
  updatedAt?: string;
}

/** Strict shape returned by the Gemini authoring call (text fields only). */
export interface StructuredFinding {
  /** Observed by the adapter, never accepted from generated JSON. */
  modelMetadata?: import("./geminiMetadata").GeminiRequestMetadata;
  label: string;
  description: string;
  teachingPoints: string[];
  /**
   * Anatomical level the tour may name before the diagnosis (no article),
   * e.g. "carina". Optional. The learner hint withholds the finding label.
   */
  landmark?: string;
}

/**
 * One finding carved out of a continuous capture session. Includes the time
 * range on the session clock so we can slice the recorded track / audio later.
 */
export interface StructuredSessionFinding extends StructuredFinding {
  evidence?: FindingVersion["evidence"];
  anchorStatus?: Finding["anchorStatus"];
  markerId?: string;
  /** ms from session start — inclusive. */
  tStartMs: number;
  /** ms from session start — exclusive/end. */
  tEndMs: number;
  /** Suggested marker from nearest cursor sample in-range (may be absent). */
  suggestedMarker?: Marker;
  suggestedSliceIndex?: number;
  /**
   * Flash prose for the Live teaching pack. Coordinates are not accepted here —
   * drive anchors are filled from the recorded track and the saved finding.
   */
  whatToNotice?: string;
  pearl?: string;
  mimics?: string[];
  /** 1 = most urgent. The pack sorts findings by this. */
  clinicalImportance?: number;
  whyClinicallyFirst?: string;
  reportLine?: string;
  /**
   * Cleaned teach script for this segment's slice of the track. Preview only —
   * mergeCapture rebuilds it onto the Finding at save time.
   */
  teachingGuide?: TeachingGuide;
}

/** Full continuous-session structure response. */
export interface StructuredSession {
  modelMetadata?: import("./geminiMetadata").GeminiRequestMetadata;
  transcript: string;
  findings: StructuredSessionFinding[];
  /**
   * Flash prose plus drive anchors from the viewer log. Provisional finding
   * ids (`seg_N`) until the take is saved. Live loads the saved pack, not this
   * preview, and never receives the recording.
   */
  liveTeachingPack?: LiveTeachingPack;
}

// ============================================================================
// SaaS entity hierarchy (CLAUDE.md §4a):  Org → Patient → Study → Case → Finding
//
// All of these are persisted via lib/cases.ts and scoped by `orgId`. Auth is a
// seam now (single demo org), but every entity carries its tenant so we never
// have to refactor when real auth lands.
// ============================================================================

export type UserRole = "admin" | "author" | "student";

/** Platform-wide role (above any org). Super-admin only. */
export type PlatformRole = "super_admin";

/** Per-org membership role (ARCHITECTURE § identity). */
export type MembershipRole = "owner" | "admin" | "author" | "student";

export type CaseStatus = "draft" | "published";

// ----------------------------------------------------------------------------
// Library taxonomy (CLAUDE.md §2 — the catalog turns a pile of cases into a
// teaching LIBRARY). Difficulty + body system drive the filterable catalog.
// ----------------------------------------------------------------------------

export type Difficulty = "beginner" | "intermediate" | "advanced";

/** Patient sex as a non-PHI teaching label. */
export type PatientSex = "M" | "F" | "other" | "unknown";

/**
 * Intended learner level for a case. Training-grade tiers a radiology educator
 * actually uses: R1–R3 (US residency years), `registrar` (UK/AUS/NZ), `fellow`
 * (subspecialty), and `CME` (practising-attending continuing education).
 */
export type TargetLevel = "R1" | "R2" | "R3" | "registrar" | "fellow" | "CME";

/** Body-system taxonomy used to organise and filter the catalog. */
export type BodySystem =
  | "Neuro"
  | "MSK"
  | "Chest"
  | "Cardiac"
  | "Abdominal"
  | "GU"
  | "Head & Neck"
  | "Paediatric"
  | "Vascular";

/** Canonical ordered lists — the single source of truth for UI + validation. */
export const DIFFICULTIES: Difficulty[] = ["beginner", "intermediate", "advanced"];

export const PATIENT_SEXES: PatientSex[] = ["M", "F", "other", "unknown"];

export const TARGET_LEVELS: TargetLevel[] = [
  "R1",
  "R2",
  "R3",
  "registrar",
  "fellow",
  "CME",
];

export const BODY_SYSTEMS: BodySystem[] = [
  "Neuro",
  "MSK",
  "Chest",
  "Cardiac",
  "Abdominal",
  "GU",
  "Head & Neck",
  "Paediatric",
  "Vascular",
];

/** A tenant. All cases/patients/studies belong to exactly one org. */
export interface Org {
  id: string;
  name: string;
  createdAt: string;
}

/** A member of an org with a role. (Auth is stubbed; this is the shape.) */
export interface User {
  id: string;
  orgId: string;
  email: string;
  name?: string;
  /** @deprecated Prefer Membership.role + platformRole. Kept for seed back-compat. */
  role: UserRole;
  /** Platform staff — not scoped to a single org. */
  platformRole?: PlatformRole;
  /** Better Auth / Google subject id when linked. */
  authProviderId?: string;
  image?: string;
  createdAt: string;
}

/**
 * Per-org membership — source of truth for RBAC.
 * A request is authorized iff the session user holds a Membership in the
 * resource's orgId with a sufficient role (or is platform super_admin).
 */
export interface Membership {
  id: string;
  userId: string;
  orgId: string;
  role: MembershipRole;
  status?: "active" | "invited" | "revoked";
  invitedBy?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Verified teacher profile tied to a User (marketplace face).
 * Extends attribution-only Author; same id space when migrated.
 */
export interface AuthorProfile {
  id: string;
  userId: string;
  orgId: string;
  name: string;
  avatarUrl?: string;
  bio?: string;
  institution?: string;
  credentials?: string;
  subspecialties?: BodySystem[];
  socials?: { website?: string; twitter?: string; linkedin?: string };
  verification: "unverified" | "pending" | "verified" | "rejected";
  /**
   * Cloned teaching voice for live tutor Q&A (Layer 3). Recorded walk-throughs
   * never use this — they play the teacher's real mic take.
   */
  voice?: AuthorVoice;
  createdAt: string;
  updatedAt: string;
}

/** Teacher voice clone enrollment (ElevenLabs voice_id + status). */
export type AuthorVoiceStatus = "none" | "pending" | "ready" | "failed";

export interface AuthorVoice {
  provider: "elevenlabs" | "gemini";
  /** ElevenLabs voice_id when provider is elevenlabs. */
  voiceId?: string;
  status: AuthorVoiceStatus;
  /** Sample audio URLs used to train the clone (R2 /audio). */
  sampleAudioUrls?: string[];
  /** ISO time of last successful clone. */
  clonedAt?: string;
  /** Consent that synthetic speech may use their teaching samples. */
  consentAt?: string;
}

/** Student enrollment in a course (marketplace entitlement). */
export interface Enrollment {
  id: string;
  userId: string;
  orgId: string;
  courseId: string;
  source: "free" | "purchase" | "seat" | "subscription";
  status: "active" | "canceled" | "expired";
  createdAt: string;
  updatedAt: string;
}

/**
 * Per-user progress on a course (Coursera/Udemy "continue learning").
 * Completion is case-based — radiology lessons are interactive DICOM cases.
 */
export interface Progress {
  id: string;
  userId: string;
  orgId: string;
  courseId: string;
  /** Case IDs the learner has marked complete (ordered by completion time). */
  completedCaseIds: string[];
  /** Last case opened in this course (resume deep-link). */
  lastOpenedCaseId?: string;
  /** 0–100, derived from completed / course.caseIds.length. */
  percentComplete: number;
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** Saved-for-later course (Udemy wishlist pattern). */
/**
 * A user's viewer preferences, synced across devices when signed in. Scoped
 * by org (one document per user per org). `bindings` is the shared bindings
 * file (packages/viewer-core/src/bindings/storage.ts BindingsFile).
 */
export interface UserPrefs {
  /** `${orgId}:${userId}` */
  id: string;
  orgId: string;
  userId: string;
  bindings?: {
    format: "flowrad-bindings";
    version: number;
    surface: "desktop" | "web";
    updatedAt?: string;
    overrides: Record<string, string[]>;
  };
  updatedAt: string;
}

export interface WishlistItem {
  id: string;
  userId: string;
  orgId: string;
  courseId: string;
  createdAt: string;
}

/** Learner review of a course (trust signal). */
export interface Review {
  id: string;
  userId: string;
  orgId: string;
  courseId: string;
  /** Integer 1–5. */
  rating: number;
  body?: string;
  authorName?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Certificate of Completion — NOT CME / AMA PRA Category 1 Credit.
 * Issued when Progress.percentComplete reaches 100 for a course
 * (and the course assessment is passed, when one exists).
 */
export interface Certificate {
  id: string;
  userId: string;
  orgId: string;
  courseId: string;
  courseTitle: string;
  learnerName: string;
  issuedAt: string;
  /** Always false until an ACCME-accredited partner is wired. */
  cmeEligible: false;
}

// ============================================================================
// Assessment (ARCHITECTURE.md §5) — end-of-course quiz on the viewer we own.
// Questions embed on Assessment for seed/dev simplicity; Attempt persists scores.
// ============================================================================

export type QuestionKind = "mcq" | "click_finding" | "report";

export interface McqQuestion {
  id: string;
  kind: "mcq";
  prompt: string;
  options: string[];
  /** 0-based index into `options`. Never sent to the client until after submit. */
  correctIndex: number;
  rationale?: string;
}

/** Click the finding on a normalized [0,1] imaging surface (reuses Marker). */
export interface ClickFindingQuestion {
  id: string;
  kind: "click_finding";
  prompt: string;
  caseId: string;
  findingId: string;
  targetMarker: Marker;
  /** Hit radius in unit-square space; defaults to DEFAULT_HIT_RADIUS (0.08). */
  toleranceRadiusPct?: number;
}

/**
 * AI-graded structured report — typed for forward-compat; not used in the
 * first course-page quiz ship (see lib/reportGrade.ts for the grading path).
 */
export interface ReportQuestion {
  id: string;
  kind: "report";
  prompt: string;
  caseId: string;
  rubric: string[];
  modelAnswer?: string;
}

export type Question = McqQuestion | ClickFindingQuestion | ReportQuestion;

/** Public question shape — no answers / markers until graded. */
export type PublicQuestion =
  | Omit<McqQuestion, "correctIndex" | "rationale">
  | Omit<ClickFindingQuestion, "targetMarker" | "toleranceRadiusPct">
  | Omit<ReportQuestion, "rubric" | "modelAnswer">;

export interface Assessment {
  id: string;
  orgId: string;
  courseId: string;
  title: string;
  description?: string;
  /** 0–100; attempt passes when score >= this. */
  passingScore: number;
  questions: Question[];
  /** Always false until an ACCME-accredited partner is wired. */
  cmeEligible: false;
  createdAt: string;
  updatedAt: string;
}

export interface AttemptResponse {
  questionId: string;
  /** MCQ selection (0-based). */
  selectedIndex?: number;
  /** Click-finding coords in [0,1]. */
  x_pct?: number;
  y_pct?: number;
  /** Free-text report (future). */
  text?: string;
  correct: boolean;
}

export interface Attempt {
  id: string;
  userId: string;
  orgId: string;
  assessmentId: string;
  courseId: string;
  responses: AttemptResponse[];
  /** 0–100. */
  score: number;
  passed: boolean;
  startedAt: string;
  submittedAt: string;
}

/**
 * Groups multiple Studies for chronology/comparison (prior vs current).
 * `displayName` is a teaching label — NOT PHI; real patient identity stays in
 * the (de-identified) DICOM. De-identification is deferred (CLAUDE.md §4a).
 */
export interface Patient {
  id: string;
  orgId: string;
  /** Teaching-facing label, e.g. "Case A — 54M" (no PHI). */
  displayName: string;
  /** Stable pseudonymous key used to dedupe studies across uploads. */
  mrnHash?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * A DICOM study belonging to a patient. Carries `studyDate` so the UI can order
 * studies chronologically and show "prior vs current". DICOM identity is the
 * StudyInstanceUID; `orthancStudyId` is an internal handle, never shown.
 */
export interface Study {
  id: string;
  orgId: string;
  patientId: string;
  studyInstanceUID: string;
  /** DICOM DA "YYYYMMDD" or ISO date — store as-is, sort lexicographically. */
  studyDate?: string;
  modality?: string;
  description?: string;
  /** Internal Orthanc handle (server-only; not exposed to clients as truth). */
  orthancStudyId?: string;
  /** SeriesInstanceUIDs in this study (ordered as Orthanc returns them). */
  seriesInstanceUIDs: string[];
  createdAt: string;
  updatedAt: string;
}

/**
 * A reference from a Case to a specific study (and optionally specific series)
 * of its patient. A case may hold several of these to compare prior vs current.
 */
export interface CaseStudyRef {
  studyInstanceUID: string;
  /** Subset of the study's series this case actually uses (empty = all). */
  seriesInstanceUIDs?: string[];
  /** Author-facing role of this study within the case. */
  role?: "current" | "prior" | "comparison";
  /** Lower = earlier; mirrors chronological order for convenience. */
  order?: number;
}

/**
 * The SaaS-shaped Case record. This is a SUPERSET of CaseData: it keeps every
 * field the viewer/author/playback code already reads (`pacsbinBaseUrl`,
 * `findings`, `title`, `modality`) and adds tenant + DICOM linkage. Persisting
 * a `Case` and reading it back as `CaseData` is therefore lossless.
 */
export interface Case extends CaseData {
  orgId: string;
  patientId?: string;
  status: CaseStatus;
  specialty?: string;
  studyRefs?: CaseStudyRef[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Unguessable viewer link for one case. The token is the record id.
 * Possession of a live token is read access to that case's studies.
 * `revokedAt` kills the link; the row stays so a rotated token cannot be reused.
 */
export interface CaseShare {
  id: string;
  orgId: string;
  caseId: string;
  createdBy: string;
  createdAt: string;
  revokedAt?: string;
}

// ============================================================================
// Library entities (CLAUDE.md §2):  Author · Course · Playlist
//
// These turn the flat case list into a real teaching LIBRARY. They are org-
// scoped like Patient/Study and persist through the SAME store seam in
// lib/cases.ts, so they work on JSON-on-volume today and MongoDB later.
// ============================================================================

/**
 * A teacher/contributor credited on cases and courses. Attribution only until
 * linked: optional `userId` migrates this row toward AuthorProfile (same id).
 */
export interface Author {
  id: string;
  orgId: string;
  name: string;
  /** Optional avatar image URL (falls back to initials in the UI). */
  avatarUrl?: string;
  /** Short teaching bio shown on the author profile page. */
  bio?: string;
  /** Institution / department affiliation. */
  institution?: string;
  /** Professional credentials shown next to the name, e.g. "MD, FRCR". */
  credentials?: string;
  /** Subspecialty tags (reuses the body-system taxonomy). */
  subspecialties?: BodySystem[];
  /** Optional social / professional links. */
  socials?: { website?: string; twitter?: string; linkedin?: string };
  /** Authenticated user this public face belongs to (AuthorProfile join). */
  userId?: string;
  /** Verification gate for public publishing. Absent = unverified attribution. */
  verification?: AuthorProfile["verification"];
  /** Live-tutor voice clone (same shape as AuthorProfile.voice). */
  voice?: AuthorVoice;
  createdAt: string;
  updatedAt: string;
}

/**
 * A curated, ordered teaching unit grouping multiple cases (e.g. "Chest CT
 * Essentials"). Has its own difficulty/system taxonomy and an author.
 */
export interface Course {
  id: string;
  orgId: string;
  title: string;
  description?: string;
  difficulty?: Difficulty;
  system?: BodySystem;
  authorId?: string;
  /** Ordered case IDs that make up the course. */
  caseIds: string[];
  status: CaseStatus;
  createdAt: string;
  updatedAt: string;
}

/**
 * A lightweight, ordered list of cases (Spotify-style). Unlike a Course it has
 * no taxonomy/author — it's a simple curated rail ("Continue", "By system").
 */
export interface Playlist {
  id: string;
  orgId: string;
  title: string;
  description?: string;
  /** Ordered case IDs in the playlist. */
  caseIds: string[];
  createdAt: string;
  updatedAt: string;
}
