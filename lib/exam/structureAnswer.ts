import { assertNoPhi } from "../phiGuard";
import { generate, geminiConfigured, parseJsonLoose, type GenerateOptions } from "../gemini";
import type { ExamClaim } from "./types";

export function answerStructureRequest(text: string): GenerateOptions {
  assertNoPhi(text);
  return {
    systemInstruction: 'Structure the supplied learner text only. Return JSON {"claims":[{"text":"verbatim clause","negated":false}]}. Do not add facts, diagnoses, suggestions or a score.',
    jsonOnly: true,
    contents: [{ role: "user", parts: [{ text }] }],
  };
}
const NEGATION_RE = /\b(no|not|without|absent|denies|negative)\b/i;
const CLAUSE_SPLIT_RE =
  /,\s*(?:and\s+(?:there\s+(?:is|are)\s+)?)?(?=(?:no|not|without|absent|denies|negative)\b)|,\s*(?=(?:but|however|though|although|yet|whereas|while|with(?!\s+no)|there\s+is|there\s+are)\b)|\s+(?=(?:without|with\s+no|but|however|though|although|yet|whereas|while)\b)|\s+and\s+(?=(?:no|not|without|absent|denies|negative)\b)/i;

export function literalClaims(text: string): ExamClaim[] {
  return text
    .split(/[.!?;\n]+/)
    .flatMap(sentence => sentence.split(CLAUSE_SPLIT_RE))
    .map(s => s.trim())
    .filter(Boolean)
    .map(clause => ({
      text: clause,
      negated: NEGATION_RE.test(clause),
    }));
}

function normalizeStructuredClaim(c: { text: string; negated: boolean }): ExamClaim[] {
  const parts = literalClaims(c.text);
  if (parts.length <= 1) {
    return [{ text: c.text, negated: c.negated || parts.some(part => part.negated) }];
  }
  return parts.map(part => ({ text: part.text, negated: c.negated || part.negated }));
}

/** Injectable at the model boundary. The model never receives a case or rubric. */
export async function structureAnswer(text: string, model?: (request: GenerateOptions) => Promise<{ text: string }>): Promise<ExamClaim[]> {
  assertNoPhi(text);
  const invoke = model ?? (geminiConfigured() ? generate : undefined);
  if (!invoke) return literalClaims(text);
  try {
    const result = await invoke(answerStructureRequest(text));
    const parsed = parseJsonLoose<{ claims?: unknown }>(result.text);
    if (!Array.isArray(parsed?.claims)) return literalClaims(text);
    const validated = parsed.claims
      .filter((c): c is ExamClaim => !!c && typeof c.text === "string" && typeof c.negated === "boolean" && c.text.length > 0 && text.includes(c.text))
      .flatMap(normalizeStructuredClaim);
    return validated.length > 0 ? validated : literalClaims(text);
  } catch {
    return literalClaims(text);
  }
}
