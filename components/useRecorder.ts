"use client";

// Mic capture via MediaRecorder. We send the recorded audio to the server,
// where a transcription-only request precedes the separate tutor plan.

import { useCallback, useEffect, useRef, useState } from "react";

export interface Recording {
  base64: string;
  mimeType: string;
}

function pickMime(): string | undefined {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return undefined;
  }
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m));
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
    return () => {
      try {
        if (recorderRef.current && recorderRef.current.state !== "inactive") {
          recorderRef.current.stop();
        }
      } catch {
        /* ignore stop during teardown */
      }
      recorderRef.current = null;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, []);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const mimeRef = useRef<string>("audio/webm");
  const [recording, setRecording] = useState(false);

  const start = useCallback(async () => {
    if (!supported) return;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    streamRef.current = stream;
    const mimeType = pickMime();
    let rec: MediaRecorder;
    try {
      rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    } catch (primaryErr) {
      if (!mimeType) {
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        throw primaryErr;
      }
      try {
        rec = new MediaRecorder(stream);
      } catch (fallbackErr) {
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        throw fallbackErr;
      }
    }
    chunksRef.current = [];
    mimeRef.current = rec.mimeType || mimeType || "audio/webm";
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) {
        if (e.data.type) mimeRef.current = e.data.type;
        chunksRef.current.push(e.data);
      }
    };
    try {
      rec.start(100);
    } catch (error) {
      stream.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      throw error;
    }
    recorderRef.current = rec;
    setRecording(true);
  }, [supported]);

  /** Stop and resolve with the recorded audio as base64 (no data: prefix). */
  const stop = useCallback((): Promise<Recording | null> => {
    return new Promise((resolve, reject) => {
      const rec = recorderRef.current;
      if (!rec) return resolve(null);
      recorderRef.current = null;
      const finalize = async () => {
        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        setRecording(false);
        const type = rec.mimeType || mimeRef.current || "audio/webm";
        const blob = new Blob(chunksRef.current, { type });
        if (blob.size === 0) {
          resolve(null);
          return;
        }
        try {
          const base64 = await blobToBase64(blob);
          resolve(base64 ? { base64, mimeType: type.split(";")[0] || "audio/webm" } : null);
        } catch (error) {
          reject(error);
        }
      };
      rec.onstop = () => {
        void finalize();
      };
      if (rec.state === "inactive") {
        void finalize();
        return;
      }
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
