// POST /api/studio/voice — enroll / refresh teacher voice clone (ElevenLabs)
// Body: { name?: string, sampleAudioUrls?: string[], consent: true }
// GET  /api/studio/voice — current Author.voice for the signed-in teacher

import { NextRequest, NextResponse } from "next/server";
import { evaluateAudioReadAccess } from "@/lib/audioAccess";
import { getAudioWithMeta } from "@/lib/audioStore";
import { getSession, jsonAuthError, requireAuthorOrg, requireSession } from "@/lib/auth";
import {
  getAuthor,
  getCaseForOrg,
  listAuthors,
  updateAuthor,
} from "@/lib/cases";
import { elevenLabsCloneVoice, elevenLabsConfigured } from "@/lib/elevenlabs";
import type { AuthorVoice } from "@/lib/types";
import { trustedPublicOrigin } from "@/lib/trustedHost";
import {
  InvalidVoiceSampleUrlError,
  MAX_VOICE_SAMPLE_BYTES,
  resolveVoiceSampleUrl,
} from "@/lib/voiceSampleUrl";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function authorForTeacher(orgId: string, userId: string) {
  const authors = await listAuthors(orgId);
  return (
    authors.find((a) => a.userId === userId) ??
    authors.find((a) => a.id === "auth_demo") ??
    authors[0] ??
    null
  );
}

export async function GET() {
  try {
    const session = await requireSession();
    const orgId = await requireAuthorOrg();
    const author = await authorForTeacher(orgId, session.id);
    return NextResponse.json({
      authorId: author?.id ?? null,
      voice: author?.voice ?? { provider: "elevenlabs", status: "none" },
      elevenLabsConfigured: elevenLabsConfigured(),
    });
  } catch (err) {
    const denied = jsonAuthError(err);
    if (denied) return denied;
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireSession();
    const orgId = await requireAuthorOrg();
    if (!elevenLabsConfigured()) {
      return NextResponse.json(
        {
          error:
            "ELEVENLABS_API_KEY is not set. Add it to enable teacher voice cloning.",
        },
        { status: 503 }
      );
    }

    const body = (await req.json()) as {
      name?: string;
      sampleAudioUrls?: string[];
      /** base64 samples when URLs are not yet uploaded */
      samples?: Array<{ base64: string; mimeType: string; filename?: string }>;
      consent?: boolean;
    };

    if (!body.consent) {
      return NextResponse.json(
        {
          error:
            "Consent is required to create a synthetic teaching voice from your samples.",
        },
        { status: 400 }
      );
    }

    const author = await authorForTeacher(orgId, session.id);
    if (!author) {
      return NextResponse.json(
        { error: "No author profile found for this teacher." },
        { status: 404 }
      );
    }

    const samples: Array<{ bytes: Buffer; filename: string; mimeType: string }> =
      [];
    for (const s of body.samples ?? []) {
      if (!s.base64) continue;
      samples.push({
        bytes: Buffer.from(s.base64, "base64"),
        filename: s.filename || `sample_${samples.length + 1}.webm`,
        mimeType: s.mimeType || "audio/webm",
      });
    }

    const activeSession = await getSession();
    const publicOrigin = await trustedPublicOrigin(req.headers);
    const normalizedSampleUrls: string[] = [];

    const sampleAudioUrls = Array.isArray(body.sampleAudioUrls) ? body.sampleAudioUrls : [];
    for (const url of sampleAudioUrls) {
      let resolved;
      try {
        resolved = resolveVoiceSampleUrl(url, publicOrigin);
      } catch (err) {
        if (err instanceof InvalidVoiceSampleUrlError) {
          return NextResponse.json({ error: err.message }, { status: 400 });
        }
        throw err;
      }

      if (resolved.kind === "audio_id") {
        const clip = await getAudioWithMeta(resolved.id);
        if (!clip) {
          return NextResponse.json({ error: "Sample audio clip not found." }, { status: 404 });
        }
        const decision = await evaluateAudioReadAccess({
          meta: clip.meta,
          session: activeSession,
          share: null,
          getCase: (oId, cId) => getCaseForOrg(oId, cId),
        });
        if (!decision.allowed) {
          return NextResponse.json({ error: "Forbidden sample audio clip." }, { status: 403 });
        }
        if (clip.meta.orgId && clip.meta.orgId !== orgId) {
          return NextResponse.json({ error: "Sample audio belongs to another org." }, { status: 403 });
        }
        if (clip.bytes.length > MAX_VOICE_SAMPLE_BYTES) {
          return NextResponse.json({ error: "Sample audio clip is too large." }, { status: 413 });
        }
        samples.push({
          bytes: clip.bytes,
          filename: `sample_${samples.length + 1}.bin`,
          mimeType: clip.mimeType || "audio/mpeg",
        });
        normalizedSampleUrls.push(`/api/audio/${resolved.id}`);
      } else {
        let res: Response;
        try {
          res = await fetch(resolved.url.toString(), {
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
          });
        } catch {
          return NextResponse.json({ error: "Failed to fetch sample audio URL." }, { status: 400 });
        }
        if (!res.ok) {
          return NextResponse.json(
            { error: `Sample audio URL returned HTTP ${res.status}.` },
            { status: 400 }
          );
        }
        const lenHeader = Number(res.headers.get("content-length") ?? "");
        if (Number.isFinite(lenHeader) && lenHeader > MAX_VOICE_SAMPLE_BYTES) {
          return NextResponse.json({ error: "Sample audio clip is too large." }, { status: 413 });
        }
        const mime = (res.headers.get("content-type") || "").split(";")[0]?.trim().toLowerCase();
        if (mime && !mime.startsWith("audio/") && mime !== "application/octet-stream") {
          return NextResponse.json(
            { error: "Sample audio URL did not return an audio MIME type." },
            { status: 400 }
          );
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > MAX_VOICE_SAMPLE_BYTES) {
          return NextResponse.json({ error: "Sample audio clip is too large." }, { status: 413 });
        }
        samples.push({
          bytes: buf,
          filename: `sample_${samples.length + 1}.bin`,
          mimeType: mime || "audio/mpeg",
        });
        normalizedSampleUrls.push(resolved.url.toString());
      }
    }

    if (samples.length === 0) {
      return NextResponse.json(
        { error: "Provide sample audio (samples[] or sampleAudioUrls[])." },
        { status: 400 }
      );
    }

    const pending: AuthorVoice = {
      provider: "elevenlabs",
      status: "pending",
      sampleAudioUrls: normalizedSampleUrls.length > 0 ? normalizedSampleUrls : undefined,
      consentAt: new Date().toISOString(),
    };
    await updateAuthor(orgId, author.id, { voice: pending });

    try {
      const { voiceId } = await elevenLabsCloneVoice({
        name: body.name?.trim() || `${author.name} (RadLearn tutor)`,
        description: `RadLearn teaching voice for ${author.name}`,
        samples,
      });
      const ready: AuthorVoice = {
        ...pending,
        voiceId,
        status: "ready",
        clonedAt: new Date().toISOString(),
      };
      const updated = await updateAuthor(orgId, author.id, { voice: ready });
      if (!updated) {
        return NextResponse.json({ error: "Could not save voice." }, { status: 500 });
      }
      return NextResponse.json({ voice: updated.voice, authorId: updated.id });
    } catch (err) {
      const failed: AuthorVoice = {
        ...pending,
        status: "failed",
      };
      await updateAuthor(orgId, author.id, { voice: failed });
      throw err;
    }
  } catch (err) {
    const denied = jsonAuthError(err);
    if (denied) return denied;
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
