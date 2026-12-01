import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildReportAutoAnnotations,
  estimateAnatomicalRegion,
  hasManualAnnotations,
  selectCtWindowForText,
} from "./reportAutoAnnotate";

describe("reportAutoAnnotate", () => {
  it("picks clinical CT WW/WL presets per finding domain", () => {
    assert.deepEqual(selectCtWindowForText("Right apical pneumothorax with chest tube", "Chest"), {
      name: "Lung",
      ww: 1500,
      wc: -600,
    });
    assert.deepEqual(selectCtWindowForText("Acute left subdural hematoma with midline shift", "Neuro"), {
      name: "Subdural",
      ww: 200,
      wc: 75,
    });
    assert.deepEqual(selectCtWindowForText("Comminuted L1 vertebral body burst fracture", "Spine"), {
      name: "Bone",
      ww: 2000,
      wc: 400,
    });
    assert.deepEqual(selectCtWindowForText("Type A aortic dissection with intimal flap", "Chest"), {
      name: "Angio",
      ww: 700,
      wc: 200,
    });
    assert.deepEqual(selectCtWindowForText("Acute appendicitis with RLQ fat stranding", "Abdomen"), {
      name: "Abdomen",
      ww: 400,
      wc: 50,
    });
  });

  it("places right-sided findings on viewer-left and left-sided on viewer-right", () => {
    const rightUpper = estimateAnatomicalRegion("Right upper lobe spiculated nodule", "CT", 0);
    const leftLower = estimateAnatomicalRegion("Left lower lobe consolidation at lung base", "CT", 1);
    assert.ok(rightUpper.x_pct < 0.4);
    assert.ok(rightUpper.y_pct < 0.4);
    assert.ok(leftLower.x_pct > 0.6);
    assert.ok(leftLower.y_pct > 0.6);
    assert.ok(rightUpper.zoom > 1.2);
  });

  it("compiles playable TeachingGuide & anchors for CT and preserves DICOM VOI on MR/CR", () => {
    const ctRes = buildReportAutoAnnotations(
      {
        id: "op-ct-test",
        modality: "CT",
        system: "Chest",
        primaryDiagnosis: "Right Pneumothorax",
        rawReport:
          "CLINICAL HISTORY: Shortness of breath.\nFINDINGS:\nRight apical pneumothorax measuring 2.4 cm.\nRib fracture of the right posterior 5th rib.\nNo pericardial effusion.\nIMPRESSION:\n1. Moderate right pneumothorax.",
        studyRefs: [{ studyInstanceUID: "2.25.1", seriesInstanceUID: "2.25.2", role: "current" }],
      },
      { sliceCount: 20 }
    );
    assert.ok(ctRes.findings.length >= 2);
    assert.equal(ctRes.findings[0].windowWidth, 1500);
    assert.equal(ctRes.findings[0].windowCenter, -600);
    assert.ok((ctRes.findings[0].teachingGuide?.beats.length ?? 0) > 0);
    assert.ok((ctRes.findings[0].anchors?.[0].zoom ?? 0) > 1);
    assert.equal(hasManualAnnotations({ findings: ctRes.findings }), false);

    const xrRes = buildReportAutoAnnotations(
      {
        id: "op-cr-test",
        modality: "CR",
        system: "Chest",
        primaryDiagnosis: "Malpositioned ET Tube",
        rawReport:
          "FINDINGS:\nEndotracheal tube tip terminates in the right mainstem bronchus.\nIMPRESSION:\nRight mainstem intubation.",
      },
      { sliceCount: 1 }
    );
    assert.equal(xrRes.findings[0].windowWidth, undefined);
    assert.equal(xrRes.findings[0].sliceIndex, 0);
  });
});
