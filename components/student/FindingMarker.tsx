"use client";

// Normalized finding marker rendered over the viewer. Position is stored as
// [0,1] percentages (lib/types Marker) so it's resolution-independent; only the
// computed left/top use inline style (allowed for truly dynamic values per
// CLAUDE.md §0). Tutor ink (no blue on the image); fades in on reveal.

import { ArrowDown } from "lucide-react";
import { cn } from "@/components/ui";
import type { Marker } from "@/lib/types";

export function FindingMarker({
  marker,
  visible,
  label,
}: {
  marker: Marker;
  visible: boolean;
  label?: string;
}) {
  // Dynamic position only — everything else is Tailwind tokens.
  const position = { left: `${marker.x_pct * 100}%`, top: `${marker.y_pct * 100}%` };
  const labelPill = label ? (
    <span className="pointer-events-none absolute left-full top-1/2 ml-2 -translate-y-1/2 whitespace-nowrap rounded bg-black/85 px-2 py-0.5 text-[11px] font-medium text-[#FFD447] shadow-[0_1px_4px_rgba(0,0,0,0.8)] ring-1 ring-[#FFD447]/45 max-w-[240px] truncate">
      {label}
    </span>
  ) : null;

  if (marker.shape === "arrow") {
    return (
      <div
        className={cn(
          "pointer-events-none absolute -translate-x-1/2 -translate-y-full transition-all duration-500 ease-out",
          visible ? "opacity-100 translate-y-[-100%]" : "translate-y-[-80%] opacity-0"
        )}
        style={position}
        aria-hidden="true"
        data-testid="finding-marker"
        data-source="marker"
        data-visible={visible || undefined}
      >
        <ArrowDown
          className="h-9 w-7 text-ink drop-shadow-[0_0_1px_#000] drop-shadow-[0_1px_2px_#000]"
          strokeWidth={2.5}
          aria-hidden="true"
        />
        {labelPill}
      </div>
    );
  }

  return (
      <div
        className={cn(
          "pointer-events-none absolute h-9 w-9 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_#000,0_0_0_4px_#FFD447,0_0_14px_2px_rgb(255_212_71/0.45)] transition-opacity duration-500 ease-out",
          visible ? "opacity-100" : "opacity-0"
        )}
        style={position}
        aria-hidden="true"
        data-testid="finding-marker"
        data-source="marker"
        data-visible={visible || undefined}
      >
        <span className="absolute left-1/2 top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-[0_0_0_1px_#000]" />
        {labelPill}
      </div>
  );
}
