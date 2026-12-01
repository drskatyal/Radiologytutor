import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { filterDiagnosticDicom } from "./dicomClinicalFilter";

function makeTinyDicom(opts: {
  modality: string;
  sopClass: string;
  seriesDesc?: string;
  burnedIn?: string;
  samples?: number;
  photometric?: string;
  rows?: number;
  cols?: number;
  withPixels?: boolean;
}): Uint8Array {
  const el = (group: number, element: number, vr: string, data: Buffer) => {
    const padded = data.length % 2 === 1 ? Buffer.concat([data, Buffer.from([vr === "UI" ? 0 : 0x20])]) : data;
    const isLong = vr === "OW" || vr === "OB" || vr === "UN";
    const head = Buffer.alloc(isLong ? 12 : 8);
    head.writeUInt16LE(group, 0);
    head.writeUInt16LE(element, 2);
    head.write(vr, 4, "latin1");
    if (isLong) head.writeUInt32LE(padded.length, 8);
    else head.writeUInt16LE(padded.length, 6);
    return Buffer.concat([head, padded]);
  };
  const u16 = (v: number) => {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(v, 0);
    return b;
  };
  const ts = el(0x0002, 0x0010, "UI", Buffer.from("1.2.840.10008.1.2.1", "latin1"));
  const gl = Buffer.alloc(4);
  gl.writeUInt32LE(ts.length, 0);

  const parts: Buffer[] = [
    Buffer.alloc(128),
    Buffer.from("DICM", "latin1"),
    el(0x0002, 0x0000, "UL", gl),
    ts,
    el(0x0008, 0x0016, "UI", Buffer.from(opts.sopClass, "latin1")),
    el(0x0008, 0x0018, "UI", Buffer.from("1.2.3.4.5", "latin1")),
    el(0x0008, 0x0060, "CS", Buffer.from(opts.modality, "latin1")),
  ];
  if (opts.seriesDesc) parts.push(el(0x0008, 0x103e, "LO", Buffer.from(opts.seriesDesc, "latin1")));
  parts.push(el(0x0020, 0x000d, "UI", Buffer.from("1.2.3.4", "latin1")));
  parts.push(el(0x0020, 0x000e, "UI", Buffer.from("1.2.3.4.1", "latin1")));
  parts.push(el(0x0028, 0x0002, "US", u16(opts.samples ?? 1)));
  parts.push(el(0x0028, 0x0004, "CS", Buffer.from(opts.photometric ?? "MONOCHROME2", "latin1")));
  parts.push(el(0x0028, 0x0010, "US", u16(opts.rows ?? 512)));
  parts.push(el(0x0028, 0x0011, "US", u16(opts.cols ?? 512)));
  if (opts.burnedIn) parts.push(el(0x0028, 0x0301, "CS", Buffer.from(opts.burnedIn, "latin1")));
  if (opts.withPixels !== false) parts.push(el(0x7fe0, 0x0010, "OW", Buffer.alloc(64)));

  return new Uint8Array(Buffer.concat(parts));
}

describe("filterDiagnosticDicom", () => {
  it("keeps genuine grayscale diagnostic CT, MR, and CR imaging", () => {
    const ct = makeTinyDicom({
      modality: "CT",
      sopClass: "1.2.840.10008.5.1.4.1.1.2",
      seriesDesc: "Axial Chest 1.25mm Lung",
    });
    assert.equal(filterDiagnosticDicom(ct).keep, true);
  });

  it("drops Secondary Capture, OT requisition sheets, Dose Reports, RGB captures, and BurnedInAnnotation=YES", () => {
    const sc = makeTinyDicom({
      modality: "OT",
      sopClass: "1.2.840.10008.5.1.4.1.1.7",
      seriesDesc: "Scanned Requisition Sheet",
    });
    assert.equal(filterDiagnosticDicom(sc).keep, false);

    const dose = makeTinyDicom({
      modality: "CT",
      sopClass: "1.2.840.10008.5.1.4.1.1.2",
      seriesDesc: "Patient Protocol / Dose Report",
    });
    assert.equal(filterDiagnosticDicom(dose).keep, false);

    const rgb = makeTinyDicom({
      modality: "CT",
      sopClass: "1.2.840.10008.5.1.4.1.1.2",
      samples: 3,
      photometric: "RGB",
      seriesDesc: "3D Color Screenshot",
    });
    assert.equal(filterDiagnosticDicom(rgb).keep, false);

    const burned = makeTinyDicom({
      modality: "CR",
      sopClass: "1.2.840.10008.5.1.4.1.1.1",
      burnedIn: "YES",
    });
    assert.equal(filterDiagnosticDicom(burned).keep, false);

    const us = makeTinyDicom({
      modality: "US",
      sopClass: "1.2.840.10008.5.1.4.1.1.6.1",
    });
    assert.equal(filterDiagnosticDicom(us, { excludeUltrasound: true }).keep, false);
  });
});
