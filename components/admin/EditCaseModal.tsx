"use client";

// Edit a case's clinical stem, diagnosis/pedagogy metadata, status, and study links.
// Study links drive the patient chronology: each linked study has a role
// (current/prior/comparison) and an order so a case can compare prior vs current.
// Studies are shown chronologically (oldest first) from the patient's timeline.

import { useEffect, useState } from "react";
import {
  Button,
  cn,
  Field,
  Input,
  Modal,
  Select,
  Spinner,
  useToast,
} from "@/components/ui";
import {
  CaseDetailsForm,
  EMPTY_CASE_DETAILS,
  validateCaseDetails,
  type CaseDetailsValue,
} from "@/components/cases/CaseDetailsForm";
import { fetchCaseDetail, updateCase, type UpdateCaseInput } from "./api";
import { formatStudyDate } from "./format";
import {
  STUDY_ROLES,
  type Author,
  type Case,
  type CaseStatus,
  type CaseStudyRef,
  type Patient,
  type PatientSex,
  type Study,
  type StudyRole,
  type TargetLevel,
} from "./types";

/** Populate the shared CaseDetailsForm value from a loaded Case document. */
export function caseToDetailsValue(c: Case): CaseDetailsValue {
  return {
    title: c.title,
    modality: c.modality || "CT",
    specialty: c.specialty ?? "",
    difficulty: c.difficulty ?? "",
    system: c.system ?? "",
    tags: [...(c.tags ?? [])],
    authorId: c.authorId ?? "",
    clinicalHistory: c.clinicalHistory ?? "",
    patientAge: c.patientAge ?? "",
    patientSex: c.patientSex ?? "",
    technique: c.technique ?? "",
    primaryDiagnosis: c.primaryDiagnosis ?? "",
    differentials: [...(c.differentials ?? [])],
    targetLevel: c.targetLevel ?? "",
    learningObjectives: [...(c.learningObjectives ?? [])],
    discussion: c.discussion ?? "",
    references: [...(c.references ?? [])],
  };
}

/**
 * Build the PATCH /api/admin/cases/[caseId] payload including clinical metadata
 * fields so blanked strings/arrays clear stale values on save (`pickPresentDetails`).
 */
export function buildEditCasePatch(
  details: CaseDetailsValue,
  status: CaseStatus,
  studyRefs: CaseStudyRef[]
): UpdateCaseInput {
  return {
    title: details.title.trim(),
    modality: details.modality,
    specialty: details.specialty || null,
    status,
    studyRefs,
    difficulty: details.difficulty || null,
    system: details.system || null,
    tags: details.tags.map((t) => t.trim()).filter(Boolean),
    authorId: details.authorId || null,
    clinicalHistory: details.clinicalHistory.trim(),
    patientAge: details.patientAge.trim(),
    patientSex: (details.patientSex || "") as unknown as PatientSex,
    technique: details.technique.trim(),
    primaryDiagnosis: details.primaryDiagnosis.trim(),
    differentials: details.differentials.map((d) => d.trim()).filter(Boolean),
    targetLevel: (details.targetLevel || "") as unknown as TargetLevel,
    learningObjectives: details.learningObjectives.map((l) => l.trim()).filter(Boolean),
    discussion: details.discussion.trim(),
    references: details.references.map((r) => r.trim()).filter(Boolean),
  };
}

/** A study from the patient timeline + whether/how the case links it. */
interface LinkRow {
  study: Study;
  linked: boolean;
  role: StudyRole;
  order: number;
  /** The series this case used (preserved from the existing ref; [] = all). */
  caseSeriesInstanceUIDs: string[];
}

export function EditCaseModal({
  caseId,
  authors = [],
  onClose,
  onSaved,
}: {
  caseId: string | null;
  authors?: Author[];
  onClose: () => void;
  onSaved: (updated: Case) => void;
}) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [details, setDetails] = useState<CaseDetailsValue>(EMPTY_CASE_DETAILS);
  const [status, setStatus] = useState<CaseStatus>("draft");
  const [patient, setPatient] = useState<Patient | null>(null);
  const [links, setLinks] = useState<LinkRow[]>([]);

  useEffect(() => {
    if (!caseId) return;
    let active = true;
    setLoading(true);
    setSubmitAttempted(false);
    setError(null);
    fetchCaseDetail(caseId)
      .then(({ case: c, patient, studies }) => {
        if (!active) return;
        setDetails(caseToDetailsValue(c));
        setStatus(c.status);
        setPatient(patient);
        const refByUid = new Map<string, CaseStudyRef>(
          (c.studyRefs ?? []).map((r) => [r.studyInstanceUID, r])
        );
        setLinks(
          studies.map((study, i) => {
            const ref = refByUid.get(study.studyInstanceUID);
            return {
              study,
              linked: !!ref,
              role: (ref?.role as StudyRole) ?? (i === studies.length - 1 ? "current" : "prior"),
              order: ref?.order ?? i,
              caseSeriesInstanceUIDs: ref?.seriesInstanceUIDs ?? [],
            };
          })
        );
      })
      .catch((e) => active && setError((e as Error).message))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [caseId]);

  function updateLink(uid: string, patch: Partial<LinkRow>) {
    setLinks((prev) =>
      prev.map((l) => (l.study.studyInstanceUID === uid ? { ...l, ...patch } : l))
    );
  }

  async function save() {
    if (!caseId || saving) return;
    setSubmitAttempted(true);
    const errors = validateCaseDetails(details);
    if (errors.title) {
      toast({ title: errors.title, variant: "danger" });
      return;
    }
    setSaving(true);
    try {
      const studyRefs: CaseStudyRef[] = links
        .filter((l) => l.linked)
        .sort((a, b) => a.order - b.order)
        .map((l, i) => ({
          studyInstanceUID: l.study.studyInstanceUID,
          // Preserve the series the case used (empty = all of the study's series).
          seriesInstanceUIDs: l.caseSeriesInstanceUIDs,
          role: l.role,
          order: i,
        }));
      const updated = await updateCase(caseId, buildEditCasePatch(details, status, studyRefs));
      toast({ title: "Case updated", variant: "success" });
      onSaved(updated);
    } catch (e) {
      toast({
        title: "Could not save",
        description: (e as Error).message,
        variant: "danger",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={caseId != null}
      onClose={() => !saving && onClose()}
      size="xl"
      title="Edit case"
      description="Update clinical stem, diagnosis, pedagogy, status, and linked studies."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={save} loading={saving} disabled={loading || !!error}>
            Save changes
          </Button>
        </>
      }
    >
      {loading ? (
        <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted">
          <Spinner size="sm" label="Loading case" />
          Loading case…
        </div>
      ) : error ? (
        <div className="rounded-lg border border-danger/30 bg-danger/5 px-4 py-3 text-sm text-danger">
          {error}
        </div>
      ) : (
        <div className="flex max-h-[68vh] flex-col gap-6 overflow-y-auto pr-1">
          <CaseDetailsForm
            value={details}
            onChange={(patch) => setDetails((d) => ({ ...d, ...patch }))}
            authors={authors}
            showTitleError={submitAttempted}
          />

          <div className="border-t border-subtle pt-4">
            <Field label="Publish status">
              {(p) => (
                <Select
                  {...p}
                  value={status}
                  onChange={(e) => setStatus(e.target.value as CaseStatus)}
                >
                  <option value="draft">Draft</option>
                  <option value="published">Published</option>
                </Select>
              )}
            </Field>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-primary">
                Patient chronology
              </h3>
              {patient && (
                <span className="text-xs text-muted">{patient.displayName}</span>
              )}
            </div>
            {links.length === 0 ? (
              <p className="rounded-lg border border-dashed border-strong bg-surface/50 px-3 py-4 text-center text-xs text-muted">
                {patient
                  ? "This patient has no studies yet."
                  : "No patient is attached to this case."}
              </p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {links.map((l) => (
                  <li
                    key={l.study.studyInstanceUID}
                    className={cn(
                      "flex items-center gap-3 rounded-lg border px-3 py-2.5 transition-colors",
                      l.linked
                        ? "border-accent/40 bg-accent/5"
                        : "border-subtle bg-surface"
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={l.linked}
                      onChange={(e) =>
                        updateLink(l.study.studyInstanceUID, { linked: e.target.checked })
                      }
                      className="h-4 w-4 shrink-0 accent-accent"
                      aria-label={`Link study from ${formatStudyDate(l.study.studyDate)}`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-primary">
                        {l.study.description || "Study"}
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 text-xs tabular-nums text-muted">
                        <span>{formatStudyDate(l.study.studyDate)}</span>
                        {l.study.modality && <span>· {l.study.modality}</span>}
                        <span>
                          · {l.study.seriesInstanceUIDs.length} series
                        </span>
                      </div>
                    </div>
                    {l.linked && (
                      <>
                        <Select
                          aria-label="Study role"
                          value={l.role}
                          onChange={(e) =>
                            updateLink(l.study.studyInstanceUID, {
                              role: e.target.value as StudyRole,
                            })
                          }
                          className="h-8 w-32 text-xs"
                        >
                          {STUDY_ROLES.map((r) => (
                            <option key={r} value={r}>
                              {r[0].toUpperCase() + r.slice(1)}
                            </option>
                          ))}
                        </Select>
                        <Input
                          type="number"
                          aria-label="Order"
                          value={l.order}
                          min={0}
                          onChange={(e) =>
                            updateLink(l.study.studyInstanceUID, {
                              order: Number(e.target.value),
                            })
                          }
                          className="h-8 w-16 text-xs tabular-nums"
                        />
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
