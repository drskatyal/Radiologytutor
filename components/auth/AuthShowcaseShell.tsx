import Link from "next/link";
import { BrandMark, Wordmark } from "@/components/brand/BrandMark";

const HIGHLIGHTS = [
  {
    code: "01",
    title: "Report-first finding cards",
    detail: "Paste a radiology report to list every finding manually — zero LLM guesswork.",
  },
  {
    code: "02",
    title: "Exact viewport grounding",
    detail: "Every click records series, slice, WW/WL, zoom, pan, and hanging layout.",
  },
  {
    code: "03",
    title: "AI attending & viva exam",
    detail: "Students learn on the real DICOM with an examiner anchored strictly to your pins.",
  },
];

export function AuthShowcaseShell({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="grid min-h-dvh bg-canvas lg:grid-cols-12">
      {/* Left clinical reading-room panel (desktop) */}
      <aside className="relative hidden flex-col justify-between overflow-hidden border-r border-black/15 bg-[#0B0C0E] p-10 text-white lg:col-span-5 lg:flex xl:p-12">
        <div>
          <Link
            href="/"
            className="inline-flex items-center gap-2.5 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-bright"
          >
            <BrandMark size="md" />
            <span className="font-sans text-lg tracking-tight">
              <span className="font-medium text-white">Rad</span>
              <span className="font-semibold text-accent-bright">Learn</span>
            </span>
          </Link>

          <h2 className="mt-10 max-w-md text-3xl font-semibold leading-[1.12] tracking-tight text-white">
            Every teaching point,{" "}
            <span className="font-serif font-normal italic text-accent-bright">
              anchored to the exact slice.
            </span>
          </h2>
          <p className="mt-3 max-w-sm text-sm leading-relaxed text-white/65">
            Build interactive DICOM courses in minutes — straight from your clinical reports and reading-room workflow.
          </p>
        </div>

        {/* Authentic clinical CT preview card */}
        <div className="my-8 overflow-hidden rounded-xl border border-white/10 bg-imaging shadow-2xl">
          <div className="flex items-center justify-between border-b border-white/[0.08] bg-[#121418] px-3 py-2 font-mono text-[10px] text-white/65">
            <span className="text-white/85">CT CHEST · LUNG WINDOW</span>
            <span className="tabular-nums">W 1500 · L −600 · S 41/65</span>
          </div>
          <div className="relative aspect-[16/9] bg-black">
            <img
              src="/brand/hero-nodule.jpg"
              alt=""
              draggable={false}
              className="h-full w-full object-cover object-center"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute"
              style={{ left: "65.6%", top: "38.6%" }}
            >
              <span className="absolute -left-3.5 -top-3.5 flex h-7 w-7 items-center justify-center rounded-full border-2 border-ink bg-ink/10">
                <span className="h-1.5 w-1.5 rounded-full bg-ink" />
              </span>
              <span className="hud-glass absolute right-5 -top-3 whitespace-nowrap rounded border border-ink/40 px-2 py-0.5 font-mono text-[10px] font-medium text-ink">
                #1 LUL Nodule · 1.8×
              </span>
            </div>
          </div>
        </div>

        <ul className="flex flex-col gap-3.5 border-t border-white/10 pt-6">
          {HIGHLIGHTS.map((item) => (
            <li key={item.code} className="flex items-start gap-3">
              <span className="mt-0.5 font-mono text-[11px] font-semibold tabular-nums text-accent-bright">
                {item.code}
              </span>
              <div>
                <p className="text-xs font-semibold text-white">{item.title}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-white/55">{item.detail}</p>
              </div>
            </li>
          ))}
        </ul>
      </aside>

      {/* Right daylight form column */}
      <div className="clinical-grid flex flex-col items-center justify-center px-4 py-12 sm:px-8 lg:col-span-7">
        <div className="w-full max-w-md">
          <Link
            href="/"
            className="mb-8 flex items-center justify-center gap-2 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent lg:hidden"
          >
            <BrandMark size="lg" />
            <Wordmark size="lg" />
          </Link>
          <div className="rounded-2xl border border-subtle bg-surface p-6 shadow-md sm:p-8">
            {children}
          </div>
          <p className="mt-6 text-center text-xs text-muted">
            <Link href="/privacy" className="font-semibold text-secondary transition-colors hover:text-primary">
              Privacy
            </Link>
            <span className="px-2" aria-hidden="true">
              ·
            </span>
            <Link href="/terms" className="font-semibold text-secondary transition-colors hover:text-primary">
              Terms
            </Link>
            <span className="px-2" aria-hidden="true">
              ·
            </span>
            <Link href="/library" className="font-semibold text-secondary transition-colors hover:text-primary">
              Browse library
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
}
