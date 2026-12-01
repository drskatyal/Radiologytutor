"use client";

// ReportGrounder — Report-first interactive DICOM finding grounder.
//
// Workflow:
//   1. Paste or upload a radiology report → deterministically lists every
//      finding as an interactive card (zero LLM guesswork; full manual control).
//   2. Click a finding card to arm it → scroll, window, zoom, or change layout
//      in the DICOM viewer, then click 1 or more spots on the scan. Every click
//      captures series, SOP, slice, [0,1] marker, WW/WL, zoom, pan, and layout.
//   3. Tap the mic on any finding card — or on the Case Context bar — to add
//      spoken teaching pearls or search-pattern context (transcribed via
//      /api/transcribe and editable inline).
//   4. Save & build teaching map → persists all pinned findings, auto-approves
//      them, and materializes LiveTeachingPack for the AI tutor & viva exam.

import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Crosshair,
  FileText,
  GitMerge,
  Mic,
  Plus,
  Scissors,
  Sparkles,
  Square,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  IconButton,
  Input,
  Spinner,
  Textarea,
  useToast,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useRecorder, type Recording } from "@/components/useRecorder";
import { displaySliceNumber } from "@/lib/findingDisplayState";
import { isTextTarget } from "@/lib/viewerHotkeys";
import {
  compileGroundedFinding,
  createBlankReportFinding,
  mergeReportFindings,
  parseRadiologyReport,
  splitReportFinding,
  type GroundedSpot,
  type ReportFindingDraft,
} from "@/lib/reportParser";
import type { CaseData, FindingRole } from "@/lib/types";

const ROLE_META: Record<
  FindingRole,
  { label: string; variant: "accent" | "neutral" | "warning" | "info" }
> = {
  key: { label: "Key", variant: "accent" },
  secondary: { label: "Secondary", variant: "info" },
  incidental: { label: "Pitfall", variant: "warning" },
  pertinent_negative: { label: "Negative", variant: "neutral" },
};

const ROLE_ORDER: FindingRole[] = ["key", "secondary", "incidental", "pertinent_negative"];

const SAMPLE_REPORT_TEXT = `CLINICAL HISTORY: 64-year-old smoker with persistent cough.
TECHNIQUE: Contrast-enhanced CT chest.

FINDINGS:
Lungs: Spiculated 1.8 cm solid pulmonary nodule in the right upper lobe with pleural tethering. No pneumothorax or pleural effusion.
Mediastinum: Enlarged 1.6 cm right paratracheal lymph node (station 4R). Heart size is normal.
Bones: No aggressive osseous lesion.

IMPRESSION:
1. Spiculated 1.8 cm right upper lobe pulmonary nodule, suspicious for primary bronchogenic carcinoma.
2. Enlarged station 4R right paratracheal lymphadenopathy.`;

function nextRole(role: FindingRole): FindingRole {
  const idx = ROLE_ORDER.indexOf(role);
  return ROLE_ORDER[(idx + 1) % ROLE_ORDER.length];
}

function formatSpotSummary(spot: GroundedSpot, index: number): string {
  const parts: string[] = [`#${index + 1}`];
  if (typeof spot.sliceIndex === "number") {
    parts.push(`S${displaySliceNumber(spot.sliceIndex)}`);
  }
  if (typeof spot.windowWidth === "number" && typeof spot.windowCenter === "number") {
    parts.push(`W${Math.round(spot.windowWidth)}/L${Math.round(spot.windowCenter)}`);
  }
  if (typeof spot.zoom === "number" && Math.abs(spot.zoom - 1) > 0.08) {
    parts.push(`${spot.zoom.toFixed(1)}×`);
  }
  if (spot.layout && spot.layout !== "1x1") {
    parts.push(spot.layout);
  }
  return parts.join(" · ");
}

async function transcribeRecording(audio: Recording): Promise<string> {
  const res = await fetch("/api/transcribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      audio: { base64: audio.base64, mime: audio.mimeType || "audio/webm" },
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    transcript?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || `Transcription failed (${res.status})`);
  }
  return (data.transcript ?? "").trim();
}

export interface ReportGrounderProps {
  caseData: CaseData;
  drafts: ReportFindingDraft[];
  onDraftsChange: React.Dispatch<React.SetStateAction<ReportFindingDraft[]>>;
  armedId: string | null;
  onArmChange: (id: string | null) => void;
  rawReport: string;
  onRawReportChange: (value: string) => void;
  caseContextNote: string;
  onCaseContextNoteChange: (value: string) => void;
  onJumpToSpot: (spot: GroundedSpot) => void;
  onSaved: (updated: CaseData, approvedCount: number) => void;
  viewerReady: boolean;
}

export function ReportGrounder({
  caseData,
  drafts,
  onDraftsChange,
  armedId,
  onArmChange,
  rawReport,
  onRawReportChange,
  caseContextNote,
  onCaseContextNoteChange,
  onJumpToSpot,
  onSaved,
  viewerReady,
}: ReportGrounderProps) {
  const { toast } = useToast();
  const recorder = useRecorder();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [reportOpen, setReportOpen] = useState(drafts.length === 0);
  const [caseContextOpen, setCaseContextOpen] = useState(Boolean(caseContextNote.trim()));
  const [showNegatives, setShowNegatives] = useState(false);
  const [parsedMeta, setParsedMeta] = useState<{
    clinicalHistory?: string;
    technique?: string;
    primaryDiagnosis?: string;
  }>({});
  const [saving, setSaving] = useState(false);

  // Voice target: "case" for case-level context, or a finding draft id.
  const [micTarget, setMicTarget] = useState<string | null>(null);
  const [transcribingTarget, setTranscribingTarget] = useState<string | null>(null);
  const [micElapsedSec, setMicElapsedSec] = useState(0);

  useEffect(() => {
    if (!micTarget) {
      setMicElapsedSec(0);
      return;
    }
    const started = Date.now();
    const timer = window.setInterval(() => {
      setMicElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 250);
    return () => window.clearInterval(timer);
  }, [micTarget]);

  const visibleDrafts = useMemo(
    () =>
      drafts.filter(
        (d) => showNegatives || d.role !== "pertinent_negative" || d.spots.length > 0 || d.id === armedId
      ),
    [drafts, showNegatives, armedId]
  );

  const hiddenNegativeCount = useMemo(
    () =>
      drafts.filter(
        (d) => d.role === "pertinent_negative" && d.spots.length === 0 && d.id !== armedId
      ).length,
    [drafts, armedId]
  );

  const positiveDrafts = useMemo(
    () => drafts.filter((d) => d.role !== "pertinent_negative" || d.spots.length > 0),
    [drafts]
  );
  const pinnedFindingsCount = useMemo(
    () => drafts.filter((d) => d.spots.length > 0).length,
    [drafts]
  );
  const totalSpotsCount = useMemo(
    () => drafts.reduce((sum, d) => sum + d.spots.length, 0),
    [drafts]
  );
  const progressPct =
    positiveDrafts.length > 0
      ? Math.min(100, Math.round((pinnedFindingsCount / positiveDrafts.length) * 100))
      : 0;

  // Fast keyboard stepping through finding cards (↑ / ↓) and Esc to disarm.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTextTarget(e.target)) return;
      if (e.key === "Escape" && armedId) {
        e.preventDefault();
        onArmChange(null);
        return;
      }
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && visibleDrafts.length > 0 && armedId) {
        const idx = visibleDrafts.findIndex((d) => d.id === armedId);
        if (idx < 0) return;
        const nextIdx =
          e.key === "ArrowDown"
            ? Math.min(visibleDrafts.length - 1, idx + 1)
            : Math.max(0, idx - 1);
        if (nextIdx !== idx) {
          e.preventDefault();
          onArmChange(visibleDrafts[nextIdx].id);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [armedId, onArmChange, visibleDrafts]);

  const handleParseReport = useCallback(
    (sourceText?: string) => {
      const text = (sourceText ?? rawReport).trim();
      if (!text) {
        toast({
          variant: "warning",
          title: "Paste or upload a report first",
          description: "Enter the radiology report text to list its findings.",
        });
        return;
      }
      const parsed = parseRadiologyReport(text);
      if (parsed.findings.length === 0) {
        toast({
          variant: "warning",
          title: "No findings detected",
          description: "Try one finding per line, or add a blank finding card below.",
        });
        return;
      }
      setParsedMeta({
        clinicalHistory: parsed.clinicalHistory,
        technique: parsed.technique,
        primaryDiagnosis: parsed.primaryDiagnosis,
      });
      onDraftsChange((prev) => {
        // Keep any already-pinned cards if the author is re-parsing fresh text.
        const pinnedExisting = prev.filter((item) => item.spots.length > 0);
        const existingLines = new Set(
          pinnedExisting.map((item) => item.reportLine.trim().toLowerCase())
        );
        const fresh = parsed.findings.filter(
          (item) => !existingLines.has(item.reportLine.trim().toLowerCase())
        );
        return [...pinnedExisting, ...fresh];
      });
      const firstActionable =
        parsed.findings.find((f) => f.role !== "pertinent_negative") ?? parsed.findings[0];
      if (firstActionable) onArmChange(firstActionable.id);
      setReportOpen(false);
      toast({
        variant: "success",
        title: `${parsed.findings.length} finding${parsed.findings.length === 1 ? "" : "s"} listed`,
        description: "Click on the scan to pin spots for the highlighted card.",
      });
    },
    [rawReport, onDraftsChange, onArmChange, toast]
  );

  const handleFileUpload = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      try {
        const text = await file.text();
        onRawReportChange(text);
        handleParseReport(text);
      } catch (err) {
        toast({
          variant: "danger",
          title: "Couldn't read report file",
          description: err instanceof Error ? err.message : undefined,
        });
      }
    },
    [onRawReportChange, handleParseReport, toast]
  );

  const toggleMic = useCallback(
    async (target: string) => {
      if (!recorder.supported) {
        toast({
          variant: "warning",
          title: "Microphone unavailable",
          description: "This browser doesn't support audio capture — type your context directly.",
        });
        return;
      }
      if (transcribingTarget) return;

      // Stop current recording and transcribe.
      if (micTarget === target) {
        setMicTarget(null);
        setTranscribingTarget(target);
        try {
          const audio = await recorder.stop();
          if (!audio || !audio.base64) {
            toast({
              variant: "warning",
              title: "No audio captured",
              description: "Speak for a second before stopping the mic.",
            });
            return;
          }
          const transcript = await transcribeRecording(audio);
          if (!transcript) {
            toast({
              variant: "warning",
              title: "No speech recognized",
              description: "Try speaking closer to the mic or type the note directly.",
            });
            return;
          }
          if (target === "case") {
            onCaseContextNoteChange(
              caseContextNote.trim() ? `${caseContextNote.trim()}\n${transcript}` : transcript
            );
          } else {
            onDraftsChange((prev) =>
              prev.map((d) =>
                d.id === target
                  ? {
                      ...d,
                      authorContext: d.authorContext.trim()
                        ? `${d.authorContext.trim()} ${transcript}`
                        : transcript,
                    }
                  : d
              )
            );
          }
          toast({
            variant: "success",
            title: target === "case" ? "Case voice note added" : "Finding context added",
            description: transcript.length > 90 ? `${transcript.slice(0, 90)}…` : transcript,
          });
        } catch (err) {
          toast({
            variant: "danger",
            title: "Couldn't transcribe voice note",
            description: err instanceof Error ? err.message : undefined,
          });
        } finally {
          setTranscribingTarget(null);
        }
        return;
      }

      // If another target is currently recording, stop it cleanly first.
      if (micTarget) {
        await recorder.stop().catch(() => null);
        setMicTarget(null);
      }

      try {
        await recorder.start();
        setMicTarget(target);
      } catch (err) {
        toast({
          variant: "danger",
          title: "Microphone access denied",
          description:
            err instanceof Error
              ? err.message
              : "Allow mic access in your browser address bar, or type notes directly.",
        });
      }
    },
    [
      recorder,
      micTarget,
      transcribingTarget,
      caseContextNote,
      onCaseContextNoteChange,
      onDraftsChange,
      toast,
    ]
  );

  const patchDraft = useCallback(
    (id: string, patch: Partial<ReportFindingDraft>) => {
      onDraftsChange((prev) => prev.map((d) => (d.id === id ? { ...d, ...patch } : d)));
    },
    [onDraftsChange]
  );

  const removeSpot = useCallback(
    (draftId: string, spotId: string) => {
      onDraftsChange((prev) =>
        prev.map((d) =>
          d.id === draftId ? { ...d, spots: d.spots.filter((s) => s.id !== spotId) } : d
        )
      );
    },
    [onDraftsChange]
  );

  const addBlankFinding = useCallback(() => {
    const blank = createBlankReportFinding(drafts.length);
    onDraftsChange((prev) => [...prev, blank]);
    onArmChange(blank.id);
  }, [drafts.length, onDraftsChange, onArmChange]);

  const moveDraft = useCallback(
    (id: string, dir: -1 | 1) => {
      onDraftsChange((prev) => {
        const idx = prev.findIndex((d) => d.id === id);
        const nextIdx = idx + dir;
        if (idx < 0 || nextIdx < 0 || nextIdx >= prev.length) return prev;
        const copy = [...prev];
        [copy[idx], copy[nextIdx]] = [copy[nextIdx], copy[idx]];
        return copy;
      });
    },
    [onDraftsChange]
  );

  const splitDraft = useCallback(
    (id: string) => {
      onDraftsChange((prev) => {
        const idx = prev.findIndex((d) => d.id === id);
        if (idx < 0) return prev;
        const [a, b] = splitReportFinding(prev[idx]);
        const copy = [...prev];
        copy.splice(idx, 1, a, b);
        return copy;
      });
    },
    [onDraftsChange]
  );

  const mergeWithNext = useCallback(
    (id: string) => {
      onDraftsChange((prev) => {
        const idx = prev.findIndex((d) => d.id === id);
        if (idx < 0 || idx + 1 >= prev.length) return prev;
        const merged = mergeReportFindings(prev[idx], prev[idx + 1]);
        const copy = [...prev];
        copy.splice(idx, 2, merged);
        return copy;
      });
    },
    [onDraftsChange]
  );

  const deleteDraft = useCallback(
    (id: string) => {
      onDraftsChange((prev) => prev.filter((d) => d.id !== id));
      if (armedId === id) onArmChange(null);
    },
    [onDraftsChange, armedId, onArmChange]
  );

  const handleSaveTeachingMap = useCallback(async () => {
    const grounded = drafts.filter((d) => d.spots.length > 0);
    if (grounded.length === 0) {
      toast({
        variant: "warning",
        title: "Pin at least one finding first",
        description: "Click a finding card, then click its location on the DICOM scan.",
      });
      return;
    }
    setSaving(true);
    try {
      const compiled = grounded.map((d, idx) => compileGroundedFinding(d, idx + 1));
      const res = await fetch(
        `/api/cases/${encodeURIComponent(caseData.caseId)}/report-grounding`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            rawReport: rawReport.trim() || undefined,
            caseContextNote: caseContextNote.trim() || undefined,
            clinicalHistory: parsedMeta.clinicalHistory,
            technique: parsedMeta.technique,
            primaryDiagnosis: parsedMeta.primaryDiagnosis,
            findings: compiled,
            autoApprove: true,
          }),
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        case?: CaseData;
        savedCount?: number;
        approvedCount?: number;
        approvalWarnings?: string[];
        error?: string;
      };
      if (!res.ok || !data.case) {
        throw new Error(data.error || `Save failed (${res.status})`);
      }
      onArmChange(null);
      onSaved(data.case, data.approvedCount ?? data.savedCount ?? grounded.length);
      toast({
        variant: "success",
        title: `Teaching map saved (${data.savedCount ?? grounded.length} findings)`,
        description:
          data.approvalWarnings && data.approvalWarnings.length > 0
            ? `${data.approvedCount ?? 0} auto-approved. Review remaining anchors below.`
            : "Every clicked spot, window, zoom, layout, and voice note is now ready for the AI tutor.",
      });
    } catch (err) {
      toast({
        variant: "danger",
        title: "Couldn't save teaching map",
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setSaving(false);
    }
  }, [
    drafts,
    caseData.caseId,
    rawReport,
    caseContextNote,
    parsedMeta,
    onArmChange,
    onSaved,
    toast,
  ]);

  return (
    <div className="flex flex-col gap-3">
      {/* 1. Source radiology report box (collapsible once parsed) */}
      <Card padded={false} className="overflow-hidden">
        <button
          type="button"
          onClick={() => setReportOpen((o) => !o)}
          className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-overlay/60"
          aria-expanded={reportOpen}
        >
          <span className="flex items-center gap-2 text-xs font-semibold text-primary">
            <FileText className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
            Radiology report
            {rawReport.trim() && (
              <Badge variant="neutral" className="font-normal">
                {drafts.length} listed
              </Badge>
            )}
          </span>
          {reportOpen ? (
            <ChevronUp className="h-4 w-4 text-muted" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-4 w-4 text-muted" aria-hidden="true" />
          )}
        </button>

        {reportOpen && (
          <div className="flex flex-col gap-2.5 border-t border-subtle p-3.5">
            <Textarea
              rows={5}
              value={rawReport}
              onChange={(e) => onRawReportChange(e.target.value)}
              placeholder={
                "Paste the radiology report (FINDINGS / IMPRESSION) or one finding per line…\n\nExample:\nLungs: 1.8 cm spiculated RUL pulmonary nodule.\nMediastinum: Enlarged 4R paratracheal lymph node."
              }
              className="text-xs leading-relaxed"
              aria-label="Radiology report text"
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                leadingIcon={<Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
                onClick={() => handleParseReport()}
                disabled={!rawReport.trim()}
              >
                List findings
              </Button>
              <Button
                size="sm"
                variant="secondary"
                leadingIcon={<Upload className="h-3.5 w-3.5" aria-hidden="true" />}
                onClick={() => fileInputRef.current?.click()}
              >
                Upload .txt
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.md,.json,text/plain"
                className="sr-only"
                onChange={handleFileUpload}
              />
              <Button
                size="sm"
                variant="ghost"
                leadingIcon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                onClick={addBlankFinding}
              >
                Blank card
              </Button>
              {!rawReport.trim() && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    onRawReportChange(SAMPLE_REPORT_TEXT);
                    handleParseReport(SAMPLE_REPORT_TEXT);
                  }}
                >
                  Sample report
                </Button>
              )}
            </div>
            <p className="text-[11px] leading-relaxed text-muted">
              Instant local parser — no LLM guesswork. Edit, split, or merge any card before clicking spots on the scan.
            </p>
          </div>
        )}
      </Card>

      {/* 2. Case-level context & voice pearl (compact bar until opened or recording) */}
      <Card padded={false} className="overflow-hidden">
        <div className="flex items-center justify-between gap-2 px-3.5 py-2">
          <button
            type="button"
            onClick={() => setCaseContextOpen((o) => !o)}
            aria-expanded={caseContextOpen || micTarget === "case" || transcribingTarget === "case"}
            className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors duration-150 hover:text-accent"
          >
            <span className="truncate text-xs font-semibold text-primary">
              Case-level context
            </span>
            {caseContextNote.trim() ? (
              <Badge variant="accent" className="shrink-0 font-normal">
                Added
              </Badge>
            ) : (
              <span className="hidden truncate text-[11px] text-muted sm:inline">
                Optional takeaway
              </span>
            )}
            {caseContextOpen || micTarget === "case" || transcribingTarget === "case" ? (
              <ChevronUp className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
            )}
          </button>
          <Button
            size="sm"
            variant={micTarget === "case" ? "danger" : "secondary"}
            onClick={() => {
              setCaseContextOpen(true);
              void toggleMic("case");
            }}
            disabled={transcribingTarget !== null && transcribingTarget !== "case"}
            loading={transcribingTarget === "case"}
            leadingIcon={
              micTarget === "case" ? (
                <Square className="h-3 w-3 fill-current" aria-hidden="true" />
              ) : (
                <Mic className="h-3.5 w-3.5" aria-hidden="true" />
              )
            }
            aria-label={micTarget === "case" ? "Stop recording case context" : "Record case context"}
          >
            {micTarget === "case" ? `Stop ${micElapsedSec}s` : "Mic"}
          </Button>
        </div>
        {(caseContextOpen || micTarget === "case" || transcribingTarget === "case") && (
          <div className="border-t border-subtle px-3.5 py-2.5">
            <Textarea
              rows={2}
              value={caseContextNote}
              onChange={(e) => onCaseContextNoteChange(e.target.value)}
              placeholder="Tap Mic or type search pattern, clinical vignette, or unifying takeaway…"
              className="text-xs leading-relaxed"
              aria-label="Case-level teaching context"
            />
          </div>
        )}
      </Card>

      {/* 3. Finding cards progress header */}
      <div className="flex flex-col gap-2 rounded-xl border border-subtle bg-surface px-3.5 py-2.5 shadow-sm">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs">
            <span className="font-semibold text-primary">Findings to pin</span>
            <span className="tabular-nums text-muted">
              {pinnedFindingsCount}/{Math.max(positiveDrafts.length, pinnedFindingsCount)} pinned ·{" "}
              {totalSpotsCount} {totalSpotsCount === 1 ? "spot" : "spots"}
            </span>
          </div>
          <Button
            size="sm"
            variant="ghost"
            leadingIcon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
            onClick={addBlankFinding}
          >
            Add
          </Button>
        </div>
        <div className="h-1 w-full overflow-hidden rounded-full bg-overlay">
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-200 ease-draw"
            style={{ width: `${progressPct}%` }}
          />
        </div>
        {hiddenNegativeCount > 0 && (
          <button
            type="button"
            onClick={() => setShowNegatives((v) => !v)}
            className="self-start text-[11px] font-medium text-muted underline-offset-2 transition-colors duration-150 hover:text-primary hover:underline"
          >
            {showNegatives
              ? "Hide unpinned pertinent negatives"
              : `Show ${hiddenNegativeCount} pertinent negative${hiddenNegativeCount === 1 ? "" : "s"}`}
          </button>
        )}
      </div>

      {/* 4. Interactive finding cards list */}
      {visibleDrafts.length === 0 ? (
        <div className="rounded-xl border border-dashed border-strong bg-surface/60 px-4 py-6 text-center">
          <Crosshair className="mx-auto mb-2 h-5 w-5 text-muted" aria-hidden="true" />
          <p className="text-xs font-semibold text-primary">No finding cards yet</p>
          <p className="mt-1 text-[11px] leading-relaxed text-muted">
            Paste a report above and click <span className="font-medium text-secondary">List findings</span>, or add a blank card to click spots directly on the DICOM scan.
          </p>
        </div>
      ) : (
        <ul className="flex flex-col gap-2.5" aria-label="Report findings to ground">
          {visibleDrafts.map((draft, idx) => {
            const armed = armedId === draft.id;
            const roleMeta = ROLE_META[draft.role];
            const isRecordingThis = micTarget === draft.id;
            const isTranscribingThis = transcribingTarget === draft.id;
            const isPinned = draft.spots.length > 0;

            return (
              <li
                key={draft.id}
                className={cn(
                  "rounded-xl border bg-elevated transition-[border-color,box-shadow,background-color] duration-150 ease-draw",
                  armed
                    ? "border-accent bg-accent-muted/15 shadow-md ring-1 ring-accent/35"
                    : isPinned
                      ? "border-success/35 shadow-sm hover:border-success/60"
                      : "border-subtle shadow-sm hover:border-strong"
                )}
              >
                {/* Card header — clicking selects & arms this finding for DICOM pinning */}
                <div className="flex items-start gap-2 p-3">
                  <button
                    type="button"
                    onClick={() => onArmChange(armed ? null : draft.id)}
                    className="flex min-w-0 flex-1 items-start gap-2.5 text-left focus-visible:outline-none"
                    aria-pressed={armed}
                  >
                    <span
                      className={cn(
                        "mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold tabular-nums transition-colors duration-150",
                        armed
                          ? "bg-accent text-accent-foreground"
                          : isPinned
                            ? "bg-success/15 text-success"
                            : "bg-overlay text-secondary"
                      )}
                    >
                      {isPinned && !armed ? (
                        <Check className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        idx + 1
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-primary">
                          {draft.label || "Untitled finding"}
                        </span>
                        {armed && (
                          <Badge variant="accent" dot>
                            Pinning
                          </Badge>
                        )}
                      </div>
                      {!armed && draft.reportLine && draft.reportLine !== draft.label && (
                        <p className="mt-0.5 line-clamp-1 text-[11px] text-muted">
                          {draft.reportLine}
                        </p>
                      )}
                    </div>
                  </button>

                  {/* Role badge toggle + Per-finding Mic */}
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => patchDraft(draft.id, { role: nextRole(draft.role) })}
                      title="Click to cycle finding role"
                      className="rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <Badge variant={roleMeta.variant}>{roleMeta.label}</Badge>
                    </button>
                    <button
                      type="button"
                      onClick={() => void toggleMic(draft.id)}
                      disabled={
                        transcribingTarget !== null && transcribingTarget !== draft.id
                      }
                      aria-label={
                        isRecordingThis
                          ? `Stop voice note for ${draft.label || "finding"}`
                          : `Record extra context for ${draft.label || "finding"}`
                      }
                      title={
                        isRecordingThis
                          ? `Stop recording (${micElapsedSec}s)`
                          : "Record spoken context for this finding"
                      }
                      className={cn(
                        "inline-flex h-7 items-center justify-center gap-1 rounded-lg border px-2 text-[11px] font-semibold transition-[background-color,border-color,color,transform] duration-150 ease-draw active:scale-95",
                        isRecordingThis
                          ? "animate-mic-pulse border-danger bg-danger text-white"
                          : "border-strong/70 bg-surface text-secondary hover:border-accent/60 hover:text-accent"
                      )}
                    >
                      {isTranscribingThis ? (
                        <Spinner size="sm" label="Transcribing" />
                      ) : isRecordingThis ? (
                        <>
                          <Square className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                          <span className="tabular-nums">{micElapsedSec}s</span>
                        </>
                      ) : (
                        <Mic className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Pinned spot chips — visible even when collapsed */}
                {draft.spots.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 px-3 pb-2.5">
                    {draft.spots.map((spot, sIdx) => (
                      <span
                        key={spot.id}
                        className="inline-flex items-center overflow-hidden rounded-md border border-accent/25 bg-accent-muted/40 text-[11px] font-medium text-accent"
                      >
                        <button
                          type="button"
                          onClick={() => onJumpToSpot(spot)}
                          title="Jump viewer to this pinned slice, window, zoom, and layout"
                          className="px-2 py-0.5 font-mono text-[10px] tabular-nums transition-colors duration-150 hover:bg-accent/15"
                        >
                          {formatSpotSummary(spot, sIdx)}
                        </button>
                        <button
                          type="button"
                          onClick={() => removeSpot(draft.id, spot.id)}
                          aria-label={`Remove spot ${sIdx + 1}`}
                          className="border-l border-accent/20 px-1.5 py-0.5 text-accent/70 transition-colors duration-150 hover:bg-danger/15 hover:text-danger"
                        >
                          <X className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {/* Expanded inline controls for the armed finding card */}
                {armed && (
                  <div className="flex flex-col gap-2.5 border-t border-subtle/80 bg-surface/75 p-3">
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-accent/25 bg-accent-muted/35 px-2.5 py-1.5 text-[11px] text-accent">
                      <span className="flex items-center gap-1.5 font-medium">
                        <Crosshair className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        {viewerReady
                          ? "Click on the scan to drop 1 or more spots (tracks W/L, zoom, pan & layout)"
                          : "Waiting for DICOM viewer to finish loading…"}
                      </span>
                    </div>

                    <Input
                      value={draft.label}
                      onChange={(e) => patchDraft(draft.id, { label: e.target.value })}
                      placeholder="Short finding title (e.g. Spiculated RUL nodule)"
                      aria-label="Finding title"
                      className="h-9 text-xs font-medium"
                    />

                    <Textarea
                      rows={2}
                      value={draft.reportLine}
                      onChange={(e) => patchDraft(draft.id, { reportLine: e.target.value })}
                      placeholder="Report line / gold wording…"
                      aria-label="Report wording"
                      className="text-xs leading-relaxed"
                    />

                    <Textarea
                      rows={2}
                      value={draft.authorContext}
                      onChange={(e) => patchDraft(draft.id, { authorContext: e.target.value })}
                      placeholder="Extra teaching context, mimics, or windowing tip (tap Mic above to dictate)…"
                      aria-label="Extra teaching context"
                      className="text-xs leading-relaxed"
                    />

                    <div className="flex flex-wrap items-center justify-between gap-1 pt-0.5">
                      <div className="flex items-center gap-1">
                        <IconButton
                          size="sm"
                          variant="ghost"
                          aria-label="Move finding up"
                          disabled={idx === 0}
                          onClick={() => moveDraft(draft.id, -1)}
                        >
                          <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                        </IconButton>
                        <IconButton
                          size="sm"
                          variant="ghost"
                          aria-label="Move finding down"
                          disabled={idx === visibleDrafts.length - 1}
                          onClick={() => moveDraft(draft.id, 1)}
                        >
                          <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                        </IconButton>
                        <Button
                          size="sm"
                          variant="ghost"
                          leadingIcon={<Scissors className="h-3 w-3" aria-hidden="true" />}
                          onClick={() => splitDraft(draft.id)}
                          className="h-7 px-2 text-[11px]"
                        >
                          Split
                        </Button>
                        {idx < visibleDrafts.length - 1 && (
                          <Button
                            size="sm"
                            variant="ghost"
                            leadingIcon={<GitMerge className="h-3 w-3" aria-hidden="true" />}
                            onClick={() => mergeWithNext(draft.id)}
                            className="h-7 px-2 text-[11px]"
                          >
                            Merge
                          </Button>
                        )}
                      </div>
                      <IconButton
                        size="sm"
                        variant="danger"
                        aria-label="Delete finding card"
                        onClick={() => deleteDraft(draft.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </IconButton>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {/* 5. Sticky save & compile CTA */}
      <div className="sticky bottom-0 z-10 flex flex-col gap-1.5 rounded-xl border border-subtle bg-surface/95 p-3 shadow-md backdrop-blur-sm">
        <Button
          onClick={() => void handleSaveTeachingMap()}
          loading={saving}
          disabled={pinnedFindingsCount === 0 || saving}
          leadingIcon={<Check className="h-4 w-4" aria-hidden="true" />}
          className="w-full"
        >
          {pinnedFindingsCount > 0
            ? `Save teaching map (${pinnedFindingsCount} pinned · ${totalSpotsCount} ${totalSpotsCount === 1 ? "spot" : "spots"})`
            : "Pin a finding on the scan to save"}
        </Button>
        <p className="text-center text-[11px] text-muted">
          Auto-approves your pinned map so the AI tutor &amp; viva exam teach directly from your clicks.
        </p>
      </div>
    </div>
  );
}

/**
 * Live reticle pin markers rendered over the DICOM canvas for every pinned spot
 * on the active slice/series of the currently armed finding card.
 */
export function GroundedPinsOverlay({
  spots,
  activeSeriesUID,
  activeSliceIndex,
}: {
  spots: GroundedSpot[];
  activeSeriesUID?: string;
  activeSliceIndex?: number;
}) {
  const visible = spots.filter((spot) => {
    if (activeSeriesUID && spot.seriesInstanceUID && spot.seriesInstanceUID !== activeSeriesUID) {
      return false;
    }
    if (
      typeof activeSliceIndex === "number" &&
      typeof spot.sliceIndex === "number" &&
      spot.sliceIndex !== activeSliceIndex
    ) {
      return false;
    }
    return true;
  });

  if (visible.length === 0) return null;

  return (
    <div className="pointer-events-none absolute inset-0 z-15">
      {visible.map((spot) => {
        const number = spots.indexOf(spot) + 1;
        return (
          <div
            key={spot.id}
            className="absolute -translate-x-1/2 -translate-y-1/2"
            style={{
              left: `${(spot.marker.x_pct * 100).toFixed(2)}%`,
              top: `${(spot.marker.y_pct * 100).toFixed(2)}%`,
            }}
          >
            <span className="relative flex h-7 w-7 items-center justify-center rounded-full border-2 border-ink bg-black/70 text-[11px] font-bold tabular-nums text-ink shadow-annotation">
              {number}
            </span>
          </div>
        );
      })}
    </div>
  );
}
