import test from "node:test";
import assert from "node:assert/strict";
import { ELEVENLABS_TTS_TIMEOUT_MS, elevenLabsSynthesize } from "./elevenlabs.ts";

test("elevenLabsSynthesize attaches an AbortSignal.timeout to fetch and aborts stalled calls", async () => {
  const prevKey = process.env.ELEVENLABS_API_KEY;
  const prevFetch = globalThis.fetch;
  process.env.ELEVENLABS_API_KEY = "synthetic-xi-key";

  let seenSignal: AbortSignal | undefined;
  globalThis.fetch = ((_url, init) => {
    seenSignal = init?.signal ?? undefined;
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError")),
        { once: true }
      );
    });
  }) as typeof fetch;

  try {
    assert.ok(ELEVENLABS_TTS_TIMEOUT_MS > 0);
    await assert.rejects(
      () => elevenLabsSynthesize("Check the lung apex.", "voice-1", 15),
      (err: unknown) => err instanceof Error || (typeof err === "object" && err !== null)
    );
    assert.ok(seenSignal instanceof AbortSignal);
    assert.equal(seenSignal.aborted, true);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = prevKey;
  }
});
