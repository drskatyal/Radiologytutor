"use client";

// Student teaching session — Teach-first reading room.
//
// Full-bleed DICOM. An AI attending drives the viewer while teaching a
// registrar how to report. Dock = voice + Teach/Exam intent. Rail is optional
// transcript / finding spine. Capture tracks arm the model; they are not a tape.

import { bindHoldKeys } from "@/lib/tutor/holdToTalk";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Box,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Eye,
  FileText,
  GraduationCap,
  HelpCircle,
  Keyboard,
  MessageCircle,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Play,
} from "lucide-react";
import { Badge, Button, IconButton, MicButton, Tabs } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import type { CaseData } from "@/lib/types";
import type { CaseSeries, ViewerSource } from "@/lib/viewerSource";
import { caseSeriesToSource } from "@/lib/viewerSource";
import { firstTeacherSlice } from "@/lib/viewerLoad";
import { useResolvedSeries } from "@/components/viewer/useResolvedSeries";
import type { PrefetchManifest } from "@/lib/prefetch";
import {
  examinerCaptionTurn,
  examinerVisibleTurns,
  findingStepLabel,
} from "@/lib/examLocate";
import { StudentViewer } from "./StudentViewer";
import { FindingCards } from "./FindingCards";
import { TutorChat } from "./TutorChat";
import { CheckInCard } from "./CheckInCard";
import { AgentOrb, type OrbState } from "./AgentOrb";
import { useStudentSession, type SessionMode } from "./useStudentSession";
import { HotkeysOverlay } from "./HotkeysOverlay";
import { warmPrefetch } from "./prefetch";
import { AnatomyPanel } from "./AnatomyPanel";
import { NARROW_LAYOUT_MEDIA } from "@/lib/viewerLayout";
import { ReportCoach } from "./ReportCoach";

type PanelTab = "lesson" | "ask" | "report";
type Intent = "teach" | "report" | "exam";

const ORB_TAGLINE: Record<OrbState, string> = {
  idle: "Hold Space to ask, release to send",
  listening: "Listening…",
  thinking: "Thinking…",
  searching: "Searching sources…",
  speaking: "Speaking…",
};

/** Dark reading-room token overrides for `/case/[caseId]` chrome and rail children. */
const READING_ROOM_STYLE = {
  "--canvas": "14 13 12",
  "--surface": "20 20 20",
  "--elevated": "28 27 25",
  "--overlay": "38 36 34",
  "--background": "14 13 12",
  "--foreground": "244 241 234",
  "--card": "20 20 20",
  "--card-foreground": "244 241 234",
  "--popover": "28 27 25",
  "--popover-foreground": "244 241 234",
  "--secondary": "38 36 34",
  "--secondary-foreground": "244 241 234",
  "--muted": "28 27 25",
  "--muted-foreground": "156 150 142",
  "--text-primary": "244 241 234",
  "--text-secondary": "203 198 190",
  "--text-muted": "156 150 142",
  "--border-subtle": "42 40 38",
  "--border-strong": "68 65 61",
  "--border": "42 40 38",
  "--input": "68 65 61",
  "--accent": "79 125 255",
  "--accent-foreground": "255 255 255",
  "--accent-muted": "26 39 74",
  "--accent-bright": "120 156 255",
  "--success": "52 199 123",
  "--warning": "240 175 62",
  "--danger": "242 98 90",
  "--info": "79 125 255",
  colorScheme: "dark",
} as CSSProperties;

function intentFromMode(mode: SessionMode): Intent {
  if (mode === "viva" || mode === "socratic") return "exam";
  if (mode === "reporting") return "report";
  return "teach";
}

export default function StudentSession({
  caseData,
  source,
  series,
  manifest,
  imagingResolved,
  tutorVoice,
  courseId,
  initialIntent = "teach",
}: {
  caseData: CaseData;
  source: ViewerSource;
  series: CaseSeries[];
  manifest: PrefetchManifest | null;
  imagingResolved: boolean;
  /** When the author enrolled an ElevenLabs clone — disclose synthetic tutor voice. */
  tutorVoice?: { authorName: string; cloned: boolean } | null;
  /** When opened from a course curriculum — mark complete at end of Teach tour. */
  courseId?: string | null;
  /** Test-as-student handoff. Examiner opens the viva; Teach me stays guided. */
  initialIntent?: "teach";
}) {
  // Teach is the product: autonomous attending. Exam = viva.
  const [mode, setMode] = useState<SessionMode>("guided");
  const [panel, setPanel] = useState<PanelTab>("ask");
  // Collapsed by default on initial Teach entry so the DICOM study takes the full reading room.
  const [railOpen, setRailOpen] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const [anatomyOpen, setAnatomyOpen] = useState(false);
  const hinted = series;
  const resolved = useResolvedSeries(caseData.caseId, hinted);
  const rail = resolved.series;
  const imagingLive =
    resolved.imagingLive || (imagingResolved && hinted.some((item) => item.studyInstanceUID));
  const showViewer = rail.length > 0 && (hinted.length > 0 || resolved.settled);
  const liveSource = useMemo(
    () => (rail[0] ? caseSeriesToSource(rail[0]) : source),
    [rail, source]
  );
  const openSlice = useMemo(
    () => firstTeacherSlice(caseData.findings, rail[0]?.seriesInstanceUID) ?? null,
    [caseData.findings, rail]
  );
  const s = useStudentSession(caseData, mode, rail, { courseId });
  const intent = intentFromMode(mode);

  useLayoutEffect(() => {
    const mq = window.matchMedia(NARROW_LAYOUT_MEDIA);
    const apply = () => {
      if (mq.matches) setRailOpen(false);
    };
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);

  const openAsk = useCallback(() => {
    setRailOpen(true);
    setPanel("ask");
  }, []);

  const setIntent = useCallback((next: Intent) => {
    if (next === "exam") {
      window.location.assign(`/case/${encodeURIComponent(caseData.caseId)}?mode=exam`);
      return;
    }
    if (next === "report") {
      setMode("reporting");
      setPanel("report");
      setRailOpen(true);
      return;
    }
    setMode("guided");
    setPanel("ask");
  }, [caseData.caseId]);

  // When switching into Teach after mount, kick the autonomous tour.
  const prevIntent = useRef(intent);
  useEffect(() => {
    if (prevIntent.current !== "teach" && intent === "teach" && s.ready) {
      s.resumeTour();
    }
    prevIntent.current = intent;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on intent edge
  }, [intent, s.ready]);

  // The question lives in the rail. Open it when the attending asks, and
  // keep the viewer on the anchor — the choices are text, not a click target.
  useEffect(() => {
    if (!s.checkIn) return;
    setRailOpen(true);
    setPanel("ask");
  }, [s.checkIn]);

  const [activeSeriesIndex, setActiveSeriesIndex] = useState(0);
  const onSeriesChange = useCallback(
    (uid: string) => {
      const idx = rail.findIndex((x) => x.seriesInstanceUID === uid);
      if (idx >= 0) setActiveSeriesIndex(idx);
    },
    [rail]
  );

  const typingRef = useRef(false);
  const onTypingFocus = useCallback(() => {
    typingRef.current = true;
    s.onStopSpeaking();
  }, [s]);
  const onTypingBlur = useCallback(() => {
    typingRef.current = false;
  }, []);

  useEffect(() => {
    if (manifest?.hasImaging) warmPrefetch(manifest);
  }, [manifest]);

  const heldRef = useRef(false);
  const hotkeyRef = useRef({
    busy: s.busy,
    speaking: s.phase === "speaking",
    recording: s.micState === "recording",
    liveOpen: s.liveStatus !== "closed",
    micSupported: s.micSupported,
    start: s.onMicStart,
    stop: s.onMicStop,
    bargeIn: s.pauseTour,
    awaitingAnswer: Boolean(s.checkIn),
    next: s.skip,
    prev: s.prev,
    reveal: s.revealCurrent,
    compare: s.toggleCompare,
    compareOpen: s.compareOpen,
    examMode: s.examMode,
  });
  hotkeyRef.current = {
    busy: s.busy,
    speaking: s.phase === "speaking",
    recording: s.micState === "recording",
    liveOpen: s.liveStatus !== "closed",
    micSupported: s.micSupported,
    start: s.onMicStart,
    stop: s.onMicStop,
    bargeIn: () => {
      s.pauseTour();
      s.onStopSpeaking();
    },
    awaitingAnswer: Boolean(s.checkIn),
    next: s.skip,
    prev: s.prev,
    reveal: s.revealCurrent,
    compare: s.toggleCompare,
    compareOpen: s.compareOpen,
    examMode: s.examMode,
  };
  const micCancelRef = useRef(s.onMicCancel); micCancelRef.current = s.onMicCancel;
  useEffect(() => {
    const isTextTarget = (el: EventTarget | null) => {
      const node = el as HTMLElement | null;
      if (!node) return false;
      const tag = node.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || node.isContentEditable;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (typingRef.current || isTextTarget(e.target)) return;
      if (e.key === "?" ) {
        e.preventDefault();
        setKeysOpen((o) => !o);
        return;
      }
      if (e.key === "Escape") {
        setKeysOpen(false);
        setRailOpen(false);
        // Escape backs out of compare too — the one-key undo a reader expects.
        if (hotkeyRef.current.compareOpen) hotkeyRef.current.compare();
        return;
      }
      const k = e.key.toLowerCase();
      if (k === "c") {
        e.preventDefault();
        hotkeyRef.current.compare();
      } else if (k === "n") {
        e.preventDefault();
        if (!hotkeyRef.current.busy) hotkeyRef.current.next();
      } else if (k === "p") {
        e.preventDefault();
        if (!hotkeyRef.current.busy) hotkeyRef.current.prev();
      } else if (k === "r" && hotkeyRef.current.examMode) {
        e.preventDefault();
        if (!hotkeyRef.current.busy) hotkeyRef.current.reveal();
      } else if (k === "t") {
        e.preventDefault();
        setRailOpen((o) => !o);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") heldRef.current = false;
    };
    const unbindHold = bindHoldKeys(window, document, {
      press: repeat => { if (!repeat) hotkeyRef.current.start(); },
      release: reason => { if (reason && reason !== "release") micCancelRef.current(reason); else hotkeyRef.current.stop(); },
    }, () => typingRef.current || !hotkeyRef.current.micSupported || hotkeyRef.current.examMode);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      unbindHold();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [s.micSupported]);

  const hasFindings = s.orderedFindings.length > 0;
  const activeFinding =
    s.activeIndex >= 0 ? s.orderedFindings[s.activeIndex] : null;
  const activeRevealed = activeFinding
    ? s.revealedIds.includes(activeFinding.id)
    : false;
  const transcriptFloor = intent === "exam" ? s.examCaptionFloor : 0;
  // The rail and the footer caption share one slice. A floor that only the
  // footer honored left the Teach line ("Follow the stack…") under Examiner.
  const visibleTurns = useMemo(
    () => examinerVisibleTurns(s.turns, transcriptFloor),
    [s.turns, transcriptFloor]
  );
  const lastAssistant = useMemo(
    () => examinerCaptionTurn(visibleTurns, 0),
    [visibleTurns]
  );
  const captionText =
    s.locateHint ||
    lastAssistant?.text ||
    (s.liveStatus === "connecting"
      ? "Connecting the attending…"
      : s.liveStatus === "closed" && s.ready
        ? "Scroll freely. Hold Space or the microphone to ask, then release to send."
        : "");
  const stepLabel = findingStepLabel(s.activeIndex, s.orderedFindings.length);

  const compareSeries =
    s.compareOpen && rail[s.secondarySeriesIndex]
      ? rail[s.secondarySeriesIndex]
      : null;
  // A fresh object every render reloads the compare stack at the mid-slice
  // default (33/65 soft-tissue on LIDC) and drops the secondary landing.
  const compareSourceKey = compareSeries
    ? `${compareSeries.wadoRsRoot}\0${compareSeries.studyInstanceUID}\0${compareSeries.seriesInstanceUID}`
    : "";
  const compareSource = useMemo(
    () => (compareSeries ? caseSeriesToSource(compareSeries) : null),
    // The key is the series identity. compareSeries is the object for that key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [compareSourceKey]
  );

  return (
    <div
      style={READING_ROOM_STYLE}
      className="flex h-dvh max-h-dvh w-full min-w-0 max-w-full flex-col overflow-hidden bg-[#0e0d0c] text-[#f4f1ea]"
    >
      <header className="z-30 flex shrink-0 flex-col border-b border-subtle bg-[#141414] pt-[env(safe-area-inset-top)]">
        <div className="flex min-h-12 min-w-0 flex-wrap items-center justify-between gap-2 px-2 py-2 sm:px-3">
          <div className="flex min-w-0 items-center gap-2">
            <a
              href="/library"
              className="inline-flex h-11 shrink-0 items-center rounded-lg px-2.5 text-sm font-medium text-secondary hover:bg-overlay hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              Library
            </a>
            <h1 className="truncate font-display text-base font-semibold text-primary">
              {caseData.title}
            </h1>
            <Badge variant="neutral" className="hidden sm:inline-flex">
              {caseData.modality}
            </Badge>
            {stepLabel && (
              <Badge variant="accent" className="shrink-0 tabular-nums">
                Finding {stepLabel}
              </Badge>
            )}
            {intent === "exam" && s.vivaScore.total > 0 && (
              <Badge variant="neutral" className="hidden shrink-0 tabular-nums md:inline-flex">
                Located {s.vivaScore.located}/{s.vivaScore.total}
              </Badge>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1">
            <IconButton
              aria-label={anatomyOpen ? "Hide 3D anatomy" : "Show in 3D"}
              size="md"
              className="h-11 w-11"
              variant={anatomyOpen ? "primary" : "secondary"}
              onClick={() => setAnatomyOpen((open) => !open)}
            >
              <Box className="h-4 w-4" />
            </IconButton>
            <IconButton
              aria-label={s.compareOpen ? "Close compare" : "Open compare"}
              size="md"
              className="h-11 w-11"
              variant={s.compareOpen ? "primary" : "secondary"}
              onClick={s.toggleCompare}
            >
              <Columns2 className="h-4 w-4" />
            </IconButton>
            <IconButton
              aria-label="Keyboard shortcuts"
              size="md"
              className="h-11 w-11"
              variant="secondary"
              onClick={() => setKeysOpen(true)}
            >
              <Keyboard className="h-4 w-4" />
            </IconButton>
            <IconButton
              aria-label="Previous finding"
              size="md"
              className="h-11 w-11"
              variant="secondary"
              disabled={!hasFindings || s.activeIndex <= 0 || s.busy}
              onClick={s.prev}
            >
              <ChevronLeft className="h-4 w-4" />
            </IconButton>
            <IconButton
              aria-label="Next finding"
              size="md"
              className="h-11 w-11"
              variant="secondary"
              disabled={
                !hasFindings ||
                s.activeIndex >= s.orderedFindings.length - 1 ||
                s.busy
              }
              onClick={s.skip}
            >
              <ChevronRight className="h-4 w-4" />
            </IconButton>
            <IconButton
              aria-label={railOpen ? "Collapse tutor rail" : "Open tutor rail"}
              size="md"
              className="h-11 w-11"
              variant="secondary"
              onClick={() => setRailOpen((o) => !o)}
            >
              {railOpen ? (
                <PanelRightClose className="h-4 w-4" />
              ) : (
                <PanelRightOpen className="h-4 w-4" />
              )}
            </IconButton>
          </div>
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 overflow-hidden"
        onPointerDownCapture={e => { const target = e.target as HTMLElement; if (target.closest("[data-testid=local-stage]") && !target.closest("[data-tutor-hold]")) s.manualOverride(); }}
        onWheelCapture={e => { if ((e.target as HTMLElement).closest("[data-testid=local-stage]")) s.manualOverride(); }}
        onKeyDownCapture={e => { if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(e.key) && (e.target as HTMLElement).closest("[data-viewer-root], [role=slider]")) s.manualOverride(); }}
      >
        <div
          className={cn(
            "relative min-h-0 min-w-0 flex-1 bg-imaging",
            railOpen && "lg:mr-[380px]"
          )}
        >
          {/* The shared reading frame (in StudentViewer): series panel, full
              screen and the toolbar come with it; the microphone stays
              reachable in full screen through the teaching layer's dock. */}
          <div className="absolute inset-0 flex min-h-0 flex-col">
            {showViewer ? (
            <StudentViewer
          dock={
            <div className="max-w-sm rounded-lg border border-subtle bg-[#141414]/95 p-2 text-xs text-secondary">
              <MicButton
                holdToTalk onCancel={() => s.onMicCancel()}
                state={s.micState}
                onStart={s.onMicStart}
                onStop={s.onMicStop}
                disabled={!s.micSupported || s.examMode || !s.ready}
                label={s.micState === "recording" ? "Release to send" : "Hold to ask"}
              />
              {!s.examMode && <label className="flex min-h-8 items-center gap-2"><input type="checkbox" checked={s.voiceReviewed} onChange={e => s.setVoiceReviewed(e.target.checked)} />Question contains no patient identifiers (full screen)</label>}
              {s.tutorNotice && <p role="status">{s.tutorNotice}</p>}
            </div>
          }
          source={liveSource}
          series={rail}
          activeSeriesIndex={activeSeriesIndex}
          onSeriesChange={onSeriesChange}
          openSlice={openSlice}
          modality={caseData.modality}
          controls={s.controls}
          overlay={s.overlay}
          onReady={s.onViewerReady}
          marker={s.marker}
          markerVisible={
            s.markerVisible &&
            imagingLive &&
            (!s.examMode || activeRevealed)
          }
          measurements={s.measurements}
          measurementsVisible={
            s.measurementsVisible &&
            imagingLive &&
            (!s.examMode || activeRevealed)
          }
          replaying={s.replaying || s.pointing}
          ready={s.ready}
          locateMode={s.locateMode && imagingLive}
          onLocateClick={s.onLocateClick}
          sketches={s.sketches}
          onImagePoint={s.noteImagePoint}
          secondary={
            s.compareOpen
              ? {
                  source: compareSource ?? liveSource,
                  series: rail.length > 0 ? rail : undefined,
                  activeSeriesIndex: s.secondarySeriesIndex,
                  onSeriesChange: (uid) => {
                    const idx = rail.findIndex((x) => x.seriesInstanceUID === uid);
                    if (idx >= 0) s.setSecondarySeriesIndex(idx);
                  },
                  controls: s.secondaryControls,
                  overlay: s.secondaryOverlay,
                  onReady: s.onSecondaryReady,
                  marker: s.secondaryMarker,
                  markerVisible:
                    s.secondaryMarkerVisible &&
                    imagingLive &&
                    (!s.examMode || activeRevealed),
                  ready: s.secondaryReady,
                  instanceId: "compare",
                  label: "Compare",
                }
              : null
          }
            />
            ) : (
              <div className="flex h-full w-full items-center justify-center">
                <span className="rounded-md bg-black/80 px-3 py-1.5 text-xs text-white ring-1 ring-white/15">
                  Loading study…
                </span>
              </div>
            )}
          </div>
          {anatomyOpen && (
            <AnatomyPanel
              caseId={caseData.caseId}
              findingId={
                s.activeIndex >= 0
                  ? s.orderedFindings[s.activeIndex]?.id
                  : s.orderedFindings[0]?.id
              }
              findingLabel={
                s.activeIndex >= 0
                  ? s.orderedFindings[s.activeIndex]?.label
                  : s.orderedFindings[0]?.label
              }
              findingAnchor={
                s.activeIndex >= 0 ? s.orderedFindings[s.activeIndex] : s.orderedFindings[0]
              }
              onClose={() => setAnatomyOpen(false)}
            />
          )}
        </div>

      <aside
        className={cn(
          "absolute z-40 flex flex-col bg-[#141414]/95 shadow-lg backdrop-blur transition-transform duration-300",
          "max-lg:inset-x-0 max-lg:bottom-0 max-lg:top-auto max-lg:h-[min(52dvh,24rem)] max-lg:w-full max-lg:border-t max-lg:border-subtle",
          "lg:inset-y-0 lg:right-0 lg:w-[380px] lg:border-l lg:border-subtle",
          railOpen
            ? "translate-x-0 translate-y-0"
            : "pointer-events-none max-lg:translate-y-full lg:translate-x-full"
        )}
        aria-hidden={!railOpen}
      >
        <div className="flex items-center gap-3 border-b border-subtle p-3">
          <AgentOrb state={s.orbState} level={s.micLevel} size="lg" className="shrink-0" />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-semibold text-primary">
              {intent === "exam" ? "Examiner" : "Attending"}
            </h2>
            <p className="truncate text-xs text-muted">{ORB_TAGLINE[s.orbState]}</p>
          </div>
          <IconButton
            aria-label="Close tutor rail"
            size="sm"
            onClick={() => setRailOpen(false)}
          >
            <PanelRightClose className="h-4 w-4" />
          </IconButton>
        </div>

        <div className="border-b border-subtle px-3 py-2">
          <Tabs
            variant="underline"
            items={[
              {
                value: "lesson",
                label: "Findings",
                icon: <GraduationCap className="h-4 w-4" aria-hidden="true" />,
                count: hasFindings ? s.orderedFindings.length : undefined,
              },
              {
                value: "ask",
                label: "Discussion",
                icon: <MessageCircle className="h-4 w-4" aria-hidden="true" />,
              },
              {
                value: "report",
                label: "Report",
                icon: <FileText className="h-4 w-4" aria-hidden="true" />,
              },
            ]}
            value={panel}
            onValueChange={(v) => {
              const nextPanel = v as PanelTab;
              setPanel(nextPanel);
              if (nextPanel === "report") setMode("reporting");
            }}
          />
        </div>

        <div className={cn("min-h-0 flex-1 flex-col", panel === "lesson" ? "flex" : "hidden")}>
          <FindingCards
            findings={s.orderedFindings}
            series={rail}
            caseModality={caseData.modality}
            activeIndex={s.activeIndex}
            replaying={s.replaying || s.pointing}
            busy={s.busy}
            ready={s.ready}
            onSelect={s.goTo}
            examMode={s.examMode}
            revealedIds={s.revealedIds}
          />
        </div>

        <div className={cn("min-h-0 flex-1 flex-col", panel === "ask" ? "flex" : "hidden")}>
          <TutorChat
            turns={visibleTurns}
            phase={s.phase}
            orbState={s.orbState}
            micState={s.micState}
            micSupported={s.micSupported}
            busy={s.busy}
            aiAvailable={s.aiAvailable}
            speakingTurnId={s.speakingTurnId}
            onSend={s.sendText}
            onMicStart={s.onMicStart}
            onMicStop={s.onMicStop}
            onStopSpeaking={s.onStopSpeaking}
            onReplayTurn={s.replayTurn}
            onTypingFocus={onTypingFocus}
            onTypingBlur={onTypingBlur}
            hideMic
            checkIn={s.checkIn}
            onAnswerCheckIn={s.answerCheckIn}
          />
        </div>

        <div className={cn("min-h-0 flex-1 flex-col", panel === "report" ? "flex" : "hidden")}>
          <ReportCoach
            caseId={caseData.caseId}
            findings={s.orderedFindings}
            onAskTutor={(q) => {
              setPanel("ask");
              s.sendText(q);
            }}
            onSelectFinding={(fid) => {
              const idx = s.orderedFindings.findIndex((f) => f.id === fid);
              if (idx >= 0) s.goTo(idx);
            }}
          />
        </div>
      </aside>
      </div>

      {/* One slim line while reading (was ~20% of the height): mode, the
          tutor's current sentence (click for the full transcript), progress,
          and the mic. The image keeps the room. */}
      <footer className="z-30 shrink-0 border-t border-subtle bg-[#141414] px-2 pb-[max(0.25rem,env(safe-area-inset-bottom))] pt-1">
        {s.checkIn && !railOpen && (
          <div className="mx-auto mb-1 w-full max-w-3xl">
            <CheckInCard
              prompt={s.checkIn.prompt}
              options={s.checkIn.options}
              onSelect={s.answerCheckIn}
            />
          </div>
        )}
        <div className="flex min-h-11 w-full min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 py-0.5">
          <div className="flex shrink-0 items-center gap-1.5">
            <div
              role="group"
              aria-label="Session mode"
              className="flex shrink-0 items-center rounded-md border border-subtle bg-elevated p-0.5"
            >
              {(
                [
                  ["teach", "Teach"],
                  ["report", "Report"],
                  ["exam", "Exam"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={intent === value}
                  onClick={() => setIntent(value)}
                  className={cn(
                    "h-8 rounded px-2.5 text-xs font-semibold transition-[transform,background-color,color] duration-75 active:scale-[0.96]",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
                    intent === value
                      ? "bg-accent text-accent-foreground"
                      : "text-secondary hover:text-primary"
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            {intent === "teach" && hasFindings && (
              <Button
                size="sm"
                variant={s.tourActive ? "secondary" : "primary"}
                disabled={!s.ready || s.busy}
                aria-pressed={s.tourActive}
                leadingIcon={
                  s.tourActive ? (
                    <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  )
                }
                onClick={s.tourActive ? s.pauseTour : s.resumeTour}
              >
                {s.tourActive
                  ? "Pause tour"
                  : visibleTurns.some((t) => t.role === "assistant" && !t.error)
                    ? "Resume tour"
                    : "Start tour"}
              </Button>
            )}
          </div>

          <button
            type="button"
            onClick={openAsk}
            title={captionText}
            aria-label={`Open tutor transcript. ${captionText}`}
            className="order-last flex min-w-0 basis-full items-center gap-2 rounded-md px-1.5 py-0.5 text-left hover:bg-overlay focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 sm:order-none sm:basis-auto sm:flex-1 sm:py-0"
          >
            <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wide text-muted">
              {intent === "exam"
                ? "Examiner"
                : mode === "reporting"
                  ? "Report"
                  : s.tourActive
                    ? "Teaching"
                    : "Attending"}
            </span>
            <span role="status" aria-live="polite" className="min-w-0 truncate text-sm text-primary">
              {captionText}
            </span>
          </button>

          {hasFindings && (
            <div
              className="flex shrink-0 items-center max-sm:hidden"
              role="group"
              aria-label="Finding progress"
            >
              {s.orderedFindings.map((f, i) => (
                <button
                  key={f.id}
                  type="button"
                  aria-label={`Finding ${i + 1}: ${f.label || "untitled"}`}
                  aria-current={i === s.activeIndex ? "true" : undefined}
                  disabled={s.busy}
                  onClick={() => s.goTo(i)}
                  className="flex h-8 min-w-6 items-center justify-center rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                >
                  <span
                    className={cn(
                      "h-1.5 rounded-full transition-all duration-150",
                      i === s.activeIndex ? "w-4 bg-accent" : "w-1.5 bg-strong"
                    )}
                  />
                </button>
              ))}
            </div>
          )}

          {s.examMode && hasFindings && (
            <div className="flex shrink-0 items-center gap-1">
              <Button
                size="sm"
                variant="ghost"
                leadingIcon={<HelpCircle className="h-3.5 w-3.5" />}
                onClick={s.sayDontKnow}
                disabled={s.busy}
              >
                <span className="max-md:sr-only">Don&apos;t know</span>
              </Button>
              {!activeRevealed && (
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon={<Eye className="h-3.5 w-3.5" />}
                  onClick={s.revealCurrent}
                  disabled={s.busy}
                >
                  <span className="max-md:sr-only">Reveal</span>
                </Button>
              )}
            </div>
          )}

          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
            {tutorVoice?.cloned && (
              <span
                title={`Tutor voice is a synthetic clone modeled on ${tutorVoice.authorName}.`}
                className="rounded border border-subtle px-1 text-[10px] font-medium uppercase tracking-wide text-muted max-sm:hidden"
              >
                AI voice
              </span>
            )}
            {(!s.examMode || s.tutorNotice) && (
              <div
                className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-secondary"
                data-tutor-status
              >
                {!s.examMode && (
                  <label
                    title="My question contains no patient identifiers."
                    className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 whitespace-nowrap"
                  >
                    <input
                      type="checkbox"
                      checked={s.voiceReviewed}
                      aria-label="My question contains no patient identifiers."
                      onChange={(e) => s.setVoiceReviewed(e.target.checked)}
                    />
                    <span aria-hidden="true">No patient IDs</span>
                  </label>
                )}
                {s.tutorNotice && <p role="status">{s.tutorNotice}</p>}
              </div>
            )}
            <button
              type="button"
              onClick={openAsk}
              aria-label={`Tutor: ${ORB_TAGLINE[s.orbState]}`}
              title={ORB_TAGLINE[s.orbState]}
              className="flex h-9 w-9 items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              <AgentOrb state={s.orbState} level={s.micLevel} size="sm" />
            </button>
            <MicButton
                holdToTalk onCancel={() => s.onMicCancel()}
              size="sm"
              state={s.micState}
              onStart={s.onMicStart}
              onStop={s.onMicStop}
              disabled={!s.micSupported || s.examMode || !s.ready}
              label={s.micState === "recording" ? "Release to send" : "Hold to ask"}
            />
          </div>
        </div>
      </footer>
      <HotkeysOverlay open={keysOpen} onClose={() => setKeysOpen(false)} />
    </div>
  );
}
