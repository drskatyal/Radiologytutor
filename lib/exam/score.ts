import { gradeIdentityPoint } from "../assessmentGrade";
import { literalClaims } from "./structureAnswer";
import type { ExamAnswer, ExamClaim, ExamKey, ExamScore } from "./types";
const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, " ").trim();
export function scoreExamAnswer(key: ExamKey, answer: ExamAnswer, claims: ExamClaim[] = []): ExamScore {
  const splitClaims = claims.flatMap(c => (c.negated ? [c] : literalClaims(c.text)));
  const effectiveClaims = splitClaims.length > 0 ? splitClaims : claims;
  const affirmative = effectiveClaims
    .filter(c => !c.negated)
    .map(c => ` ${normalize(c.text)} `)
    .filter(t => t.length > 2);
  const evidence = key.items.map((item, index) => {
    const phrases = item.phrases.map(normalize).filter(Boolean);
    return {
      item: index + 1,
      correct: answer.kind === "point"
        ? !!item.point && gradeIdentityPoint(item.point, answer, item.tolerancePixels)
        : phrases.length > 0 && phrases.every(phrase => affirmative.some(text => text.includes(` ${phrase} `))),
    };
  });
  return { rubricVersion: key.rubricVersion, score: evidence.length ? Math.round(100 * evidence.filter(e => e.correct).length / evidence.length) : 0, evidence };
}
