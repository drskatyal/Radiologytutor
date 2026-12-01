import Link from "next/link";
import { BrandMark, Wordmark } from "@/components/brand/BrandMark";

const HIGHLIGHTS = [
  {
    code: "01",
    title: "Real clinical case variety",
    detail: "Scroll full multi-slice CT, MRI, and plain-film studies across core subspecialties — never static snapshots.",
  },
  {
    code: "02",
    title: "Guided reading-room walkthroughs",
    detail: "Step through each finding on the exact slice, window setting, and magnification an attending uses to call it.",
  },
  {
    code: "03",
    title: "Board & viva exam prep",
    detail: "Practice blind reporting, timed oral exam drills, and structured feedback grounded in clinician-verified findings.",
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
      <aside className="dark-surface relative hidden flex-col justify-between overflow-hidden border-r border-subtle bg-canvas p-10 text-primary lg:col-span-5 lg:flex xl:p-12">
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
              shown on the exact slice.
            </span>
          </h2>
          <p className="mt-3 max-w-sm text-sm leading-relaxed text-secondary">
            Work through real radiology cases across chest, neuro, and body imaging with guided reading-room walkthroughs and board-style exam prep.
          </p>
        </div>

        {/* Authentic clinical CT preview card */}
        <div className="my-8 overflow-hidden rounded-xl border border-white/10 bg-imaging shadow-2xl">
          <div className="flex items-center justify-between border-b border-white/[0.08] bg-surface px-3 py-2 font-mono text-[10px] text-secondary">
            <span className="text-primary">CT CHEST · LUNG WINDOW</span>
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
                <p className="text-xs font-semibold text-primary">{item.title}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-secondary">{item.detail}</p>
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
