"use client";

import { useId } from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { motion, useReducedMotion } from "framer-motion";
import { cn } from "./cn";

export interface TabItem {
  value: string;
  label: React.ReactNode;
  icon?: React.ReactNode;
  /** Optional trailing count / badge. */
  count?: number;
  disabled?: boolean;
}

export interface TabsProps {
  items: TabItem[];
  value: string;
  onValueChange: (value: string) => void;
  className?: string;
  /** Segmented (pill group) or underlined tab style. */
  variant?: "segmented" | "underline";
  /** "imaging": on the viewer's always-dark surfaces, whatever the app theme. */
  tone?: "default" | "imaging";
}

/**
 * Controlled tab switcher built on Radix Tabs (roving focus, arrow-key nav,
 * ARIA). A shared `layoutId` gives the active state a smooth sliding indicator.
 * Same controlled `TabsProps` API as before.
 */
export function Tabs({
  items,
  value,
  onValueChange,
  className,
  variant = "segmented",
  tone = "default",
}: TabsProps) {
  const isUnderline = variant === "underline";
  const imaging = tone === "imaging";
  const on = imaging ? "text-white" : "text-primary";
  const off = imaging ? "text-white/60 hover:text-white" : "text-secondary hover:text-primary";
  // Scope the sliding-indicator animation to this instance so multiple Tabs on
  // one page never share (and fight over) a layout animation.
  const layoutGroup = useId();
  const reducedMotion = useReducedMotion();
  const springTransition = reducedMotion
    ? { duration: 0.01 }
    : { type: "spring" as const, duration: 0.26, bounce: 0.12 };

  return (
    <TabsPrimitive.Root
      value={value}
      onValueChange={onValueChange}
      activationMode="automatic"
    >
      <TabsPrimitive.List
        className={cn(
          "isolate max-w-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          isUnderline
            ? cn("flex items-center gap-1 border-b", imaging ? "border-white/10" : "border-subtle")
            : imaging
              ? "inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 p-1"
              : "inline-flex items-center gap-1 rounded-lg border border-subtle bg-overlay/80 p-1",
          className
        )}
      >
        {items.map((item) => {
          const active = item.value === value;
          return (
            <TabsPrimitive.Trigger
              key={item.value}
              value={item.value}
              disabled={item.disabled}
              className={cn(
                "relative flex shrink-0 whitespace-nowrap items-center gap-2 text-sm font-medium transition-colors duration-150 ease-draw",
                imaging
                  ? "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                  : "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:ring-offset-2 focus-visible:ring-offset-canvas",
                "disabled:pointer-events-none disabled:opacity-40",
                isUnderline
                  ? cn(
                      "-mb-px rounded-t-md px-3 py-2.5",
                      active ? on : off
                    )
                  : cn(
                      "rounded-md px-3 py-1.5",
                      active ? on : off
                    )
              )}
            >
              {!isUnderline && active && (
                <motion.span
                  layoutId={`tab-pill-${layoutGroup}`}
                  aria-hidden="true"
                  className={cn(
                    "absolute inset-0 z-0 rounded-md",
                    imaging
                      ? "bg-white/15"
                      : "bg-elevated shadow-sm ring-1 ring-black/[0.04]"
                  )}
                  transition={springTransition}
                />
              )}
              <span className="relative z-10 inline-flex items-center gap-2">
                {item.icon}
                {item.label}
                {typeof item.count === "number" && (
                  <span
                    className={cn(
                      "rounded-full px-1.5 text-xs tabular-nums",
                      imaging
                        ? "bg-white/15 text-white/80"
                        : isUnderline
                          ? "bg-overlay text-secondary"
                          : "bg-canvas text-secondary"
                    )}
                  >
                    {item.count}
                  </span>
                )}
              </span>
              {isUnderline && active && (
                <motion.span
                  layoutId={`tab-underline-${layoutGroup}`}
                  aria-hidden="true"
                  className={cn(
                    "absolute inset-x-0 -bottom-px h-0.5 rounded-full",
                    imaging ? "bg-white" : "bg-accent"
                  )}
                  transition={springTransition}
                />
              )}
            </TabsPrimitive.Trigger>
          );
        })}
      </TabsPrimitive.List>
    </TabsPrimitive.Root>
  );
}
