"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";

const SAFETY_TIMEOUT_MS = 15_000;

function isSameOriginNavLink(anchor: HTMLAnchorElement): boolean {
  if (anchor.hasAttribute("download")) return false;
  const target = anchor.getAttribute("target");
  if (target && target !== "_self") return false;
  const rawHref = anchor.getAttribute("href");
  if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("mailto:") || rawHref.startsWith("tel:")) {
    return false;
  }
  try {
    const dest = new URL(anchor.href, window.location.href);
    if (dest.origin !== window.location.origin) return false;
    const here = new URL(window.location.href);
    // Same path + query (hash-only change) does not trigger a route transition.
    if (dest.pathname === here.pathname && dest.search === here.search) return false;
    return true;
  } catch {
    return false;
  }
}

function NavigationProgressInner() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const routeKey = `${pathname ?? ""}?${searchParams?.toString() ?? ""}`;
  const [navigating, setNavigating] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    setNavigating(false);
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [routeKey]);

  useEffect(() => {
    const start = () => {
      setNavigating(true);
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setNavigating(false);
        timerRef.current = null;
      }, SAFETY_TIMEOUT_MS);
    };

    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor || !isSameOriginNavLink(anchor)) return;
      start();
    };

    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("click", onClick);
      if (timerRef.current != null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  if (!navigating) return null;

  return (
    <div
      role="progressbar"
      aria-label="Loading next page"
      aria-busy="true"
      className="pointer-events-none fixed inset-x-0 top-0 z-50 h-0.5 overflow-hidden bg-accent/15"
    >
      <div className="h-full w-1/3 rounded-full bg-accent animate-nav-progress motion-reduce:w-full motion-reduce:animate-none" />
    </div>
  );
}

/**
 * Instant 0 ms feedback when clicking any internal link, even while an async
 * server layout or unprefetched dynamic page is resolving.
 */
export function NavigationProgress() {
  return (
    <Suspense fallback={null}>
      <NavigationProgressInner />
    </Suspense>
  );
}
