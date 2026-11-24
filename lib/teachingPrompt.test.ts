import { test } from "node:test";
import assert from "node:assert/strict";
import {
  examFallbackStem,
  formatFindingsContext,
  formatSeriesCatalog,
  RENDER_CONFIRMED_TOOL_NAMES,
  teachingSystemPrompt,
  type TeachingMode,
} from "./teachingPrompt.ts";
import { runTeachingPlan } from "./gemini.ts";
import { planInput } from "./fixtures/gemini/inputs.ts";
import type { Finding } from "./types.ts";

const findings: Finding[] = [
  {
    id: "f1",
    label: "Caudate head",
    description: "Rounded contour at the caudate.",
    teachingPoints: ["Compare to the contralateral side"],
    state: " ",
    marker: { x_pct: 0.42, y_pct: 0.48, shape: "circle" },
    order: 0,
    sliceIndex: 3,
    windowWidth: 80,
    windowCenter: 40,
  },
];

test("formatFindingsContext includes marker, slice, voi, and pearls — not pixels", () => {
  const ctx = formatFindingsContext(findings);
  assert.match(ctx, /id=f1/);
  assert.match(ctx, /label=Caudate head/);
  assert.match(ctx, /sliceIndex=3/);
  assert.match(ctx, /voi\(ww=80,wc=40\)/);
  assert.match(ctx, /marker@\(0\.420,0\.480\)/);
  assert.match(ctx, /Compare to the contralateral/);
});

test("viva prompt forbids slideshow auto-advance and invented anatomy", () => {
  const p = teachingSystemPrompt({
    caseTitle: "BBMRI",
    modality: "MR",
    mode: "viva",
    findingsContext: formatFindingsContext(findings),
    currentFindingId: "f1",
  });
  assert.match(p, /Never invent anatomy/);
  assert.match(p, /Do not call next_in_tour in the same turn/);
  assert.match(p, /Ask ONE focused question/);
  assert.match(p, /ids and coordinates are for tools only/);
  assert.match(p, /CLICK the image to locate/);
  assert.match(p, /never invent a second series/);
});

test("formatFindingsContext includes a compare landing when authored", () => {
  const withCompare: Finding[] = [
    {
      ...findings[0],
      seriesInstanceUID: "ser-a",
      anchors: [
        {
          seriesInstanceUID: "ser-a",
          sliceIndex: 3,
          marker: { x_pct: 0.42, y_pct: 0.48, shape: "circle" },
          viewportRole: "primary",
        },
        {
          seriesInstanceUID: "ser-b",
          sliceIndex: 1,
          marker: { x_pct: 0.5, y_pct: 0.55, shape: "circle" },
          viewportRole: "secondary",
        },
      ],
    },
  ];
  const ctx = formatFindingsContext(withCompare);
  assert.match(ctx, /compare\(series=ser-b,slice=1,marker@\(0\.500,0\.550\)\)/);
});

test("formatFindingsContext includes reading digest when a track was captured", () => {
  const withTrack: Finding[] = [
    {
      ...findings[0],
      track: {
        durationMs: 5000,
        start: { sliceIndex: 3, ww: 80, wc: 40 },
        events: [
          { t: 0, type: "slice", index: 3 },
          { t: 100, type: "slice", index: 5 },
          { t: 200, type: "voi", ww: 1500, wc: -600 },
        ],
      },
    },
  ];
  const ctx = formatFindingsContext(withTrack);
  assert.match(ctx, /read=5s/);
  assert.match(ctx, /scroll\(/);
  assert.match(ctx, /windowed\(/);
  assert.match(ctx, /guide=\[/);
  assert.match(ctx, /scroll→5/);
});

test("tutor prompt teaches interactively — not a tape of the recording", () => {
  const p = teachingSystemPrompt({
    caseTitle: "BBMRI",
    modality: "MR",
    mode: "free",
    findingsContext: formatFindingsContext(findings),
  });
  assert.match(p, /NOT a tape/i);
  assert.match(p, /Invite discussion/);
});

test("guided prompt still walks in order", () => {
  const p = teachingSystemPrompt({
    caseTitle: "BBMRI",
    modality: "MR",
    mode: "guided",
    findingsContext: "x",
  });
  assert.match(p, /MODE: TEACH/);
  assert.match(p, /next_in_tour|show_finding/);
  assert.match(p, /report/i);
});

test("examFallbackStem does not name the finding", () => {
  const stem = examFallbackStem(1);
  assert.doesNotMatch(stem, /caudate/i);
  assert.match(stem, /don't know/i);
});

test("socratic and viva prompts state the hint ladder for this turn", () => {
  const socratic = teachingSystemPrompt({
    caseTitle: "BBMRI",
    modality: "MR",
    mode: "socratic",
    findingsContext: formatFindingsContext(findings),
    currentFindingId: "f1",
    hintLevel: 1,
  });
  assert.match(socratic, /level 0/i);
  assert.match(socratic, /level 1/i);
  assert.match(socratic, /level 2/i);
  assert.match(socratic, /level 3/i);
  assert.match(socratic, /this turn is level 1/i);
  assert.match(socratic, /same finding/i);
  assert.match(socratic, /location line/i);
  assert.match(socratic, /do not say the diagnosis/i);
  assert.match(socratic, /mimic/i);
  assert.match(socratic, /Never invent anatomy/);

  const viva = teachingSystemPrompt({
    caseTitle: "BBMRI",
    modality: "MR",
    mode: "viva",
    findingsContext: formatFindingsContext(findings),
    hintLevel: 2,
  });
  assert.match(viva, /this turn is level 2/i);
  assert.match(viva, /show me/i);
  assert.match(viva, /do not say the diagnosis/i);
});

test("series catalog is the only set_series allowlist the prompt names", () => {
  const catalog = formatSeriesCatalog([
    {
      seriesInstanceUID: "1.2.840.flair",
      modality: "MR",
      description: "Ax FLAIR",
      instanceCount: 40,
    },
  ]);
  assert.match(catalog, /uid=1\.2\.840\.flair/);
  assert.match(catalog, /Ax FLAIR/);
  assert.match(catalog, /Never invent a SeriesInstanceUID/);
  const prompt = teachingSystemPrompt({
    caseTitle: "Brain MRI",
    modality: "MR",
    mode: "guided",
    findingsContext: formatFindingsContext(findings),
    seriesCatalog: catalog,
  });
  assert.match(prompt, /set_series/);
  assert.match(prompt, /uid=1\.2\.840\.flair/);
  assert.match(prompt, /drive\.series/);
});

test("teachingSystemPrompt tool names stay 1:1 with render-confirmed Gemini declarations", async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const prevFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = "synthetic-test-key";
  let offeredToolNames: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      tools?: Array<{ functionDeclarations?: Array<{ name: string }> }>;
    };
    offeredToolNames = (body.tools ?? []).flatMap((t) =>
      (t.functionDeclarations ?? []).map((d) => d.name)
    );
    return Response.json({
      candidates: [{ content: { parts: [{ text: "Look at this slice." }] } }],
    });
  }) as typeof fetch;

  try {
    await runTeachingPlan({ ...planInput, renderConfirmed: true });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }

  assert.deepEqual(
    [...offeredToolNames].sort(),
    [...RENDER_CONFIRMED_TOOL_NAMES].sort()
  );

  const modes: TeachingMode[] = ["guided", "socratic", "free", "reporting", "viva"];
  for (const mode of modes) {
    const prompt = teachingSystemPrompt({
      caseTitle: "Brain MRI",
      modality: "MR",
      mode,
      findingsContext: formatFindingsContext(findings),
    });
    for (const omitted of ["play_guide", "draw_circle", "draw_arrow", "place_card"]) {
      assert.equal(
        prompt.includes(omitted),
        false,
        `${mode} prompt must not mention omitted tool ${omitted}`
      );
    }
    for (const allowed of RENDER_CONFIRMED_TOOL_NAMES) {
      assert.equal(
        prompt.includes(allowed),
        true,
        `${mode} prompt must advertise render-confirmed tool ${allowed}`
      );
    }
  }
});
