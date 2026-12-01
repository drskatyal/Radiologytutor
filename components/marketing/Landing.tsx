"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  ClipboardCheck,
  ExternalLink,
  GraduationCap,
  Layers,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { TeachMotif } from "@/components/brand/TeachMotif";
import { Badge, Button } from "@/components/ui";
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

const HERO_HIGHLIGHTS = [
  {
    code: "01",
    label: "Thousands of real full-volume scans",
    detail:
      "Scroll complete CT, MRI, and X-Ray studies with full windowing, zoom, and multi-series navigation — never cropped key images.",
  },
  {
    code: "02",
    label: "Guided attending walkthroughs",
    detail:
      "Follow structured clinical search patterns, key differentials, and concise reporting pearls directly on the scan.",
  },
  {
    code: "03",
    label: "FRCR, ABR & call-ready exam practice",
    detail:
      "Read cases blind against a countdown timer, commit to your impression, and review attending feedback immediately.",
  },
] as const;

const CASE_COLLECTIONS = [
  {
    title: "Chest & Thoracic",
    modalities: "CT · X-Ray",
    summary: "Pulmonary nodules, PE, interstitial lung disease, pneumothorax, and mediastinal lesions.",
    href: "/library?system=Chest",
  },
  {
    title: "Neuroradiology",
    modalities: "CT · MRI",
    summary: "Acute stroke, intracranial hemorrhage, tumors, demyelination, and white-matter patterns.",
    href: "/library?system=Neuro",
  },
  {
    title: "Abdomen & Pelvis",
    modalities: "CT · MRI",
    summary: "Acute abdomen, hepatobiliary lesions, bowel obstruction, pancreatic and renal pathology.",
    href: "/library?system=Abdominal",
  },
  {
    title: "MSK & Spine",
    modalities: "MRI · CT · X-Ray",
    summary: "Trauma and occult fractures, meniscal and ligament tears, disc disease, and bone lesions.",
    href: "/library?system=MSK",
  },
  {
    title: "Vascular & Cardiac",
    modalities: "CT · CTA · MRA",
    summary: "Aortic dissection, aneurysms, thromboembolism, and congenital vascular anomalies.",
    href: "/library?system=Vascular",
  },
  {
    title: "Head & Neck",
    modalities: "CT · MRI",
    summary: "Deep neck space infections, sinus pathology, skull base lesions, and salivary masses.",
    href: "/library?system=Head+%26+Neck",
  },
  {
    title: "Lines, Tubes & ICU",
    modalities: "X-Ray · CT",
    summary: "Endotracheal tubes, central venous lines, feeding tubes, drains, and critical malpositions.",
    href: "/library?q=line",
  },
  {
    title: "Anatomical Variants",
    modalities: "CT · MRI · X-Ray",
    summary: "Normal developmental variants and classic look-alikes so you avoid over-calling on call.",
    href: "/library?q=variant",
  },
  {
    title: "Rare & Board Viva Cases",
    modalities: "Advanced",
    summary: "High-yield exam classics, subtle secondary signs, and fellowship-level diagnostic challenges.",
    href: "/library?difficulty=advanced",
  },
] as const;

const CLINICAL_OUTCOMES = [
  {
    title: "Read like a real hospital workstation",
    body: "Stop memorizing static textbook screenshots. Scroll every slice, switch between lung, bone, brain, and soft-tissue windows, and train your eye to catch subtle findings where they actually live.",
  },
  {
    title: "Ask questions mid-case without losing your place",
    body: "Unsure about a lesion margin, staging detail, or differential diagnosis? Ask by voice or text while reviewing a study and get a focused clinical explanation tied to the slice in front of you.",
  },
  {
    title: "Build speed and accuracy under exam pressure",
    body: "Switch to timed Blind Exam mode to read the clinical stem, inspect the scan independently, submit your impression, and immediately compare against the attending's structured review.",
  },
  {
    title: "Compare priors alongside current studies",
    body: "Practice real longitudinal decision-making — evaluate interval growth, post-treatment response, and subtle progression by reviewing follow-up imaging next to the prior scan.",
  },
] as const;

function ReplayFrames() {
  return (
    <ol className="mt-8 grid gap-4 sm:grid-cols-3">
      {TEACH_BEATS.map((frame, index) => (
        <li
          key={frame.id}
          className={cn(
            "rounded-2xl border bg-surface p-2.5 transition-[border-color,box-shadow] duration-200 ease-draw",
            frame.id === "nodule"
              ? "border-accent/60 ring-1 ring-accent/20 shadow-md"
              : "border-subtle shadow-sm"
          )}
        >
          <div className="relative aspect-[4/3] overflow-hidden rounded-xl bg-imaging">
            <img
              src={frame.src}
              alt={`${frame.label} view on chest CT`}
              width={1280}
              height={720}
              loading="lazy"
              draggable={false}
              className={cn("absolute inset-0 h-full w-full object-cover", frame.imageClass)}
            />
            <span className="absolute bottom-2.5 left-2.5 rounded-md bg-black/80 px-2.5 py-1 text-xs font-semibold text-white ring-1 ring-white/15 backdrop-blur-sm">
              0{index + 1} · {frame.label}
            </span>
          </div>
          <div className="px-2 py-3">
            <p className="text-xs font-semibold tabular-nums text-primary">
              Slice {frame.slice} · {frame.windowLabel}
            </p>
            {frame.line && (
              <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-secondary">
                {frame.line}
              </p>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

function HeroActions({ isSignedIn }: { isSignedIn: boolean }) {
  return (
    <div className="flex flex-col items-start gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/library">
          <Button
            size="lg"
            trailingIcon={<ArrowRight className="h-4 w-4" aria-hidden="true" />}
          >
            Explore Case Library
          </Button>
        </Link>
        <Link href="/practice">
          <Button
            size="lg"
            variant="secondary"
            leadingIcon={<ClipboardCheck className="h-4 w-4" aria-hidden="true" />}
          >
            Start Practice Exam
          </Button>
        </Link>
      </div>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm font-semibold">
        {isSignedIn ? (
          <Link
            href="/learning"
            className="inline-flex items-center gap-1.5 text-secondary transition-colors duration-150 ease-draw hover:text-accent"
          >
            My Learning
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        ) : (
          <Link
            href="/sign-up"
            className="inline-flex items-center gap-1.5 text-secondary transition-colors duration-150 ease-draw hover:text-accent"
          >
            Create Free Account
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        )}
        <span className="text-border-strong" aria-hidden="true">
          ·
        </span>
        <a
          href="https://anatomy.flowrad.ai"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-secondary transition-colors duration-150 ease-draw hover:text-accent"
        >
          Normal Anatomy Atlas
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
      </div>
    </div>
  );
}

export function Landing({
  isSignedIn = false,
}: {
  isSignedIn?: boolean;
  teachHref?: string;
  demoEntry?: boolean;
}) {
  return (
    <div className="relative">
      {/* 1. Hero Section */}
      <section className="clinical-grid relative border-b border-subtle">
        <div className="mx-auto grid max-w-7xl items-center gap-12 px-4 py-14 sm:px-8 md:grid-cols-12 md:py-20">
          <div className="md:col-span-6">
            <div className="inline-flex items-center gap-2 rounded-full border border-subtle bg-surface px-3.5 py-1.5 text-xs font-semibold text-secondary shadow-sm">
              <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
              Real-case radiology training &amp; board prep
            </div>

            <h1 className="mt-5 max-w-[640px] pb-1 text-4xl font-semibold leading-[1.06] tracking-[-0.03em] text-primary text-balance sm:text-5xl lg:text-[3.5rem]">
              <span className="block">Read real scans.</span>
              <span className="block">
                Build lasting diagnostic{" "}
                <span className="font-serif font-normal italic tracking-[-0.01em] text-accent">
                  confidence.
                </span>
              </span>
            </h1>

            <p className="mt-5 max-w-[54ch] text-base leading-relaxed text-secondary text-pretty sm:text-lg">
              Elevate your daily reporting and board preparation with our growing multi-thousand-case
              library of full-volume CT, MRI, and X-Ray studies. Scroll every slice like a hospital
              workstation, follow guided attending walkthroughs, and test your speed under timed
              FRCR and ABR exam conditions.
            </p>

            <div className="mt-7">
              <HeroActions isSignedIn={isSignedIn} />
            </div>

            <p className="mt-5 text-xs font-medium text-muted">
              Built for radiology residents, registrars, fellows, and practicing radiologists.
            </p>
          </div>

          <div className="md:col-span-6">
            <TeachStage />
          </div>
        </div>

        {/* Bottom capability strip anchored to the hero */}
        <div className="border-t border-subtle bg-surface/90 backdrop-blur-sm">
          <div className="mx-auto grid max-w-7xl divide-y divide-subtle px-4 sm:px-8 md:grid-cols-3 md:divide-x md:divide-y-0">
            {HERO_HIGHLIGHTS.map((item) => (
              <div
                key={item.code}
                className="flex items-start gap-3.5 py-5 md:px-6 md:first:pl-0 md:last:pr-0"
              >
                <span className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-accent">
                  {item.code}
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-primary">{item.label}</p>
                  <p className="mt-1 text-xs leading-relaxed text-secondary">{item.detail}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 2. Case Depth & Subspecialty Variety */}
      <section className="relative mx-auto max-w-7xl px-4 py-16 sm:px-8 md:py-24">
        <Reveal>
          <div className="flex flex-col justify-between gap-6 md:flex-row md:items-end">
            <div className="max-w-2xl">
              <p className="text-xs font-semibold uppercase tracking-wider text-accent">
                Case Library
              </p>
              <h2 className="mt-2 text-3xl font-semibold tracking-tight text-primary text-balance sm:text-4xl">
                Real cases across every subspecialty, modality, and training level.
              </h2>
              <p className="mt-3 text-base leading-relaxed text-secondary text-pretty">
                Jump straight into routine on-call emergencies, subtle anatomical variants,
                critical lines and tubes, and high-yield board viva cases — all organized for
                effortless daily study.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Link href="/library?modality=CT">
                <Badge variant="neutral" className="cursor-pointer px-3 py-1.5 text-xs hover:border-strong">
                  CT Scans
                </Badge>
              </Link>
              <Link href="/library?modality=MR">
                <Badge variant="neutral" className="cursor-pointer px-3 py-1.5 text-xs hover:border-strong">
                  MRI Studies
                </Badge>
              </Link>
              <Link href="/library?modality=CR">
                <Badge variant="neutral" className="cursor-pointer px-3 py-1.5 text-xs hover:border-strong">
                  X-Ray &amp; Radiographs
                </Badge>
              </Link>
            </div>
          </div>

          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {CASE_COLLECTIONS.map((col) => (
              <Link
                key={col.title}
                href={col.href}
                className="group flex flex-col justify-between rounded-2xl border border-subtle bg-surface p-5 shadow-sm transition-[border-color,box-shadow,transform] duration-150 ease-draw hover:-translate-y-0.5 hover:border-accent/50 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-base font-semibold tracking-tight text-primary transition-colors group-hover:text-accent">
                      {col.title}
                    </h3>
                    <span className="shrink-0 rounded-md bg-overlay px-2 py-0.5 font-mono text-[11px] font-medium text-secondary">
                      {col.modalities}
                    </span>
                  </div>
                  <p className="mt-2 text-sm leading-relaxed text-secondary">{col.summary}</p>
                </div>
                <span className="mt-4 inline-flex items-center gap-1.5 text-xs font-semibold text-accent">
                  Browse cases
                  <ArrowRight
                    className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </span>
              </Link>
            ))}
          </div>

          <div className="mt-8 flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-subtle bg-surface px-6 py-4 shadow-sm">
            <div className="flex items-center gap-3">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent/10 text-accent">
                <Layers className="h-4 w-4" aria-hidden="true" />
              </span>
              <p className="text-sm text-secondary">
                <span className="font-semibold text-primary">Filter by difficulty</span> — move
                smoothly from foundational search patterns to fellowship-level board cases.
              </p>
            </div>
            <Link href="/library">
              <Button
                variant="secondary"
                size="sm"
                trailingIcon={<ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />}
              >
                Explore Case Library
              </Button>
            </Link>
          </div>
        </Reveal>
      </section>

      {/* 3. How It Elevates Daily Clinical Work & Exam Prep */}
      <section className="relative border-y border-subtle bg-surface">
        <div className="mx-auto max-w-7xl px-4 py-16 sm:px-8 md:py-24">
          <Reveal>
            <div className="grid gap-6 md:grid-cols-12 md:items-end">
              <div className="md:col-span-6">
                <p className="text-xs font-semibold uppercase tracking-wider text-accent">
                  Elevate your reading
                </p>
                <h2 className="mt-2 text-3xl font-semibold tracking-tight text-primary text-balance sm:text-4xl">
                  Faster pattern recognition on call. Calmer judgment on exams.
                </h2>
              </div>
              <p className="text-base leading-relaxed text-secondary text-pretty md:col-span-6">
                Real reporting skill comes from reading volume with immediate, expert feedback.
                RadLearn bridges the gap between passive lectures and the busy reading room.
              </p>
            </div>

            <ul className="mt-12 grid gap-8 md:grid-cols-2 md:gap-x-12 md:gap-y-10">
              {CLINICAL_OUTCOMES.map((item, index) => (
                <li
                  key={item.title}
                  className="flex flex-col gap-3 rounded-2xl border border-subtle bg-canvas/60 p-6"
                >
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent/10 text-accent">
                    <TeachMotif kind={MOTIFS[index] ?? "stack"} />
                  </span>
                  <h3 className="text-xl font-semibold tracking-tight text-primary text-balance">
                    {item.title}
                  </h3>
                  <p className="text-sm leading-relaxed text-secondary text-pretty sm:text-base">
                    {item.body}
                  </p>
                </li>
              ))}
            </ul>
          </Reveal>
        </div>
      </section>

      {/* 4. Paired Normal Anatomy Atlas Showcase (High-Contrast Dark Reading-Room Band) */}
      <section className="relative mx-auto max-w-7xl px-4 py-16 sm:px-8 md:py-20">
        <Reveal>
          <div className="dark-surface relative overflow-hidden rounded-3xl border border-white/15 bg-[#0B0C0E] p-8 text-white shadow-lg sm:p-12">
            <div className="grid items-center gap-8 lg:grid-cols-12">
              <div className="lg:col-span-8">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 font-mono text-[11px] font-semibold uppercase tracking-wider text-blue-300">
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  FlowRad Normal Anatomy Atlas
                </span>
                <h2 className="mt-4 text-2xl font-semibold tracking-tight text-white text-balance sm:text-3xl">
                  Compare pathology with normal anatomy in one click.
                </h2>
                <p className="mt-3 max-w-[62ch] text-sm leading-relaxed text-white/80 text-pretty sm:text-base">
                  Unsure whether a finding is early disease or a normal anatomical variant? Every
                  case on RadLearn pairs seamlessly with the FlowRad Normal Anatomy Atlas —
                  complete normal CT, MRI, CTA, MRA, and X-Ray reference scans with interactive
                  structure labels.
                </p>
              </div>
              <div className="flex flex-col items-start gap-3 lg:col-span-4 lg:items-end">
                <a
                  href="https://anatomy.flowrad.ai"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Button
                    size="lg"
                    trailingIcon={<ExternalLink className="h-4 w-4" aria-hidden="true" />}
                  >
                    Normal Anatomy Atlas
                  </Button>
                </a>
                <p className="text-xs text-white/65">
                  Opens in a separate tab at anatomy.flowrad.ai
                </p>
              </div>
            </div>
          </div>
        </Reveal>
      </section>

      {/* 5. Inside a Guided Case Walkthrough */}
      <section className="relative mx-auto max-w-7xl px-4 py-12 sm:px-8 md:py-20">
        <Reveal>
          <div className="grid gap-8 md:grid-cols-12">
            <div className="md:col-span-4">
              <p className="text-xs font-semibold uppercase tracking-wider text-accent">
                Inside a guided read
              </p>
              <h2 className="mt-2 text-3xl font-semibold tracking-tight text-primary text-balance">
                Orientation, primary finding, and secondary check — step by step.
              </h2>
              <p className="mt-4 text-sm leading-relaxed text-secondary text-pretty sm:text-base">
                Every guided walkthrough follows the exact discipline of an attending radiologist:
                establish landmarks on lung windows, inspect the primary nodule closely, then switch
                to soft-tissue windows to check the mediastinum before signing off.
              </p>
              <div className="mt-6">
                <Link href="/practice">
                  <Button
                    variant="secondary"
                    trailingIcon={<ArrowRight className="h-4 w-4" aria-hidden="true" />}
                  >
                    Start Practice Exam
                  </Button>
                </Link>
              </div>
            </div>
            <div className="md:col-span-8">
              <ReplayFrames />
            </div>
          </div>
        </Reveal>
      </section>

      {/* 6. Two Study Modes: Guided Walkthroughs vs. Timed Practice Exams */}
      <section className="relative border-y border-subtle bg-surface">
        <div className="mx-auto max-w-7xl px-4 py-16 sm:px-8 md:py-24">
          <Reveal>
            <div className="max-w-2xl">
              <p className="text-xs font-semibold uppercase tracking-wider text-accent">
                Two ways to train
              </p>
              <h2 className="mt-2 text-3xl font-semibold tracking-tight text-primary text-balance">
                Study methodically on rotation, or test yourself under exam pressure.
              </h2>
            </div>

            <div className="mt-10 grid gap-6 md:grid-cols-2">
              <div className="flex flex-col justify-between rounded-2xl border border-subtle bg-canvas/60 p-7 shadow-sm">
                <div>
                  <div className="inline-flex items-center gap-2 rounded-lg bg-accent/10 px-2.5 py-1 text-xs font-semibold text-accent">
                    <GraduationCap className="h-3.5 w-3.5" aria-hidden="true" />
                    Guided Walkthroughs · Daily Study
                  </div>
                  <h3 className="mt-4 text-2xl font-semibold tracking-tight text-primary">
                    Master search patterns across every subspecialty
                  </h3>
                  <ul className="mt-5 space-y-3 text-sm text-secondary">
                    <li className="flex items-start gap-2.5">
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                      <span>Browse thousands of CT, MRI, and X-Ray cases by body system and difficulty.</span>
                    </li>
                    <li className="flex items-start gap-2.5">
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                      <span>Follow step-by-step attending pearls, differential checklists, and window tips.</span>
                    </li>
                    <li className="flex items-start gap-2.5">
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                      <span>Cross-check normal structures anytime with the FlowRad Normal Anatomy Atlas.</span>
                    </li>
                  </ul>
                </div>
                <div className="mt-7 flex flex-wrap gap-3">
                  <Link href="/library">
                    <Button trailingIcon={<ArrowRight className="h-4 w-4" aria-hidden="true" />}>
                      Explore Case Library
                    </Button>
                  </Link>
                </div>
              </div>

              <div className="flex flex-col justify-between rounded-2xl border border-subtle bg-canvas/60 p-7 shadow-sm">
                <div>
                  <div className="inline-flex items-center gap-2 rounded-lg bg-overlay px-2.5 py-1 text-xs font-semibold text-primary">
                    <ShieldCheck className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                    Practice Tests &amp; Blind Exams · FRCR &amp; ABR
                  </div>
                  <h3 className="mt-4 text-2xl font-semibold tracking-tight text-primary">
                    Simulate timed exam reads and viva sessions
                  </h3>
                  <ul className="mt-5 space-y-3 text-sm text-secondary">
                    <li className="flex items-start gap-2.5">
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                      <span>Review full scans blind against a countdown timer with only the clinical stem.</span>
                    </li>
                    <li className="flex items-start gap-2.5">
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                      <span>Commit to your impression, localize key findings, and compare against attending pearls.</span>
                    </li>
                    <li className="flex items-start gap-2.5">
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                      <span>Save scores and track your progress across subspecialty tracks with a free account.</span>
                    </li>
                  </ul>
                </div>
                <div className="mt-7 flex flex-wrap gap-3">
                  <Link href="/practice">
                    <Button
                      variant="secondary"
                      trailingIcon={<ArrowRight className="h-4 w-4" aria-hidden="true" />}
                    >
                      Start Practice Exam
                    </Button>
                  </Link>
                  {!isSignedIn && (
                    <Link href="/sign-up">
                      <Button variant="ghost">Create Free Account</Button>
                    </Link>
                  )}
                </div>
              </div>
            </div>
          </Reveal>
        </div>
      </section>

      {/* 7. FAQ Section */}
      <section
        className="relative mx-auto max-w-7xl px-4 py-16 sm:px-8 md:py-24"
        aria-labelledby="faq-heading"
      >
        <Reveal>
          <p className="text-xs font-semibold uppercase tracking-wider text-accent">FAQ</p>
          <h2
            id="faq-heading"
            className="mt-2 max-w-[680px] text-3xl font-semibold tracking-tight text-primary text-balance"
          >
            Common questions from radiologists and trainees
          </h2>
          <ul className="mt-10 divide-y divide-subtle border-y border-subtle">
            {LANDING_FAQ.map((item) => (
              <li key={item.q} className="grid gap-3 py-6 md:grid-cols-12 md:gap-10">
                <h3 className="text-base font-semibold text-primary text-balance md:col-span-5 sm:text-lg">
                  {item.q}
                </h3>
                <p className="max-w-[65ch] text-sm leading-relaxed text-secondary text-pretty md:col-span-7 sm:text-base">
                  {item.a}
                </p>
              </li>
            ))}
          </ul>
        </Reveal>
      </section>

      {/* 8. Closing CTA */}
      <section className="relative mx-auto max-w-7xl px-4 pb-20 pt-4 sm:px-8 md:pb-24">
        <Reveal>
          <div className="rounded-3xl border border-subtle bg-surface p-8 shadow-sm sm:p-12">
            <h2 className="max-w-[680px] text-3xl font-semibold leading-[1.1] tracking-tight text-primary text-balance sm:text-5xl">
              Ready to sharpen your next read?
            </h2>
            <p className="mt-4 max-w-[60ch] text-base leading-relaxed text-secondary text-pretty">
              Open the Case Library to start scrolling real scans across every subspecialty, test
              your speed under timed exam conditions, or create a free account to track your
              progress.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Link href="/library">
                <Button
                  size="lg"
                  trailingIcon={<ArrowRight className="h-4 w-4" aria-hidden="true" />}
                >
                  Explore Case Library
                </Button>
              </Link>
              <Link href="/practice">
                <Button size="lg" variant="secondary">
                  Start Practice Exam
                </Button>
              </Link>
              {!isSignedIn && (
                <Link href="/sign-up">
                  <Button size="lg" variant="ghost">
                    Create Free Account
                  </Button>
                </Link>
              )}
              <a
                href="https://anatomy.flowrad.ai"
                target="_blank"
                rel="noopener noreferrer"
              >
                <Button
                  size="lg"
                  variant="ghost"
                  trailingIcon={<ExternalLink className="h-4 w-4" aria-hidden="true" />}
                >
                  Normal Anatomy Atlas
                </Button>
              </a>
            </div>
          </div>
        </Reveal>
      </section>
    </div>
  );
}
