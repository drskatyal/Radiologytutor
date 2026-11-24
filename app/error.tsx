"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button, Spinner } from "@/components/ui";
import { isChunkLoadError, reloadForChunkError } from "@/lib/chunkRecovery";

function logRootBoundaryError(error: Error & { digest?: string }, chunkError: boolean): void {
  try {
    console.error(
      JSON.stringify({
        level: "error",
        event: "client_boundary_error",
        boundary: "root",
        name: error?.name || "Error",
        digest: error?.digest ?? null,
        chunkError,
        path: typeof window !== "undefined" ? window.location.pathname : null,
        ts: new Date().toISOString(),
      })
    );
  } catch {
    // Logging must never prevent recovery UI from rendering.
  }
}

export default function RootError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const chunk = isChunkLoadError(error);
  const [reloading, setReloading] = useState(chunk);

  useEffect(() => {
    logRootBoundaryError(error, chunk);
    if (!chunk) return;
    const timer = window.setTimeout(() => {
      if (!reloadForChunkError()) setReloading(false);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [error, chunk]);

  return (
    <div
      className="flex min-h-[60dvh] items-center justify-center bg-[#0e0d0c] p-6 text-[#f5f2eb]"
      style={{ colorScheme: "dark" }}
    >
      {reloading ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="root-error-updating"
          className="flex flex-col items-center gap-3 text-center"
        >
          <Spinner size="md" label="Updating page" />
          <p className="text-sm font-medium text-[#f5f2eb]">Updating application, reloading…</p>
        </div>
      ) : (
        <div
          role="alert"
          data-testid="root-error-recovery"
          className="flex w-full max-w-md flex-col items-center gap-3 rounded-2xl border border-white/15 bg-[#141414] p-6 text-center shadow-lg"
        >
          <p className="text-base font-semibold text-[#f5f2eb]">
            {chunk ? "The page could not load" : "Something went wrong"}
          </p>
          <p className="text-sm text-white/75">
            {chunk
              ? "Check your connection or reload to fetch the latest version."
              : "Try again. If the problem continues, reload the page or return home."}
          </p>
          {error?.digest && (
            <p className="font-mono text-xs text-white/50">Reference: {error.digest}</p>
          )}
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            {!chunk && (
              <Button variant="imaging" onClick={reset}>
                Try again
              </Button>
            )}
            <Button variant="imaging" onClick={() => window.location.reload()}>
              Reload page
            </Button>
            <Link
              href="/"
              className="rounded-lg border border-white/15 px-3 py-2 text-sm font-medium text-white/80 transition-colors hover:bg-white/10 hover:text-white"
            >
              Home
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
