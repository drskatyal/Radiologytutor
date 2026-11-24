// Strict allowlist / local-resolution validator for studio voice sample URLs.
// Prevents Server-Side Request Forgery (SSRF) in POST /api/studio/voice.

import { isIP } from "node:net";

export const MAX_VOICE_SAMPLE_BYTES = 10 * 1024 * 1024;
const AUDIO_PATH_RE = /^\/api\/audio\/([A-Za-z0-9_-]{8,80})$/;

export type ResolvedVoiceSampleSource =
  | { kind: "audio_id"; id: string }
  | { kind: "remote_https"; url: URL };

export class InvalidVoiceSampleUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidVoiceSampleUrlError";
  }
}

export function allowedVoiceSampleHosts(
  env: Readonly<Record<string, string | undefined>> = process.env
): Set<string> {
  const raw = env.VOICE_SAMPLE_ALLOWED_HOSTS ?? "";
  const hosts = new Set<string>();
  for (const token of raw.split(/[\s,]+/)) {
    const clean = token.trim().toLowerCase();
    if (clean) hosts.add(clean);
  }
  return hosts;
}

function isDisallowedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (isIP(host) !== 0) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  return false;
}

/**
 * Resolve a caller-supplied voice sample URL to either a same-app `/api/audio/<id>`
 * clip (read directly via audioStore with org verification, no self-HTTP fetch)
 * or a strictly allowlisted external `https:` URL. Throws `InvalidVoiceSampleUrlError`
 * for any SSRF target, arbitrary HTTP host, credentialed URL, or non-audio path.
 */
export function resolveVoiceSampleUrl(
  rawUrl: string,
  publicOrigin: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): ResolvedVoiceSampleSource {
  if (typeof rawUrl !== "string") {
    throw new InvalidVoiceSampleUrlError("sampleAudioUrls entries must be strings.");
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.startsWith("//")) {
    throw new InvalidVoiceSampleUrlError("Invalid sample audio URL.");
  }

  let originUrl: URL;
  try {
    originUrl = new URL(publicOrigin);
  } catch {
    throw new InvalidVoiceSampleUrlError("Invalid public origin configuration.");
  }

  if (trimmed.startsWith("/")) {
    let localUrl: URL;
    try {
      localUrl = new URL(trimmed, originUrl.origin);
    } catch {
      throw new InvalidVoiceSampleUrlError("Invalid sample audio path.");
    }
    if (localUrl.origin !== originUrl.origin) {
      throw new InvalidVoiceSampleUrlError("Invalid sample audio path.");
    }
    const match = AUDIO_PATH_RE.exec(localUrl.pathname);
    if (!match?.[1]) {
      throw new InvalidVoiceSampleUrlError("Relative sampleAudioUrls must target /api/audio/<id>.");
    }
    return { kind: "audio_id", id: match[1] };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidVoiceSampleUrlError("Invalid sample audio URL.");
  }

  if (parsed.username || parsed.password) {
    throw new InvalidVoiceSampleUrlError("Sample audio URLs must not contain credentials.");
  }

  if (parsed.origin === originUrl.origin) {
    const match = AUDIO_PATH_RE.exec(parsed.pathname);
    if (!match?.[1]) {
      throw new InvalidVoiceSampleUrlError("Same-origin sampleAudioUrls must target /api/audio/<id>.");
    }
    return { kind: "audio_id", id: match[1] };
  }

  if (parsed.protocol !== "https:") {
    throw new InvalidVoiceSampleUrlError("External sampleAudioUrls must use HTTPS.");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new InvalidVoiceSampleUrlError("External sampleAudioUrls must use standard port 443.");
  }
  if (isDisallowedHostname(parsed.hostname)) {
    throw new InvalidVoiceSampleUrlError("External sample audio host is not allowed.");
  }

  const allowlist = allowedVoiceSampleHosts(env);
  if (!allowlist.has(parsed.hostname.toLowerCase())) {
    throw new InvalidVoiceSampleUrlError(
      `External sample audio host "${parsed.hostname}" is not allowlisted.`
    );
  }

  return { kind: "remote_https", url: parsed };
}
