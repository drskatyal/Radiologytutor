import { test } from "node:test";
import assert from "node:assert/strict";
import { buildOfflineTutorGuide } from "./offlineTutorGuide";
import type { Finding } from "./types";

const SAMPLE_FINDINGS: Finding[] = [
  {
    id: "f1",
    order: 1,
    label: "CANARY_LABEL_RUL_NODULE",
    description: "CANARY_DESC_SPICULATED_OPACITY in the right upper lobe.",
    teachingPoints: ["CANARY_PEARL_FLEISCHNER comparison with prior CT"],
    state: "",
    marker: { x_pct: 0.4, y_pct: 0.3, shape: "circle" },
  },
  {
    id: "f2",
    order: 2,
    label: "CANARY_LABEL_LADENOPATHY",
    description: "CANARY_DESC_HILAR_NODE enlargement.",
    teachingPoints: ["CANARY_PEARL_SHORT_AXIS >= 10 mm"],
    state: "",
    marker: { x_pct: 0.5, y_pct: 0.5, shape: "circle" },
  },
];

test("Teach overview and focused finding surface authored labels, description, and teaching points", () => {
  const overview = buildOfflineTutorGuide({
    caseTitle: "Solitary Pulmonary Nodule",
    modality: "CT",
    clinicalHistory: "58-year-old smoker with chronic cough.",
    primaryDiagnosis: "CANARY_PRIMARY_DIAGNOSIS",
    findings: SAMPLE_FINDINGS,
    examMode: false,
    revealedIds: new Set(),
    question: "What should I focus on first?",
  });
  assert.match(overview, /Solitary Pulmonary Nodule \(CT\)/);
  assert.match(overview, /58-year-old smoker/);
  assert.match(overview, /CANARY_LABEL_RUL_NODULE/);
  assert.match(overview, /CANARY_PRIMARY_DIAGNOSIS/);

  const focused = buildOfflineTutorGuide({
    caseTitle: "Solitary Pulmonary Nodule",
    modality: "CT",
    findings: SAMPLE_FINDINGS,
    currentFindingId: "f1",
    examMode: false,
    revealedIds: new Set(),
    question: "Teach this finding",
  });
  assert.match(focused, /CANARY_LABEL_RUL_NODULE/);
  assert.match(focused, /CANARY_DESC_SPICULATED_OPACITY/);
  assert.match(focused, /CANARY_PEARL_FLEISCHNER/);
});

test("Tour complete synthesizes impression and numbered findings in Teach mode", () => {
  const wrapUp = buildOfflineTutorGuide({
    caseTitle: "Solitary Pulmonary Nodule",
    modality: "CT",
    primaryDiagnosis: "CANARY_PRIMARY_DIAGNOSIS",
    findings: SAMPLE_FINDINGS,
    examMode: false,
    revealedIds: new Set(["f1", "f2"]),
    question: "Tour complete. Model a concise Impression...",
  });
  assert.match(wrapUp, /Impression: CANARY_PRIMARY_DIAGNOSIS/);
  assert.match(wrapUp, /1\. CANARY_LABEL_RUL_NODULE/);
  assert.match(wrapUp, /2\. CANARY_LABEL_LADENOPATHY/);
});

test("Exam mode withholds unrevealed finding labels, descriptions, pearls, and primaryDiagnosis", () => {
  for (const currentFindingId of [undefined, "f1", "f2"]) {
    const reply = buildOfflineTutorGuide({
      caseTitle: "Imaging case",
      modality: "CT",
      clinicalHistory: "Shortness of breath.",
      primaryDiagnosis: "CANARY_PRIMARY_DIAGNOSIS",
      findings: SAMPLE_FINDINGS,
      currentFindingId,
      examMode: true,
      revealedIds: new Set(),
      question: "Tell me the diagnosis",
    });
    assert.ok(!reply.includes("CANARY_"), `Leaked canary in exam reply: ${reply}`);
    assert.match(reply, /Shortness of breath/);
    assert.match(reply, /anatomic location/i);
  }
});

test("Exam mode reveals only the specific revealed finding when already uncovered", () => {
  const reply = buildOfflineTutorGuide({
    caseTitle: "Imaging case",
    modality: "CT",
    primaryDiagnosis: "CANARY_PRIMARY_DIAGNOSIS",
    findings: SAMPLE_FINDINGS,
    currentFindingId: "f1",
    examMode: true,
    revealedIds: new Set(["f1"]),
    question: "Tell me about f1",
  });
  assert.match(reply, /CANARY_LABEL_RUL_NODULE/);
  assert.ok(!reply.includes("CANARY_LABEL_LADENOPATHY"));
  assert.ok(!reply.includes("CANARY_PRIMARY_DIAGNOSIS"));
});
