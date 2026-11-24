"use client";

import { useEffect } from "react";
import { isChunkLoadError, reloadForChunkError } from "@/lib/chunkRecovery";

function logGlobalBoundaryError(error: Error & { digest?: string }, chunkError: boolean): void {
  try {
    console.error(
      JSON.stringify({
        level: "error",
        event: "client_boundary_error",
        boundary: "global",
        name: error?.name || "Error",
        digest: error?.digest ?? null,
        chunkError,
        path: typeof window !== "undefined" ? window.location.pathname : null,
        ts: new Date().toISOString(),
      })
    );
  } catch {
    // Logging must never prevent recovery UI from mounting.
  }
}

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const chunk = isChunkLoadError(error);

  useEffect(() => {
    logGlobalBoundaryError(error, chunk);
    if (chunk) {
      const timer = window.setTimeout(() => {
        reloadForChunkError();
      }, 400);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [error, chunk]);

  return (
    <html lang="en" style={{ colorScheme: "dark" }}>
      <body
        style={{
          margin: 0,
          minHeight: "100dvh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: "#0e0d0c",
          color: "#f5f2eb",
          fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
          padding: "24px",
        }}
      >
        <main
          role="alert"
          data-testid="global-error-recovery"
          style={{
            width: "100%",
            maxWidth: "420px",
            borderRadius: "16px",
            border: "1px solid rgba(255, 255, 255, 0.14)",
            backgroundColor: "#141414",
            padding: "24px",
            textAlign: "center",
          }}
        >
          <p style={{ margin: 0, fontSize: "12px", fontWeight: 600, letterSpacing: "0.08em", textTransform: "uppercase", color: "#9da3af" }}>
            RadLearn
          </p>
          <h1 style={{ margin: "10px 0 0", fontSize: "20px", fontWeight: 600, color: "#f5f2eb" }}>
            {chunk ? "An app update is ready" : "Something went wrong"}
          </h1>
          <p style={{ margin: "10px 0 0", fontSize: "14px", lineHeight: 1.5, color: "#c2bdb3" }}>
            {chunk
              ? "A page script could not be loaded. Reload to open the current version."
              : "An unexpected application error occurred. Try again or reload the page."}
          </p>
          {error?.digest && (
            <p style={{ margin: "12px 0 0", fontSize: "12px", color: "#8b867d", fontFamily: "ui-monospace, monospace" }}>
              Reference: {error.digest}
            </p>
          )}
          <div style={{ marginTop: "20px", display: "flex", gap: "8px", justifyContent: "center", flexWrap: "wrap" }}>
            {!chunk && (
              <button
                type="button"
                onClick={reset}
                style={{
                  borderRadius: "8px",
                  border: "none",
                  backgroundColor: "#2f54ff",
                  color: "#ffffff",
                  padding: "9px 14px",
                  fontSize: "14px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Try again
              </button>
            )}
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                borderRadius: "8px",
                border: "1px solid rgba(255, 255, 255, 0.22)",
                backgroundColor: "#1d1c1a",
                color: "#f5f2eb",
                padding: "9px 14px",
                fontSize: "14px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Reload page
            </button>
            <a
              href="/"
              style={{
                borderRadius: "8px",
                border: "1px solid rgba(255, 255, 255, 0.14)",
                backgroundColor: "transparent",
                color: "#c2bdb3",
                padding: "9px 14px",
                fontSize: "14px",
                fontWeight: 500,
                textDecoration: "none",
              }}
            >
              Home
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
