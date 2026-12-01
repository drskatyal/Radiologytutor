"use client";

import { useEffect, useState } from "react";
import { cn } from "@/components/ui/cn";

/**
 * Axial chest CT stills for the hero clinical console. Mediastinum reuses the
 * carina acquisition, cropped tighter and a stop darker.
 */
export const TEACH_BEATS = [
  {
    id: "carina",
    label: "Carina",
    slice: 34,
    windowLabel: "W 1500 · L −600",
    zoomLabel: "1.0×",
    line: "Start at the carina on lung windows to orient airways and fissures.",
    src: "/brand/hero-carina.jpg",
    imageClass: "object-center",
    pin: { x: 50.5, y: 37.5, align: "right" as const, tag: "Tracheal bifurcation" },
  },
  {
    id: "nodule",
    label: "Nodule",
    slice: 41,
    windowLabel: "W 1500 · L −600",
    zoomLabel: "1.8×",
    line: "Solid 1.8 cm left upper lobe pulmonary nodule — inspect margins on lung window.",
    src: "/brand/hero-nodule.jpg",
    imageClass: "object-center",
    pin: { x: 65.6, y: 38.6, align: "left" as const, tag: "LUL pulmonary nodule" },
  },
  {
    id: "mediastinum",
    label: "Mediastinum",
    slice: 52,
    windowLabel: "W 400 · L +40",
    zoomLabel: "1.3×",
    line: "Switch to soft-tissue window and check station 4R paratracheal nodes.",
    src: "/brand/hero-carina.jpg",
    imageClass: "origin-center scale-125 object-center brightness-[0.76] contrast-110",
    pin: { x: 45.5, y: 34, align: "right" as const, tag: "Station 4R node" },
  },
] as const;

/**
 * Interactive dark clinical reading-room console sitting on the daylight paper
 * canvas. Visitors can click any teaching step or watch the attending guide
 * through slices with live window/slice readouts and a clinical focus marker.
 */
export function TeachStage({ compact = false }: { compact?: boolean }) {
  const [line, setLine] = useState(1);
  const [paused, setPaused] = useState(false);
  const beat = TEACH_BEATS[line] ?? TEACH_BEATS[0];

  useEffect(() => {
    if (paused) return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (media.matches) return;
    const id = window.setInterval(() => {
      setLine((current) => (current + 1) % TEACH_BEATS.length);
    }, 3800);
    return () => window.clearInterval(id);
  }, [paused]);

  return (
    <div
      className={cn("relative w-full", compact ? "max-w-md" : "max-w-xl")}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      <div className="dark-surface overflow-hidden rounded-2xl border border-subtle bg-canvas text-primary shadow-[0_28px_64px_-24px_rgb(18_18_18/0.48)] ring-1 ring-inset ring-white/[0.07]">
        {/* Workstation top readout bar */}
        <div className="flex items-center justify-between gap-3 border-b border-white/[0.08] bg-surface px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-accent-bright" aria-hidden="true" />
            <span className="truncate font-mono text-[11px] font-medium tracking-wide text-primary">
              CT CHEST · AXIAL
            </span>
            <span className="hidden rounded bg-white/[0.08] px-1.5 py-0.5 font-mono text-[10px] text-secondary sm:inline">
              1.25mm
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2.5 font-mono text-[11px] tabular-nums text-secondary">
            <span>{beat.windowLabel}</span>
            <span className="text-white/25" aria-hidden="true">|</span>
            <span className="text-primary">Slice {beat.slice}/65</span>
          </div>
        </div>

        {/* Pure-black clinical imaging viewport (native 16:9 matches CT acquisition) */}
        <div className="relative aspect-[16/9] overflow-hidden bg-imaging">
          {TEACH_BEATS.map((frame, index) => (
            <img
              key={frame.id}
              src={frame.src}
              alt=""
              width={1280}
              height={720}
              draggable={false}
              className={cn(
                "absolute inset-0 h-full w-full object-cover transition-opacity duration-500 ease-draw motion-reduce:transition-none",
                frame.imageClass,
                index === line ? "z-10 opacity-100" : "pointer-events-none opacity-0"
              )}
            />
          ))}

          {/* Orientation markers */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 z-20 -translate-y-1/2 font-mono text-[10px] font-medium text-white/65"
          >
            R
          </span>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-2.5 top-1/2 z-20 -translate-y-1/2 font-mono text-[10px] font-medium text-white/65"
          >
            L
          </span>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-2 left-3 z-20 font-mono text-[10px] tabular-nums text-white/65"
          >
            ZOOM {beat.zoomLabel}
          </span>

          {/* Animated clinical highlight marker for the current finding */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute z-20 transition-[left,top] duration-500 ease-draw motion-reduce:transition-none"
            style={{ left: `${beat.pin.x}%`, top: `${beat.pin.y}%` }}
          >
            <span className="absolute -left-4 -top-4 flex h-8 w-8 items-center justify-center rounded-full border-2 border-ink bg-ink/10 shadow-[0_0_20px_rgba(255,212,71,0.4)]">
              <span className="h-1.5 w-1.5 rounded-full bg-ink" />
            </span>
            <span
              className={cn(
                "hud-glass absolute -top-3.5 whitespace-nowrap rounded-md border border-ink/40 px-2 py-0.5 font-mono text-[10px] font-medium text-ink",
                beat.pin.align === "left" ? "right-5" : "left-5"
              )}
            >
              {beat.pin.tag}
            </span>
          </div>
        </div>

        {/* Interactive finding step selector + guided attending walkthrough */}
        <div className="flex flex-col gap-3 border-t border-white/[0.08] bg-surface px-3.5 py-3">
          {!compact && (
            <div className="flex items-center gap-1.5" role="tablist" aria-label="Sample teaching findings">
              {TEACH_BEATS.map((frame, index) => {
                const active = index === line;
                return (
                  <button
                    key={frame.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => {
                      setLine(index);
                      setPaused(true);
                    }}
                    className={cn(
                      "flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-[background-color,color,border-color] duration-150 ease-draw focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-bright",
                      active
                        ? "bg-accent text-accent-foreground shadow-sm"
                        : "bg-white/[0.07] text-secondary hover:bg-white/[0.12] hover:text-primary"
                    )}
                  >
                    <span className="font-mono text-[10px] tabular-nums opacity-80">0{index + 1}</span>
                    {frame.label}
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex items-start gap-2.5">
            <span className="mt-0.5 flex h-4 shrink-0 items-end gap-0.5" aria-hidden="true">
              {[0, 1, 2, 3, 4].map((bar) => (
                <span
                  key={bar}
                  className="h-3.5 w-0.5 origin-bottom rounded-full bg-accent-bright motion-safe:animate-voice-level"
                  style={{ animationDelay: `${bar * 85}ms` }}
                />
              ))}
            </span>
            <p className="min-w-0 text-xs leading-relaxed text-primary text-pretty sm:text-[13px]">
              {beat.line}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
