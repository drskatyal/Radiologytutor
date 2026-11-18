"use client";

// Mic capture via MediaRecorder. We send the recorded audio to the server,
// where a transcription-only request precedes the separate tutor plan.

import { useCallback, useEffect, useRef, useState } from "react";

export interface Recording {
  base64: string;
  mimeType: string;
}

function pickMime(): string {
  if (typeof MediaRecorder === "undefined") return "audio/webm";
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || "audio/webm";
}

export function useRecorder() {
  // True on the server and the first client render. Detecting the mic during
  // render made `disabled` disagree and Next painted an error toast over the case.
  const [supported, setSupported] = useState(true);
  useEffect(() => {
    setSupported(
      typeof navigator !== "undefined" &&
        !!navigator.mediaDevices &&
        typeof MediaRecorder !== "undefined"
    );
  }, []);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const [recording, setRecording] = useState(false);

  const start = useCallback(async () => {
    if (!supported) return;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    streamRef.current = stream;
    const mimeType = pickMime();
    let rec: MediaRecorder;
    try { rec = new MediaRecorder(stream, { mimeType }); }
    catch (error) { stream.getTracks().forEach(t => t.stop()); streamRef.current = null; throw error; }
    chunksRef.current = [];
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data);
    };
    try { rec.start(100); } catch (error) { stream.getTracks().forEach(t => t.stop()); streamRef.current = null; throw error; }
    recorderRef.current = rec;
    setRecording(true);
  }, [supported]);

  /** Stop and resolve with the recorded audio as base64 (no data: prefix). */
  const stop = useCallback((): Promise<Recording | null> => {
    return new Promise((resolve, reject) => {
      const rec = recorderRef.current;
      if (!rec) return resolve(null);
      recorderRef.current = null;
      rec.onstop = async () => {
        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        setRecording(false);
        const blob = new Blob(chunksRef.current, { type: rec.mimeType });
        try { const base64 = await blobToBase64(blob); resolve({ base64, mimeType: rec.mimeType.split(";")[0] }); } catch (error) { reject(error); }
      };
      rec.stop();
    });
  }, []);

  return { supported, recording, start, stop };
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result as string;
      // Strip "data:audio/webm;base64," prefix.
      resolve(result.split(",")[1] ?? "");
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}
