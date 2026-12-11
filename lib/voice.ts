/**
 * Voice seam — live tutor speech for Layer 3 (Q&A), never recorded tracks.
 *
 * Priority:
 *   1. ElevenLabs + teacher voiceId (authentic clone)
 *   2. Gemini TTS (platform default)
 *   3. Caller falls back to browser speechSynthesis
 *
 * Gemini Live (gemini-3.8-live) is the learner session. Opening the microphone
 * mints a token via `/api/voice/realtime` and the browser speaks with the
 * attending. TTS here is still the authored-guide and clone path.
 */

import { geminiConfigured, synthesizeSpeech } from "./gemini";
import {
  elevenLabsConfigured,
  elevenLabsSynthesize,
} from "./elevenlabs";

export type VoiceProvider = "elevenlabs" | "gemini_tts" | "realtime" | "none";

export type TutorSpeech = {
  audio: Buffer;
  mimeType: string;
  provider: VoiceProvider;
  /** Wall time for this synthesis (ms) — client uses vs VOICE_LATENCY_BUDGET_MS. */
  latencyMs: number;
  /** True when synthesis exceeded the soft budget (prefer Gemini Live next turn). */
  exceededBudget: boolean;
};

export type TutorPersona = "attending" | "discussion";

/**
 * Teach-guide beats use Gemini TTS in an attending voice.
 * Live Q&A still prefers an enrolled ElevenLabs clone.
 */
export function voiceRouteFor(opts: {
  persona?: TutorPersona;
  voiceId?: string | null;
  elevenLabs: boolean;
  gemini: boolean;
}): "elevenlabs" | "gemini_tts" | "none" {
  if (opts.persona === "attending") return opts.gemini ? "gemini_tts" : "none";
  if (opts.voiceId?.trim() && opts.elevenLabs) return "elevenlabs";
  if (opts.gemini) return "gemini_tts";
  return "none";
}

export type SynthesizeTutorOpts = {
  text: string;
  /** ElevenLabs voice id from Author.voice.voiceId */
  voiceId?: string | null;
  /**
   * `attending` is the teach-guide clock: Gemini TTS, never the microphone
   * and never the clone. Omit for live discussion.
   */
  persona?: TutorPersona;
  /**
   * When true and ELEVENLABS is slow/unavailable, callers should open the
   * Gemini Live path instead of waiting on this promise. We still try TTS
   * here; the flag is advisory for the client/orchestrator.
   */
  preferRealtimeFallback?: boolean;
};

/** Soft latency budget before the client should prefer Gemini Live (ms). */
export const VOICE_LATENCY_BUDGET_MS = Number(
  process.env.VOICE_LATENCY_BUDGET_MS || 1200
);

export function voiceStackStatus(): {
  elevenLabs: boolean;
  geminiTts: boolean;
  realtimeAvailable: boolean;
  primary: VoiceProvider;
  latencyBudgetMs: number;
} {
  const elevenLabs = elevenLabsConfigured();
  const geminiTts = geminiConfigured();
  return {
    elevenLabs,
    geminiTts,
    // Live API uses the same Gemini key; client mints via /api/voice/realtime.
    realtimeAvailable: realtimeVoiceAvailable(),
    primary: elevenLabs ? "elevenlabs" : geminiTts ? "gemini_tts" : "none",
    latencyBudgetMs: VOICE_LATENCY_BUDGET_MS,
  };
}

/**
 * Synthesize speech for a live tutor turn or a teach-guide beat.
 * The teacher's microphone recording is never passed here.
 * `persona: "attending"` forces Gemini TTS for the guide clock.
 */
export async function synthesizeTutorSpeech(
  opts: SynthesizeTutorOpts
): Promise<TutorSpeech> {
  const text = opts.text.trim();
  if (!text) throw new Error("text is required for tutor speech.");

  const started = Date.now();
  const voiceId = opts.persona === "attending" ? undefined : opts.voiceId?.trim();
  const route = voiceRouteFor({
    persona: opts.persona,
    voiceId,
    elevenLabs: elevenLabsConfigured(),
    gemini: geminiConfigured(),
  });
  let audio: Buffer | null = null;
  let mimeType = "audio/mpeg";
  let provider: VoiceProvider = "none";

  if (route === "none") {
    throw new Error(
      "No TTS provider configured (set ELEVENLABS_API_KEY or GEMINI_API_KEY)."
    );
  }

  if (route === "elevenlabs" && voiceId) {
    try {
      const r = await elevenLabsSynthesize(text, voiceId);
      audio = r.audio;
      mimeType = r.mimeType;
      provider = "elevenlabs";
    } catch (err) {
      // Fall through to Gemini TTS — authenticity preferred, availability required.
      console.warn("[voice] ElevenLabs failed, falling back to Gemini TTS:", err);
    }
  }

  if (!audio) {
    if (!geminiConfigured()) {
      throw new Error(
        "No TTS provider configured (set ELEVENLABS_API_KEY or GEMINI_API_KEY)."
      );
    }
    const r = await synthesizeSpeech(text, {
      persona: opts.persona === "attending" ? "attending" : undefined,
    });
    audio = r.audio;
    mimeType = r.mimeType;
    provider = "gemini_tts";
  }

  const latencyMs = Date.now() - started;
  return {
    audio,
    mimeType,
    provider,
    latencyMs,
    exceededBudget: latencyMs > VOICE_LATENCY_BUDGET_MS,
  };
}

/** Default Live model. gemini-3.8-live is GA and does not take thinking_level. */
export const GEMINI_LIVE_MODEL_DEFAULT = "gemini-3.8-live";

/**
 * Gemini Live model id for the mic-gated learner session.
 * Override with GEMINI_LIVE_MODEL.
 */
export function geminiLiveModelId(): string {
  return process.env.GEMINI_LIVE_MODEL?.trim() || GEMINI_LIVE_MODEL_DEFAULT;
}

/** Whether the orchestrator should advertise realtime as an alternative. */
export function realtimeVoiceAvailable(): boolean {
  return geminiConfigured() && process.env.GEMINI_LIVE_ENABLED === "1";
}
