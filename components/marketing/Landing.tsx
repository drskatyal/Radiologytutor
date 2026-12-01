"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { LandingDemoEntry } from "@/components/auth/AuthButtons";
import { TeachMotif } from "@/components/brand/TeachMotif";
import { Button } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { LANDING_FAQ } from "./faq";
import { TEACH_BEATS, TeachStage } from "./TeachStage";

const EASE = "ease-draw";

const MOTIFS = ["stack", "voice", "publish", "compare"] as const;

function Reveal({ children, className }: { children: React.ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) {
      setShown(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        setShown(true);
        observer.disconnect();
      },
      { threshold: 0.01 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      className={cn(
        "reveal transition-[opacity,transform] duration-300 motion-reduce:transition-none",
        EASE,
        shown
          ? "translate-y-0 opacity-100"
          : "translate-y-3 opacity-0 motion-reduce:translate-y-0 motion-reduce:opacity-100",
        className
      )}
    >
      {children}
    </div>
  );
}

const TAGLINE = ["Your", "reading,", "replayed", "on", "the", "study."];

function TaglineReveal() {
  const ref = useRef<HTMLHeadingElement>(null);
  const countRef = useRef(0);
  const [count, setCount] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const words = Array.from(el.querySelectorAll<HTMLElement>("[data-word]"));
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0;
    let timer = 0;
    let stopped = false;

    const pump = () => {
      frame = 0;
      if (stopped) return;
      const line = window.innerHeight * 0.8;
      let target = 0;
      for (const word of words) {
        if (word.getBoundingClientRect().top < line) target += 1;
      }
      if (reduce && target > 0) {
        countRef.current = words.length;
        setCount(words.length);
        return;
      }
      if (countRef.current < target) {
        countRef.current += 1;
        setCount(countRef.current);
        timer = window.setTimeout(() => {
          timer = 0;
          if (!stopped) frame = window.requestAnimationFrame(pump);
        }, 70);
      }
    };

    const onScroll = () => {
      if (frame || timer) return;
      frame = window.requestAnimationFrame(pump);
    };

    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      stopped = true;
      window.removeEventListener("scroll", onScroll);
      if (frame) window.cancelAnimationFrame(frame);
      if (timer) window.clearTimeout(timer);
    };
  }, []);

  return (
    <h2
      ref={ref}
      className="max-w-[680px] text-4xl font-semibold tracking-tight text-balance sm:text-5xl md:text-6xl"
    >
      {TAGLINE.map((word, index) => (
        <span key={`${word}-${index}`}>
          <span
            data-word
            className={cn(
              "transition-colors duration-500",
              EASE,
              index < count ? "text-primary" : "text-primary/35"
            )}
          >
            {word}
          </span>
          {index === 1 ? <br /> : index < TAGLINE.length - 1 ? " " : null}
        </span>
      ))}
    </h2>
  );
}

const BENEFITS = [
  {
    title: "One recording, every registrar",
    body: "Scroll, window, and point once. The tutor repeats that path for the next registrar on the same study.",
  },
  {
    title: "Questions stay on the slice",
    body: "They ask in the middle of a case. The answer comes back on the open finding, and their place in the teach is kept.",
  },
  {
    title: "You publish when the teach is ready",
    body: "A study stays with you until you publish it. Nothing reaches the library before you say so.",
  },
  {
    title: "Priors sit beside the current study",
    body: "A case can hold more than one study, so a follow up is read against the scan that came before it.",
  },
];

function ReplayFrames() {
  return (
    <ol className="mt-8 grid gap-4 sm:grid-cols-3">
      {TEACH_BEATS.map((frame) => (
        <li
          key={frame.id}
          className={cn(
            "rounded-2xl border bg-surface p-2 transition-[border-color,box-shadow] duration-200 ease-draw",
            frame.id === "nodule" ? "border-accent ring-1 ring-accent/25 shadow-md" : "border-subtle shadow-sm"
          )}
        >
          <div className="relative aspect-[4/3] overflow-hidden rounded-lg bg-imaging">
            <img
              src={frame.src}
              alt=""
              width={1280}
              height={720}
              loading="lazy"
              draggable={false}
              className={cn("absolute inset-0 h-full w-full object-cover", frame.imageClass)}
            />
            <span className="absolute bottom-2.5 left-2.5 rounded-md bg-black/75 px-2.5 py-1 text-xs font-semibold text-white ring-1 ring-white/15 backdrop-blur-sm">
              {frame.label}
            </span>
          </div>
          <div className="px-2 py-2.5">
            <p className="text-xs font-semibold tabular-nums text-primary">Slice {frame.slice}</p>
            {frame.line && <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted">{frame.line}</p>}
          </div>
        </li>
      ))}
    </ol>
  );
}

const STEPS = [
  {
    title: "Upload a study",
    body: "Bring in a DICOM study you are allowed to teach from.",
  },
  {
    title: "Record your first teach",
    body: "Scroll the way you read. Set the window. Point at the finding. Speak the teaching point.",
  },
  {
    title: "Hand it to a registrar",
    body: "They replay the path, ask the tutor, and stay on the images you recorded.",
  },
];

function TeachEntry({ demoEntry, teachHref }: { demoEntry: boolean; teachHref: string }) {
  if (demoEntry) return <LandingDemoEntry />;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Link href={teachHref}>
        <Button size="lg">Start teaching</Button>
      </Link>
      <Link href="/library">
        <Button size="lg" variant="secondary">
          Explore library
        </Button>
      </Link>
    </div>
  );
}

const WORKFLOW_PILLARS = [
  {
    code: "01",
    label: "Report-first pinning",
    detail: "Paste a report, click finding cards, pin 1+ spots directly on the DICOM.",
  },
  {
    code: "02",
    label: "Exact viewport capture",
    detail: "Every pin saves series, slice, WW/WL, zoom, pan, and hanging layout.",
  },
  {
    code: "03",
    label: "Grounded AI attending",
    detail: "Tutor drives the scan strictly from your verified pins and voice pearls.",
  },
];

export function Landing({
  teachHref,
  demoEntry = false,
}: {
  teachHref: string;
  /** Signed out, and this deployment has demo auth on. Passed from the server. */
  demoEntry?: boolean;
}) {
  return (
    <div className="relative">
      <section className="clinical-grid relative border-b border-subtle">
        <div className="mx-auto grid max-w-7xl items-center gap-12 px-4 py-14 sm:px-8 md:grid-cols-12 md:py-20">
          <div className="md:col-span-6 lg:col-span-6">
            <div className="inline-flex items-center gap-2 rounded-full border border-subtle bg-surface px-3 py-1 text-xs font-semibold text-secondary shadow-sm">
              <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
              Radiology teaching, on the study
            </div>
            <h1 className="mt-5 max-w-[640px] pb-1 text-4xl font-semibold leading-[1.06] tracking-[-0.03em] text-primary text-balance sm:text-5xl lg:text-[3.5rem]">
              <span className="block">Teach a case once.</span>
              <span className="block">
                The tutor replays it{" "}
                <span className="font-serif font-normal italic tracking-[-0.01em] text-accent">
                  on the study.
                </span>
              </span>
            </h1>
            <p className="mt-5 max-w-[54ch] text-base leading-relaxed text-secondary text-pretty sm:text-lg">
              Pin findings straight from your radiology report onto the DICOM you already read.
              Every click captures window, zoom, and layout so registrars train with an AI attending
              that never hallucinates anatomy.
            </p>
            <div className="mt-7">
              <TeachEntry demoEntry={demoEntry} teachHref={teachHref} />
            </div>
            <p className="mt-4 text-xs font-medium text-muted">
              Built for consultant radiologists, fellowship directors, and registrars at the workstation.
            </p>
          </div>
          <div className="md:col-span-6 lg:col-span-6">
            <TeachStage />
          </div>
        </div>

        {/* Crisp clinical capability strip anchored to the hero bottom edge */}
        <div className="border-t border-subtle bg-surface/80 backdrop-blur-sm">
          <div className="mx-auto grid max-w-7xl divide-y divide-subtle px-4 sm:px-8 md:grid-cols-3 md:divide-x md:divide-y-0">
            {WORKFLOW_PILLARS.map((pillar) => (
              <div key={pillar.code} className="flex items-start gap-3 py-4 md:px-6 md:first:pl-0 md:last:pr-0">
                <span className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-accent">
                  {pillar.code}
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-primary">{pillar.label}</p>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted">{pillar.detail}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="relative mx-auto max-w-7xl px-4 py-16 sm:px-8 md:py-24">
        <Reveal>
          <div className="grid gap-8 md:grid-cols-12">
            <h2 className="max-w-[680px] text-3xl font-semibold tracking-tight text-balance md:col-span-5">
              The teach ends when the list does.
            </h2>
            <p className="max-w-[65ch] text-base text-secondary text-pretty md:col-span-6 md:col-start-7">
              Sitting beside a registrar works until the next study is waiting. A slide deck keeps
              the words and loses the scroll, the window, and the slice. RadLearn keeps the teach
              on the study.
            </p>
          </div>
        </Reveal>
      </section>

      <section className="relative mx-auto max-w-7xl px-4 py-16 sm:px-8 md:py-20">
        <Reveal>
          <ul className="grid gap-10 md:grid-cols-2 md:gap-x-12 md:gap-y-12">
            {BENEFITS.map((benefit, index) => (
              <li key={benefit.title} className="flex flex-col gap-3 border-t border-subtle pt-6">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent/10 text-accent">
                  <TeachMotif kind={MOTIFS[index] ?? "stack"} />
                </span>
                <h3 className="max-w-[680px] text-xl font-semibold tracking-tight text-balance">
                  {benefit.title}
                </h3>
                <p className="max-w-[60ch] text-base leading-relaxed text-secondary text-pretty">
                  {benefit.body}
                </p>
              </li>
            ))}
          </ul>
        </Reveal>
      </section>

      <section className="relative border-y border-subtle bg-surface">
        <div className="mx-auto max-w-7xl px-4 py-20 sm:px-8 md:py-24">
          <TaglineReveal />
        </div>
      </section>

      <section className="relative mx-auto max-w-7xl px-4 py-16 sm:px-8 md:py-24">
        <Reveal>
          <h2 className="max-w-[680px] text-3xl font-semibold tracking-tight text-balance">How a teach is made</h2>
          <ol className="mt-10 grid gap-8 md:grid-cols-3">
            {STEPS.map((step, index) => (
              <li key={step.title} className="flex flex-col gap-3 border-t border-subtle pt-6">
                <span className="text-2xl font-semibold tabular-nums text-accent">0{index + 1}</span>
                <div>
                  <h3 className="text-lg font-semibold text-balance">{step.title}</h3>
                  <p className="mt-2 text-base leading-relaxed text-secondary text-pretty">{step.body}</p>
                </div>
              </li>
            ))}
          </ol>
        </Reveal>
      </section>

      <section className="relative mx-auto max-w-7xl px-4 py-16 sm:px-8 md:py-24">
        <Reveal>
          <div className="grid gap-8 md:grid-cols-12">
            <p className="text-sm font-semibold text-accent md:col-span-4">A chest teach, replayed</p>
            <div className="md:col-span-8">
              <h2 className="max-w-[680px] text-3xl font-semibold tracking-tight text-balance">
                Lung windows from the carina, then the nodule, then the mediastinum.
              </h2>
              <p className="mt-4 max-w-[65ch] text-base leading-relaxed text-secondary text-pretty">
                You record that sequence once. The tutor drives the same slices, sets the same
                window, and answers from the case you authored.
              </p>
              <ReplayFrames />
            </div>
          </div>
        </Reveal>
      </section>

      <section className="relative mx-auto max-w-7xl px-4 py-16 sm:px-8 md:py-24" aria-labelledby="faq-heading">
        <Reveal>
          <h2 id="faq-heading" className="max-w-[680px] text-3xl font-semibold tracking-tight text-balance">
            Questions before you record
          </h2>
          <ul className="mt-10 divide-y divide-subtle border-y border-subtle">
            {LANDING_FAQ.map((item) => (
              <li key={item.q} className="grid gap-3 py-6 md:grid-cols-2 md:gap-12">
                <h3 className="text-lg font-semibold text-balance">{item.q}</h3>
                <p className="max-w-[65ch] text-base leading-relaxed text-secondary text-pretty">{item.a}</p>
              </li>
            ))}
          </ul>
        </Reveal>
      </section>

      <section className="relative mx-auto max-w-7xl px-4 py-16 sm:px-8 md:py-24">
        <Reveal>
          <div className="rounded-2xl border border-subtle bg-surface p-8 shadow-sm sm:p-12">
            <h2 className="max-w-[680px] text-4xl font-semibold leading-[1.1] tracking-tight text-balance sm:text-5xl">
              <span className="block">Record the read once.</span>
              <span className="block">Registrars replay it on the study.</span>
            </h2>
            <p className="mt-6 max-w-[65ch] text-base leading-relaxed text-secondary text-pretty">
              {demoEntry
                ? "Enter as a teacher and record on a study you are allowed to use. Email sign-in stays available."
                : "Create a teacher account. No card is required. You can stop using RadLearn whenever you choose."}
            </p>
            <div className="mt-8">
              <TeachEntry demoEntry={demoEntry} teachHref={teachHref} />
            </div>
          </div>
        </Reveal>
      </section>
    </div>
  );
}
