import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { deidentifyReportText } from "./reportDeidentify";
import { assertNoPhi } from "./phiGuard";

describe("deidentifyReportText", () => {
  it("strips physician signatures, dates, MRNs, accessions, and DICOM names while keeping findings", () => {
    const raw = `Patient Name: DOE^JOHN
MRN: 98765432
Accession Number: RWH2610100006466
Exam Date: November 12, 2025

CLINICAL HISTORY:
61-year-old female with right upper quadrant pain. Discussed with Dr. Sarah Connor at 555-234-5678.

COMPARISON:
CT abdomen dated 03/14/2024.

FINDINGS:
Liver: Multiple T2-hyperintense hepatic lesions up to 2.2 cm in segment VIII consistent with metastases.
Spleen: Mild splenomegaly.

IMPRESSION:
1. Hepatic metastases in segment VIII.
2. Cirrhosis with mild splenomegaly.

Electronically Signed By: WINSTON D. IRVING, M.D. on November 12, 2025 at 11:23:15 AM GMT`;

    const res = deidentifyReportText(raw, {
      accessionNumbers: ["RWH2610100006466"],
    });

    assert.equal(res.passedPhiGuard, true);
    assert.ok(res.removedCount >= 5);
    assert.doesNotMatch(res.text, /DOE\^JOHN/i);
    assert.doesNotMatch(res.text, /98765432/);
    assert.doesNotMatch(res.text, /RWH2610100006466/);
    assert.doesNotMatch(res.text, /WINSTON/i);
    assert.doesNotMatch(res.text, /Sarah Connor/i);
    assert.doesNotMatch(res.text, /555-234-5678/);
    assert.doesNotMatch(res.text, /November 12, 2025/i);
    assert.doesNotMatch(res.text, /03\/14\/2024/);
    assert.match(res.text, /Hepatic metastases in segment VIII/);
    assert.match(res.text, /FINDINGS:/);
    assert.match(res.text, /IMPRESSION:/);
    assert.doesNotThrow(() => assertNoPhi(res.text));
  });
});
