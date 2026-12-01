import test from "node:test";
import assert from "node:assert/strict";
import {
  compileGroundedFinding,
  draftsFromSavedFindings,
  mergeReportFindings,
  parseRadiologyReport,
  splitReportFinding,
  type ReportFindingDraft,
} from "./reportParser";

const SAMPLE_CT_REPORT = `
CLINICAL HISTORY: 64-year-old smoker with persistent cough and weight loss.
TECHNIQUE: Contrast-enhanced CT chest in portal venous phase.

FINDINGS:
Lungs: Spiculated 1.8 cm solid pulmonary nodule in the right upper lobe with pleural tethering. No pneumothorax or pleural effusion.
Mediastinum: Enlarged 1.6 cm right paratracheal lymph node (station 4R). Heart size is normal.
Bones: No aggressive osseous lesion.

IMPRESSION:
1. Spiculated 1.8 cm right upper lobe pulmonary nodule, suspicious for primary bronchogenic carcinoma.
2. Enlarged right paratracheal (4R) lymphadenopathy.
`;

test("parseRadiologyReport extracts sections, splits findings, tags key vs pertinent negatives deterministically", () => {
  const parsed = parseRadiologyReport(SAMPLE_CT_REPORT);

  assert.equal(parsed.clinicalHistory, "64-year-old smoker with persistent cough and weight loss.");
  assert.equal(parsed.technique, "Contrast-enhanced CT chest in portal venous phase.");
  assert.equal(parsed.impressionLines.length, 2);
  assert.match(parsed.primaryDiagnosis ?? "", /right upper lobe pulmonary nodule/i);

  assert.equal(parsed.findings.length, 5);

  const nodule = parsed.findings[0];
  assert.equal(nodule.role, "key");
  assert.equal(nodule.included, true);
  assert.match(nodule.reportLine, /1\.8 cm/);

  const ptx = parsed.findings[1];
  assert.equal(ptx.role, "pertinent_negative");
  assert.equal(ptx.included, false);

  const node = parsed.findings[2];
  assert.equal(node.role, "key");
  assert.equal(node.included, true);

  const heart = parsed.findings[3];
  assert.equal(heart.role, "pertinent_negative");
  assert.equal(heart.included, false);

  const bones = parsed.findings[4];
  assert.equal(bones.role, "pertinent_negative");
  assert.equal(bones.included, false);
});

test("parseRadiologyReport preserves decimal measurements and numbered lists", () => {
  const text = `
1. 2.4 cm rim-enhancing lesion in segment VII of the liver.
2. 0.6 cm simple renal cyst in the left lower pole, benign appearing.
  `;
  const parsed = parseRadiologyReport(text);
  assert.equal(parsed.findings.length, 2);
  assert.match(parsed.findings[0].reportLine, /2\.4 cm/);
  assert.equal(parsed.findings[0].role, "key");
  assert.equal(parsed.findings[1].role, "incidental");
});

test("splitReportFinding and mergeReportFindings give full manual control", () => {
  const draft: ReportFindingDraft = {
    id: "f1",
    label: "Combined",
    reportLine: "Large right pleural effusion. Underlying compressive atelectasis of the right lower lobe.",
    authorContext: "Show on soft tissue window.",
    teachingPoints: ["Check meniscus sign"],
    role: "key",
    spots: [
      {
        id: "s1",
        sliceIndex: 42,
        marker: { x_pct: 0.3, y_pct: 0.6, shape: "circle" },
        windowWidth: 400,
        windowCenter: 40,
        zoom: 1.5,
        pan: [12, -8],
        layout: "1x2",
      },
    ],
    included: true,
  };

  const [left, right] = splitReportFinding(draft);
  assert.match(left.reportLine, /pleural effusion/i);
  assert.match(right.reportLine, /compressive atelectasis/i);

  const merged = mergeReportFindings(left, right);
  assert.match(merged.reportLine, /pleural effusion.*compressive atelectasis/i);
  assert.equal(merged.spots.length, 1);
});

test("compileGroundedFinding preserves multi-spot anchors, zoom, pan, window, layout, and builds TeachingGuide", () => {
  const draft: ReportFindingDraft = {
    id: "rf_nodule",
    label: "Spiculated RUL nodule",
    reportLine: "Spiculated 1.8 cm solid pulmonary nodule in the right upper lobe.",
    authorContext: "Always inspect on lung window; compare with adjacent vessel on coronal.",
    teachingPoints: ["Pleural tethering increases malignancy suspicion"],
    landmark: "aortic arch",
    role: "key",
    included: true,
    spots: [
      {
        id: "spot_1",
        studyInstanceUID: "1.2.3.study",
        seriesInstanceUID: "1.2.3.axial",
        sopInstanceUID: "1.2.3.sop.42",
        sliceIndex: 41,
        marker: { x_pct: 0.28, y_pct: 0.36, shape: "circle" },
        windowWidth: 1500,
        windowCenter: -600,
        zoom: 2.2,
        pan: [18, -14],
        layout: "1x2",
        activePane: 0,
      },
      {
        id: "spot_2",
        studyInstanceUID: "1.2.3.study",
        seriesInstanceUID: "1.2.3.coronal",
        sopInstanceUID: "1.2.3.sop.99",
        sliceIndex: 18,
        marker: { x_pct: 0.31, y_pct: 0.24, shape: "arrow" },
        windowWidth: 1500,
        windowCenter: -600,
        zoom: 1.9,
        pan: [5, -2],
        layout: "1x2",
        activePane: 1,
      },
    ],
  };

  const compiled = compileGroundedFinding(draft, 1);
  assert.equal(compiled.label, "Spiculated RUL nodule");
  assert.equal(compiled.sliceIndex, 41);
  assert.equal(compiled.windowWidth, 1500);
  assert.equal(compiled.windowCenter, -600);
  assert.equal(compiled.anchors?.length, 2);
  assert.equal(compiled.anchors?.[0].viewportRole, "primary");
  assert.equal(compiled.anchors?.[0].layout, "1x2");
  assert.equal(compiled.anchors?.[0].zoom, 2.2);
  assert.deepEqual(compiled.anchors?.[0].pan, [18, -14]);
  assert.equal(compiled.anchors?.[1].viewportRole, "secondary");
  assert.equal(compiled.anchors?.[1].seriesInstanceUID, "1.2.3.coronal");
  assert.equal(compiled.teachingGuide?.start.layout, "1x2");
  assert.ok((compiled.teachingGuide?.beats.length ?? 0) > 0);
  assert.equal(compiled.authorContext, draft.authorContext);

  // Round-trip hydration back into interactive cards
  const hydrated = draftsFromSavedFindings([compiled as never]);
  assert.equal(hydrated.length, 1);
  assert.equal(hydrated[0].spots.length, 2);
  assert.equal(hydrated[0].spots[0].layout, "1x2");
  assert.equal(hydrated[0].spots[1].seriesInstanceUID, "1.2.3.coronal");
});
