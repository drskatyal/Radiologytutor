import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDicom } from "dicom-parser";
import {
  buildSketchGspsDataset,
  buildSketchSrDataset,
  exportSketchGsps,
  exportSketchSr,
  SOP_CLASS,
  type SketchExportContext,
} from "./dicomExport/sketchDicom.ts";
import { buildSketchSidecar } from "./dicomExport/sketchSidecar.ts";
import { anchorPoint, imageRefFrom } from "./teacherSketch.ts";
import type { DicomImagePlane, SketchFrameImage } from "./sketchProjection.ts";
import type { TeacherSketchItem } from "./types.ts";
import { assertNoPhi, PhiError } from "./phiGuard.ts";

const PLANE: DicomImagePlane = {
  imagePositionPatient: [-175.2, -180.6, -210.5],
  rowCosines: [1, 0, 0],
  columnCosines: [0, 1, 0],
  pixelSpacing: [0.7, 0.7],
  columns: 512,
  rows: 512,
};

const IMAGE: SketchFrameImage = {
  sliceIndex: 4,
  studyInstanceUID: "1.2.826.0.1.3680043.8.498.77",
  seriesInstanceUID: "1.2.826.0.1.3680043.8.498.78",
  sopInstanceUID: "1.2.826.0.1.3680043.8.498.79.4",
  sopClassUID: SOP_CLASS.ctImage,
  frameOfReferenceUID: "1.2.826.0.1.3680043.8.498.80",
  columns: 512,
  rows: 512,
  plane: PLANE,
};

function makeItem(id: string, text?: string): TeacherSketchItem {
  return {
    id,
    kind: "marker",
    number: 1,
    text,
    image: imageRefFrom(IMAGE, IMAGE.sliceIndex),
    points: [anchorPoint(0.5, 0.5, IMAGE, 0)],
  };
}

const CLEAN_ITEM = makeItem("marker-clean", "Spiculated upper lobe nodule");

const DIRTY_CTX = {
  studyInstanceUID: IMAGE.studyInstanceUID!,
  patientName: "DOE^JANE",
  patientID: "ACC12345",
  patientBirthDate: "19700101",
  patientSex: "F",
  studyDate: "20240203",
  studyTime: "123456",
  studyID: "STUDY-9988",
  accessionNumber: "ACC12345",
  referringPhysicianName: "SMITH^JOHN",
  frameOfReferenceUID: IMAGE.frameOfReferenceUID,
  // Unknown extra fields must be excluded and never serialized.
  MedicalRecordLocator: "MRN-SECRET-001",
  PatientComments: "PRIVATE CLINICAL NOTE DOE^JANE",
} as unknown as SketchExportContext;

test("SR and GSPS exports strip all patient/study identity tags and exclude unknown fields", () => {
  const srBuilt = buildSketchSrDataset([CLEAN_ITEM], DIRTY_CTX);
  const gspsBuilt = buildSketchGspsDataset([CLEAN_ITEM], DIRTY_CTX);

  for (const ds of [srBuilt.dataset, gspsBuilt.dataset]) {
    assert.equal(ds.PatientName, "");
    assert.equal(ds.PatientID, "");
    assert.equal(ds.PatientBirthDate, "");
    assert.equal(ds.PatientSex, "");
    assert.equal(ds.StudyDate, "");
    assert.equal(ds.StudyTime, "");
    assert.equal(ds.StudyID, "");
    assert.equal(ds.AccessionNumber, "");
    assert.equal(ds.ReferringPhysicianName, "");
    assert.equal(ds.PatientIdentityRemoved, "YES");
    assert.equal(ds.StudyInstanceUID, IMAGE.studyInstanceUID);
    assert.equal("MedicalRecordLocator" in ds, false);
    assert.equal("PatientComments" in ds, false);
    assert.doesNotThrow(() => assertNoPhi(ds));
  }

  for (const out of [
    exportSketchSr([CLEAN_ITEM], DIRTY_CTX),
    exportSketchGsps([CLEAN_ITEM], DIRTY_CTX),
  ]) {
    const raw = Buffer.from(out.bytes).toString("latin1");
    assert.doesNotMatch(
      raw,
      /DOE\^JANE|ACC12345|19700101|SMITH\^JOHN|MRN-SECRET-001|STUDY-9988|20240203/
    );
    const parsed = parseDicom(new Uint8Array(out.bytes));
    for (const tag of ["x00100010", "x00100020", "x00100030", "x00080050", "x00080090"]) {
      assert.equal(parsed.string(tag) ?? "", "", `expected ${tag} to be stripped`);
    }
  }
});

test("SR, GSPS, and JSON sidecar reject non-placeholder identities in annotations or observer", () => {
  const dirtyObserver: SketchExportContext = {
    studyInstanceUID: IMAGE.studyInstanceUID!,
    observerName: "DOE^JANE",
    frameOfReferenceUID: IMAGE.frameOfReferenceUID,
  };
  assert.throws(() => exportSketchSr([CLEAN_ITEM], dirtyObserver), PhiError);
  assert.throws(() => exportSketchGsps([CLEAN_ITEM], dirtyObserver), PhiError);

  const dirtyItems = [
    makeItem("bad-1", "Patient: DOE^JANE seen here"),
    makeItem("bad-2", "Patient ID: ACC12345"),
    makeItem("bad-3", "Accession: ACC99881"),
  ];
  for (const bad of dirtyItems) {
    assert.throws(() => exportSketchSr([bad], { studyInstanceUID: IMAGE.studyInstanceUID! }), PhiError);
    assert.throws(() => exportSketchGsps([bad], { studyInstanceUID: IMAGE.studyInstanceUID! }), PhiError);
    const sidecar = buildSketchSidecar({
      caseId: "case-test",
      items: [bad],
      events: [],
      narration: [],
    });
    assert.throws(() => assertNoPhi(sidecar), PhiError);
  }
});
