// Deterministic grading for MCQ + click-the-finding assessment questions.
// Report questions reuse lib/reportGrade.ts (Gemini) and are out of scope here.

import { clickHitsFinding, DEFAULT_HIT_RADIUS } from "./clickFinding";
import type {
  AttemptResponse,
  ClickFindingQuestion,
  McqQuestion,
  Question,
  ReportQuestion,
} from "./types";

const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, " ").trim();
const REPORT_NEGATION_RE = /\b(no|not|without|absent|denies|negative)\b/i;
const REPORT_CLAUSE_SPLIT_RE =
  /[.!?;,\n]+|\s+(?=(?:without|with\s+no|but|however|though|although|yet|whereas|while)\b)|\s+and\s+(?=(?:no|not|without|absent|denies|negative)\b)/i;

export type LearnerAnswer = {
  questionId: string;
  selectedIndex?: number;
  x_pct?: number;
  y_pct?: number;
  text?: string;
};

export function gradeMcq(question: McqQuestion, selectedIndex: number | undefined): boolean {
  if (selectedIndex === undefined || !Number.isInteger(selectedIndex)) return false;
  return selectedIndex === question.correctIndex;
}

export function gradeClickFinding(
  question: ClickFindingQuestion,
  x_pct: number | undefined,
  y_pct: number | undefined
): boolean {
  const radius = question.toleranceRadiusPct ?? DEFAULT_HIT_RADIUS;
  return clickHitsFinding(question.targetMarker, x_pct ?? NaN, y_pct ?? NaN, radius);
}

/** Deterministic keyword rubric check for non-empty `report` questions. */
export function gradeReport(
  question: ReportQuestion,
  text: string | undefined
): boolean {
  const trimmed = text?.trim();
  if (!trimmed) return false;
  const phrases = (question.rubric ?? []).map(normalize).filter(Boolean);
  if (phrases.length === 0) return false;
  const fullNormalized = ` ${normalize(trimmed)} `;
  const affirmative = trimmed
    .split(REPORT_CLAUSE_SPLIT_RE)
    .map((s) => s.trim())
    .filter((s) => s && !REPORT_NEGATION_RE.test(s))
    .map((s) => ` ${normalize(s)} `);
  return phrases.every((phrase) =>
    REPORT_NEGATION_RE.test(phrase)
      ? fullNormalized.includes(` ${phrase} `)
      : affirmative.some((clause) => clause.includes(` ${phrase} `))
  );
}

export function gradeQuestion(question: Question, answer: LearnerAnswer | undefined): boolean {
  if (!answer || answer.questionId !== question.id) return false;
  switch (question.kind) {
    case "mcq":
      return gradeMcq(question, answer.selectedIndex);
    case "click_finding":
      return gradeClickFinding(question, answer.x_pct, answer.y_pct);
    case "report":
      return gradeReport(question, answer.text);
    default:
      return false;
  }
}

export function gradeAttempt(
  questions: Question[],
  answers: LearnerAnswer[]
): { responses: AttemptResponse[]; score: number } {
  const byId = new Map(answers.map((a) => [a.questionId, a]));
  const responses: AttemptResponse[] = questions.map((q) => {
    const answer = byId.get(q.id);
    const correct = gradeQuestion(q, answer);
    return {
      questionId: q.id,
      selectedIndex: answer?.selectedIndex,
      x_pct: answer?.x_pct,
      y_pct: answer?.y_pct,
      text: answer?.text,
      correct,
    };
  });
  const scored = responses.filter((r) => r.correct).length;
  const score =
    questions.length === 0 ? 0 : Math.round((scored / questions.length) * 100);
  return { responses, score };
}

/** Strip answer keys before sending an assessment to the client. */
export function toPublicQuestions(questions: Question[]): Array<{
  id: string;
  kind: Question["kind"];
  prompt: string;
  options?: string[];
  caseId?: string;
  findingId?: string;
}> {
  return questions.map((q) => {
    if (q.kind === "mcq") {
      return { id: q.id, kind: q.kind, prompt: q.prompt, options: q.options };
    }
    if (q.kind === "click_finding") {
      return {
        id: q.id,
        kind: q.kind,
        prompt: q.prompt,
        caseId: q.caseId,
        findingId: q.findingId,
      };
    }
    return { id: q.id, kind: q.kind, prompt: q.prompt, caseId: q.caseId };
  });
}

/** Pixel scoring never substitutes a nearby index or another frame of the SOP. */
export function gradeIdentityPoint(
  target: { sopUID: string; frame: number; imagePoint: { x: number; y: number } },
  answer: { sopUID: string; frame: number; imagePoint: { x: number; y: number } },
  tolerancePixels: number
): boolean {
  return target.sopUID === answer.sopUID && target.frame === answer.frame &&
    Number.isInteger(target.frame) && target.frame >= 1 && Number.isFinite(tolerancePixels) && tolerancePixels >= 0 &&
    Math.hypot(target.imagePoint.x - answer.imagePoint.x, target.imagePoint.y - answer.imagePoint.y) <= tolerancePixels;
}
